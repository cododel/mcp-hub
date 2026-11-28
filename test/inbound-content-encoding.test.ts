import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { brotliCompressSync, gzipSync, zstdCompressSync } from 'node:zlib';

import { expect, it, vi } from 'vitest';
import { createHub } from '../src/index.js';

it('rejects Zstandard before setup, console, OAuth and MCP routing while preserving supported setup encodings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-inbound-encoding-'));
  const configPath = path.join(dir, 'mcp.json');
  fs.writeFileSync(configPath, '{"mcpServers":{},"connections":[]}');
  const origin = 'https://gateway.example';
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const hub = await createHub({ configPath, dataPath: dir, externalUrl: origin, webOperatorSetup: true, managedConsole: true });
    const server = hub.app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const form = Buffer.from('setupCode=invalid');
      const post = (route: string, encoding: string, body: Buffer) => fetch(base + route, {
        method: 'POST',
        headers: { origin, 'content-encoding': encoding, 'content-type': 'application/x-www-form-urlencoded' },
        body: new Uint8Array(body),
      });
      const compressed = zstdCompressSync(form);
      for (const [route, encoding] of [
        ['/setup', 'zstd'], ['/admin/api/login', 'ZsTd'], ['/token', 'gzip, zstd'], ['/mcp/example', 'zstd, br'],
      ] as const) {
        const response = await post(route, encoding, compressed);
        expect(response.status, route).toBe(415);
        await response.arrayBuffer();
      }
      const code = log.mock.calls.flat().join(' ').match(/one-time setup code.*?: ([a-f0-9]{32})/)?.[1];
      expect(code).toBeDefined();
      const ordinary = await post('/setup', 'identity', form);
      expect(ordinary.status).toBe(403);
      await ordinary.arrayBuffer();
      const accepted = await post('/setup', 'gzip', gzipSync(Buffer.from('setupCode=' + code)));
      expect(accepted.status).toBe(200);
      const ticket = (await accepted.text()).match(/name="ticket" value="([^"]+)"/)?.[1];
      expect(ticket).toBeDefined();
      const incomplete = await post('/setup', 'br', brotliCompressSync(Buffer.from('ticket=' + ticket)));
      expect(incomplete.status).toBe(400);
      expect(await incomplete.text()).toContain('Use matching passwords');
    } finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      hub.watcher.stop();
      await hub.stopMaintenance();
      await hub.supervisor.stop();
    }
  } finally {
    log.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
