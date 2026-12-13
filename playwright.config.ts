import { defineConfig, devices } from '@playwright/test';

const url = 'http://127.0.0.1:4173';

export default defineConfig({
  testDir: '.',
  testMatch: ['smoke/e2e/**/*.spec.ts', 'packages/chart/e2e/**/*.spec.ts'],
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['Pixel 7'] }, testMatch: 'packages/chart/e2e/**/*.spec.ts' },
  ],
  use: { baseURL: url },
  webServer: [
    // No API key in tests: e2e runs on the simulation and never spends real credits.
    { command: 'node src/server/feed/main.ts', url: 'http://127.0.0.1:8787/api/sources', reuseExistingServer: false, env: { TWELVEDATA_API_KEY: '' } },
    // The e2e build of the demo (npm run build:demo:e2e): the production build has no test hook.
    { command: 'vite preview demo --mode e2e --host 127.0.0.1 --port 4173 --strictPort', url, reuseExistingServer: false },
  ],
});
