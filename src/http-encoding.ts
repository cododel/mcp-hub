import { DecompressionStream } from 'node:stream/web';

export const ZSTD_DISABLED = 'Zstandard HTTP content encoding is disabled';

export function hasZstdEncoding(value: string | null | undefined): boolean {
  return value?.split(',').some(token => token.trim().toLowerCase() === 'zstd') ?? false;
}

/** Bun may decompress before application code can inspect response headers. */
export const fetchWithoutZstd: typeof fetch = async (input, init) => {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set('accept-encoding', 'identity');
  const options = { ...init, headers, decompress: false };
  const response = await fetch(input, options);
  const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
  if (!encoding || encoding === 'identity') return response;

  if (hasZstdEncoding(encoding)) {
    void response.body?.cancel().catch(() => {});
    throw new Error(ZSTD_DISABLED);
  }
  // Keep the customary HTTP codecs streaming through the caller's byte limits
  // even when a server ignores our request for an identity response.
  if (!response.body) return response;
  const format = encoding === 'br' ? 'brotli' : encoding === 'x-gzip' ? 'gzip' : encoding;
  if (format !== 'gzip' && format !== 'deflate' && format !== 'brotli') {
    void response.body.cancel().catch(() => {});
    throw new Error('Unsupported upstream HTTP content encoding');
  }
  const decodedHeaders = new Headers(response.headers);
  decodedHeaders.delete('content-encoding');
  decodedHeaders.delete('content-length');
  // Bun shares its Web Streams with node:stream/web; the DOM typings omit Brotli.
  const decoder = new DecompressionStream(format) as ReadableWritablePair<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>;
  return new Response(response.body.pipeThrough(decoder), {
    status: response.status, statusText: response.statusText, headers: decodedHeaders
  });
};
