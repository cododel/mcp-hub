import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/server';
import { afterEach, expect, it, vi } from 'vitest';
import { createRoute, handleMcpRequest } from '../src/proxy.js';
import { AuthStore } from '../src/auth/store.js';
import { loadConfig } from '../src/config.js';
import { ConsoleConnections } from '../src/console/connections.js';
import * as pinned from '../src/auth/pinned-fetch.js';
import * as network from '../src/console/network.js';

const resolver: { lookup: (name: string, options: { all: true }) => Promise<LookupAddress[]> } = dns;
afterEach(() => vi.restoreAllMocks());

it('uses real MCP discovery and only publishes a tested catalog, with per-server secrets and fail-closed updates', async () => {
  const upstream = express();
  upstream.use(express.json());
  const observed = new Set<string>();
  const route = createRoute(() => {
    const server = new McpServer({ name: 'private-fixture', version: '1' });
    for (const name of ['read', 'write', 'new_tool']) {
      server.registerTool(name, {}, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    }
    return server.server;
  }, { label: 'private-fixture' });
  upstream.get('/encoded', (_req, res) => res.set('Content-Encoding', 'ZsTd').flushHeaders());
  upstream.all('/mcp', (req, res) => {
    observed.add(String(req.headers.authorization || req.headers['x-api-key'] || 'none'));
    void handleMcpRequest(route, req, res);
  });
  const listener = upstream.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => listener.once('listening', resolve).once('error', reject));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'console-connections-'));
  try {
    // The only substituted boundary is the Docker/network namespace: the
    // protocol negotiation, authentication headers and catalog use a live MCP.
    vi.spyOn(resolver, 'lookup').mockResolvedValue([{ address: '172.24.1.6', family: 4 }]);
    vi.spyOn(os, 'networkInterfaces').mockReturnValue({
      mcpprivate: [{
        address: '172.24.1.2',
        family: 'IPv4',
        internal: false,
        cidr: '172.24.1.2/24',
        netmask: '255.255.255.0',
        mac: '00:00:00:00:00:00',
      }],
    });
    const pin = pinned.pinnedLookup;
    const pinnedSockets = vi.spyOn(pinned, 'pinnedLookup').mockImplementation((address) => {
      expect(address).toBe('172.24.1.6');
      return pin('127.0.0.1');
    });
    const file = path.join(temp, 'mcp.json');
    ConsoleConnections.initialize(file);
    const authStore = new AuthStore(temp);
    const changes: string[] = [];
    const console = new ConsoleConnections(file, authStore, 'https://hub.example', (s) => changes.push(s));
    const input = {
      slug: 'first',
      name: 'First',
      url: 'http://service:' + (listener.address() as AddressInfo).port + '/mcp',
      auth: 'bearer',
      bearer: 'sample-${KEY}',
    };
    const endpoint = new URL(input.url);
    for (const controlPlane of [false, true]) {
      await expect(network.managedFetch(endpoint, controlPlane)(new URL('/encoded', endpoint)))
        .rejects.toThrow('Zstandard HTTP content encoding is disabled');
    }
    const tested = await console.test(input);
    expect(tested.tools.toSorted()).toEqual(['new_tool', 'read', 'write']);
    expect(console.list()).toEqual([]);
    expect(() => console.publish(tested.ticket, { absent: 'allow' })).toThrow();
    console.publish(tested.ticket, { read: 'allow', write: 'once' });
    expect(JSON.stringify(console.list())).not.toContain(input.bearer);
    const second = await console.test({ ...input, slug: 'second', auth: 'basic', username: 'operator', password: 'sample-basic' });
    console.publish(second.ticket, { write: 'timed' });
    const headers = await console.test({ ...input, slug: 'third', auth: 'headers', headers: { 'X-API-Key': 'sample-header' } });
    console.publish(headers.ticket, {});
    const none = await console.test({ ...input, slug: 'fourth', auth: 'none' });
    console.publish(none.ticket, {});
    expect(pinnedSockets).toHaveBeenCalled();
    expect(observed).toEqual(
      new Set(['Bearer sample-${KEY}', 'Basic ' + Buffer.from('operator:sample-basic').toString('base64'), 'sample-header', 'none']),
    );
    const live = loadConfig(file, {}, { expand: false });
    expect(console.isCurrent('first', live.get('first'))).toBe(true);
    expect(live.get('first')).toMatchObject({ hub: false, allowTools: ['read', 'write'], unlock: { tools: ['write'], windowTools: [] } });
    expect(live.get('second')).toMatchObject({ unlock: { tools: ['write'], windowTools: ['write'] } });
    expect(new ConsoleConnections(file, authStore, 'https://hub.example').list()).toEqual(console.list());
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const edit = await console.test({ ...input, bearer: '' }, input.slug);
    const concurrent = await console.test({ ...input, bearer: '' }, input.slug);
    console.publish(edit.ticket, { write: 'timed' });
    expect(() => console.publish(concurrent.ticket, {})).toThrow(/changed/);
    expect(console.isCurrent(input.slug, live.get(input.slug))).toBe(false);
    const updated = loadConfig(file, {}, { expand: false }).get(input.slug);
    expect(console.isCurrent(input.slug, updated)).toBe(true);
    console.setPaused(input.slug, true);
    expect(console.isCurrent(input.slug, updated)).toBe(false);
    expect(loadConfig(file).has(input.slug)).toBe(false);
    await expect(console.test({ ...input, url: 'http://another/mcp', bearer: '' }, input.slug)).rejects.toThrow(/credential/);
    expect(changes).toEqual(['first', 'second', 'third', 'fourth', 'first', 'first']);
  } finally {
    listener.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

it('rejects destinations outside the selected origin, public HTTPS, and named Docker interface', async () => {
  const source = new URL('https://mcp.example/mcp');
  await expect(network.managedFetch(source)('https://elsewhere.example/mcp')).rejects.toThrow(/Cross-origin/);
  await expect(network.managedFetch(source, true)('https://127.0.0.1/mcp')).rejects.toThrow(/permitted/);
  expect(() => network.endpointURL('http://service.example/mcp')).toThrow(/service name/);
  const lookup = vi.spyOn(resolver, 'lookup').mockResolvedValue([{ address: '172.24.1.6', family: 4 }]);
  vi.spyOn(os, 'networkInterfaces').mockReturnValue({});
  const internal = new URL('http://catalog/mcp');
  await expect(network.managedFetch(internal)(internal)).rejects.toThrow(/permitted/);
  await expect(network.managedFetch(source, true)(internal)).rejects.toThrow(/permitted/);
  lookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 }, { address: '172.24.1.6', family: 4 }]);
  await expect(network.managedFetch(source)(source)).rejects.toThrow(/permitted/);
});
