import { OAuthError } from '@modelcontextprotocol/client';
import { exchangeFailure, loginDiagnostic } from '../src/upstream/routes.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { connectionApi, consoleApiError } from '../src/console/routes.js';
import { ConsoleActivity } from '../src/console/activity.js';
import { Supervisor } from '../src/supervisor.js';
import { AuthStore } from '../src/auth/store.js';
import { ConsoleConnections } from '../src/console/connections.js';
import * as network from '../src/console/network.js';
import { UpstreamAuth } from '../src/upstream/auth.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const issuer = 'https://provider.example';
function setup(mode = 'dcr', grant = 'authorization_code', clientAuth?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-test-'));
  dirs.push(dir);
  const store = new AuthStore(dir);
  const file = path.join(dir, 'config.json');
  const oauth = { mode, grant, clientAuth, scopes: [], ...(mode === 'static' ? { clientId: 'configured', clientSecret: 'fixture' } : {}) };
  const entry = { name: 'Demo', slug: 'demo', url: issuer + '/mcp', transport: 'http', auth: 'oauth', oauth,
    oauthId: 'managed-' + crypto.randomUUID(), paused: true, headers: {}, headerNames: [], policies: { read: 'once' } };
  fs.writeFileSync(file, JSON.stringify({ connections: [entry], mcpServers: {} }));
  const connections = new ConsoleConnections(file, store, 'https://hub.example');
  connections.setPaused('demo', false);
  const [auth] = connections.oauthManagers();
  const provider = auth.provider();
  provider.saveTokens({ access_token: 'sample', token_type: 'Bearer', expires_in: 3600 });
  return { connections, store, auth, provider };
}

it('warns within 72 hours only for manual renewal and never exposes credentials', () => {
  const { connections, provider, auth } = setup();
  const status = connections.providerStatus('demo')!;
  expect(status.warning).toContain('72 hours');
  expect(JSON.stringify(status)).not.toContain('sample');
  expect(auth.consoleStatus(status.expiresAt!).state).toBe('Expired');
  expect(auth.consoleStatus(status.expiresAt! - 73 * 3600000).warning).toBeNull();
  provider.saveTokens({ access_token: 'new', refresh_token: 'refresh', token_type: 'Bearer' });
  expect(connections.providerStatus('demo')).toMatchObject({ expiresAt: null, automatic: true, hasRefreshToken: true, warning: null });
});

it('disconnects static credentials despite remote failure, blocks late tokens and preserves settings', async () => {
  const { connections, provider, store, auth } = setup('static');
  await expect(connections.resetProvider('demo', 'reregister')).rejects.toThrow('Dynamic');
  const before = connections.get('demo');
  provider.saveDiscoveryState({ authorizationServerUrl: issuer, authorizationServerMetadata: {
    issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
    response_types_supported: ['code'], revocation_endpoint: issuer + '/revoke'
  } });
  const send = vi.fn(async (_input: unknown, _init?: RequestInit) => new Response(null, { status: 403 }));
  vi.spyOn(network, 'managedFetch').mockReturnValue(send);
  store.saveApproval('client', issuer, 'Example', ['https://hub.example/mcp/demo']);
  const grant = store.getApproval('client');
  store.saveUpstreamLogin('pending', { serverName: auth.identity.serverName, expiresAt: 2e9,
    authorizationServerUrl: issuer, codeVerifier: 'fixture' });
  expect(await connections.resetProvider('demo', 'disconnect')).toMatchObject({ remoteError: true });
  expect(new Headers(send.mock.calls[0][1]?.headers).get('authorization')).toMatch(/^Basic /);
  expect(connections.get('demo')).toEqual({ ...before, paused: true });
  expect(store.getApproval('client')).toEqual(grant);
  expect(store.listUpstreamLogins()).toEqual({});
  expect(() => provider.saveTokens({ access_token: 'late', token_type: 'Bearer' })).toThrow();
  expect(store.listUpstreamCredentials()).toEqual({});
});

it.each(['authorization_code', 'client_credentials'])('registers a fresh client for %s and retains the original on failure', async grant => {
  const { connections, provider, store } = setup('dcr', grant);
  provider.saveClientInformation({ client_id: 'old' });
  const before = connections.get('demo');
  vi.spyOn(UpstreamAuth.prototype, 'discover').mockResolvedValue({
    fetchedAt: 0, authorizationServerUrl: issuer, authorizationServerMetadata: {
      issuer, registration_endpoint: issuer + '/register', token_endpoint: issuer + '/token',
      authorization_endpoint: issuer + '/authorize', response_types_supported: ['code'], code_challenge_methods_supported: ['S256']
    }
  });
  vi.spyOn(network, 'managedFetch').mockReturnValue(async () => new Response(null, { status: 503 }));
  await expect(connections.resetProvider('demo', 'reregister')).rejects.toThrow();
  expect(provider.clientInformation()?.client_id).toBe('old');
  vi.spyOn(network, 'managedFetch').mockReturnValue(async url => Response.json(String(url).endsWith('/register')
    ? { client_id: 'fresh' } : { access_token: 'machine', token_type: 'Bearer' }));
  const result = await connections.resetProvider('demo', 'reregister');
  expect(connections.get('demo')).toEqual(before);
  expect(Object.values(store.listUpstreamCredentials()).map(r => r.clientId)).toEqual(['fresh']);
  if (grant === 'authorization_code') expect(new URL(result.authorizationUrl!).searchParams.get('client_id')).toBe('fresh');
  else expect(connections.providerStatus('demo')).toMatchObject({ automatic: true, state: 'Token stored' });
});

it('exposes redacted status and disconnects CIMD without allowing dynamic registration', async () => {
  const { connections } = setup('cimd');
  const app = express();
  app.use(connectionApi(connections, new Supervisor(new Map()), new ConsoleActivity(dirs[0]), vi.fn()));
  app.use(consoleApiError);
  const http = request(app);
  const result = await http.get('/servers').expect(200);
  expect(result.text).not.toContain('sample');
  expect(result.body[0].providerStatus.warning).toContain('72 hours');
  await http.post('/servers/demo/provider/reregister').expect(400);
  await http.post('/servers/demo/provider/disconnect').expect(200, { remoteError: true });
  expect(connections.providerStatus('demo')?.state).toBe('No token');
});

it('sends the registered public client ID for both code exchange and refresh', async () => {
  const { auth, provider } = setup();
  provider.saveClientInformation({ client_id: 'public-demo' });
  vi.spyOn(auth, 'discover').mockResolvedValue({
    fetchedAt: 0, authorizationServerUrl: issuer, authorizationServerMetadata: {
      issuer, token_endpoint: issuer + '/token', authorization_endpoint: issuer + '/authorize',
      response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['none']
    }
  });
  const grants: string[] = [];
  vi.spyOn(network, 'managedFetch').mockReturnValue(async (_, init) => {
    const body = new URLSearchParams(String(init?.body));
    if (body.get('client_id') !== 'public-demo') return Response.json({ error: 'invalid_request' }, { status: 400 });
    expect(body.has('client_secret')).toBe(false);
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
    grants.push(body.get('grant_type')!);
    return Response.json({ access_token: 'fixture', token_type: 'Bearer', refresh_token: 'renew' });
  });
  await auth.finishLogin({ serverName: auth.identity.serverName, expiresAt: 2e9, authorizationServerUrl: issuer, codeVerifier: 'fixture' }, 'demo');
  await auth.prepare({ force: true });
  expect(grants).toEqual(['authorization_code', 'refresh_token']);
});

it('only reports known OAuth codes and never provider error details', () => {
  const detail = 'sensitive-example';
  expect(exchangeFailure(new OAuthError('invalid_request', detail))).toContain('invalid_request');
  for (const error of [new OAuthError('invalid_grant', detail), new OAuthError(detail, detail), new Error(detail)]) {
    expect(exchangeFailure(error)).not.toContain(detail);
    error.name = detail;
    expect(loginDiagnostic({ stage: 'token_request' }, error)).not.toContain(detail);
  }
});

it('honors configured client_secret_post when Basic is also advertised', async () => {
  const { auth } = setup('static', 'authorization_code', 'client_secret_post');
  vi.spyOn(auth, 'discover').mockResolvedValue({
    fetchedAt: 0, authorizationServerUrl: issuer, authorizationServerMetadata: {
      issuer, token_endpoint: issuer + '/token', authorization_endpoint: issuer + '/authorize',
      response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post']
    }
  });
  vi.spyOn(network, 'managedFetch').mockReturnValue(async (_, init) => {
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('client_id')).toBe('configured');
    expect(body.has('client_secret')).toBe(true);
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
    return Response.json({ access_token: 'fixture', token_type: 'Bearer' });
  });
  await auth.finishLogin({ serverName: auth.identity.serverName, expiresAt: 2e9, authorizationServerUrl: issuer, codeVerifier: 'fixture' }, 'demo');
});

it.each(['none', 'client_secret_post', 'client_secret_basic'])('restores DCR %s for exchange and refresh', async method => {
  const { connections, provider, store } = setup();
  provider.saveClientInformation({ client_id: 'demo', client_secret: 'fixture', token_endpoint_auth_method: method });
  const [auth] = connections.oauthManagers();
  vi.spyOn(auth, 'discover').mockResolvedValue({
    fetchedAt: 0, authorizationServerUrl: issuer, authorizationServerMetadata: {
      issuer, token_endpoint: issuer + '/token', authorization_endpoint: issuer + '/authorize',
      response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none']
    }
  });
  const wire = vi.spyOn(network, 'managedFetch').mockReturnValue(async (_, init) => {
    const params = new URLSearchParams(String(init?.body));
    expect(params.has('client_secret')).toBe(method === 'client_secret_post');
    expect(new Headers(init?.headers).has('authorization')).toBe(method === 'client_secret_basic');
    if (method !== 'client_secret_basic') expect(params.get('client_id')).toBe('demo');
    return Response.json({ access_token: 'fixture', token_type: 'Bearer', refresh_token: 'renew' });
  });
  await auth.finishLogin({ serverName: auth.identity.serverName, expiresAt: 2e9, authorizationServerUrl: issuer, codeVerifier: 'fixture' }, 'demo');
  await auth.prepare({ force: true });
  expect(wire).toHaveBeenCalledTimes(2);
  provider.invalidateCredentials('client');
  expect(store.listUpstreamCredentials()[auth.identity.serverName].tokenEndpointAuthMethod).toBeUndefined();
});

it.each(['dcr', 'static'])('rejects conflicting discovery before SDK authentication for %s', async mode => {
  const { provider } = setup(mode, 'authorization_code', mode === 'static' ? 'client_secret_post' : undefined);
  if (mode === 'dcr') provider.saveClientInformation({ client_id: 'demo', client_secret: 'fixture', token_endpoint_auth_method: 'client_secret_post' });
  const headers = new Headers();
  const params = new URLSearchParams();
  await expect(provider.addClientAuthentication!(headers, params, issuer + '/token', {
    issuer, token_endpoint: issuer + '/token', authorization_endpoint: issuer + '/authorize', response_types_supported: ['code'],
    token_endpoint_auth_methods_supported: ['client_secret_basic']
  })).rejects.toThrow(/conflicts/);
  expect(headers.has('authorization')).toBe(false);
  expect(params.has('client_secret')).toBe(false);
});

it('captures the HTTP status when the token response is not JSON without logging the body', async () => {
  const { auth, provider } = setup();
  provider.saveClientInformation({ client_id: 'demo' });
  vi.spyOn(auth, 'discover').mockResolvedValue({ fetchedAt: 0, authorizationServerUrl: issuer });
  vi.spyOn(network, 'managedFetch').mockReturnValue(async () => new Response('sensitive-example'));
  const trace = { stage: 'discovery' as const };
  const login = { serverName: auth.identity.serverName, expiresAt: 2e9, authorizationServerUrl: issuer, codeVerifier: 'fixture' };
  const error = await auth.finishLogin(login, 'demo', trace).catch((failure: unknown) => failure);
  expect(loginDiagnostic(trace, error)).toBe('stage=token_response http=200 type=SyntaxError oauth=unknown');
});

it('rejects unusable DCR methods before persisting a registration', () => {
  const { provider } = setup();
  for (const method of ['client_secret_basic', 'client_secret_post', 'unknown', 'private_key_jwt']) {
    expect(() => provider.saveClientInformation({ client_id: 'demo', token_endpoint_auth_method: method })).toThrow();
  }
  expect(provider.clientInformation()).toBeUndefined();
  const key = setup('dcr', 'authorization_code', 'private_key_jwt').provider;
  expect(() => key.saveClientInformation({ client_id: 'demo', token_endpoint_auth_method: 'none' })).toThrow();
  expect(key.clientInformation()).toBeUndefined();
});
