import { randomBytes } from 'node:crypto';
export function id(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
}

export function now() {
  return Date.now();
}