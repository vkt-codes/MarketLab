import { expect, test } from '@playwright/test';
import { buildApp } from '../server.ts';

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
