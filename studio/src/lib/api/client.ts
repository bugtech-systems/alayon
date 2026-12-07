// Fetch wrapper for the alayon-pos-ai API. Calls go to this Next server's /api/*,
// which forwards them to the API (see app/api/[...path]/route.ts).
import type { z } from 'zod';
import { ApiErrorBody } from './schemas';

export class ApiError extends Error {
  constructor(public status: number, message: string, public body?: unknown) {
    super(message);
    this.name = 'ApiError';
  }
}

type TokenSource = () => string | null;
let tokenSource: TokenSource = () => null;
let onUnauthorized: () => void = () => {};

/** The auth provider registers how to read the token and what to do on a 401. */
export function configureApi(opts: { token: TokenSource; onUnauthorized: () => void }) {
  tokenSource = opts.token;
  onUnauthorized = opts.onUnauthorized;
}

type Options = Omit<RequestInit, 'body'> & { body?: unknown; auth?: boolean };

export async function api<T = unknown>(path: string, opts: Options = {}, schema?: z.ZodType<T>): Promise<T> {
  const { body, auth = true, headers, ...rest } = opts;
  const token = auth ? tokenSource() : null;
  const res = await fetch(`/api${path.startsWith('/') ? path : `/${path}`}`, {
    ...rest,
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }

  if (!res.ok) {
    if (res.status === 401 && auth && token) onUnauthorized();
    const parsed = ApiErrorBody.safeParse(data);
    const message = (parsed.success && parsed.data.error) || `Request failed (${res.status})`;
    throw new ApiError(res.status, message, data);
  }
  return schema ? schema.parse(data) : (data as T);
}
