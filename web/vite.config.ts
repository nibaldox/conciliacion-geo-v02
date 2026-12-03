/// <reference types="vitest" />
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA, type VitePWAOptions } from 'vite-plugin-pwa'
import path from 'path'

// Disable PWA / service worker when building for the Electron portable
// bundle. The SW is designed for the GitHub Pages web deploy (where it
// caches static assets across deploys and enables offline), but in the
// Electron bundle the assets are baked into a fixed AppImage and the
// SW's NavigationRoute actively breaks the app: any full-page reload
// (e.g. "Nueva sesión") gets served a cached `index.html` that
// references asset hashes which no longer exist in the current build,
// leaving the `<div id="root">` empty. Disable for `VITE_PWA=false`.
const pwaEnabled = process.env.VITE_PWA !== 'false'

// Workbox options for the PWA build. Exported so viteConfig.test.ts can check
// the precache / runtime-caching split without running a build.
export const workboxOptions: NonNullable<VitePWAOptions['workbox']> = {
  // The browser's normal HTTP cache (Cache-Control + ETag, both set by GitHub
  // Pages) handles the precached files. Heavy chunks (Plotly) are intentionally
  // excluded from precache because they'd balloon the install event; they're
  // served on demand via the runtime caching rules below instead.
  globPatterns: ['**/*.{js,css,html,ico,png,svg}'],
  // The engine .wasm (~136 kB, content-hashed) is loaded by the engine Worker
  // on demand (local topography only); it is cached at runtime, not precached.
  globIgnores: ['**/vendor-plotly*.*', '**/Cesium/**', '**/*.wasm'],
  additionalManifestEntries: [],
  cleanupOutdatedCaches: true,
  importScripts: ['sw-api-cache-cleanup.js'],
  navigateFallbackDenylist: [/assets\/.*-plotly/, /\/api\//],
  runtimeCaching: [
    {
      // Demo data + small static assets: cache-first
      urlPattern: /\/(demo|icons|og)\/.*\.(stl|dxf|png|json)$/,
      handler: 'CacheFirst',
      options: {
        cacheName: 'static-demo-assets',
        expiration: { maxEntries: 50, maxAgeSeconds: 60 * 60 * 24 * 7 },
      },
    },
    {
      // Plotly: cache-first
      urlPattern: /\/assets\/.*-plotly.*\.js$/,
      handler: 'CacheFirst',
      options: {
        cacheName: 'plotly-js',
        expiration: { maxEntries: 5, maxAgeSeconds: 60 * 60 * 24 * 30 },
      },
    },
    {
      // Engine wasm (F1.8): hashed file, so cache-first is safe; a new build
      // brings a new name and the expiration drops the old one.
      urlPattern: /\/assets\/.*\.wasm(\?.*)?$/,
      handler: 'CacheFirst',
      options: {
        cacheName: 'engine-wasm',
        expiration: { maxEntries: 3, maxAgeSeconds: 60 * 60 * 24 * 30 },
        cacheableResponse: { statuses: [200] },
      },
    },
    {
      // Google Fonts: cache-first (with long TTL)
      urlPattern: /^https:\/\/fonts\.(googleapis|gstatic)\.com\/.*/,
      handler: 'CacheFirst',
      options: {
        cacheName: 'google-fonts',
        expiration: { maxEntries: 10, maxAgeSeconds: 60 * 60 * 24 * 365 },
      },
    },
  ],
}

export default defineConfig({
  // base path: default works for GitHub Pages at /conciliacion-geo-v02/.
  // For a custom domain (e.g. conciliacion-geo.app), set VITE_BASE=/ in
  // the deploy environment.  See web/README-deploy.md.
  base: process.env.VITE_BASE ?? '/conciliacion-geo-v02/',

  // Dependency cache per worktree. web/node_modules is a symlink shared
  // between worktrees, so the default node_modules/.vite would be shared too
  // and a second dev server would rewrite the cache the first one is serving.
  cacheDir: path.resolve(__dirname, '.vite'),

  plugins: [
    react(),
    tailwindcss(),
    ...(pwaEnabled
      ? [VitePWA({
      // Register the service worker that Workbox generates. We do NOT
      // include the Cesium static assets (~22 MB) or the heavy lazy
      // chunks in the precache —
      // they're only useful when the user opts into the 3D viewer /
      // Plotly plan view, and precaching them on first install would
      // balloon the install event by ~30 MB. They're served via
      // runtime caching rules instead.
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg', 'robots.txt', 'manifest.webmanifest'],
      manifest: false,                 // we ship our own /manifest.webmanifest
      workbox: workboxOptions,
      devOptions: {
        // Don't enable the SW in dev — it gets in the way of HMR.
        enabled: false,
      },
    })]
      : []),
  ],
  // The engine runs in a module Worker (src/engine/worker.ts, created with
  // `new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })`).
  // The wasm glue resolves `new URL('topo_wasm_bg.wasm', import.meta.url)`, which
  // Vite emits as a content-hashed asset in assets/. No COOP/COEP headers are
  // set: the engine is single-threaded (no SharedArrayBuffer).
  worker: {
    format: 'es',
    rollupOptions: {
      output: {
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.VITE_API_PROXY ?? 'http://localhost:8000',
        changeOrigin: true,
      },
    },
    // Use polling for file watching. Avoids the inotify ENOSPC
    // issue on systems with many files in node_modules (~33K total). Adds ~50-100ms to HMR but
    // keeps the dev server working on the default 65K watcher
    // limit. Override with the env var VITE_USE_NATIVE_WATCH=true
    // to get faster HMR on systems where you've bumped the limit.
    watch: {
      usePolling: !process.env.VITE_USE_NATIVE_WATCH,
      interval: 200,
      ignored: [
        '**/node_modules/**',
        '**/dist/**',
        '**/.git/**',
      ],
    },
  },
  build: {
    rollupOptions: {
      output: {
        assetFileNames: 'assets/[name]-[hash][extname]',
        manualChunks: {
          'vendor-react': ['react', 'react-dom'],
          'vendor-chartjs': ['chart.js', 'react-chartjs-2'],
          'vendor-tanstack': ['@tanstack/react-query', '@tanstack/react-table'],
          'vendor-plotly': ['plotly.js/dist/plotly-cartesian.min.js', 'react-plotly.js/factory'],
        },
      },
    },
    // The default warning fires at 500 kB which is fine for a 4 MB
    // Cesium chunk but noisy for the 5 MB main bundle. Bump the
    // threshold so we only see warnings for genuinely large chunks.
    chunkSizeWarningLimit: 2000,
  },
  test: {
    // jsdom for component tests (atoms). Pure domain tests don't need
    // a DOM but we set jsdom as default for consistency.
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    include: ['src/**/*.test.{ts,tsx}', 'tests/**/*.test.{ts,tsx}'],
    // V6-02: the fullstack integration tests spawn `uv run python ...`
    // which has a cold-start of ~5-7 s on the audit host. The vitest
    // default of 5 s killed them spuriously. 90 s gives generous
    // margin without masking real hangs (the harness itself enforces
    // a 60 s subprocess timeout via runIntegrationHarness).
    testTimeout: 90_000,
    hookTimeout: 30_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      // Domain layer MUST be 100% covered. Other layers are aspirational.
      include: ['src/components/results/ProfileView/domain/**'],
      thresholds: {
        statements: 100,
        branches: 100,
        functions: 100,
        lines: 100,
      },
    },
  },
} as Parameters<typeof defineConfig>[0])
