// Forwards /api/* to the alayon-pos-ai API, so the browser never needs CORS
// and the API stays on 127.0.0.1. API_URL is read at request time.
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';
// Agent turns can take minutes on a local model.
export const maxDuration = 600;

const API_URL = () => (process.env.API_URL || 'http://localhost:3200').replace(/\/+$/, '');

// Hop-by-hop headers must not be forwarded. Node's fetch also throws on `expect`
// (curl and .NET clients send "Expect: 100-continue" with a body), which turned
// those requests into a 502.
const DROP = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade', 'accept-encoding',
  'expect', 'te', 'trailer', 'proxy-connection', 'proxy-authorization',
]);

async function forward(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params;
  const target = `${API_URL()}/api/${path.map(encodeURIComponent).join('/')}${req.nextUrl.search}`;

  const headers = new Headers();
  req.headers.forEach((v, k) => { if (!DROP.has(k.toLowerCase())) headers.set(k, v); });
  const fwd = req.headers.get('x-forwarded-for');
  if (fwd) headers.set('x-forwarded-for', fwd);

  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? await req.arrayBuffer() : undefined,
      redirect: 'manual',
      cache: 'no-store',
    });
  } catch (err) {
    console.error(`[proxy] ${req.method} ${target} failed:`, err instanceof Error ? err.message : err);
    return Response.json({ ok: false, error: 'the AI API is not reachable' }, { status: 502 });
  }

  const out = new Headers();
  upstream.headers.forEach((v, k) => { if (!DROP.has(k.toLowerCase()) && k.toLowerCase() !== 'content-encoding') out.set(k, v); });
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
}

export { forward as GET, forward as POST, forward as PUT, forward as PATCH, forward as DELETE };
