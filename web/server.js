// Alayon studio web server (no dependencies).
//   /           the studio (public/)
//   /api/*      proxied to the Alayon AI API (API_URL), auth header passed through
//   /studio/*   studio-local files: sandbox state and annotations in data/

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildState } from './public/engine/seed.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const STATE = path.join(DATA, 'state.json');
const NOTES = path.join(DATA, 'annotations.json');
const SEED_DIR = process.env.SEED_DIR || path.join(ROOT, '..', 'api', 'data');
const API_URL = (process.env.API_URL || 'http://127.0.0.1:3200').replace(/\/$/, '');
const PORT = Number(process.env.PORT) || 3100;
const HOST = process.env.HOST || '0.0.0.0';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml' };

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; }
}

async function writeJson(file, data) {
  await fs.mkdir(DATA, { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 1));
  await fs.rename(tmp, file);
}

// The sandbox starts from the same catalogs as the API (api/data, mounted at SEED_DIR in Docker).
export async function seed() {
  const state = buildState({
    intents: await readJson(path.join(SEED_DIR, 'intents.json'), []),
    rag: await readJson(path.join(SEED_DIR, 'rag-training.json'), []),
    scenarios: (await readJson(path.join(SEED_DIR, 'scenarios', 'water-refilling.json'), { scenarios: [] })).scenarios || [],
  });
  await writeJson(STATE, state);
  return state;
}

async function body(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

const send = (res, code, data) => {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
};

async function studio(req, res, url) {
  const p = url.pathname;
  if (p === '/studio/state' && req.method === 'GET') return send(res, 200, (await readJson(STATE, null)) || (await seed()));
  if (p === '/studio/state' && req.method === 'PUT') {
    const state = await body(req);
    if (!state?.memory || !Array.isArray(state.intents)) return send(res, 400, { error: 'State must include memory and intents' });
    state.savedAt = Date.now();
    await writeJson(STATE, state);
    return send(res, 200, { ok: true, savedAt: state.savedAt });
  }
  if (p === '/studio/reset' && req.method === 'POST') return send(res, 200, await seed());
  if (p === '/studio/annotations' && req.method === 'GET') return send(res, 200, await readJson(NOTES, []));
  if (p === '/studio/annotations' && req.method === 'PUT') {
    const list = await body(req);
    if (!Array.isArray(list)) return send(res, 400, { error: 'Expected a list of annotations' });
    await writeJson(NOTES, list);
    return send(res, 200, { ok: true });
  }
  if (p === '/studio/config' && req.method === 'GET') {
    const live = await fetch(`${API_URL}/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok).catch(() => false);
    return send(res, 200, { apiReachable: live });
  }
  return send(res, 404, { error: 'Not found' });
}

// Streams the request to the API and the response back, so long agent turns and
// server-sent events both work.
function proxy(req, res, url) {
  const target = new URL(url.pathname + url.search, API_URL);
  const headers = { ...req.headers, host: target.host };
  delete headers.origin;
  delete headers.referer;
  const up = http.request(target, { method: req.method, headers, timeout: 600_000 }, (r) => {
    res.writeHead(r.statusCode || 502, r.headers);
    r.pipe(res);
  });
  up.on('timeout', () => up.destroy(new Error('API timed out')));
  up.on('error', (e) => {
    if (!res.headersSent) send(res, 502, { ok: false, error: `The AI API is not reachable at ${API_URL} (${e.message}).` });
    else res.end();
  });
  req.pipe(up);
}

async function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/' || !path.extname(p)) p = '/index.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  }
}

if (process.argv.includes('--reseed-only')) {
  const s = await seed();
  console.log(`Seeded sandbox: ${s.intents.length} intents, ${s.memory.examples.length} examples, ${s.scenarios.length} scenarios`);
} else {
  http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    try {
      if (url.pathname.startsWith('/api/') || url.pathname === '/health') return proxy(req, res, url);
      if (url.pathname.startsWith('/studio/')) return await studio(req, res, url);
      return await serveStatic(req, res, url);
    } catch (e) {
      console.error(e);
      if (!res.headersSent) send(res, 500, { error: e.message });
    }
  }).listen(PORT, HOST, () => console.log(`Alayon studio on http://localhost:${PORT} (API ${API_URL})`));
}
