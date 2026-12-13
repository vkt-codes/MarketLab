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
    { command: 'node src/server/feed/main.ts', url: 'http://127.0.0.1:8787/api/chaos', reuseExistingServer: false },
    { command: 'vite preview demo --host 127.0.0.1 --port 4173 --strictPort', url, reuseExistingServer: false },
  ],
});
