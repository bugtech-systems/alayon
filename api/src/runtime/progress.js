// Live progress of one turn: pipeline stages and tool calls as they happen.
// A route that streams a turn wraps it in withProgress(listener, fn); the pipeline and the tool
// registry call emitProgress(), which is a no-op outside such a turn. A listener that throws
// never breaks the turn.
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage();

export function withProgress(listener, fn) {
  return store.run({ listener, t0: Date.now() }, fn);
}

export function emitProgress(event) {
  const s = store.getStore();
  if (!s) return;
  try { s.listener({ ...event, at: Date.now() - s.t0 }); } catch { /* a progress listener never breaks a turn */ }
}

/** Start an NDJSON response; returns a writer that ignores a closed connection. */
export function startStream(res) {
  res.status(200);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  return (obj) => { try { res.write(`${JSON.stringify(obj)}\n`); } catch { /* client gone */ } };
}
