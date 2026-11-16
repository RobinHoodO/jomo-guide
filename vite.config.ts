import { defineConfig } from 'vite';
import type { ResolvedConfig } from 'vite';
import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { sentryVitePlugin } from '@sentry/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8')) as { version: string };
const config = defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(process.env.VERCEL_GIT_COMMIT_SHA ?? version),
    // Vercel Analytics' script only exists on Vercel's edge network; other hosts
    // (e.g. the Cloudflare Workers deploy) 404-as-HTML and the browser's attempt
    // to parse that as JS throws "Unexpected token '<'" (Sentry issue 152373270).
    __ON_VERCEL__: JSON.stringify(!!process.env.VERCEL)
  },
  plugins: [
    {
      name: 'reject-unresolved-public-env',
      configResolved(config: ResolvedConfig) {
        const unresolved = Object.entries(config.env)
          .filter(([name, value]) => {
            if (!name.startsWith('VITE_') || typeof value !== 'string') return false;
            let normalized = value.trim();
            if ((normalized.startsWith('"') && normalized.endsWith('"')) ||
                (normalized.startsWith("'") && normalized.endsWith("'"))) {
              normalized = normalized.slice(1, -1).trim();
            }
            return normalized.startsWith('op://');
          })
          .map(([name]) => name);
        if (unresolved.length) {
          throw new Error(`Unresolved public environment references: ${unresolved.join(', ')}. Use the local npm launcher with oprun or resolved platform variables.`);
        }
      },
    },
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'prompt',
      includeAssets: ['map-official.webp', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png'],
      manifest: {
        name: 'Jomo Guide',
        short_name: 'Jomo Guide',
        description: 'Offline Borderland 2026 program companion.',
        theme_color: '#161B33',
        background_color: '#161B33',
        display: 'standalone',
        start_url: '/',
        scope: '/',
        icons: [
          {
            src: '/icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any'
          },
          {
            src: '/icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any'
          },
          {
            src: '/icons/maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable'
          }
        ]
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,png,woff2,json}'],
        globIgnores: ['**/hq-*.js'],
        runtimeCaching: [
          {
            urlPattern: /\/assets\/hq-.*\.js$/,
            handler: 'StaleWhileRevalidate',
            options: { cacheName: 'hq' }
          }
        ],
        cleanupOutdatedCaches: true
      },
      devOptions: {
        enabled: true
      }
    })
  ],
  build: {
    target: 'es2022',
    // 'hidden': maps still upload to Sentry but the bundle carries no sourceMappingURL comment.
    sourcemap: 'hidden',
    rollupOptions: {
      output: {
        // The data is ~2/3 of the old single chunk. Content-hashed assets mean a code-only
        // deploy no longer re-ships ~520KB gz to every installed phone.
        manualChunks(id: string) {
          if (id.includes('components/HQ') || id.includes('lib/gm')) return 'hq';
        }
      }
    }
  },
  server: {
    port: 5174,
    strictPort: false
  },
  preview: {
    port: 5174,
    strictPort: false
  }
});

if (process.env.SENTRY_AUTH_TOKEN) {
  config.plugins?.push(sentryVitePlugin({
    org: 'thrivbe',
    project: 'jomo-guide',
    url: 'https://de.sentry.io',
    sourcemaps: {
      filesToDeleteAfterUpload: ['dist/**/*.map']
    }
  }));
}

export default config;
