import express, { type ErrorRequestHandler, Router } from 'express';
import { fileURLToPath } from 'node:url';
import { operatorActionBudget } from '../auth/rate-limit.js';
import type { ConsoleConnections } from './connections.js';
import type { ConsoleActivity } from './activity.js';
import type { Supervisor } from '../supervisor.js';

// Network/SDK errors can contain upstream URLs, headers or credential material.
export const consoleApiError: ErrorRequestHandler = (_error, req, res, _next) => {
  const message = req.path.endsWith('/publish')
    ? 'Publication failed. Test the connection again and review tool permissions.'
    : req.path.endsWith('/test') || req.path.endsWith('/finish-test')
    ? 'Connection test failed. Check the URL, credentials, network and registration settings.'
    : 'The operation could not be completed. Reload the page and check the current state.';
  res.status(400).json({ error: message });
};

export function consolePages() {
  const router = Router();
  router.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    });
    next();
  });
  router.use(
    express.static(fileURLToPath(new URL('../../public/admin/', import.meta.url)), {
      redirect: false,
      index: 'index.html',
    }),
  );
  router.get(
    '/',
    (_req, res) => res.sendFile(fileURLToPath(new URL('../../public/admin/index.html', import.meta.url))),
  );
  return router;
}

/** Mounted behind the operator session and mutation CSRF middleware. */
export function connectionApi(connections: ConsoleConnections, supervisor: Supervisor, activity: ConsoleActivity, revokeServer: (slug: string) => void) {
  const router = Router();
  const allowProviderLogin = operatorActionBudget(10, 60_000);
  router.get('/servers', (_req, res) => {
    res.json(
      connections.list().map((server) => ({
        ...server,
        providerStatus: connections.providerStatus(server.slug),
        state: server.paused ? 'paused' : supervisor.get(server.slug)?.state ?? 'starting',
        lastFailure: activity.read(server.slug).events.find((event) =>
          ['tool_rejected', 'upstream_error', 'connection_test'].includes(event.stage)
        ),
      })),
    );
  });
  router.get('/servers/:slug/activity', (req, res) => {
    if (!connections.get(req.params.slug)) {
      res.sendStatus(404);
      return;
    }
    res.json(activity.read(req.params.slug));
  });
  router.post('/servers/test', (req, res, next) => {
    const editing = req.body?.editing;
    if (editing !== undefined && typeof editing !== 'string') {
      res.sendStatus(400);
      return;
    }
    void connections.test(req.body?.connection, editing).then((result) => res.json(result)).catch((error) => {
      if (editing && connections.get(editing)) {
        activity.record(editing, 'connection_test', 'Could not validate connection settings');
      }
      next(error);
    });
  });
  router.post('/servers/finish-test', (req, res, next) => {
    void connections.finishTest(req.body?.ticket).then((result) => res.json(result)).catch(next);
  });
  router.post('/servers/publish', (req, res) => {
    const slug = connections.publish(req.body?.ticket, req.body?.policies);
    activity.record(slug, 'Configuration', 'Published server configuration');
    res.json({ saved: true });
  });
  router.post('/servers/:slug/pause', (req, res) => {
    const { slug } = req.params;
    if (typeof req.body?.paused !== 'boolean') {
      res.sendStatus(400);
      return;
    }
    connections.setPaused(slug, req.body.paused);
    activity.record(slug, 'Configuration', req.body.paused ? 'Server paused' : 'Server resumed');
    res.json({ saved: true });
  });
  router.post('/servers/:slug/delete', (req, res) => {
    const { slug } = req.params;
    if (!connections.remove(slug, () => revokeServer(slug))) {
      res.sendStatus(404);
      return;
    }
    activity.record(slug, 'Configuration', 'Server removed');
    res.json({ saved: true });
  });
  router.post('/servers/:slug/provider/:action', (req, res, next) => {
    const { slug, action } = req.params;
    if (action !== 'disconnect' && action !== 'reregister') return void res.sendStatus(404);
    if (!allowProviderLogin(res)) return;
    void connections.resetProvider(slug, action).then(result => {
      activity.record(slug, 'Configuration', action === 'disconnect' ? 'Provider disconnected' : 'Provider client re-registered');
      res.json(result);
    }).catch(next);
  });
  router.post('/servers/:slug/provider', (req, res, next) => {
    if (!allowProviderLogin(res)) return;
    void connections.startLogin(req.params.slug).then((result) => res.json(result)).catch(next);
  });
  return router;
}
