import { createHash, randomUUID } from 'node:crypto';
import type Provider from 'oidc-provider';
import { errors, type KoaContextWithOIDC } from 'oidc-provider';

import { escapeHtml, renderPage } from '../page.js';
import { oauthLabel } from '../text.js';

type Stage = 'authorize' | 'interaction' | 'login' | 'consent' | 'resume' | 'token' | 'provider';
type Event = 'authorization.started' | 'interaction.created' | 'login.succeeded' | 'access.approved'
  | 'interaction.completed' | 'authorization.code_issued' | 'token.exchange_started' | 'token.issued' | 'authorization.failed';

const messages = {
  expired: ['Authorization request expired', 'Close this window and start a new connection.'],
  submitting: ['Authorization request in progress', 'Wait for the first submission to finish.'],
  already_submitted: ['Authorization request already submitted', 'Return to the original window to finish connecting.'],
  already_processed: ['Authorization request already processed', 'Check the connection in your app. If it is still disconnected, start a new connection there.'],
  missing_cookie: ['Authorization session cookie is missing', 'Allow cookies for MCP Hub and start a new connection in the same browser.'],
  session_lost: ['Sign-in session is no longer available', 'Close this window and sign in again from your app.'],
  invalid_form: ['Invalid authorization request', 'Close this window and start a new connection from your app.'],
  invalid_csrf: ['Invalid authorization request', 'This form is no longer valid. Close this window and connect again.'],
  internal_error: ['Authorization could not be completed', 'Try connecting again. If this continues, give the reference below to the hub operator.'],
  access_unavailable: ['Client access is unavailable', 'Contact the hub operator to check access for this client.'],
  rate_limited: ['Too many attempts', 'Try again later.']
} as const;

export type PageFailure = keyof typeof messages;

export function failurePage(reason: PageFailure, reference: string, managed = false): string {
  const [title, help] = messages[reason];
  return renderPage(title, `<main class="card">
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(help)}</p>
  <p class="label">MCP Hub reference</p>
  <code class="target">${escapeHtml(reference)}</code>
</main>`, managed);
}

const protocolFailures = [
  'access_denied', 'invalid_client', 'invalid_grant', 'invalid_request', 'invalid_scope', 'invalid_target',
  'invalid_redirect_uri', 'interaction_required', 'login_required', 'consent_required', 'unauthorized_client',
  'unsupported_grant_type', 'unsupported_response_type'
] as const;
type Failure = PageFailure | typeof protocolFailures[number] | 'provider_rejected'
  | 'disabled' | 'paused' | 'bad_password' | 'bad_code' | 'replayed_code';

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class AuthorizationTrace {
  readonly id = randomUUID();
  private client?: string;
  private resource?: string;

  constructor(client?: unknown, resource?: unknown) {
    this.identify(client, resource);
  }

  identify(client: unknown, resource: unknown): void {
    this.client ??= oauthLabel(client);
    this.resource ??= oauthLabel(resource);
  }

  event(event: Event, stage: Stage, reason?: Failure): void {
    const line = JSON.stringify({
      time: new Date().toISOString(), event: 'oauth.' + event, flow: this.id,
      client: this.client, resource: this.resource, stage, reason
    });
    if (reason === 'internal_error') console.error(line);
    else if (reason) console.warn(line);
    else console.log(line);
  }

  fail(stage: Stage, reason: Failure): void {
    this.event('authorization.failed', stage, reason);
  }
}

interface InteractionRecord {
  trace: AuthorizationTrace;
  expires: number;
  completed?: boolean;
}

// Keep evidence briefly after expiry to distinguish timeout from unknown
// session loss. These hints are never consulted for an access decision.
class Recent<T> {
  private readonly entries = new Map<string, { until: number; value: T }>();

  set(id: string, value: T): void {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (entry.until > now && this.entries.size < 2048) break;
      this.entries.delete(key);
    }
    this.entries.set(digest(id), { until: now + 20 * 60_000, value });
  }

  get(id: string): T | undefined {
    const entry = this.entries.get(digest(id));
    return entry && entry.until > Date.now() ? entry.value : undefined;
  }
}

export class OAuthDiagnostics {
  private readonly interactions = new Recent<InteractionRecord>();
  private readonly codes = new Recent<AuthorizationTrace>();
  private readonly requests = new WeakMap<object, { trace: AuthorizationTrace; stage: Stage; uid?: string }>();

  interaction(uid: string): AuthorizationTrace {
    return this.interactions.get(uid)?.trace ?? new AuthorizationTrace();
  }

  classify(error: unknown, uid: string): PageFailure {
    if (!(error instanceof errors.SessionNotFound)) return 'internal_error';
    const description = error.error_description;
    const missingCookie = description === 'interaction session id cookie not found' || description === 'authorization request has expired';
    if (!missingCookie && description !== 'interaction session not found') return 'session_lost';
    const record = this.interactions.get(uid);
    if (record?.completed) return 'already_processed';
    if (record && record.expires <= Date.now()) return 'expired';
    return missingCookie ? 'missing_cookie' : 'session_lost';
  }

  authorize(req: object, params: URLSearchParams): void {
    const trace = new AuthorizationTrace(params.get('client_id'), params.get('resource'));
    this.requests.set(req, { trace, stage: 'authorize' });
    trace.event('authorization.started', 'authorize');
  }

  resume(req: object, uid: string): void {
    this.requests.set(req, { trace: this.interaction(uid), stage: 'resume', uid });
  }

  resumePage(req: object, error: unknown, managed: boolean): string | undefined {
    const entry = this.requests.get(req);
    if (!entry?.uid) return undefined;
    const reason = error instanceof errors.SessionNotFound ? this.classify(error, entry.uid)
      : error instanceof errors.OIDCProviderError && error.expose ? 'invalid_form' : 'internal_error';
    return failurePage(reason, entry.trace.id, managed);
  }

  exchange(req: object, params: URLSearchParams): void {
    const code = params.get('grant_type') === 'authorization_code' && params.get('code');
    const trace = (code && this.codes.get(code)) || new AuthorizationTrace(params.get('client_id'), params.get('resource'));
    this.requests.set(req, { trace, stage: 'token' });
    trace.event('token.exchange_started', 'token');
  }

  observe(provider: Provider): void {
    const current = (ctx: KoaContextWithOIDC) => {
      const entry = this.requests.get(ctx.req) ?? { trace: new AuthorizationTrace(), stage: 'provider' as const };
      entry.trace.identify(ctx.oidc?.params?.client_id, ctx.oidc?.params?.resource);
      return entry;
    };
    provider.on('interaction.started', ctx => {
      const interaction = ctx.oidc.entities.Interaction;
      if (!interaction) return;
      const { trace } = current(ctx);
      this.interactions.set(interaction.uid, { trace, expires: interaction.exp * 1000 });
      trace.event('interaction.created', 'interaction');
    });
    // interactionFinished only submitted the form. The provider consumes it
    // when the browser actually follows the redirect back to /authorize/:uid.
    provider.on('interaction.destroyed', interaction => {
      const record = this.interactions.get(interaction.uid);
      if (!record) return;
      record.completed = true;
      record.trace.event('interaction.completed', 'resume');
    });
    provider.on('authorization.success', (ctx, out) => {
      if (typeof out?.code !== 'string') return;
      const { trace, stage } = current(ctx);
      this.codes.set(out.code, trace);
      trace.event('authorization.code_issued', stage);
    });
    provider.on('grant.success', ctx => current(ctx).trace.event('token.issued', 'token'));
    const rejected = (ctx: KoaContextWithOIDC, error: errors.OIDCProviderError) => {
      const { trace, stage, uid } = current(ctx);
      const reason = uid && error instanceof errors.SessionNotFound ? this.classify(error, uid)
        : protocolFailures.find(name => name === error.error) ?? 'provider_rejected';
      trace.fail(stage, reason);
    };
    provider.on('authorization.error', rejected);
    provider.on('grant.error', rejected);
    provider.on('server_error', ctx => {
      const { trace, stage } = current(ctx);
      trace.fail(stage, 'internal_error');
    });
  }
}

const instances = new WeakMap<Provider, OAuthDiagnostics>();

export function diagnosticsFor(provider: Provider): OAuthDiagnostics {
  let diagnostics = instances.get(provider);
  if (!diagnostics) {
    diagnostics = new OAuthDiagnostics();
    instances.set(provider, diagnostics);
  }
  return diagnostics;
}
