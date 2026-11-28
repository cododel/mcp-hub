import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import bcrypt from 'bcryptjs';
import express, { Router } from 'express';
import { renderSVG } from 'uqr';

import { authSecurityHeaders } from './headers.js';
import { escapeHtml, renderPage } from './page.js';
import { operatorCredential } from './password.js';
import { earlyRateLimit } from './rate-limit.js';
import type { AuthStore } from './store.js';
import type { OperatorFactors } from './factors.js';
import { generateTotpSecret, otpauthUri, parseTotpSecret, verifyTotp } from './totp.js';

const SETUP_LIFETIME_MS = 15 * 60_000;

interface OperatorCredentials {
  passwordHash: string;
  totpSecret: string;
}

export function loadOperatorCredentials(file: string): OperatorCredentials | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }

  const value = JSON.parse(text) as Partial<OperatorCredentials> | null;
  if (typeof value?.passwordHash !== 'string' || typeof value.totpSecret !== 'string' ||
      !operatorCredential({ passwordHash: value.passwordHash }).enabled || parseTotpSecret(value.totpSecret).problem) {
    throw new Error('Invalid saved operator credentials');
  }
  return { passwordHash: value.passwordHash, totpSecret: value.totpSecret };
}

export function saveOperatorCredentials(file: string, credentials: OperatorCredentials, replace = false): void {
  const directory = fs.mkdtempSync(path.join(path.dirname(file), '.operator-'));
  const temporary = path.join(directory, 'credentials');
  try {
    fs.writeFileSync(temporary, JSON.stringify(credentials) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    // Initial enrollment must never overwrite an operator created by another request.
    if (replace) fs.renameSync(temporary, file);
    else fs.linkSync(temporary, file);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function matches(value: unknown, expected: string): boolean {
  if (typeof value !== 'string' || value.length !== expected.length) return false;
  const received = Buffer.from(value);
  const secret = Buffer.from(expected);
  return received.length === secret.length && crypto.timingSafeEqual(received, secret);
}

function codeForm(managed: boolean, message = ''): string {
  return renderPage('Set up mcp-hub', `<form method="post" action="/setup">
    <h1>Set up mcp-hub</h1>
    <p>Enter the one-time setup code from the container logs.</p>
    <p role="alert">${escapeHtml(message)}</p>
    <label>Setup code <input name="setupCode" type="password" required autocomplete="off"></label>
    <button type="submit">Continue</button>
  </form>`, managed);
}

function credentialsForm(ticket: string, secret: string, account: string, managed: boolean, message = ''): string {
  return renderPage('Set operator credentials', `<form method="post" action="/setup">
    <h1>Set operator credentials</h1>
    <p>Scan this QR code with your authenticator app, then enter the current code.</p>
    ${renderSVG(otpauthUri(secret, account), { pixelSize: 4 })}
    <p>Manual setup key <code>${escapeHtml(secret)}</code></p>
    <p role="alert">${escapeHtml(message)}</p>
    <input type="hidden" name="ticket" value="${escapeHtml(ticket)}">
    <label>Password <input name="password" type="password" required autocomplete="new-password"></label>
    <label>Confirm password <input name="confirmation" type="password" required autocomplete="new-password"></label>
    <label>Authenticator code <input name="totp" type="text" required inputmode="numeric" autocomplete="one-time-code"></label>
    <button type="submit">Save credentials</button>
  </form>`, managed);
}

export function createOperatorSetupRoutes(file: string, origin: string, factors: OperatorFactors, store: AuthStore, managed = false): Router {
  const router = Router();
  let code: string | undefined = crypto.randomBytes(16).toString('hex');
  let pending: { ticket: string; secret: string } | undefined;
  const expiresAt = Date.now() + SETUP_LIFETIME_MS;
  const account = new URL(origin).host;
  console.log(`mcp-hub: one-time setup code for ${origin}/setup (15 minutes): ${code}`);

  router.use(authSecurityHeaders, (_req, res, next) => {
    // no-referrer makes browsers send Origin: null on native form POSTs.
    res.set('Referrer-Policy', 'same-origin');
    if (factors.enabled) { res.sendStatus(404); return; }
    if (Date.now() >= expiresAt) {
      code = undefined;
      pending = undefined;
      res.status(410).send(renderPage('Setup expired', '<p>Restart the unconfigured gateway for a new setup code.</p>', managed));
      return;
    }
    next();
  });
  router.get('/', (_req, res) => {
    res.send(codeForm(managed));
  });
  async function submit(req: express.Request, res: express.Response): Promise<void> {
    if (req.get('origin') !== origin) { res.sendStatus(403); return; }
    const { setupCode, ticket, password, confirmation, totp } = req.body ?? {};
    if (code && matches(setupCode, code)) {
      code = undefined;
      pending = { ticket: crypto.randomBytes(32).toString('hex'), secret: generateTotpSecret() };
      res.send(credentialsForm(pending.ticket, pending.secret, account, managed));
      return;
    }
    const session = pending;
    if (!session || !matches(ticket, session.ticket)) {
      res.status(403).send(codeForm(managed, 'Setup code or session invalid. Restart the unconfigured gateway if you lost the form.'));
      return;
    }
    if (typeof password !== 'string' || password !== confirmation || password.length < 12 || Buffer.byteLength(password) > 72) {
      res.status(400).send(credentialsForm(session.ticket, session.secret, account, managed, 'Use matching passwords with at least 12 characters and at most 72 UTF-8 bytes.'));
      return;
    }
    const key = parseTotpSecret(session.secret).key;
    const step = key && typeof totp === 'string' ? verifyTotp(key, totp, Date.now()) : undefined;
    if (step === undefined) {
      res.status(400).send(credentialsForm(session.ticket, session.secret, account, managed, 'Enter a current authenticator code.'));
      return;
    }
    const passwordHash = await bcrypt.hash(password, 12);
    if (factors.enabled || pending !== session) { res.sendStatus(404); return; }
    if (Date.now() >= expiresAt) { res.sendStatus(410); return; }
    if (!store.acceptTotpStep(step)) {
      res.status(400).send(credentialsForm(session.ticket, session.secret, account, managed, 'Wait for the next authenticator code.'));
      return;
    }
    const credentials = { passwordHash, totpSecret: session.secret };
    saveOperatorCredentials(file, credentials);
    pending = undefined;
    factors.configure({ ...credentials, twoFactor: 'totp' });
    const next = managed
      ? '<p>Use the next authenticator code to sign in.</p><a href="/admin/">Open MCP Hub</a>'
      : '<p>Connect your MCP client to sign in with your new credentials. Use the next authenticator code.</p>';
    res.send(renderPage('Setup complete', `<main class="card"><h1>Setup complete</h1>${next}</main>`, managed));
  }
  router.post('/', earlyRateLimit(60_000, 20, 20), express.urlencoded({ extended: false, limit: '4kb' }),
    (req, res, next) => { submit(req, res).catch(next); });
  return router;
}
