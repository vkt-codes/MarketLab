import { createChart, type Bar, type Timeframe } from '../packages/chart/src/index.ts';

const el = document.getElementById('chart')!;
const dark = matchMedia('(prefers-color-scheme: dark)').matches;
const chart = createChart(el, { theme: dark ? 'dark' : 'light' });

// Temporary in-page generator; replaced by the server feed in stage 3.
const MIN = 60_000;
const now = Date.now();
const start = Math.floor(now / MIN) * MIN - 600 * MIN;
let price = 100;
const bars: Bar[] = [];
for (let i = 0; i < 600; i++) {
  const o = price;
  const c = o * (1 + (Math.random() - 0.5) * 0.004);
  bars.push({ t: start + i * MIN, o, h: Math.max(o, c) * (1 + Math.random() * 0.001), l: Math.min(o, c) * (1 - Math.random() * 0.001), c, v: 50 + Math.random() * 100 });
  price = c;
}
chart.setHistory(bars, { lastSeq: 0 });
let seq = 1;
setInterval(() => {
  price *= 1 + (Math.random() - 0.5) * 0.001;
  chart.pushTrades([{ seq: seq++, t: Date.now(), p: price, q: Math.random() * 3 }]);
}, 1000);

const tfs: Timeframe[] = ['1m', '5m', '15m', '1h'];
const box = document.getElementById('tfs')!;
box.innerHTML = tfs.map((t) => `<button type="button" data-tf="${t}" aria-pressed="${t === '1m'}">${t}</button>`).join('');
box.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b?.dataset.tf) return;
  chart.setTimeframe(b.dataset.tf as Timeframe);
  for (const x of box.querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
});
