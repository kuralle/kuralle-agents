import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  serverExternalPackages: [
    'pg',
  ],
  transpilePackages: [
    '@kuralle-agents/core',
    '@kuralle-agents/postgres-store',
  ],
};

export default nextConfig;
