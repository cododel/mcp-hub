import express, { Router } from 'express';
import type Provider from 'oidc-provider';

import type { CimdResolver } from '../cimd.js';
import { renderConsentPage } from '../consent-page.js';
import { allowFormActionTo, authSecurityHeaders } from '../headers.js';
import { renderLoginPage } from '../login-page.js';
import { OperatorFactors } from '../factors.js';
import type { TwoFactorMode } from '../factors.js';
import { earlyRateLimit } from '../rate-limit.js';
import { isLoopbackOnly } from '../redirect-uri.js';
import { approvalResourceKey } from '../resource.js';
import { createSessionCookie, csrfToken, readSessionCookie, SESSION_TTL_MS, sessionCookieName, verifyCsrfToken } from '../session.js';
import type { AuthStore } from '../store.js';
import { diagnosticsFor, failurePage } from './diagnostics.js';
import type { AuthorizationTrace, PageFailure } from './diagnostics.js';
import { HUB_ACCOUNT_ID } from './provider.js';

export interface OidcInteractionOptions {
  provider: Provider;
  store: AuthStore;
  externalUrl: string;
  password?: string;
  passwordHash?: string;
  twoFactor?: TwoFactorMode;
  totpSecret?: string;
  /** The hub's shared factors; built from the fields above when absent. */
  factors?: OperatorFactors;
  cimd?: CimdResolver;
  managedConsole?: boolean;
  /**
   * The canonicalisation buildOidcProvider uses, so an approval is recorded
   * under the key loadExistingGrant looks up. Without it the raw resource is
   * stored, which still matches, but `/x` and `/x/mcp` count as two.
   */
  resolveResource?: (resource: URL) => URL | undefined;
  onApproval?: (resource: string) => void;
}

/** The resources the page showed under "Requested access", in the form
 *  loadExistingGrant looks an approval up by. */
function canonicalizeRequestedResources(resource: unknown, options: OidcInteractionOptions): string[] {
  return [resource ?? []]
    .flat()
    .map(value => approvalResourceKey(String(value), options.externalUrl, options.resolveResource));
}

type InteractionHandler = (
  req: express.Request,
  res: express.Response,
  details: Awaited<ReturnType<Provider['interactionDetails']>>,
  trace: AuthorizationTrace,
  refuse: (reason: PageFailure, status?: number) => void
) => Promise<void>;

/**
 * The hub's own login and consent pages, driven by oidc-provider's interaction
 * loop instead of by HubOAuthProvider's hand-rolled one.
 *
 * The pages themselves are unchanged. They post to a RELATIVE `login` and
 * `consent`, and that resolves to `/interaction/<uid>/login` because the page is
 * served from a path ending in a slash — which it has to be anyway, since
 * oidc-provider scopes the interaction cookie to exactly that path. The
 * interaction id still travels in the hidden `request` field too, and is checked
 * so a form cannot be replayed against a different interaction.
 *
 * Two behaviours from the old flow are load-bearing and preserved here:
 *
 *   - **Typing the password is the consent.** A first-time client is approved
 *     by the login itself, so the consent page is only ever shown to someone
 *     who is already signed in and is being asked about a NEW client.
 *   - **One session cookie.** `mcp_hub_session` is set alongside
 *     oidc-provider's own, because `hasValidSession()` is read outside the auth
 *     layer by the upstream OAuth callback. Without it the operator would have
 *     to log in twice for two different things.
 */
export function createOidcInteractionRoutes(options: OidcInteractionOptions): Router {
  const { provider, store } = options;
  const router = Router();
  const diagnostics = diagnosticsFor(provider);
  const submitting = new Set<string>();

  // Only the provider can establish an interaction. The short-lived trace can
  // explain why a request failed but can never restore or authorize one.
  function interaction(stage: 'interaction' | 'login' | 'consent', handler: InteractionHandler): express.RequestHandler {
    return async (req, res) => {
      const uid = String(req.params.uid);
      const trace = diagnostics.interaction(uid);
      const refuse = (reason: PageFailure, status = reason === 'internal_error' ? 500 : 400) => {
        trace.fail(stage, reason);
        res.status(status).type('html').send(failurePage(reason, trace.id, options.managedConsole));
      };
      // Serialize form submissions from different tabs before the first
      // async read. A failed password or CSRF check still permits a retry.
      const posting = stage !== 'interaction';
      if (posting && submitting.has(uid)) {
        refuse('submitting', 409);
        return;
      }
      if (posting) submitting.add(uid);
      try {
        const details = await provider.interactionDetails(req, res);
        if (uid !== details.uid || (posting && (req.body?.request !== uid || details.prompt.name !== stage))) {
          refuse('invalid_form');
          return;
        }
        trace.identify(details.params.client_id, details.params.resource);
        // interactionFinished saves the decision until the resume redirect.
        // Once saved, even a second tab with valid cookies cannot replace it.
        if (details.result !== undefined) {
          refuse('already_submitted', 409);
          return;
        }
        await handler(req, res, details, trace, refuse);
      } catch (error) {
        if (res.headersSent) {
          trace.fail(stage, 'internal_error');
          res.end();
          return;
        }
        refuse(diagnostics.classify(error, uid));
      } finally {
        if (posting) submitting.delete(uid);
      }
    };
  }

  const parseForm = express.urlencoded({ extended: false });
  function form(stage: 'login' | 'consent'): express.RequestHandler {
    return (req, res, next) => parseForm(req, res, (error?: { status?: number }) => {
      if (!error) return next();
      const trace = diagnostics.interaction(String(req.params.uid));
      const status = error.status && error.status >= 400 && error.status < 500 ? error.status : 500;
      const reason = status === 500 ? 'internal_error' : 'invalid_form';
      trace.fail(stage, reason);
      res.status(status).type('html').send(failurePage(reason, trace.id, options.managedConsole));
    });
  }

  // The pages this router serves are the ones with a password field on them, so
  // they need the anti-clickjacking and no-store headers at least as much as
  // the token endpoint does. `allowFormActionTo` narrows the CSP afterwards for
  // the single page that has a redirect target to allow.
  router.use(authSecurityHeaders);
  const secure = new URL(options.externalUrl).protocol === 'https:';

  // Missing or unusable means nobody signs in — never that anybody does. The
  // empty-buffer comparison this replaced let an empty form field through when
  // no password was configured, which approved the client and minted tokens.
  const factors = options.factors ?? new OperatorFactors(options, store);
  const disabledNotice =
    factors.disabledBy === 'second-factor'
      ? 'Sign-in is disabled: two-factor login is on, but this hub has no usable TOTP secret configured.'
      : 'Sign-in is disabled: this hub has no usable operator password configured.';
  const wrongFactors = factors.requiresCode ? 'Wrong password or code' : 'Wrong password';
  const sessionScope = () => store.operatorSessionScope(factors.requiresCode ? 'totp' : '');

  /** What the page may say about who is asking, and what it must not claim. */
  const identityOf = async (clientId: string, resource?: string) => {
    const client = await provider.Client.find(clientId);
    const metadata = client?.metadata() as Record<string, unknown> | undefined;
    return {
      clientName: typeof metadata?.client_name === 'string' ? metadata.client_name : undefined,
      resource,
      // A metadata-document client is identified by a URL nobody can forge, so
      // the page can show where the self-declared name came from.
      clientId: options.cimd && clientId.startsWith('https://') ? clientId : undefined,
      loopbackOnly: isLoopbackOnly(metadata?.redirect_uris as string[] | undefined)
    };
  };

  // The two POSTs below carry a limiter and this GET did not, which is the
  // asymmetry CodeQL noticed and it was right. The page is unauthenticated by
  // construction — the uid is all a caller has — and rendering it costs a
  // provider store lookup, so a flood is cheap to send and not free to serve.
  // The same window as its siblings; a person opening a login page a hundred
  // times in fifteen minutes has a different problem.
  router.get(
    '/interaction/:uid',
    earlyRateLimit(15 * 60_000, 100, 500),
    interaction('interaction', async (req, res, details, trace, refuse) => {
      const params = details.params as { client_id?: string; redirect_uri?: string; resource?: string };
      const redirectUri = String(params.redirect_uri ?? '');
      const identity = await identityOf(String(params.client_id), params.resource);
      if (details.prompt.name === 'login') {
        allowFormActionTo(res, redirectUri);
        if (!factors.enabled) trace.fail('interaction', 'disabled');
        res
          .status(factors.enabled ? 200 : 503)
          .type('html')
          .send(renderLoginPage(details.uid, redirectUri, identity, factors.enabled ? undefined : disabledNotice, factors.requiresCode, options.managedConsole));
        return;
      }
      const session = readSessionCookie(req.headers.cookie, store.cookieSecret, secure, sessionScope());
      if (!session) {
        refuse('session_lost', 401);
        return;
      }
      allowFormActionTo(res, redirectUri);
      res
        .status(200)
        .type('html')
        .send(renderConsentPage(details.uid, csrfToken(session, store.cookieSecret), redirectUri, identity, options.managedConsole));
    })
  );

  router.post(
    '/interaction/:uid/login',
    earlyRateLimit(15 * 60_000, 100, 500),
    form('login'),
    interaction('login', async (req, res, details, trace, refuse) => {
      const ip = req.ip ?? 'unknown';
      const { password, code } = req.body as { password?: string; code?: string };
      const params = details.params as { client_id?: string; redirect_uri?: string; resource?: string };
      const redirectUri = String(params.redirect_uri ?? '');
      // Not a failed guess: there is nothing to guess. Counting it would let
      // a misconfigured hub fill the fail2ban log with its own visitors.
      const verdict = factors.verify(ip, { password, code });
      if (verdict.outcome === 'rate_limited') {
        refuse('rate_limited', 429);
        return;
      }
      if (verdict.outcome !== 'ok') {
        trace.fail('login', verdict.outcome);
        const identity = await identityOf(String(params.client_id), params.resource);
        allowFormActionTo(res, redirectUri);
        if (verdict.outcome === 'paused') res.set('Retry-After', String(verdict.retryAfterSeconds));
        const [status, message] =
          verdict.outcome === 'disabled'
            ? [503, disabledNotice]
            : verdict.outcome === 'paused'
              ? [429, `Too many attempts. Try again in ${verdict.retryAfterSeconds} seconds.`]
              : verdict.outcome === 'replayed_code'
                ? [401, 'This code was already used. Wait for the next one.']
                : [401, wrongFactors];
        res.status(status).type('html').send(renderLoginPage(details.uid, redirectUri, identity, message, factors.requiresCode, options.managedConsole));
        return;
      }

      trace.event('login.succeeded', 'login');
      // Typing the password is the consent for the client that triggered it:
      // for its redirect target and for the resource the page showed.
      const clientId = String(params.client_id);
      const client = await provider.Client.find(clientId);
      const clientName = (client?.metadata() as Record<string, unknown> | undefined)?.client_name;
      const resources = canonicalizeRequestedResources(params.resource, options);
      if (options.managedConsole && (!client || store.isAccessPaused(clientId) ||
        resources.some(resource => store.isAccessPaused(clientId, resource)))) {
        refuse('access_unavailable', 403);
        return;
      }
      store.saveApproval(clientId, redirectUri, typeof clientName === 'string' ? clientName : undefined, resources);
      for (const resource of resources) options.onApproval?.(resource);
      trace.event('access.approved', 'login');

      // `__Host-` behind HTTPS: the browser then refuses the cookie from any
      // other origin, path or domain, so nobody can fix a session into this
      // browser from a sibling host. No `domain`, and `path: '/'`, are what the
      // prefix requires.
      res.cookie(sessionCookieName(secure), createSessionCookie(store.cookieSecret, sessionScope()), {
        httpOnly: true,
        secure,
        sameSite: 'lax',
        maxAge: SESSION_TTL_MS,
        path: '/'
      });
      await provider.interactionFinished(req, res, { login: { accountId: HUB_ACCOUNT_ID, amr: verdict.amr } }, { mergeWithLastSubmission: false });
    })
  );

  router.post(
    '/interaction/:uid/consent',
    earlyRateLimit(15 * 60_000, 100, 500),
    form('consent'),
    interaction('consent', async (req, res, details, trace, refuse) => {
      const { csrf, action } = req.body as { csrf?: string; action?: string };
      const session = readSessionCookie(req.headers.cookie, store.cookieSecret, secure, sessionScope());
      if (!session) {
        refuse('session_lost', 401);
        return;
      }
      if (!verifyCsrfToken(session, csrf, store.cookieSecret)) {
        refuse('invalid_csrf', 403);
        return;
      }

      if (action !== 'approve' && action !== 'deny') {
        refuse('invalid_form');
        return;
      }
      if (action === 'deny') {
        await provider.interactionFinished(req, res, { error: 'access_denied' }, { mergeWithLastSubmission: false });
        return;
      }

      const params = details.params as { client_id?: string; redirect_uri?: string; resource?: string | string[] };
      const clientId = String(params.client_id);
      const client = await provider.Client.find(clientId);
      const clientName = (client?.metadata() as Record<string, unknown> | undefined)?.client_name;
      const resources = canonicalizeRequestedResources(params.resource, options);
      if (options.managedConsole && (!client || store.isAccessPaused(clientId) ||
        resources.some(resource => store.isAccessPaused(clientId, resource)))) {
        refuse('access_unavailable', 403);
        return;
      }
      store.saveApproval(clientId, String(params.redirect_uri ?? ''), typeof clientName === 'string' ? clientName : undefined, resources);
      for (const resource of resources) options.onApproval?.(resource);
      trace.event('access.approved', 'consent');
      // The grant itself is minted by loadExistingGrant on the resumed request,
      // which is the same code path an already-approved client takes.
      await provider.interactionFinished(req, res, { consent: {} }, { mergeWithLastSubmission: true });
    })
  );

  return router;
}
