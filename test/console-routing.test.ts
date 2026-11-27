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

const origin = 'https://gateway.example';
const a = origin + '/mcp/alpha';
const b = origin + '/mcp/bravo';
const clientId = 'example-client';
const redirect = 'https://client.example/callback';
let hub: Awaited<ReturnType<typeof createHub>>;
let dir: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-routing-'));
  saveOperatorCredentials(path.join(dir, 'operator.json'), { passwordHash: bcrypt.hashSync('operator-test-only', 4), totpSecret: generateTotpSecret() });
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
