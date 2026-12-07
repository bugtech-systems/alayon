// src/auth/tokens.js
// Minimal HS256 JWTs and HMAC confirm tokens on node:crypto (no extra deps).
import crypto from 'node:crypto';
import { config } from '../config.js';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(s, 'base64url');

function hmac(data, secret = config.auth.jwtSecret) {
  return crypto.createHmac('sha256', secret).update(data).digest();
}

export function safeEqual(a, b) {
  const ab = Buffer.isBuffer(a) ? a : Buffer.from(String(a ?? ''));
  const bb = Buffer.isBuffer(b) ? b : Buffer.from(String(b ?? ''));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/** Sign a JWT. `ttlSec` defaults to config.auth.tokenTtlSec. */
export function signJwt(claims, ttlSec = config.auth.tokenTtlSec) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = { iat: now, exp: now + ttlSec, aud: 'alayon-api', ...claims };
  const body = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  return `${body}.${b64u(hmac(body))}`;
}

/** Verify a JWT. Returns the payload or throws an Error with .code. */
export function verifyJwt(token) {
  const fail = (code) => Object.assign(new Error(code), { code });
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw fail('malformed');
  const [h, p, s] = parts;
  let header, payload;
  try {
    header = JSON.parse(fromB64u(h).toString('utf8'));
    payload = JSON.parse(fromB64u(p).toString('utf8'));
  } catch { throw fail('malformed'); }
  if (header.alg !== 'HS256') throw fail('bad_alg');
  if (!safeEqual(fromB64u(s), hmac(`${h}.${p}`))) throw fail('bad_signature');
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < now) throw fail('expired');
  if (payload.aud !== 'alayon-api') throw fail('bad_audience');
  return payload;
}

/* ── Confirm tokens for write tools ─────────────────────────────
 * HMAC over user, tool, a canonical hash of the args and an expiry.
 * A commit must present the same args and an unexpired token.
 * (Engineering synthesis from the spec; will move into the MCP server in step 3.)
 */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

export function argsHash(args) {
  return crypto.createHash('sha256').update(canonical(args || {})).digest('base64url');
}

export function signConfirmToken({ userId, tool, args, ttlSec = 300 }) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const body = `${userId}|${tool}|${argsHash(args)}|${exp}`;
  return `${exp}.${b64u(hmac(`confirm|${body}`))}`;
}

export function verifyConfirmToken(token, { userId, tool, args }) {
  const [expStr, sig] = String(token || '').split('.');
  const exp = Number(expStr);
  if (!exp || !sig) return { ok: false, reason: 'malformed' };
  if (exp < Math.floor(Date.now() / 1000)) return { ok: false, reason: 'expired' };
  const body = `${userId}|${tool}|${argsHash(args)}|${exp}`;
  if (!safeEqual(fromB64u(sig), hmac(`confirm|${body}`))) return { ok: false, reason: 'mismatch' };
  return { ok: true };
}
