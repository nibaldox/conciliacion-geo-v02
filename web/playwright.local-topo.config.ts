import { defineConfig, devices } from '@playwright/test';

/**
 * F6.2 — escenario extremo a extremo de la topografía local (`e2e/local-topo.spec.ts`).
 *
 * Corre contra una instancia ya levantada (`.sandbox/local-topo/review/run_review.sh`):
 * no usa `webServer`, ni el 5173 ni el 8000. Por defecto apunta al 8710 en 127.0.0.1
 * (contexto seguro). La pasada en contexto NO seguro se hace con la IP de la red local:
 *
 *   LOCAL_TOPO_BASE_URL=http://192.168.100.133:8710 npx playwright test -c playwright.local-topo.config.ts
 *
 * Firefox (el de Playwright, 148) ejecuta el wasm ≈7× más lento (F0 §0.4): su proyecto
 * usa tiempos de espera largos y la spec no hace aserciones de rendimiento.
 */
const baseURL = process.env.LOCAL_TOPO_BASE_URL ?? 'http://127.0.0.1:8710';
const viewport = { width: 1600, height: 1000 };

export default defineConfig({
  testDir: './e2e',
  testMatch: 'local-topo.spec.ts',
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: 'list',
  outputDir: process.env.LOCAL_TOPO_OUTPUT_DIR ?? '../data/local-review-logs/playwright-local-topo',
  use: {
    baseURL,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  projects: [
    {
      name: 'chrome',
      use: { ...devices['Desktop Chrome'], channel: 'chrome', viewport, actionTimeout: 30_000, navigationTimeout: 60_000 },
      timeout: 300_000,
      expect: { timeout: 30_000 },
    },
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'], viewport, actionTimeout: 60_000, navigationTimeout: 90_000 },
      timeout: 900_000,
      expect: { timeout: 90_000 },
    },
  ],
});
