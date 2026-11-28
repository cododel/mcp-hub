import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:https';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';

import { createHub } from '../src/index.js';
import bcrypt from 'bcryptjs';
import { AuthStore } from '../src/auth/store.js';
import { saveOperatorCredentials } from '../src/auth/operator-setup.js';
import { generateTotpSecret } from '../src/auth/totp.js';
import { authorizeInBrowser, totpCode } from './auth-flow.js';

const origin = 'https://hub.example';
const password = 'test-operator-password';
const directories: string[] = [];
const hubs: Awaited<ReturnType<typeof createHub>>[] = [];

function fixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-operator-'));
  directories.push(dir);
  fs.writeFileSync(path.join(dir, 'mcp.json'), '{"mcpServers":{}}');
  return dir;
}

async function start(dir: string) {
  const hub = await createHub({
    externalUrl: origin,
    configPath: path.join(dir, 'mcp.json'),
    dataPath: path.join(dir, 'data'),
    webOperatorSetup: true
  });
  hubs.push(hub);
  return hub;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const hub of hubs.splice(0)) {
    hub.stopMaintenance();
    hub.watcher.stop();
    await hub.supervisor.stop();
  }
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('configures the operator once, then opens OAuth and preserves credentials across restart', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const now = new Date('2026-11-27T12:00:00Z');
  vi.setSystemTime(now);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const dir = fixture();
  const hub = await start(dir);
  const client = request(hub.app);
  const submit = (fields: Record<string, string>) => client.post('/setup').set('Origin', origin).type('form').send(fields);
  const code = log.mock.calls.map(args => String(args[0])).join('\n').match(/one-time setup code.*: ([a-f0-9]{32})/)?.[1];
  expect(code).toBeDefined();

  await client.get('/livez').expect(200);
  await client.get('/.well-known/oauth-authorization-server').expect(503);
  await client.get('/hub').expect(503);
  const firstPage = await client.get('/setup').expect(200).expect('Cache-Control', 'no-store').expect('Referrer-Policy', 'same-origin');
  expect(firstPage.text).not.toContain(code!);
  await submit({ setupCode: 'invalid' }).expect(403);
  await client.post('/setup').set('Origin', 'null').type('form').send({ setupCode: code! }).expect(403);
  const form = await submit({ setupCode: code! }).expect(200).expect('Referrer-Policy', 'same-origin');
  expect(form.text).toContain('<svg');
  const ticket = form.text.match(/name="ticket" value="([^"]+)"/)?.[1];
  const secret = form.text.match(/Manual setup key <code>([^<]+)<\/code>/)?.[1];
  expect(ticket).toBeDefined();
  expect(secret).toBeDefined();
  const fields = { ticket: ticket!, password, confirmation: password };
  await submit({ ...fields, totp: 'invalid' }).expect(400);
  const file = path.join(dir, 'data/operator.json');
  expect(fs.existsSync(file)).toBe(false);
  const result = await Promise.all([
    submit({ ...fields, totp: totpCode(secret!) }),
    submit({ ...fields, totp: totpCode(secret!) })
  ]);
  expect(result.map(res => res.status).toSorted()).toEqual([200, 404]);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(file, 'utf8')).not.toContain(password);
  await client.get('/setup').expect(404);
  await client.get('/.well-known/oauth-authorization-server').expect(200);

  hub.stopMaintenance();
  hub.watcher.stop();
  await hub.supervisor.stop();
  hubs.pop();
  log.mockClear();
  const restarted = await start(dir);
  await request(restarted.app).get('/setup').expect(404);
  expect(log.mock.calls.flat().join(' ')).not.toMatch(/one-time setup code/);
  const redirectUri = 'http://localhost:33418/callback';
  // Test-only localhost certificate so the browser agent keeps secure OAuth cookies.
  const pem = fs.readFileSync('test/fixtures/loopback-test-tls.pem');
  const server = createServer({ key: pem, cert: pem }, restarted.app);
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const agent = request.agent(`https://127.0.0.1:${port}`).ca(pem);
    const registration = await agent.post('/register')
      .send({ client_name: 'setup test', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none', response_types: ['code'] })
      .expect(201);
    vi.setSystemTime(now.getTime() + 30_000);
    const authorized = await authorizeInBrowser(restarted.app, registration.body.client_id, {
      agent, password, totpSecret: secret!, redirectUri, resource: origin + '/hub'
    });
    expect(authorized.code).toBeTruthy();
  } finally {
    server.close();
  }
});

it('expires the setup window and keeps invalid persisted credentials closed', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const dir = fixture();
  const hub = await start(dir);
  vi.setSystemTime(Date.now() + 15 * 60_000);
  await request(hub.app).get('/setup').expect(410);
  await request(hub.app).get('/hub').expect(503);
  hub.stopMaintenance();
  hub.watcher.stop();
  await hub.supervisor.stop();
  hubs.pop();
  fs.writeFileSync(path.join(dir, 'data/operator.json'), '{invalid');
  log.mockClear();
  const broken = await start(dir);
  await request(broken.app).get('/setup').expect(404);
  await request(broken.app).get('/hub').expect(503);
  expect(log.mock.calls.flat().join(' ')).not.toMatch(/one-time setup code/);
});

it('recovers the owner through the host CLI, preserving client grants and reopening enrollment after restart', async () => {
  const dir = fixture();
  const data = path.join(dir, 'data');
  const store = new AuthStore(data);
  const file = path.join(data, 'operator.json');
  const saved = { passwordHash: bcrypt.hashSync(password, 4), totpSecret: generateTotpSecret() };
  saveOperatorCredentials(file, saved);
  store.saveApproval('known-client', 'https://client.example/cb', 'Client', [origin + '/mcp/one']);
  const previousScope = store.operatorSessionScope('totp');
  const recover = (...args: string[]) => spawnSync(process.execPath,
    ['src/admin.ts', 'operator', 'recover', ...args], { env: { ...process.env, DATA_PATH: data } });
  expect(recover().status).toBe(2);
  expect(fs.existsSync(file)).toBe(true);
  expect(recover('--confirm').status).toBe(0);
  expect(fs.existsSync(file)).toBe(false);
  expect(store.operatorSessionScope('totp')).not.toBe(previousScope);
  expect(store.getApproval('known-client')?.resources).toEqual([origin + '/mcp/one']);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const restarted = await start(dir);
  await request(restarted.app).get('/setup').expect(200);
  expect(log.mock.calls.some(([line]) => String(line).includes('one-time setup code'))).toBe(true);
});
