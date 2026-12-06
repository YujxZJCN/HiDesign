import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXCALIDRAW_PERF_LOADER = path.resolve(__dirname, 'webpack/excalidraw-perf-loader.cjs');
const EXCALIDRAW_PERF_PATCHES = path.resolve(__dirname, 'webpack/excalidraw-perf-patches.cjs');
const EXCALIDRAW_TARGET_RE =
  /[\\/]@excalidraw[\\/]excalidraw[\\/]dist[\\/](?:dev[\\/](?:index|chunk-4FTI6OG3)|prod[\\/](?:index|chunk-K2UTITRG))\.js$/;

const nextConfig: NextConfig = {
  ...(process.env.HIDESIGN_NEXT_DIST_DIR
    ? { distDir: process.env.HIDESIGN_NEXT_DIST_DIR }
    : {}),
  devIndicators: false,
  transpilePackages: [
    '@hidesign/shared',
    '@hidesign/db',
    '@hidesign/open-design-kit',
    '@hidesign/agent-core',
  ],
  webpack(config) {
    config.module = config.module || {};
    config.module.rules = config.module.rules || [];
    config.module.rules.unshift({
      test: EXCALIDRAW_TARGET_RE,
      enforce: 'pre',
      use: [
        {
          loader: EXCALIDRAW_PERF_LOADER,
        },
      ],
    });

    if (config.cache && typeof config.cache === 'object') {
      const existingBuildDeps =
        config.cache.buildDependencies && typeof config.cache.buildDependencies === 'object'
          ? config.cache.buildDependencies
          : {};
      config.cache.buildDependencies = {
        ...existingBuildDeps,
        excalidrawPerfPatches: [EXCALIDRAW_PERF_LOADER, EXCALIDRAW_PERF_PATCHES],
      };
    }

    return config;
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
      {
        source: '/fonts/:path*',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=31536000, immutable' },
          { key: 'Access-Control-Allow-Origin', value: '*' },
        ],
      },
      {
        source: '/excalidraw-assets/:path*',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=31536000, immutable' },
          { key: 'Access-Control-Allow-Origin', value: '*' },
        ],
      },
    ];
  },
};

export default nextConfig;
