import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { createHub } from '../src/index.js';
import { saveOperatorCredentials } from '../src/auth/operator-setup.js';
import { mintApiToken } from '../src/auth/api-tokens.js';
import { generateTotpSecret } from '../src/auth/totp.js';
import { totpCode } from './auth-flow.js';
import { AuthStore } from '../src/auth/store.js';

const origin = 'https://gateway.example';
const a = origin + '/mcp/alpha';
const b = origin + '/mcp/bravo';
const clientId = 'example-client';
const redirect = 'https://client.example/callback';
let hub: Awaited<ReturnType<typeof createHub>>;
let dir: string;
const secret = generateTotpSecret();

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-routing-'));
  saveOperatorCredentials(path.join(dir, 'operator.json'), { passwordHash: bcrypt.hashSync('operator-test-only', 4), totpSecret: secret });
  // Literal loopback is refused by the managed transport before opening a socket.
  const url = 'https://127.0.0.1/mcp';
  const slugs = ['alpha', 'bravo'];
  const configPath = path.join(dir, 'mcp.json');
  fs.writeFileSync(configPath, JSON.stringify({
    connections: slugs.map(slug => ({ slug, name: slug, auth: 'none', url, headers: {}, headerNames: [], policies: {}, transport: 'http', paused: false })),
    mcpServers: Object.fromEntries(slugs.map(slug => [slug, { type: 'http', url, hub: false, headers: {}, managedEndpoint: true, allowTools: [] }]))
  }));
  hub = await createHub({ externalUrl: origin, configPath, dataPath: dir, webOperatorSetup: true, managedConsole: true, idleTimeoutMinutes: 0 });
  hub.store.saveApproval(clientId, redirect, 'Client', [a, b]);
});

afterAll(async () => {
  hub?.watcher.stop();
  await hub?.stopMaintenance();
  await hub?.supervisor.stop();
  if (dir) fs.rmSync(dir, { recursive:true, force:true });
});

it('advertises each published resource and closes the aggregate and previous routes', async () => {
  for (const route of ['/hub', '/hub/mcp', '/health', '/alpha', '/alpha/mcp', '/.well-known/oauth-protected-resource/hub', '/.well-known/oauth-protected-resource/mcp/missing']) {
    await request(hub.app).get(route).expect(404);
  }
  const metadata = await request(hub.app).get('/.well-known/oauth-protected-resource/mcp/alpha').expect(200);
  expect(metadata.body.resource).toBe(a);
  expect((await request(hub.app).get('/mcp/alpha').expect(401)).headers['www-authenticate']).toContain('/.well-known/oauth-protected-resource/mcp/alpha');
  await request(hub.app).get('/unlock/r/abc').expect(303).expect('Location','/admin/#request/abc');
});

it('accepts only the currently granted opaque token for the exact resource and keeps old tokens dead after regrant', async () => {
  const token = 'opaque-alpha';
  hub.store.oidcUpsert('AccessToken', token, { clientId, aud: a, grantId: 'a', exp: Math.floor(Date.now() / 1000) + 600 }, 600);
  expect((await hub.verifier.verifyAccessToken(token)).resource?.href).toBe(a);
  await request(hub.app).get('/mcp/bravo').set('Authorization', 'Bearer ' + token).expect(401);
  const minted = await mintApiToken(hub.store, origin, new URL(a), 1, 'local-test');
  await request(hub.app).get('/mcp/alpha').set('Authorization', 'Bearer ' + minted.token).expect(401);
  hub.store.oidcUpsert('AccessToken', 'opaque-unbound', { clientId, aud: origin + '/' }, 600);
  await expect(hub.verifier.verifyAccessToken('opaque-unbound')).rejects.toThrow();
  hub.store.revokeResourceAccess(clientId, a, 'alpha');
  hub.store.saveApproval(clientId, redirect, 'Client', [a]);
  await expect(hub.verifier.verifyAccessToken(token)).rejects.toThrow();
});

it('isolates a timed approval by exact tool, client and authorization grant', () => {
  const now = Date.now();
  const grant = { server:'alpha', clientId, grantId:'one', kind:'window' as const, tool:'write', grantedAt:now, expiresAt:now+60_000, by:'page' as const };
  hub.store.addUnlockGrant(grant);
  expect(hub.unlockGate.windowFor('alpha', { clientId, grantId:'one' }, now, 'write')).toBeDefined();
  expect(hub.unlockGate.windowFor('alpha', { clientId, grantId:'two' }, now, 'write')).toBeUndefined();
  expect(hub.unlockGate.windowFor('alpha', { clientId, grantId:'one' }, now, 'other')).toBeUndefined();
  expect(hub.unlockGate.windowFor('alpha', { clientId, grantId:'one' }, now)).toBeUndefined();
  expect(hub.unlockGate.windowFor('bravo', { clientId, grantId:'one' }, now, 'write')).toBeUndefined();
  expect(hub.unlockGate.windowFor('alpha', { clientId:'other', grantId:'one' }, now, 'write')).toBeUndefined();
});

it('pauses access by client and server, resumes it, and retires credentials on deletion', async () => {
  const http = request(hub.app);
  const signed = await http.post('/admin/api/login').set('Origin', origin)
    .send({ password: 'operator-test-only', code: totpCode(secret) }).expect(200);
  const cookie = signed.get('set-cookie')![0].split(';')[0];
  const change = (route: string, body: object) => http.post('/admin/api/' + route)
    .set('Cookie', cookie).set('X-CSRF-Token', signed.body.csrf).set('Origin', origin).send(body);
  const manual = await change('clients', { name: 'Manual', redirectUris: [redirect] }).expect(201);
  const manualId = manual.body.id as string;
  expect(hub.store.getClient(manualId)).toBeDefined();
  await change('clients/delete', { id: manualId }).expect(200);
  expect(hub.store.getClient(manualId)).toBeUndefined();

  const clientManaged = 'https://client.example/client.json';
  hub.store.saveApproval(clientManaged, redirect, 'Client managed', [a, b]);
  for (const [token, aud] of [['alpha-token', a], ['bravo-token', b]]) {
    hub.store.oidcUpsert('AccessToken', token, { clientId: clientManaged, aud }, 600);
  }
  await change('clients/pause', { id: clientManaged, resource: a, paused: true }).expect(200);
  await http.get('/mcp/alpha').set('Authorization', 'Bearer alpha-token').expect(401);
  await expect(hub.verifier.verifyAccessToken('bravo-token')).resolves.toBeDefined();
  await change('clients/pause', { id: clientManaged, paused: true }).expect(200);
  await http.get('/mcp/bravo').set('Authorization', 'Bearer bravo-token').expect(401);
  expect(new AuthStore(dir).pausedAccess(clientManaged)).toEqual([a, '*']);
  await change('clients/pause', { id: clientManaged, paused: false }).expect(200);
  await expect(hub.verifier.verifyAccessToken('alpha-token')).rejects.toThrow();
  await change('clients/pause', { id: clientManaged, resource: a, paused: false }).expect(200);
  await expect(hub.verifier.verifyAccessToken('alpha-token')).resolves.toBeDefined();

  await change('servers/alpha/pause', { paused: true }).expect(200);
  await http.get('/.well-known/oauth-protected-resource/mcp/alpha').expect(404);
  await change('servers/alpha/delete', {}).expect(200);
  expect(hub.store.getApproval(clientManaged)?.resources).toEqual([b]);
  expect(hub.store.oidcFind('AccessToken', 'alpha-token')).toBeUndefined();
  const disk = JSON.parse(fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8'));
  expect(disk.connections.map((entry: { slug: string }) => entry.slug)).toEqual(['bravo']);
  expect(disk.mcpServers).not.toHaveProperty('alpha');

  await change('clients/delete', { id: clientManaged }).expect(200);
  expect(hub.store.getApproval(clientManaged)).toBeUndefined();
  await expect(hub.verifier.verifyAccessToken('bravo-token')).rejects.toThrow();
});
