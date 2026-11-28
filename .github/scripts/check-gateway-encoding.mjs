import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { zstdCompressSync } from 'node:zlib';
import { createHub } from '../../dist/index.js';
import { buildRemoteTransport } from '../../dist/supervisor.js';
import { guardedRequest } from '../../dist/auth/pinned-fetch.js';

// Run in the exact native gateway image eligible for publication. All network
// traffic stays inside its loopback namespace, including the synthetic upstream.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-encoding-'));
const configPath = path.join(dir, 'mcp.json');
fs.writeFileSync(configPath, JSON.stringify({ mcpServers: {} }));
const hub = await createHub({ configPath, externalUrl: 'http://localhost', dataPath: dir, password: 'test-password' });
const request = { jsonrpc: '2.0', id: 1, method: 'ping' };
const reply = { jsonrpc: '2.0', id: 1, result: {} };
const json = Buffer.from(JSON.stringify(reply));
const frame = zstdCompressSync(json);
let encoding;
const upstream = http.createServer((req, res) => {
  req.resume();
  const compressed = req.url === '/compressed';
  encoding = req.headers['accept-encoding'];
  res.writeHead(200, { 'content-type': 'application/json', ...(compressed && { 'content-encoding': 'zstd' }) });
  res.end(compressed ? frame : json);
});
const gateway = http.createServer(hub.app);
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
try {
  const gatewayUrl = await listen(gateway);
  const upstreamUrl = await listen(upstream);
  const discovery = await fetch(gatewayUrl + '/.well-known/oauth-authorization-server');
  assert.equal(discovery.status, 200);
  assert.equal((await discovery.json()).issuer, 'http://localhost/');
  for (const route of ['/token', '/admin/api/login', '/mcp/probe']) {
    const response = await fetch(gatewayUrl + route, {
      method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'zstd' },
      body: zstdCompressSync(Buffer.from(JSON.stringify(request)))
    });
    assert.equal(response.status, 415, route);
  }

  for (const compressed of [false, true]) {
    const url = new URL(compressed ? '/compressed' : '/plain', upstreamUrl);
    const transport = buildRemoteTransport({ url: url.href, headers: {}, transport: 'http' });
    let received;
    // MCP transports expose callbacks rather than EventTarget listeners.
    // oxlint-disable-next-line unicorn/prefer-add-event-listener
    transport.onmessage = message => { received = message; };
    try {
      await transport.start();
      if (compressed) {
        await assert.rejects(transport.send(request), /Zstandard HTTP content encoding is disabled/);
        assert.equal(received, undefined);
      } else {
        await transport.send(request);
        assert.deepEqual(received, reply);
      }
      assert.equal(encoding, 'identity');
    } finally {
      await transport.close();
    }

    const pinned = guardedRequest(url, { pinnedAddress: '127.0.0.1', headers: {}, maxBytes: 1024, timeoutMs: 5000 });
    if (compressed) await assert.rejects(pinned, /Zstandard HTTP content encoding is disabled/);
    else assert.deepEqual(await (await pinned).json(), reply);
  }
  console.log(`HTTP Zstandard policy passed on ${process.arch}, Bun ${Bun.version}`);
} finally {
  gateway.closeAllConnections();
  gateway.close();
  upstream.closeAllConnections();
  upstream.close();
  hub.watcher.stop();
  await hub.stopMaintenance();
  await hub.supervisor.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}
