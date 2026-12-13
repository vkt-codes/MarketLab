import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'smoke/e2e',
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
