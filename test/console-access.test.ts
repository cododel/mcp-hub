import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import bcrypt from 'bcryptjs';
import express from 'express';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { OperatorFactors } from '../src/auth/factors.js';
import { loadOperatorCredentials, saveOperatorCredentials } from '../src/auth/operator-setup.js';
import { AuthStore } from '../src/auth/store.js';
import { generateTotpSecret } from '../src/auth/totp.js';
import { ConsoleActivity } from '../src/console/activity.js';
import { ConsoleConnections } from '../src/console/connections.js';
import { connectionApi } from '../src/console/routes.js';
import { Supervisor } from '../src/supervisor.js';
import { createConsoleAccess } from '../src/console/access.js';
import { UnlockRuntime } from '../src/unlock/runtime.js';
import { totpCode } from './auth-flow.js';

const origin = 'https://console.example';
const password = 'example-test-password';
const directories: string[] = [];
const fixture = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-access-'));
  directories.push(dir);
  const file = path.join(dir, 'operator.json');
  const saved = { passwordHash: bcrypt.hashSync(password, 4), totpSecret: generateTotpSecret() };
  saveOperatorCredentials(file, saved);
  const store = new AuthStore(dir);
  const runtime = new UnlockRuntime();
  const factors = new OperatorFactors({ ...saved, twoFactor: 'totp' }, store);
  const routes = createConsoleAccess({
    origin,
    operatorFile: file,
    runtime,
    factors,
    store,
    policyFor: () => ({ tools: ['write'], maxMinutes: 15, windowTools: [] })
  });
  const app = express();
  app.use('/api', routes);
  app.get('/api/private', (_req, res) => res.json({ private: true }));
  const client = request(app);
  const login = async () => {
    const signed = await client
      .post('/api/login')
      .set('Origin', origin)
      .send({ password, code: totpCode(saved.totpSecret) })
      .expect(200);
    const cookie = signed.get('set-cookie')![0].split(';')[0];
    return {
      cookie,
      csrf: signed.body.csrf as string,
      post: (url: string) =>
        client
          .post('/api' + url)
          .set('cookie', cookie)
          .set('X-CSRF-Token', signed.body.csrf)
          .set('Origin', origin)
    };
  };
  return { app, client, cookieChecker: routes.isAuthenticated, login, dir, file, store, runtime, saved };
};
afterEach(() => {
  vi.useRealTimers();
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('guards subsequent admin routes, rejects foreign origin and CSRF and immediately signs out', async () => {
  const { client, login, cookieChecker } = fixture();
  await client.get('/api/private').expect(401);
  await client.post('/api/login').set('Origin', 'https://elsewhere.example').send({}).expect(403);
  const malformed = await client.post('/api/login').set('Origin', origin).type('json').send('plaintext-test-marker').expect(400);
  expect(malformed.text).not.toContain('plaintext-test-marker');
  const { cookie, csrf, post } = await login();
  expect(cookieChecker(cookie)).toBe(true);
  expect((await client.get('/api/session').set('cookie', cookie)).body.csrf).toBe(csrf);
  await client.get('/api/private').set('cookie', cookie).expect(200);
  await client.post('/api/logout').set('Origin', origin).set('cookie', cookie).send({}).expect(403);
  await post('/logout').send({}).expect(200);
  expect(cookieChecker(cookie)).toBe(false);
  await client.get('/api/private').set('cookie', cookie).expect(401);
});

it('revokes one resource, including pending requests and provider artifacts, without removing another resource', async () => {
  const { login, store, runtime } = fixture();
  const { post } = await login();
  const uri = 'https://client.example/callback';
  const {
    body: { id }
  } = await post('/clients')
    .send({ name: 'Client', redirectUris: [uri] })
    .expect(201);
  const a = origin + '/mcp/a',
    b = origin + '/mcp/b';
  store.saveApproval(id, uri, 'Client', [a, b]);
  for (const resource of [a, b]) {
    store.oidcUpsert('AccessToken', resource, { clientId: id, aud: resource }, 600);
    store.oidcUpsert('RefreshToken', resource, { clientId: id, resource: [resource] }, 600);
    store.oidcUpsert('AuthorizationCode', resource, { clientId: id, resource }, 600);
  }
  store.oidcUpsert('Grant', 'grant', { clientId: id, resources: { [a]: 'mcp', [b]: 'mcp' } });
  const ask = runtime.open({ server: 'a', clientId: id, grantId: 'grant', door: '/mcp/a', tool: 'write', argsHash: 'hash' });
  if (!('request' in ask)) throw Error('missing request');
  await post('/clients/revoke').send({ id, resource: a }).expect(200);
  expect(runtime.get(ask.request.id)?.status).toBe('denied');
  expect(store.getApproval(id)?.resources).toEqual([b]);
  expect(store.oidcFind('Grant', 'grant')?.resources).toEqual({ [b]: 'mcp' });
  for (const kind of ['AccessToken', 'RefreshToken', 'AuthorizationCode']) {
    expect(store.oidcFind(kind, a)).toBeUndefined();
    expect(store.oidcFind(kind, b)).toBeDefined();
  }
});

it('authorizes only an allowed approval duration and issues a single exact grant', async () => {
  const { login, store, runtime } = fixture();
  const { post } = await login();
  store.saveApproval('client', 'https://client.example/cb', 'Client', [origin + '/mcp/s']);
  const ask = runtime.open({
    server: 's',
    clientId: 'client',
    grantId: 'grant',
    door: '/mcp/s',
    tool: 'write',
    args: '{"n":1}',
    argsHash: 'hash'
  });
  if (!('request' in ask)) throw Error('missing request');
  const url = '/approvals/' + ask.request.id;
  await post(url).send({ action: 'approve', duration: 15 }).expect(409);
  await post(url).send({ action: 'approve', duration: 'once' }).expect(200);
  await post(url).send({ action: 'approve', duration: 'once' }).expect(409);
  expect(store.unlockGrants()).toMatchObject([
    { tool: 'write', clientId: 'client', grantId: 'grant', kind: 'once', argsHash: 'hash' }
  ]);
});

it('rotates both operator factors on disk, invalidates console sessions and only accepts confirmed enrollment', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { login, file, saved, client } = fixture();
  let signed = await login();
  vi.setSystemTime(Date.now() + 60000);
  const begin = await signed
    .post('/account/totp/start')
    .send({ password, code: totpCode(saved.totpSecret) })
    .expect(200);
  await signed.post('/account/totp/finish').send({ code: 'not a code' }).expect(400);
  expect(loadOperatorCredentials(file)?.totpSecret).toBe(saved.totpSecret);
  await signed
    .post('/account/totp/finish')
    .send({ code: totpCode(begin.body.secret) })
    .expect(200);
  expect(loadOperatorCredentials(file)?.totpSecret).toBe(begin.body.secret);
  await client.get('/api/private').set('cookie', signed.cookie).expect(401);
  vi.setSystemTime(Date.now() + 60000);
  saved.totpSecret = begin.body.secret;
  signed = await login();
  vi.setSystemTime(Date.now() + 60000);
  await signed
    .post('/account/password')
    .send({ password, code: totpCode(saved.totpSecret), newPassword: 'new-password-for-tests' })
    .expect(200);
  expect(bcrypt.compareSync('new-password-for-tests', loadOperatorCredentials(file)!.passwordHash)).toBe(true);
  await client.get('/api/private').set('cookie', signed.cookie).expect(401);
});

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

it('shares each action budget across operator sessions and keeps enrollment and provider limits independent', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { login, app, dir, store, client, saved, file } = fixture();
  const config = path.join(dir, 'mcp.json');
  fs.writeFileSync(config, JSON.stringify({ connections: [], mcpServers: {} }));
  const connections = new ConsoleConnections(config, store, origin);
  const startLogin = vi.spyOn(connections, 'startLogin').mockResolvedValue({
    authorizationUrl: 'https://provider.example/authorize', expiresAt: Date.now() + 600_000
  });
  app.use('/api', connectionApi(connections, new Supervisor(new Map()), new ConsoleActivity(dir), vi.fn()));
  const first = await login();
  advance(30_000);
  const second = await login();
  const finish = '/account/totp/finish';
  const provider = '/servers/alpha/provider';
  for (const route of [finish, provider]) {
    await client.post('/api' + route).set('Origin', origin).send({}).expect(401);
    await client.post('/api' + route).set('Origin', origin).set('cookie', first.cookie).send({}).expect(403);
  }

  const enroll = (session: typeof first) =>
    session.post('/account/totp/start').send({ password, code: totpCode(saved.totpSecret) }).expect(200);
  advance(30_000);
  await enroll(first);
  for (let i = 0; i < 5; i++) await first.post(finish).send({ code: 'invalid' }).expect(400);
  advance(30_000);
  const enrolled = await enroll(second);
  await second.post(finish).send({ code: totpCode(enrolled.body.secret) }).expect(429).expect('Retry-After', '270');
  expect(loadOperatorCredentials(file)?.totpSecret).toBe(saved.totpSecret);

  for (let i = 0; i < 10; i++) await first.post(provider).send({}).expect(200);
  await second.post('/servers/bravo/provider').send({}).expect(429).expect('Retry-After', '60');
  expect(startLogin).toHaveBeenCalledTimes(10);
  advance(60_000);
  await second.post('/servers/bravo/provider').send({}).expect(200);
  expect(startLogin).toHaveBeenCalledTimes(11);
  expect(startLogin).toHaveBeenLastCalledWith('bravo');
  advance(210_000);
  await second.post(finish).send({ code: totpCode(enrolled.body.secret) }).expect(200);
  expect(loadOperatorCredentials(file)?.totpSecret).toBe(enrolled.body.secret);
});
