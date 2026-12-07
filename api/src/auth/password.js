// src/auth/password.js
// scrypt password hashes: "scrypt$<N>$<saltB64>$<hashB64>".
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);
const N = 16384;
const KEYLEN = 64;

export async function hashPassword(plain) {
  if (!plain || String(plain).length < 8) throw new Error('password must be at least 8 characters');
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(plain), salt, KEYLEN, { N });
  return `scrypt$${N}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(plain, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'scrypt') return false;
  const n = Number(parts[1]);
  const salt = Buffer.from(parts[2], 'base64');
  const expected = Buffer.from(parts[3], 'base64');
  const key = await scrypt(String(plain ?? ''), salt, expected.length, { N: n });
  return crypto.timingSafeEqual(key, expected);
}

export const isScryptHash = (s) => typeof s === 'string' && s.startsWith('scrypt$');
