import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import express, { Router } from 'express';
import type { ErrorRequestHandler, Request, Response } from 'express';
import type { AuthStore } from '../auth/store.js';
import type { OperatorFactors } from '../auth/factors.js';
import { loadOperatorCredentials, saveOperatorCredentials } from '../auth/operator-setup.js';
import { earlyRateLimit, operatorActionBudget } from '../auth/rate-limit.js';
import { authSecurityHeaders } from '../auth/headers.js';
import { csrfToken, SESSION_TTL_MS, verifyCsrfToken } from '../auth/session.js';
import { generateTotpSecret, otpauthUri, parseTotpSecret, verifyTotp } from '../auth/totp.js';
import { isSafeRedirectUri } from '../auth/redirect-uri.js';
import { clampDisplayName } from '../auth/text.js';
import type { UnlockRequest, UnlockRuntime } from '../unlock/runtime.js';
import { durationChoices, locksTool } from '../unlock/policy.js';
import type { UnlockPolicy } from '../unlock/policy.js';
import { grantForRequest } from '../unlock/routes.js';

interface ConsoleAccessOptions {
  store: AuthStore;
  factors: OperatorFactors;
  operatorFile: string;
  origin: string;
  runtime: UnlockRuntime;
  policyFor: (server: string) => UnlockPolicy | undefined;
  poke?: () => void;
  onEvent?: (server: string, message: string) => void;
  onResourceRevoked?: (server: string | undefined, clientId: string) => void;
  serverExists?: (server: string) => boolean;
}

interface ConsoleSession {
  expires: number;
  enrollment?: { secret: string; expires: number };
}

const ENROLLMENT_TTL_MS = 5 * 60_000;
const COOKIE = '__Host-mcp-hub-admin';
const token = () => randomBytes(32).toString('base64url');
const error = (res: Response, status: number, message: string) => {
  res.status(status).json({ error: message });
};

function clientMetadata(body: Record<string, unknown>) {
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 200) return undefined;
  if (!Array.isArray(body.redirectUris) || !body.redirectUris.length || body.redirectUris.length > 32) return undefined;
  const uris: string[] = [];
  for (const uri of body.redirectUris) {
    if (
      typeof uri !== 'string' ||
      uri.length > 2048 ||
      uri.includes('#') ||
      !isSafeRedirectUri(uri, { allowPrivateUseSchemes: false })
    )
      return undefined;
    if (!uris.includes(uri)) uris.push(uri);
  }
  return { client_name: clampDisplayName(body.name.trim()), redirect_uris: uris };
}

const onError: ErrorRequestHandler = (cause: unknown, _req, res, next) => {
  if (res.headersSent) {
    next(cause);
    return;
  }
  // JSON parser errors can quote request bytes, including submitted credentials.
  const status = cause && typeof cause === 'object' && 'status' in cause ? cause.status : undefined;
  if (status === 413) error(res, 413, 'Request too large.');
  else if (typeof status === 'number' && status >= 400 && status < 500) error(res, status, 'Invalid request.');
  else error(res, 500, 'Could not complete the operator request.');
};

export function createConsoleAccess(options: ConsoleAccessOptions) {
  const { store, factors, operatorFile, runtime } = options;
  const origin = new URL(options.origin).origin;
  const router = Router();
  const allowEnrollmentCheck = operatorActionBudget(5, ENROLLMENT_TTL_MS);
  const sessions = new Map<string, ConsoleSession>();
  const cookieOptions = { path: '/', secure: true, httpOnly: true, sameSite: 'lax' as const };
  const sessionId = (header: string | undefined) => {
    const id = header?.match(/(?:^|;\s*)__Host-mcp-hub-admin=([a-zA-Z0-9_-]{43})(?:;|$)/)?.[1];
    if (!id) return undefined;
    const session = sessions.get(id);
    if (!session) return undefined;
    if (session.expires <= Date.now()) {
      sessions.delete(id);
      return undefined;
    }
    return id;
  };

  const authenticate = (req: Request, res: Response) => {
    if (typeof req.body?.password !== 'string' || Buffer.byteLength(req.body.password) > 72) {
      error(res, 400, 'Enter a valid password.');
      return false;
    }
    const verdict = factors.verify(req.ip ?? 'unknown', req.body);
    if (verdict.outcome === 'ok') return true;
    if (verdict.outcome === 'paused') res.set('Retry-After', String(verdict.retryAfterSeconds));
    const limited = verdict.outcome === 'rate_limited' || verdict.outcome === 'paused';
    error(
      res,
      limited ? 429 : 401,
      limited
        ? 'Too many attempts. Try later.'
        : verdict.outcome === 'replayed_code'
          ? 'Wait for the next authenticator code.'
          : 'Invalid sign-in factors.'
    );
    return false;
  };

  router.use(authSecurityHeaders);
  router.get('/session', (req, res) => {
    const id = sessionId(req.headers.cookie);
    res.json({ configured: factors.enabled, authenticated: Boolean(id), ...(id && { csrf: csrfToken(id, store.cookieSecret) }) });
  });
  router.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    if (req.headers.origin !== origin || !req.is('application/json')) {
      error(res, 403, 'Use the same-origin console.');
      return;
    }
    next();
  });
  router.post('/login', earlyRateLimit(60_000, 25, 200), express.json({ limit: '2kb' }), (req, res) => {
    if (!authenticate(req, res)) return;
    for (const [id, session] of sessions) if (session.expires <= Date.now()) sessions.delete(id);
    const previous = sessionId(req.headers.cookie);
    if (previous) sessions.delete(previous);
    if (sessions.size >= 64) sessions.delete(sessions.keys().next().value!);
    const id = token();
    sessions.set(id, { expires: Date.now() + SESSION_TTL_MS });
    res.cookie(COOKIE, id, { ...cookieOptions, maxAge: SESSION_TTL_MS });
    res.json({ configured: true, authenticated: true, csrf: csrfToken(id, store.cookieSecret) });
  });
  router.use(
    (req, res, next) => {
      const id = sessionId(req.headers.cookie);
      if (!id) {
        error(res, 401, 'Sign in to the console.');
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD' && !verifyCsrfToken(id, req.get('x-csrf-token'), store.cookieSecret)) {
        error(res, 403, 'Reload the console and try again.');
        return;
      }
      res.locals.consoleSession = id;
      next();
    },
    express.json({ limit: '128kb' })
  );
  router.post('/logout', (_req, res) => {
    sessions.delete(res.locals.consoleSession);
    res.clearCookie(COOKIE, cookieOptions).json({ signedOut: true });
  });

  function changeFactors(credentials: { passwordHash: string; totpSecret: string }, res: Response) {
    store.resetOperatorBrowserSessions();
    sessions.clear();
    saveOperatorCredentials(operatorFile, credentials, true);
    factors.configure({ ...credentials, twoFactor: 'totp' });
    res.clearCookie(COOKIE, cookieOptions).json({ signedOut: true });
  }
  async function changePassword(req: Request, res: Response) {
    const { newPassword } = req.body ?? {};
    if (typeof newPassword !== 'string' || newPassword.length < 12 || Buffer.byteLength(newPassword) > 72) {
      error(res, 400, 'Use at least 12 characters and at most 72 UTF-8 bytes.');
      return;
    }
    if (!authenticate(req, res)) return;
    const passwordHash = await bcrypt.hash(newPassword, 12);
    const current = loadOperatorCredentials(operatorFile);
    if (!current || !sessionId(req.headers.cookie)) {
      error(res, 409, 'Sign in again.');
      return;
    }
    changeFactors({ ...current, passwordHash }, res);
  }
  router.post('/account/password', (req, res, next) => {
    changePassword(req, res).catch(next);
  });
  router.post('/account/totp/start', (req, res) => {
    if (!authenticate(req, res)) return;
    const secret = generateTotpSecret();
    sessions.get(res.locals.consoleSession)!.enrollment = { secret, expires: Date.now() + ENROLLMENT_TTL_MS };
    res.json({ secret, uri: otpauthUri(secret, new URL(origin).host) });
  });
  router.post('/account/totp/finish', (req, res) => {
    const pending = sessions.get(res.locals.consoleSession)?.enrollment;
    if (!pending || pending.expires <= Date.now()) {
      error(res, 409, 'Start authenticator enrollment again.');
      return;
    }
    if (!allowEnrollmentCheck(res)) return;
    const step =
      typeof req.body?.code === 'string'
        ? verifyTotp(parseTotpSecret(pending.secret).key!, req.body.code, Date.now())
        : undefined;
    if (step === undefined) {
      error(res, 400, 'Enter a code from the new authenticator.');
      return;
    }
    const current = loadOperatorCredentials(operatorFile);
    if (!current) {
      error(res, 409, 'Operator configuration changed.');
      return;
    }
    store.acceptTotpStep(step);
    changeFactors({ ...current, totpSecret: pending.secret }, res);
  });

  router.get('/clients', (_req, res) => {
    const registrations = store.listClients();
    const approvals = store.listApprovals();
    res.json(
      [...new Set([...Object.keys(registrations), ...Object.keys(approvals)])].map((id) => ({
        id,
        name: registrations[id]?.client_name ?? approvals[id]?.clientName ?? id,
        redirectUris: registrations[id]?.redirect_uris ?? approvals[id]?.redirectUris ?? [],
        managed: store.isOperatorManaged(id),
        resources: approvals[id]?.resources ?? [],
        paused: store.isAccessPaused(id),
        pausedResources: store.pausedAccess(id).filter(resource => resource !== '*')
      }))
    );
  });
  router.post('/clients', (req, res) => {
    const metadata = clientMetadata(req.body ?? {});
    if (!metadata) {
      error(res, 400, 'Enter a name and valid HTTPS or loopback redirect URLs.');
      return;
    }
    const id = token();
    store.addClient(
      {
        ...metadata,
        client_id: id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none'
      },
      undefined,
      { operatorManaged: true }
    );
    res.status(201).json({ id });
  });
  router.post('/clients/update', (req, res) => {
    const { id } = req.body ?? {};
    const client = typeof id === 'string' ? store.getClient(id) : undefined;
    if (!client || !store.isOperatorManaged(id)) {
      error(res, 409, 'Only manually registered clients can be edited here.');
      return;
    }
    const metadata = clientMetadata(req.body);
    if (!metadata) {
      error(res, 400, 'Enter a name and valid HTTPS or loopback redirect URLs.');
      return;
    }
    const changed =
      client.redirect_uris.length !== metadata.redirect_uris.length ||
      client.redirect_uris.some((uri) => !metadata.redirect_uris.includes(uri));
    if (changed) {
      const resources = store.getApproval(id)?.resources ?? [];
      store.revokeClientAccess(id);
      for (const r of runtime.pending()) if (r.clientId === id) runtime.decide(r.id, 'denied');
      store.revokeUnlockGrants({ clientId: id });
      for (const resource of resources) {
        if (resource.startsWith(origin + '/mcp/')) options.onResourceRevoked?.(resource.slice((origin + '/mcp/').length), id);
      }
    }
    store.updateClient({ ...client, ...metadata });
    res.json({ id });
  });
  function endAccess(clientId: string, server?: string): void {
    store.revokeUnlockGrants({ clientId, server });
    for (const request of runtime.pending()) {
      if (request.clientId === clientId && (server === undefined || request.server === server)) {
        runtime.decide(request.id, 'denied');
      }
    }
    options.onResourceRevoked?.(server, clientId);
    options.poke?.();
  }

  router.post('/clients/delete', (req, res) => {
    const { id } = req.body ?? {};
    if (typeof id !== 'string' || !store.deleteClient(id)) {
      error(res, 404, 'Client not found.');
      return;
    }
    endAccess(id);
    res.json({ saved: true });
  });

  router.post('/clients/pause', (req, res) => {
    const { id, resource, paused } = req.body ?? {};
    if (typeof id !== 'string' || typeof paused !== 'boolean') {
      error(res, 400, 'Invalid access change.');
      return;
    }
    let server: string | undefined;
    if (resource !== undefined) {
      const match = typeof resource === 'string' && resource.startsWith(origin)
        ? /^\/mcp\/([a-zA-Z0-9_-]+)$/.exec(resource.slice(origin.length))
        : null;
      if (!match || !options.serverExists?.(match[1])) {
        error(res, 404, 'Server not found.');
        return;
      }
      server = match[1];
    }
    if (!store.setAccessPaused(id, resource ?? '*', paused)) {
      error(res, 404, 'Client not found.');
      return;
    }
    if (paused) endAccess(id, server);
    if (server) options.onEvent?.(server, paused ? 'Client access paused' : 'Client access resumed');
    res.json({ saved: true });
  });

  router.post('/clients/revoke', (req, res) => {
    const { id, resource } = req.body ?? {};
    const match =
      typeof resource === 'string' &&
      resource.startsWith(origin + '/mcp/') &&
      /^\/mcp\/([a-zA-Z0-9_-]+)$/.exec(resource.slice(origin.length));
    if (typeof id !== 'string' || !match || !store.revokeResourceAccess(id, resource, match[1])) {
      error(res, 404, 'No such granted resource.');
      return;
    }
    endAccess(id, match[1]);
    options.onEvent?.(match[1], 'Client access revoked');
    res.json({ revoked: true });
  });

  function available(request: UnlockRequest) {
    const policy = options.policyFor(request.server);
    if (!policy || !request.tool || !request.grantId || !locksTool(policy, request.tool)) return [];
    return durationChoices(policy, request.argsComplete !== false && Boolean(request.argsHash), request.tool);
  }
  function present(request: UnlockRequest) {
    const { argsHash: _hash, grantId: _grant, ...view } = request;
    return { ...view, choices: available(request) };
  }
  router.get('/approvals', (_req, res) => {
    res.json(runtime.pending().map(present));
  });
  router.get('/approvals/:id', (req, res) => {
    const request = runtime.get(req.params.id);
    if (!request) {
      error(res, 404, 'Request expired.');
      return;
    }
    res.json(present(request));
  });
  router.post('/approvals/:id', (req, res) => {
    const request = runtime.get(req.params.id);
    if (!request || request.status !== 'pending') {
      error(res, 409, 'Request already decided or expired.');
      return;
    }
    const { action, duration } = req.body ?? {};
    if (action === 'deny') {
      runtime.decide(request.id, 'denied');
      options.onEvent?.(request.server, 'Tool request denied');
    } else {
      const policy = options.policyFor(request.server);
      if (
        action !== 'approve' ||
        !policy ||
        !available(request).includes(duration) ||
        store.isAccessPaused(request.clientId, origin + '/mcp/' + request.server) ||
        !store.getApproval(request.clientId)?.resources.includes(origin + '/mcp/' + request.server)
      ) {
        error(res, 409, 'The request or its access policy changed.');
        return;
      }
      grantForRequest(store, request, policy, duration, Date.now());
      runtime.decide(request.id, 'approved');
      options.poke?.();
      options.onEvent?.(request.server, 'Tool request approved');
    }
    res.json({ status: request.status });
  });
  router.use(onError);
  return Object.assign(router, { isAuthenticated: (header?: string) => Boolean(sessionId(header)) });
}
