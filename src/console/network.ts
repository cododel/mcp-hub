import { hasZstdEncoding, ZSTD_DISABLED } from '../http-encoding.js';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import { Readable } from 'node:stream';
import { isPrivateAddress } from '../auth/address.js';
import { pinnedLookup } from '../auth/pinned-fetch.js';

export function endpointURL(value: string): URL {
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.username || url.password || url.hash || !['https:', 'http:'].includes(url.protocol)) {
    throw new Error('Enter an HTTP(S) MCP endpoint without embedded credentials or a fragment.');
  }
  if (url.protocol === 'http:' && !dockerLabel(host)) throw new Error('HTTP requires a service name on mcp-private.');
  return url;
}

function dockerLabel(host: string): boolean {
  return !net.isIP(host) && /^[a-z0-9][a-z0-9_-]{0,62}$/i.test(host) && host !== 'localhost';
}

function ipv4(value: string): number {
  return value.split('.').reduce((a, b) => (a * 256 + Number(b)) >>> 0, 0);
}

function dockerPeer(address: string): boolean {
  if (!/^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/.test(address) || !net.isIPv4(address)) return false;
  const interfaces = os.networkInterfaces();
  if (Object.values(interfaces).flat().some((i) => i?.address === address)) return false;
  return (interfaces.mcpprivate ?? []).some((i) => {
    if (i.family !== 'IPv4') return false;
    const mask = ipv4(i.netmask);
    const network = (ipv4(i.address) & mask) >>> 0;
    const addr = ipv4(address);
    return ((addr & mask) >>> 0) === network && addr > network + 1 && addr < (network + (0xffffffff - mask));
  });
}

async function vettedAddress(url: URL, allowDocker: boolean): Promise<string> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((r) => r.address);
  const internal = dockerLabel(host);
  if (
    !addresses.length || !addresses.every((address) => {
      if (internal) return allowDocker && dockerPeer(address);
      if (url.protocol !== 'https:' || isPrivateAddress(address)) return false;
      if (net.isIPv6(address)) return /^[23]/i.test(address) && !/^2001:(?:0*:|db8:)/i.test(address);
      return true;
    })
  ) throw new Error('Destination is outside the permitted MCP networks.');
  return addresses[0]!;
}

// DNS is checked on every connection (including same-origin redirect hops). SNI
// and Host retain the original name; only the actual socket destination is pinned.
export function managedFetch(upstream: URL, controlPlane = false): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = endpointURL(request.url);
    if (!controlPlane && url.origin !== upstream.origin) throw new Error('Cross-origin upstream request refused.');
    const address = await vettedAddress(url, dockerLabel(upstream.hostname));
    request.signal.throwIfAborted();
    return new Promise<Response>((resolve, reject) => {
      const headers = Object.fromEntries(request.headers);
      headers.host = url.host;
      headers['accept-encoding'] = 'identity';
      const transport = url.protocol === 'https:' ? https : http;
      const req = transport.request(url, {
        method: request.method,
        headers,
        agent: false,
        lookup: pinnedLookup(address),
        signal: request.signal,
      }, (incoming) => {
        if (hasZstdEncoding(incoming.headers['content-encoding'])) {
          incoming.destroy();
          reject(new Error(ZSTD_DISABLED));
          return;
        }
        const status = incoming.statusCode ?? 502;
        if (status < 200 || status > 599 || (controlPlane && status >= 300 && status < 400)) {
          incoming.destroy();
          reject(new Error('Invalid or redirected upstream response.'));
          return;
        }
        const responseHeaders = new Headers();
        for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
          responseHeaders.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!);
        }
        const bodyless = request.method === 'HEAD' || [204, 205, 304].includes(status);
        if (bodyless) incoming.resume();
        resolve(
          new Response(bodyless ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status, headers: responseHeaders }),
        );
      });
      req.on('error', reject);
      if (!request.body) req.end();
      else {
        const body = Readable.from(request.body);
        req.once('close', () => body.destroy());
        body.on('error', (error) => req.destroy(error)).pipe(req);
      }
    });
  };
}
