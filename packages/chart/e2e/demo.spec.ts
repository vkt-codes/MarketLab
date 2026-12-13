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
  // Wait until the startup duplicates settle (two equal readings 2 s apart).
  let before = await dupes();
  for (let i = 0; i < 10; i++) {
    await page.waitForTimeout(2000);
    const now = await dupes();
    if (now === before) break;
    before = now;
  }
  await page.check('#duplicates');
  await expect.poll(dupes, { timeout: 30_000 }).toBeGreaterThanOrEqual(before + 2);

  await page.click('[data-action="disconnect"]');
  await expect.poll(async () => Number((await counter('Reconnects').innerText()).replace(/\D/g, '')), { timeout: 10_000 }).toBeGreaterThan(0);
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'live', { timeout: 10_000 });
  // The fault toggle survives the reconnect (re-sent on the new connection).
  await expect(page.locator('#duplicates')).toBeChecked();

  // Feature C: Alt+click a bar switches the axis to percent from that bar; the button turns it off.
  // Desktop: Alt+click a bar. Phone: long-press (crosshair), then the button.
  const box = (await page.locator('#chart').boundingBox())!;
  const x = box.x + box.width * 0.5;
  const y = box.y + box.height * 0.4;
  if (test.info().project.name === 'mobile') {
    await page.evaluate(async ([px, py]) => {
      const el = document.querySelector('#chart [role="img"]')!;
      const opts = { pointerId: 7, pointerType: 'touch', clientX: px, clientY: py, bubbles: true, isPrimary: true };
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      await new Promise((r) => setTimeout(r, 450));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
    }, [x, y]);
    await page.click('#pct');
  } else {
    await page.mouse.move(x, y);
    await page.keyboard.down('Alt');
    await page.mouse.click(x, y);
    await page.keyboard.up('Alt');
  }
  await expect(page.locator('#pct')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#pct')).toHaveText('Back to prices');
  await page.click('#pct');
  await expect(page.locator('#pct')).toHaveAttribute('aria-pressed', 'false');

  await page.selectOption('#lang', 'ar');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('h2').first()).toHaveText('اختبار الأعطال');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});
