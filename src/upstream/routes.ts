import { createHash } from 'node:crypto';
import { ZodError } from 'zod';
import { UpstreamLoginRequiredError, type LoginTrace } from './auth.js';
import { IssuerMismatchError, OAuthError } from '@modelcontextprotocol/client';
import { Router } from 'express';
import type { Response } from 'express';
import type { ConsoleConnections } from '../console/connections.js';
import type { AuthStore } from '../auth/store.js';
import { readSignedPayload } from '../auth/signed-token.js';
import { renderPage, escapeHtml } from '../auth/page.js';
import { logSafe } from '../auth/text.js';
import { earlyRateLimit } from '../auth/rate-limit.js';
import type { ConfigWatcher } from '../config.js';
import type { Supervisor, UpstreamAuthRegistry } from '../supervisor.js';
import { readSessionCookie } from '../auth/session.js';
import {
  UPSTREAM_CALLBACK_PATH,
  UPSTREAM_CLIENT_METADATA_PREFIX,
  UpstreamAuthProvider,
  clientDocumentId,
  clientMetadataUrl,
  hubClientMetadata
} from './provider.js';

/**
 * The two public routes the outbound OAuth flow needs.
 *
 * The callback is where an upstream sends the operator's browser back after
 * they signed in. It has to be publicly reachable — that is the whole point —
 * so it is guarded twice over: the `state` is HMAC-signed and single-use, and
 * the browser must additionally carry a valid hub session. Whoever finishes the
 * flow is therefore the operator, not merely someone who saw the redirect.
 *
 * The client metadata document is the hub describing itself to an upstream that
 * supports CIMD. There is one per upstream — two servers may want different
 * scopes, and a shared document would give the second one the first's — and it
 * is answered only while that server actually uses the mode.
 */

export interface UpstreamState {
  /** Server the login belongs to; the query string never decides this. */
  n: string;
  exp: number; // epoch milliseconds
}

export interface UpstreamRoutesOptions {
  store: AuthStore;
  registry: UpstreamAuthRegistry;
  consoleConnections?: ConsoleConnections;
  supervisor: Supervisor;
  watcher: ConfigWatcher;
  externalUrl: string;
  /** The two-factor mode the operator's session cookie was signed under; empty when off. */
  sessionScope?: string;
  adminSession?: (cookie: string | undefined) => boolean;
}

const page = (res: Response, status: number, title: string, body: string): void => {
  res.status(status).type('html').send(renderPage(title, `<form><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></form>`));
};

// Provider descriptions, URIs and arbitrary error codes may contain credentials.
const oauthFailures = new Map([
  ['invalid_client', 'Client authentication failed. Check the registration.'],
  ['invalid_grant', 'The authorization code was rejected. Start a new sign-in.'],
  ['invalid_request', 'The provider rejected the token request.'],
  ['invalid_scope', 'The provider rejected the requested scopes.'],
  ['invalid_target', 'The provider rejected the requested resource.'],
  ['unauthorized_client', 'This client cannot use this grant.'],
  ['unsupported_grant_type', 'This grant is unsupported.'],
  ['server_error', 'The provider encountered an error.'],
  ['temporarily_unavailable', 'The provider is temporarily unavailable.']
]);

export function exchangeFailure(error: unknown): string {
  if (error instanceof IssuerMismatchError) {
    if (error.kind === 'metadata') return 'The provider metadata returned an unexpected issuer.';
    return error.received === undefined
      ? 'The provider omitted the required issuer (iss) from its response.'
      : 'The response issuer (iss) does not match the provider.';
  }
  if (error instanceof OAuthError && oauthFailures.has(error.code)) {
    return `${oauthFailures.get(error.code)} (${error.code})`;
  }
  return 'The token exchange failed. Check provider availability and start a new sign-in.';
}

// Never interpolate arbitrary names, messages, response bodies or provider codes.
export function loginDiagnostic(trace: LoginTrace, error: unknown): string {
  const code = error instanceof OAuthError && oauthFailures.has(error.code) ? error.code : 'unknown';
  const kind = error instanceof IssuerMismatchError ? 'IssuerMismatchError'
    : error instanceof OAuthError ? 'OAuthError'
    : error instanceof UpstreamLoginRequiredError ? 'UpstreamLoginRequiredError'
    : error instanceof ZodError ? 'ZodError'
    : error instanceof SyntaxError ? 'SyntaxError'
    : error instanceof TypeError ? 'TypeError'
    : error instanceof DOMException && error.name === 'TimeoutError' ? 'TimeoutError'
    : error instanceof Error ? 'Error' : 'unknown';
  return `stage=${trace.stage} http=${trace.status ?? 'none'} type=${kind} oauth=${code}`;
}

export function createUpstreamRoutes(options: UpstreamRoutesOptions): Router {
  const { store, registry, supervisor, watcher, externalUrl } = options;
  const router = Router();
  // Diagnostic only. The store remains the sole authority for single use.
  const consumed = new Map<string, number>();
  const secure = new URL(externalUrl).protocol === 'https:';

  /**
   * One document per upstream, addressed by a derived identifier.
   *
   * Registered unconditionally but answered conditionally: the config is
   * hot-reloadable, so a server can become `cimd` long after boot, and an
   * Express route cannot be added later.
   */
  // Unauthenticated, and each hit derives one HMAC per configured upstream and
  // may export a public key: cheap, but not free, and nothing legitimate asks
  // for it more than once per login.
  router.get(`/${UPSTREAM_CLIENT_METADATA_PREFIX}/:id.json`, earlyRateLimit(15 * 60_000, 60, 600), async (req, res) => {
    const wanted = String(req.params.id);
    const managed = options.consoleConnections?.oauthManagers().find(auth =>
      auth.identity.oauth.mode === 'cimd' && clientDocumentId(auth.identity.serverName, store.cookieSecret) === wanted
    );
    if (managed) {
      const {identity} = managed;
      res.json({
        client_id: clientMetadataUrl(externalUrl, identity.serverName, store.cookieSecret),
        ...hubClientMetadata(identity, identity.oauth.clientAuth === 'private_key_jwt' ? await managed.provider().publicJwk() : undefined)
      });
      return;
    }
    for (const [name, server] of watcher.current) {
      if (server.kind !== 'remote' || server.managedEndpoint || server.oauth?.mode !== 'cimd') continue;
      if (clientDocumentId(name, store.cookieSecret) !== wanted) continue;
      const identity = { serverName: name, serverUrl: server.url, oauth: server.oauth, externalUrl };
      const provider = new UpstreamAuthProvider(identity, store);
      // The document must name itself byte-for-byte or the upstream refuses it.
      res.json({
        client_id: clientMetadataUrl(externalUrl, name, store.cookieSecret),
        ...hubClientMetadata(identity, server.oauth.clientAuth === 'private_key_jwt' ? await provider.publicJwk() : undefined)
      });
      return;
    }
    res.status(404).json({ error: 'not_found', error_description: 'No upstream publishes a document here' });
  });

  router.get(`/${UPSTREAM_CALLBACK_PATH}`, (req, res) => {
    return handleCallback(req.query, req.headers.cookie, res);
  });

  async function handleCallback(query: Record<string, unknown>, cookie: string | undefined, res: Response): Promise<void> {
    const state = typeof query.state === 'string' ? query.state : '';
    const decoded = readSignedPayload<UpstreamState>(state, store.cookieSecret);
    if (!decoded || typeof decoded.n !== 'string' || !Number.isFinite(decoded.exp)) {
      console.warn('mcp-hub: upstream callback stage=state result=invalid');
      page(res, 400, 'Invalid login', 'This authorization is invalid. Start a new sign-in.');
      return;
    }
    if (decoded.exp <= Date.now()) {
      console.warn(`mcp-hub: upstream callback for ${logSafe(decoded.n)} stage=state result=expired`);
      page(res, 400, 'Login expired', 'The sign-in time limit has elapsed. Start a new sign-in.');
      return;
    }
    // Proving the browser belongs to the operator, not just to whoever ended up
    // holding the redirect. The session cookie rides along because the upstream
    // sends a top-level navigation and the cookie is SameSite=Lax.
    if (!(options.adminSession?.(cookie) || readSessionCookie(cookie, store.cookieSecret, secure, store.operatorSessionScope(options.sessionScope ?? '')))) {
      page(res, 401, 'Not signed in', 'Sign in to this hub in the same browser, then run the login again.');
      return;
    }
    // Single use, and taken before the exchange so a refreshed browser tab
    // cannot redeem the same code twice.
    const key = createHash('sha256').update(state).digest('hex');
    const now = Date.now();
    for (const [id, expiry] of consumed) if (expiry <= now) consumed.delete(id);
    const login = store.takeUpstreamLogin(state);
    if (!login || login.serverName !== decoded.n) {
      const result = login ? 'mismatch' : consumed.has(key) ? 'repeated' : 'missing';
      console.warn(`mcp-hub: upstream callback for ${logSafe(decoded.n)} stage=callback result=${result}`);
      if (result === 'repeated') {
        page(res, 400, 'Login already used', 'This callback was already received. Check the original sign-in result in the hub.');
      } else {
        page(res, 400, 'Login unavailable', 'No matching sign-in was found. Start a new sign-in.');
      }
      return;
    }
    if (consumed.size >= 1024) consumed.delete(consumed.keys().next().value!);
    consumed.set(key, decoded.exp);
    if (typeof query.error === 'string') {
      console.warn(`mcp-hub: upstream login for ${logSafe(login.serverName)} was declined`);
      const allowed = ['access_denied', 'invalid_request', 'invalid_scope', 'unauthorized_client', 'server_error', 'temporarily_unavailable'];
      const reason = allowed.includes(query.error) ? ` (${query.error})` : '';
      page(res, 400, 'Authorization declined', `Authorization was declined${reason}. Nothing was changed.`);
      return;
    }
    const code = typeof query.code === 'string' ? query.code : '';
    if (!code) {
      page(res, 400, 'No authorization code', 'The upstream did not send a code. Start the login again.');
      return;
    }
    const auth = options.consoleConnections?.oauthManagers().find(manager => manager.identity.serverName === login.serverName) ?? registry.get(login.serverName);
    if (!auth) {
      page(res, 400, 'Unknown server', `"${login.serverName}" no longer has an OAuth configuration.`);
      return;
    }
    const iss = query.iss;
    if (iss !== undefined && (typeof iss !== 'string' || !iss)) {
      console.error(`mcp-hub: upstream login for ${logSafe(login.serverName)} failed: stage=issuer http=none type=InvalidIssuerParameter`);
      page(res, 400, 'Login failed', 'The response issuer (iss) must be a single non-empty value.');
      return;
    }
    const trace: LoginTrace = { stage: 'discovery' };
    try {
      await auth.finishLogin(login, code, trace, iss);
    } catch (error) {
      if (error instanceof IssuerMismatchError && error.kind === 'authorization_response') trace.stage = 'issuer';
      const reason = exchangeFailure(error);
      console.error(`mcp-hub: upstream login for ${logSafe(login.serverName)} failed: ${loginDiagnostic(trace, error)}`);
      page(res, 400, 'Login failed', `${reason} Stage: ${trace.stage}.${trace.status ? ' HTTP ' + trace.status + '.' : ''}`);
      return;
    }
    console.log(`mcp-hub: upstream login for ${logSafe(login.serverName)} succeeded`);
    // Bring the server back without waiting for it.
    const managedSlug = [...watcher.current].find(([, config]) => config.kind === 'remote' && config.managedOAuthId === login.serverName)?.[0];
    supervisor.get(managedSlug ?? login.serverName)?.reauthorize();
    page(res, 200, 'Upstream authorized', `${login.serverName} is authorized. You can close this window.`);
  }

  return router;
}
