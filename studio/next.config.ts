import type { NextConfig } from 'next';

// The browser only talks to this server. Calls to /api/* are forwarded to the
// AI API by src/app/api/[...path]/route.ts, which reads API_URL at runtime.
const nextConfig: NextConfig = {
  reactStrictMode: true,
  output: 'standalone',
  poweredByHeader: false,
};

export default nextConfig;
