import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type HubConfig, parseConfig, type RemoteServerConfig, type ServerConfig, type UpstreamOAuthConfig } from '../config.js';
import type { AuthStore } from '../auth/store.js';
import { buildRemoteTransport, listAllTools } from '../supervisor.js';
import { UpstreamAuth, UpstreamLoginRequiredError } from '../upstream/auth.js';
import { LOGIN_TTL_MS, startUpstreamLogin } from '../upstream/login.js';
import { endpointURL } from './network.js';

const policies = ['hidden', 'allow', 'once', 'timed'] as const;
type Policy = typeof policies[number];
const methods = ['none', 'bearer', 'basic', 'headers', 'oauth'] as const;
type Method = typeof methods[number];

export interface ConnectionView {
  slug: string;
  name: string;
  url: string;
  transport: 'http' | 'sse';
  auth: Method;
  username?: string;
  headerNames: string[];
  oauth?: Omit<UpstreamOAuthConfig, 'clientSecret'>;
  paused: boolean;
  policies: Record<string, Policy>;
}

interface Saved extends ConnectionView {
  headers: Record<string, string>;
  oauth?: UpstreamOAuthConfig;
  oauthId?: string;
}
interface TestDraft {
  entry: Saved;
  before?: Saved;
  until: number;
  catalog?: string[];
}
interface TestResult {
  ticket: string;
  tools: string[];
  authorizationUrl?: string;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\r\n\0]/.test(value)) throw new Error('Invalid ' + label + '.');
  return value;
}

function rawServer(entry: Saved) {
  const enabled = Object.entries(entry.policies).filter(([, policy]) => policy !== 'hidden');
  const locked = enabled.filter(([, policy]) => policy === 'once' || policy === 'timed').map(([name]) => name);
  return {
    type: entry.transport,
    url: entry.url,
    headers: entry.headers,
    hub: false,
    managedEndpoint: true,
    ...(entry.oauth ? { oauth: entry.oauth, managedOAuthId: entry.oauthId } : {}),
    allowTools: enabled.map(([name]) => name),
    ...(locked.length
      ? { unlock: { tools: locked, maxMinutes: 15, windowTools: enabled.filter(([, p]) => p === 'timed').map(([name]) => name) } }
      : {}),
  };
}

function parsed(entry: Saved): RemoteServerConfig {
  const cfg = parseConfig(JSON.stringify({ mcpServers: { [entry.slug]: rawServer(entry) } }), {}, { expand: false }).get(entry.slug);
  if (cfg?.kind !== 'remote') throw new Error('Invalid remote configuration.');
  return cfg;
}

function view(entry: Saved): ConnectionView {
  const { headers: _headers, oauthId: _id, oauth, ...rest } = entry;
  let publicOAuth;
  if (oauth) {
    const { clientSecret: _secret, ...info } = oauth;
    publicOAuth = info;
  }
  return structuredClone({ ...rest, ...(publicOAuth ? { oauth: publicOAuth } : {}) });
}

function secret(value: unknown, previous: string | undefined): string {
  return text(value === undefined || value === '' ? previous : value, 'credential', 8192);
}

// Hop-by-hop, browser identity, proxy routing and MCP framing headers are
// not credential fields. Overriding one can change the recipient or message.
const reservedHeader =
  /^(authorization|proxy-.*|forwarded|x-forwarded-.*|host|connection|upgrade|te|trailer|transfer-encoding|content-.*|accept.*|origin|cookie|set-cookie|mcp-.*|last-event-id|expect|via)$/i;

function makeEntry(input: unknown, before?: Saved): Saved {
  if (!object(input)) throw new Error('Invalid connection form.');
  const slug = text(input.slug, 'public path', 48);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug) || (before && before.slug !== slug)) throw new Error('Invalid or changed public path.');
  const name = text(input.name, 'name', 100).trim();
  const url = endpointURL(text(input.url, 'endpoint URL', 2048)).href;
  const transport = input.transport ?? 'http';
  if (transport !== 'http' && transport !== 'sse') throw new Error('Unsupported HTTP transport.');
  const method = methods.find((m) => m === input.auth);
  if (!method) throw new Error('Unsupported authentication method.');
  const old = before?.url === url && before.auth === method ? before : undefined;
  const entry: Saved = {
    slug,
    name,
    url,
    transport,
    auth: method,
    headerNames: [],
    headers: Object.create(null),
    paused: before?.paused ?? false,
    policies: {},
  };
  if (method === 'bearer') {
    const token = secret(input.bearer, old?.headers.authorization?.slice(7));
    entry.headers.authorization = 'Bearer ' + token;
  }
  if (method === 'basic') {
    const username = text(input.username ?? old?.username, 'username', 512);
    if (username.includes(':')) throw new Error('Invalid Basic username.');
    const previous = old?.username === username
      ? Buffer.from(old.headers.authorization.slice(6), 'base64').toString().slice(username.length + 1)
      : undefined;
    entry.headers.authorization = 'Basic ' + Buffer.from(username + ':' + secret(input.password, previous)).toString('base64');
    entry.username = username;
  }
  if (method === 'headers') {
    if (!object(input.headers) || !Object.keys(input.headers).length || Object.keys(input.headers).length > 24) {
      throw new Error('Supply one or more API key headers.');
    }
    for (const [k, v] of Object.entries(input.headers)) {
      const key = k.toLowerCase();
      if (!/^[a-z][a-z0-9-]{0,95}$/.test(key) || reservedHeader.test(key) || Object.hasOwn(entry.headers, key)) {
        throw new Error('Invalid or reserved API key header.');
      }
      entry.headers[key] = secret(v, old?.headers[key]);
    }
    entry.headerNames = Object.keys(entry.headers);
  }
  if (method === 'oauth') {
    if (!object(input.oauth)) throw new Error('Missing OAuth configuration.');
    const oauth = { ...input.oauth };
    if (!oauth.clientSecret) {
      delete oauth.clientSecret;
      if (old?.oauth?.clientSecret && oauth.clientId === old.oauth.clientId && oauth.mode === old.oauth.mode) {
        oauth.clientSecret = old.oauth.clientSecret;
      }
    }
    const cfg = parseConfig(JSON.stringify({ mcpServers: { [slug]: { type: transport, url, oauth } } }), {}, { expand: false }).get(slug);
    if (cfg?.kind !== 'remote' || !cfg.oauth) throw new Error('Invalid OAuth configuration.');
    entry.oauth = cfg.oauth;
    entry.oauthId = isDeepStrictEqual(entry.oauth, old?.oauth) ? old?.oauthId : undefined;
    entry.oauthId ??= 'managed-' + crypto.randomUUID();
  }
  parsed(entry); // Includes reserved server names and the gateway's shared config schema.
  return entry;
}

export class ConsoleConnections {
  private entries: Map<string, Saved>;
  private readonly expected = new Map<string, RemoteServerConfig>();
  private readonly drafts = new Map<string, TestDraft>();

  static initialize(file: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(file, JSON.stringify({ mcpServers: {}, connections: [] }), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }

  constructor(
    private readonly file: string,
    private readonly store: AuthStore,
    private readonly externalUrl: string,
    private readonly onBeforeChange?: (slug: string) => void,
  ) {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!object(doc) || !Array.isArray(doc.connections)) throw new Error('Invalid operator connection store.');
    this.entries = new Map((doc.connections as Saved[]).map((entry) => [entry.slug, entry]));
    for (const entry of this.entries.values()) this.expected.set(entry.slug, parsed(entry));
    this.validateConfig(parseConfig(JSON.stringify(doc), {}, { expand: false }));
    this.store.guardManagedCredentials(id => this.activeIds().has(id));
    this.collect();
  }

  validateConfig(config: HubConfig): void {
    const published = [...this.entries.values()].filter((entry) => !entry.paused);
    if (published.length !== config.size || published.some((entry) => !this.isCurrent(entry.slug, config.get(entry.slug)))) {
      throw new Error('Managed MCP configuration differs from its published connections.');
    }
  }

  list(): ConnectionView[] {
    return [...this.entries.values()].map(view);
  }
  get(slug: string): ConnectionView | undefined {
    const entry = this.entries.get(slug);
    return entry && view(entry);
  }
  isCurrent(slug: string, active: ServerConfig | undefined): boolean {
    const entry = this.entries.get(slug);
    return !!entry && !entry.paused && isDeepStrictEqual(this.expected.get(slug), active);
  }

  private readonly replacements = new Map<string, string>();

  private activeIds() {
    return new Set([
      ...[...this.entries.values()].map(e => e.oauthId),
      ...[...this.drafts.values()].map(d => d.entry.oauthId),
      ...this.replacements.values(),
    ]);
  }

  private collect(): void {
    for (const [ticket, draft] of this.drafts) if (draft.until <= Date.now()) this.drafts.delete(ticket);
    const active = this.activeIds();
    for (const [state, login] of Object.entries(this.store.listUpstreamLogins())) {
      if (login.serverName.startsWith('managed-') && !active.has(login.serverName)) this.store.takeUpstreamLogin(state);
    }
    for (const id of Object.keys(this.store.listUpstreamCredentials())) {
      if (/^managed-[a-f0-9-]{36}$/.test(id) && !active.has(id)) this.store.forgetUpstreamCredentials(id);
    }
  }

  private manager(entry: Saved): UpstreamAuth {
    if (!entry.oauth) throw new Error('This server does not use OAuth.');
    return new UpstreamAuth(entry.slug, parsed(entry), this.store, this.externalUrl);
  }

  oauthManagers(): UpstreamAuth[] {
    const entries = [...this.entries.values(), ...[...this.drafts.values()].filter((d) => d.until > Date.now()).map((d) => d.entry)];
    return entries.filter((e) => e.oauth).map((e) => this.manager(e));
  }

  providerStatus(slug: string) {
    const entry = this.entries.get(slug);
    return entry?.oauth ? this.manager(entry).consoleStatus() : undefined;
  }

  async resetProvider(slug: string, action: 'disconnect' | 'reregister') {
    const entry = this.entries.get(slug);
    if (!entry?.oauth || this.replacements.has(slug)) throw new Error('Provider unavailable.');
    if (action === 'reregister' && entry.oauth.mode !== 'dcr') throw new Error('Dynamic registration required.');

    // Isolate late callbacks and in-flight refreshes from the new credentials.
    const oauthId = 'managed-' + crypto.randomUUID();
    const next = { ...entry, oauthId, paused: action === 'disconnect' || entry.paused };
    const previous = this.manager(entry);
    this.replacements.set(slug, oauthId);
    try {
      let login;
      if (action === 'reregister') {
        const auth = this.manager(next);
        if (entry.oauth.grant === 'authorization_code') {
          login = await startUpstreamLogin(this.store, auth);
          if (endpointURL(login.authorizationUrl).protocol !== 'https:') throw new Error('HTTPS required.');
        } else {
          await auth.prepare();
        }
      }
      if (this.entries.get(slug) !== entry) throw new Error('Connection changed.');
      this.write(next);
      for (const [ticket, draft] of this.drafts) {
        if (draft.entry.slug === slug) this.drafts.delete(ticket);
      }
      // Snapshot the old credentials before collecting them. Remote cleanup is best effort.
      const cleanup = previous.revokeRemotely(true).catch(() => ['failed']);
      this.collect();
      return { ...login, remoteError: (await cleanup).length > 0 };
    } finally {
      this.replacements.delete(slug);
      this.collect();
    }
  }

  async startLogin(slug: string) {
    const entry = this.entries.get(slug);
    if (!entry) throw new Error('Unknown connection.');
    const result = await startUpstreamLogin(this.store, this.manager(entry));
    endpointURL(result.authorizationUrl);
    return result;
  }

  async test(input: unknown, editingSlug?: string): Promise<TestResult> {
    this.collect();
    if (this.drafts.size >= 64) throw new Error('Too many active tests. Allow existing tests to expire.');
    const before = editingSlug === undefined ? undefined : this.entries.get(editingSlug);
    if (editingSlug !== undefined && !before) throw new Error('Unknown connection.');
    const entry = makeEntry(input, before);
    if (!before && this.entries.has(entry.slug)) throw new Error('Public path already exists.');
    const ticket = crypto.randomUUID();
    this.drafts.set(ticket, { entry, before, until: Date.now() + LOGIN_TTL_MS });
    try {
      if (entry.oauth?.grant === 'authorization_code') {
        const auth = this.manager(entry);
        try {
          await auth.prepare();
        } catch (error) {
          if (!(error instanceof UpstreamLoginRequiredError)) throw error;
          const { authorizationUrl } = await startUpstreamLogin(this.store, auth);
          endpointURL(authorizationUrl);
          return { ticket, tools: [], authorizationUrl };
        }
      }
      return await this.finishTest(ticket);
    } catch {
      this.drafts.delete(ticket);
      throw new Error('Connection test failed. Check the endpoint, network and credentials.');
    }
  }

  private currentDraft(ticket: string): TestDraft {
    const draft = this.drafts.get(ticket);
    if (!draft || draft.until <= Date.now() || this.entries.get(draft.entry.slug) !== draft.before) {
      throw new Error('The connection changed or the test expired. Test again.');
    }
    return draft;
  }

  async finishTest(ticket: string): Promise<TestResult> {
    const draft = this.currentDraft(ticket);
    const entry = draft.entry;
    const client = new Client({ name: 'mcp-hub-connection-test', version: '1' }, {
      capabilities: {},
      versionNegotiation: { mode: 'auto' },
    });
    const auth = entry.oauth ? this.manager(entry) : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const transport = buildRemoteTransport(parsed(entry), auth, controller.signal);
    try {
      await auth?.prepare();
      const probe = async () => {
        await client.connect(transport);
        const caps = client.getServerCapabilities();
        if (!caps?.tools) return [];
        return (await listAllTools(client)).map((t) => t.name);
      };
      const tools = await Promise.race([
        probe(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error('Timed out'));
          }, 15_000);
        }),
      ]);
      this.currentDraft(ticket);
      // eslint-disable-next-line no-control-regex -- tool names become exact allow-list entries.
      if (new Set(tools).size !== tools.length || tools.some((t) => !t || t.length > 128 || /[\u0000-\u001f*]/.test(t))) {
        throw new Error('Invalid tool catalog.');
      }
      draft.catalog = tools;
      return { ticket, tools };
    } catch {
      throw new Error('Could not load the MCP catalog. Check the connection and provider authorization.');
    } finally {
      clearTimeout(timer);
      if (!controller.signal.aborted && transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
        // The probe has no downstream client to own a retained upstream session.
        const cleanup = setTimeout(() => controller.abort(), 1000);
        try {
          await transport.terminateSession();
        } catch {
          /* The peer may have gone away. */
        } finally {
          clearTimeout(cleanup);
        }
      }
      controller.abort();
      await client.close().catch(() => {});
    }
  }

  publish(ticket: string, choices: unknown): string {
    const draft = this.currentDraft(ticket);
    if (!draft.catalog || !object(choices)) throw new Error('Test the connection before publishing.');
    if (Object.keys(choices).some((t) => !draft.catalog!.includes(t))) throw new Error('Unknown tool; reload the catalog.');
    const next = Object.fromEntries(draft.catalog.map((t) => {
      const policy = Object.hasOwn(choices, t) ? choices[t] : 'hidden';
      if (!policies.some((p) => p === policy)) throw new Error('Unknown tool permission.');
      return [t, policy as Policy];
    }));
    this.write({ ...draft.entry, policies: next });
    this.drafts.delete(ticket);
    this.collect();
    return draft.entry.slug;
  }

  setPaused(slug: string, paused: boolean): void {
    const entry = this.entries.get(slug);
    if (!entry) throw new Error('Unknown connection.');
    if (entry.paused !== paused) this.write({ ...entry, paused });
  }

  private write(entry: Saved): void {
    const cfg = parsed(entry);
    const entries = new Map(this.entries).set(entry.slug, entry);
    this.persist(entries, entry.slug);
    this.expected.set(entry.slug, cfg);
  }

  remove(slug: string, beforeRemove: () => void): boolean {
    if (!this.entries.has(slug)) return false;
    const entries = new Map(this.entries);
    entries.delete(slug);
    this.persist(entries, slug, beforeRemove);
    this.expected.delete(slug);
    for (const [ticket, draft] of this.drafts) {
      if (draft.entry.slug === slug) this.drafts.delete(ticket);
    }
    this.collect();
    return true;
  }

  private persist(entries: Map<string, Saved>, slug: string, beforeRemove?: () => void): void {
    const connections = [...entries.values()];
    const mcpServers = Object.fromEntries(connections.filter((e) => !e.paused).map((e) => [e.slug, rawServer(e)]));
    const temp = this.file + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify({ connections, mcpServers }), { mode: 0o600, flag: 'wx', flush: true });
      beforeRemove?.();
      this.onBeforeChange?.(slug);
      fs.renameSync(temp, this.file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    this.entries = entries;
  }
}
