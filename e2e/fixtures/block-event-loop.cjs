/**
 * Preloaded into a spawned hub (bun --preload) to wedge its event loop
 * before it can answer the readiness probe.
 */
setTimeout(function blockTheEventLoop() {
  console.error('Blocking the event loop in the test fixture');
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    // Busy on purpose: nothing else may run.
  }
}, 0);
