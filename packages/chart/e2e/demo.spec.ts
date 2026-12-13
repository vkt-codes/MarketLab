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
  await page.locator('#stress summary').click(); // the fault panel is collapsed by default
  await page.check('#duplicates');
  await expect.poll(dupes, { timeout: 30_000 }).toBeGreaterThanOrEqual(before + 2);

  await page.click('[data-action="disconnect"]');
  await expect.poll(async () => Number((await counter('Reconnects').innerText()).replace(/\D/g, '')), { timeout: 10_000 }).toBeGreaterThan(0);
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'live', { timeout: 10_000 });
  // The fault toggle survives the reconnect (re-sent on the new connection).
  await expect(page.locator('#duplicates')).toBeChecked();

  // Before any bar was pointed at, the % button is announced as unavailable (with the reason)
  // but stays reachable by keyboard.
  await expect(page.locator('#pct')).toHaveAttribute('aria-disabled', 'true');
  await expect(page.locator('#pct-hint')).not.toBeEmpty();
  await page.locator('#pct').focus();
  await expect(page.locator('#pct')).toBeFocused();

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
  // The label names the anchor bar, so the user sees which bar the percentages start from.
  await expect(page.locator('#pct')).toHaveText(/·\s*\d{2}:\d{2}/);
  await expect(page.locator('#pct-hint')).toBeEmpty();
  await page.click('#pct');
  await expect(page.locator('#pct')).toHaveAttribute('aria-pressed', 'false');

  await page.click('#settings-open');
  await expect(page.locator('#settings')).toBeVisible();
  await expect(page.locator('#settings label', { hasText: 'Language' })).toBeVisible();
  await page.selectOption('#lang', 'ar');
  await page.click('#settings-close');
  // The Language label stays English in every language.
  await page.click('#settings-open');
  await expect(page.locator('#settings label span[lang="en"]')).toHaveText('Language');
  await page.click('#settings-close');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('#stress summary')).toHaveText('اختبار الأعطال');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test('touch: a long press pins the crosshair after lifting; a short tap removes it', async ({ page }) => {
  test.skip(test.info().project.name !== 'mobile', 'touch only');
  await page.goto('/');
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'live', { timeout: 10_000 });
  const box = (await page.locator('#chart').boundingBox())!;
  const x = box.x + box.width * 0.5;
  const y = box.y + box.height * 0.4;
  // The overlay canvas (second) is empty unless the crosshair is shown.
  const overlayInk = () =>
    page.evaluate(() => {
      const c = document.querySelectorAll<HTMLCanvasElement>('#chart canvas')[1];
      const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
      return n;
    });
  const touch = (dx: number, holdMs: number) =>
    page.evaluate(async ([px, py, move, hold]) => {
      const el = document.querySelector('#chart [role="img"]')!;
      const ev = (type: string, cx: number) => new PointerEvent(type, { pointerId: 3, pointerType: 'touch', clientX: cx, clientY: py, bubbles: true, isPrimary: true });
      el.dispatchEvent(ev('pointerdown', px));
      await new Promise((r) => setTimeout(r, hold));
      if (move) el.dispatchEvent(ev('pointermove', px + move));
      el.dispatchEvent(ev('pointerup', px + move));
    }, [x, y, dx, holdMs] as const);

  expect(await overlayInk()).toBe(0);
  // A long press on the time axis (below the plot) pins nothing: no invisible sticky state.
  await page.evaluate(async ([px, py]) => {
    const el = document.querySelector('#chart [role="img"]')!;
    const ev = (type: string) => new PointerEvent(type, { pointerId: 4, pointerType: 'touch', clientX: px, clientY: py, bubbles: true, isPrimary: true });
    el.dispatchEvent(ev('pointerdown'));
    await new Promise((r) => setTimeout(r, 450));
    el.dispatchEvent(ev('pointerup'));
  }, [x, box.y + box.height - 12] as const);
  await page.waitForTimeout(150);
  expect(await overlayInk()).toBe(0);
  await touch(0, 450); // long press, then lift
  await page.waitForTimeout(200);
  expect(await overlayInk()).toBeGreaterThan(0); // still shown after lifting
  await touch(60, 50); // drag moves it, does not remove it
  await page.waitForTimeout(200);
  expect(await overlayInk()).toBeGreaterThan(0);
  await touch(0, 50); // short tap removes it
  await page.waitForTimeout(200);
  expect(await overlayInk()).toBe(0);
});
