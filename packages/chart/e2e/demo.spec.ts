import { expect, test } from '@playwright/test';

// The demo against the stand on the simulation source (e2e runs without an API key).
test('demo survives duplicates and a disconnect, and switches to Arabic RTL', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'live', { timeout: 10_000 });
  await expect(page.locator('#source')).toHaveValue('sim');

  const counter = (label: string) =>
    page.locator('#counters dt', { hasText: label }).locator('xpath=following-sibling::dd[1]');

  const dupes = async () => Number((await counter('Duplicates ignored').innerText()).replace(/\D/g, ''));
  // Trades already covered by the loaded history also count as duplicates: measure the increase.
  await page.waitForTimeout(1500);
  const before = await dupes();
  await page.check('#duplicates');
  await expect.poll(dupes, { timeout: 30_000 }).toBeGreaterThanOrEqual(before + 2);

  await page.click('[data-action="disconnect"]');
  await expect.poll(async () => Number((await counter('Reconnects').innerText()).replace(/\D/g, '')), { timeout: 10_000 }).toBeGreaterThan(0);
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'live', { timeout: 10_000 });
  // The fault toggle survives the reconnect (re-sent on the new connection).
  await expect(page.locator('#duplicates')).toBeChecked();

  await page.selectOption('#lang', 'ar');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('h2').first()).toHaveText('اختبار الأعطال');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});
