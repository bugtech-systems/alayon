// src/ai/endpoint.js
// Which AI server (Ollama-compatible) a store's agent talks to.
//
// Each store may set its own AI API URL in Settings (ai_settings.ai_base_url). Every
// model call in ollama.js (chat, classify, compose, embeddings, model admin) asks
// aiBaseUrl() for the current tenant's URL and falls back to OLLAMA_BASE_URL from the
// environment. Only Ollama's HTTP API is supported: the codebase has no provider layer
// for OpenAI-style APIs, so an "AI URL" must speak /api/chat, /api/generate,
// /api/embeddings and /api/tags.
//
// The server makes requests to this URL, so it is validated (SSRF): http(s) only, no
// credentials, no query or fragment, and never a link-local or cloud metadata address.
// Private and loopback addresses stay allowed because Ollama normally runs on the
// store's own machine or LAN (host.docker.internal, 192.168.x.x).
import dns from 'node:dns/promises';
import net from 'node:net';
import { config } from '../config.js';

export const DEFAULT_AI_URL = String(config.ollama?.host || config.ollamaBaseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const MAX_LEN = 300;
const BLOCKED_HOSTS = new Set(['metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data', 'instance-data.ec2.internal']);

/** True for addresses a store's AI URL must never reach (link-local and cloud metadata). */
export function blockedAddress(ip) {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return (a === 169 && b === 254) || a === 0 || (a === 100 && b === 100 && ip === '100.100.100.200');
  }
  if (v === 6) {
    const s = ip.toLowerCase().replace(/^\[|\]$/g, '');
    if (s.startsWith('::ffff:')) {
      const rest = s.slice(7);
      // URL() writes IPv4-mapped addresses in hex (::ffff:a9fe:a9fe); turn them back into dotted form.
      const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
      if (hex) {
        const [hi, lo] = [parseInt(hex[1], 16), parseInt(hex[2], 16)];
        return blockedAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
      }
      return blockedAddress(rest);
    }
    return /^fe[89ab]/.test(s) || s.startsWith('fd00:ec2:') || s === '::';
  }
  return false;
}

/**
 * Check a URL a person typed. Returns { ok, url } with the normalised URL (no trailing
 * slash), or { ok: false, error }. Pass resolve:true to also check what the host resolves to.
 */
export async function validateAiUrl(raw, { resolve = true } = {}) {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, error: 'Enter a URL such as http://host.docker.internal:11434' };
  if (text.length > MAX_LEN) return { ok: false, error: `The URL is longer than ${MAX_LEN} characters.` };
  let u;
  try { u = new URL(text); } catch { return { ok: false, error: 'That is not a valid URL.' }; }
  if (!['http:', 'https:'].includes(u.protocol)) return { ok: false, error: 'Use an http:// or https:// URL.' };
  if (u.username || u.password) return { ok: false, error: 'Do not put a user name or password in the URL.' };
  if (u.search || u.hash) return { ok: false, error: 'Remove the ?query or #fragment from the URL.' };
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return { ok: false, error: 'The URL has no host.' };
  if (BLOCKED_HOSTS.has(host) || blockedAddress(host)) return { ok: false, error: 'That address is not allowed (link-local or cloud metadata).' };
  if (resolve && !net.isIP(host)) {
    let addrs = [];
    try { addrs = await dns.lookup(host, { all: true }); } catch { return { ok: false, error: `The host ${host} could not be found.` }; }
    if (addrs.some((a) => blockedAddress(a.address))) return { ok: false, error: 'That host points to a blocked address (link-local or cloud metadata).' };
  }
  const url = `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, '');
  return { ok: true, url };
}

/* ── Per-tenant resolution with a short cache ─────────────────── */

const TTL_MS = 30_000;
const cache = new Map(); // tenant -> { url, exp }
let loader = null;       // (tenant) => Promise<string|null>; set by db-aware code (see below)

/** Tests and the settings route can replace how a tenant's URL is read. */
export function setAiUrlLoader(fn) { loader = fn; cache.clear(); }
export function forgetAiUrl(tenant = null) { if (tenant) cache.delete(tenant); else cache.clear(); }

/** The AI base URL for a tenant, or the server default. Never throws. */
export async function aiBaseUrl(tenant) {
  if (!tenant || !loader) return DEFAULT_AI_URL;
  const hit = cache.get(tenant);
  if (hit && hit.exp > Date.now()) return hit.url;
  let url = DEFAULT_AI_URL;
  try {
    const stored = await loader(tenant);
    if (stored) {
      // Re-check on read too, in case a row was written around the API.
      const v = await validateAiUrl(stored, { resolve: false });
      if (v.ok) url = v.url;
    }
  } catch { /* the database is down: use the default */ }
  cache.set(tenant, { url, exp: Date.now() + TTL_MS });
  return url;
}

/**
 * Ask an AI server what it serves: Ollama's /api/tags, else /health.
 * 5 second limit. Returns { ok, kind, models, ms, error }.
 */
export async function probeAiUrl(url, { timeoutMs = 5000, fetchImpl = fetch } = {}) {
  const t0 = Date.now();
  const get = async (path) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetchImpl(`${url}${path}`, { signal: ctrl.signal, redirect: 'manual' });
    } finally { clearTimeout(timer); }
  };
  try {
    const r = await get('/api/tags');
    if (r.ok) {
      const j = await r.json().catch(() => null);
      const models = Array.isArray(j?.models) ? j.models.map((m) => ({ name: m.name || m.model, size: m.size ?? null, family: m.details?.family ?? null })) : [];
      return { ok: true, kind: 'ollama', models, ms: Date.now() - t0 };
    }
    const h = await get('/health');
    if (h.ok) return { ok: true, kind: 'health', models: [], ms: Date.now() - t0 };
    return { ok: false, kind: null, models: [], ms: Date.now() - t0, error: `The server answered HTTP ${r.status}.` };
  } catch (e) {
    const timedOut = e?.name === 'AbortError';
    return { ok: false, kind: null, models: [], ms: Date.now() - t0, error: timedOut ? `No answer within ${timeoutMs / 1000} s.` : `Could not connect: ${e?.cause?.code || e?.message || e}` };
  }
}
