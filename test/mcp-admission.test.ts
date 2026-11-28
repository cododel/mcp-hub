import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { expect, it, vi } from 'vitest';

import { saveOperatorCredentials } from '../src/auth/operator-setup.js';
import { generateTotpSecret } from '../src/auth/totp.js';
import { createHub } from '../src/index.js';
import { ManagedServer } from '../src/supervisor.js';

it.each([true, false])('charges the client before parsing on all MCP routes (managed=%s)', async managed => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-admission-'));
  const configPath = path.join(dir, 'mcp.json');
  const origin = 'https://gateway.example';
  const url = 'https://127.0.0.1/mcp';
  fs.writeFileSync(configPath, JSON.stringify({
    connections: [{ slug: 'alpha', name: 'Alpha', auth: 'none', url, headers: {}, headerNames: [], policies: {}, transport: 'http', paused: false }],
    mcpServers: { alpha: { type: 'http', url, hub: false, headers: {}, managedEndpoint: true, allowTools: [] } }
  }));
  if (managed) saveOperatorCredentials(path.join(dir, 'operator.json'), {
    passwordHash: '$2b$12$' + '.'.repeat(53), totpSecret: generateTotpSecret()
  });
  // Admission is exercised before upstream dispatch; keep the supervisor offline.
  const start = vi.spyOn(ManagedServer.prototype, 'start').mockResolvedValue(undefined);
  const hub = await createHub({
    configPath, dataPath: dir, externalUrl: origin, managedConsole: managed, webOperatorSetup: managed,
    mcpRequestsPerMinute: 2, mcpMaxConcurrentRequests: 1, mcpBodyLimit: '32b'
  }).finally(() => start.mockRestore());
  try {
    const routes = managed ? ['/mcp/alpha'] : ['/alpha', '/alpha/mcp'];
    const resource = origin + routes.at(-1);
    const http = request(hub.app);
    const oversized = { text: 'x'.repeat(40) };
    for (const route of routes) {
      for (const prefix of ['first', 'second']) {
        const clientId = prefix + route;
        hub.store.saveApproval(clientId, 'https://client.example/cb', clientId, [resource]);
        hub.store.oidcUpsert('AccessToken', clientId, { clientId, aud: resource, exp: Math.floor(Date.now() / 1000) + 600 }, 600);
      }
      const post = (prefix: string) => http.post(route).set('Authorization', 'Bearer ' + prefix + route).send(oversized);
      await post('first').expect(413);
      await post('first').expect(413); // parser slot released, minute allowance spent exactly once
      const limited = await post('first').expect(429);
      expect(limited.body.error.message).toBe('MCP request rate limit exceeded');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      await post('second').expect(413);
    }
  } finally {
    hub.watcher.stop();
    await hub.stopMaintenance();
    await hub.supervisor.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
