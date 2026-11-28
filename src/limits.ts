import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { isListenRequest } from './subscriptions.js';

interface ClientWindow {
  startedAt: number;
  requests: number;
  parsing: number;
  inFlight: number;
  streams: number;
}

/**
 * Bounds authenticated MCP traffic by OAuth client. This protects child
 * servers from one connector monopolising every proxy slot while avoiding an
 * IP-based key that would collapse all clients behind the same reverse proxy.
 *
 * Streamable HTTP has two shapes of request and they need separate budgets. A
 * POST carries JSON-RPC and ends when the answer does — that is the work a
 * child server performs, and `maxConcurrent` bounds it. A GET opens the
 * server-to-client SSE channel and stays open for the whole session; it costs
 * a socket and nothing else. Counting those as in-flight work meant every
 * connected session permanently held a slot, so the fifth session against a
 * default of four got `429` on connect while the hub was otherwise idle.
 */
export class ClientRequestGate {
  private readonly clients = new Map<string, ClientWindow>();
  private lastSweep = 0;

  constructor(
    private readonly requestsPerMinute: number,
    private readonly maxConcurrent: number,
    private readonly maxStreams: number
  ) {}

  mcpMiddleware(parseBody: RequestHandler): RequestHandler {
    return (req, res, next) => {
      const window = this.takeRequest(req, res);
      if (!window) return;
      if (req.method === 'GET') {
        this.admitDispatch(window, true, res, next);
        return;
      }
      // A subscriptions/listen POST can only be classified after reading JSON.
      // Bound that work independently of the lifetime of its eventual response.
      const releaseParser = this.reserve(window, 'parsing', res);
      if (!releaseParser) return;
      parseBody(req, res, error => {
        releaseParser();
        if (res.destroyed || res.writableEnded) return;
        if (error) return next(error);
        this.admitDispatch(window, isListenRequest(req.body), res, next);
      });
    };
  }

  /** For routes that only ever answer one request, such as `/health`. */
  requestMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    const window = this.takeRequest(req, res);
    if (window) this.admitDispatch(window, false, res, next);
  };

  private takeRequest(req: Request, res: Response): ClientWindow | undefined {
    const now = Date.now();
    this.sweep(now);
    const clientId = req.auth?.clientId ?? 'unknown';
    let window = this.clients.get(clientId);
    if (!window) {
      window = { startedAt: now, requests: 0, parsing: 0, inFlight: 0, streams: 0 };
      this.clients.set(clientId, window);
    } else if (now - window.startedAt >= 60_000) {
      window.startedAt = now;
      window.requests = 0;
    }

    const retryAfter = Math.max(1, Math.ceil((window.startedAt + 60_000 - now) / 1000));
    if (window.requests >= this.requestsPerMinute) {
      res.set('Retry-After', String(retryAfter));
      res.status(429).json({ jsonrpc: '2.0', error: { code: -32000, message: 'MCP request rate limit exceeded' }, id: null });
      return;
    }
    window.requests++;
    return window;
  }

  private admitDispatch(window: ClientWindow, listening: boolean, res: Response, next: NextFunction): void {
    if (this.reserve(window, listening ? 'streams' : 'inFlight', res)) next();
  }

  private reserve(window: ClientWindow, budget: 'parsing' | 'inFlight' | 'streams', res: Response): (() => void) | undefined {
    const stream = budget === 'streams';
    if (window[budget] >= (stream ? this.maxStreams : this.maxConcurrent)) {
      res.set('Retry-After', '1');
      const message = stream ? 'Too many concurrent MCP streams' : 'Too many concurrent MCP requests';
      res.status(429).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
      return;
    }
    window[budget]++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      window[budget]--;
      res.off('finish', release);
      res.off('close', release);
    };
    res.once('finish', release);
    res.once('close', release);
    return release;
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [clientId, window] of this.clients) {
      if (window.parsing === 0 && window.inFlight === 0 && window.streams === 0 && now - window.startedAt >= 60_000) this.clients.delete(clientId);
    }
  }
}
