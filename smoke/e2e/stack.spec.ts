import { expect, test } from '@playwright/test';
import { buildApp } from '../server.ts';

test('React, Tailwind и график работают в Chromium', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'MarketLab smoke' })).toHaveCSS('font-weight', '700');
  await expect(page.getByTestId('chart').locator('canvas').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('Swagger UI открывается и показывает маршрут', async ({ page }) => {
  const app = await buildApp();
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  try {
    await page.goto(`${address}/docs`);
    await expect(page.locator('.opblock-summary-path')).toHaveText(['/health', '/candles', '/candles']);
  } finally {
    await app.close();
  }
});
