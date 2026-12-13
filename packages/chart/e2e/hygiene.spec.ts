import { expect, test } from '@playwright/test';

/**
 * Checklist "5. Data handling": on the real demo page (no ?e2e hook), with live data
 * flowing, raw series must not be reachable from window or readable from the DOM.
 */
test.skip(({ isMobile }) => isMobile, 'same code path on mobile');

test('no raw series reachable from window (deep scan)', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'live', { timeout: 15_000 });
  await page.waitForTimeout(3000); // history loaded, live trades applied
  const found = await page.evaluate(() => {
    // Everything a third-party script could reach from window, a few levels deep.
    const natives = new Set(Object.getOwnPropertyNames(Object.getPrototypeOf(window)).concat(Object.getOwnPropertyNames(EventTarget.prototype)));
    const fresh = document.createElement('iframe');
    document.body.appendChild(fresh);
    const builtins = new Set(Object.getOwnPropertyNames(fresh.contentWindow!));
    fresh.remove();
    const own = Object.getOwnPropertyNames(window).filter((k) => !builtins.has(k) && !natives.has(k));
    const seen = new WeakSet<object>();
    const hits: string[] = [];
    const looksLikeSeries = (v: unknown[]) =>
      v.length >= 20 &&
      (v.every((x) => typeof x === 'number') ||
        v.slice(0, 20).every((x) => x !== null && typeof x === 'object' && ('c' in (x) || 'p' in (x) || 'close' in (x))));
    const walk = (v: unknown, path: string, depth: number) => {
      if (v === null || typeof v !== 'object' || depth > 4) return;
      if (seen.has(v)) return;
      seen.add(v);
      if (v instanceof Node || v === window) return;
      if (Array.isArray(v)) {
        if (looksLikeSeries(v)) hits.push(`${path} (array of ${v.length})`);
        return;
      }
      const keys = (() => {
        try {
          return Object.keys(v);
        } catch {
          return [];
        }
      })();
      for (const k of keys.slice(0, 200)) {
        try {
          walk((v as Record<string, unknown>)[k], `${path}.${k}`, depth + 1);
        } catch {
          // getters that throw are not data
        }
      }
    };
    for (const k of own) {
      try {
        walk((window as unknown as Record<string, unknown>)[k], k, 0);
      } catch {
        // ignore
      }
    }
    return { own, hits };
  });
  expect(found.hits, `globals: ${found.own.join(', ')}`).toEqual([]);
  // Without the ?e2e flag the test hook does not exist.
  expect(found.own).not.toContain('__ml');
  // The page adds no globals of its own at all (the library's IIFE build is not loaded here).
  expect(found.own).toEqual([]);
});

test('no raw series in the DOM: prices live on the canvas only', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'live', { timeout: 15_000 });
  await page.waitForTimeout(3000);
  // Hover a bar: the crosshair legend is drawn on the canvas, not added as DOM text.
  const b = (await page.locator('#chart').boundingBox())!;
  await page.mouse.move(b.x + b.width * 0.5, b.y + b.height * 0.4);
  await page.waitForTimeout(200);
  const r = await page.evaluate(() => {
    const text: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) text.push(walker.currentNode.textContent ?? '');
    // Icon geometry (SVG path data) is not market data.
    const attrs = [...document.querySelectorAll('*')].filter((e) => !e.closest('svg')).flatMap((e) => [...e.attributes].map((a) => a.value));
    const all = `${text.join(' ')} ${attrs.join(' ')}`;
    // Decimal prices like 101.25 or 47,664.3; integers in the counters panel are fine.
    const prices = all.match(/\d[\d,]*\.\d+/g) ?? [];
    const chart = document.getElementById('chart')!;
    return {
      prices,
      chartChildren: [...chart.querySelectorAll('*')].map((e) => e.tagName),
      dataAttrs: [...document.querySelectorAll('*')].flatMap((e) => [...e.attributes].filter((a) => a.name.startsWith('data-') && a.value.length > 40).map((a) => a.name)),
    };
  });
  expect(r.prices).toEqual([]);
  // The chart root with its two canvases, and the status region for screen readers.
  expect(r.chartChildren).toEqual(['DIV', 'CANVAS', 'CANVAS', 'DIV']);
  expect(r.dataAttrs).toEqual([]);
});

test('the Chart object exposes methods only, no data fields', async ({ page }) => {
  await page.goto('/embed.html?e2e');
  await expect(page.locator('#c canvas')).toHaveCount(2);
  const r = await page.evaluate(() => {
    const chart = (window as unknown as { __chart: Record<string, unknown> }).__chart;
    return Object.entries(chart).map(([k, v]) => [k, typeof v]);
  });
  expect(r.length).toBeGreaterThan(10);
  for (const [k, t] of r) expect(t, k).toBe('function');
});
