import { createChart, type Labels, type SeriesType, type Timeframe } from '../packages/chart/src/index.ts';
import { SourcesResponseSchema, type ChaosAction, type ChaosState, type SourceId, type SourcesResponse } from '../src/shared/feed.ts';
import { Value } from 'typebox/value';
import { FeedClient, type FeedStatus } from './feed.ts';
import { DICTS, DIR, type Dict, type Lang } from './i18n.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let lang: Lang = (() => {
  try {
    const saved = localStorage.getItem('ml-lang');
    if (saved && saved in DICTS) return saved as Lang;
  } catch {
    // Storage may be unavailable (privacy mode); fall back to English.
  }
  return 'en';
})();
let d: Dict = DICTS[lang];

const labels = (x: Dict): Labels => ({
  open: x.c_open, high: x.c_high, low: x.c_low, close: x.c_close, volume: x.c_volume,
  gap: x.c_gap, stale: x.c_stale, lost: x.c_lost, pathTicks: x.c_pathTicks, pathBars: x.c_pathBars,
  pathNone: x.c_pathNone, anchor: x.c_anchor, empty: x.c_empty,
});

// Theme: auto (system), light or dark; remembered in this browser.
type ThemeMode = 'auto' | 'light' | 'dark';
const dark = matchMedia('(prefers-color-scheme: dark)');
let themeMode: ThemeMode = (() => {
  try {
    const v = localStorage.getItem('ml-theme');
    if (v === 'light' || v === 'dark' || v === 'auto') return v;
  } catch {
    // Storage unavailable: follow the system.
  }
  return 'auto';
})();
const effectiveTheme = () => (themeMode === 'auto' ? (dark.matches ? 'dark' : 'light') : themeMode);
// The inline script in index.html <head> does the same on load, before the first paint:
// keep both in sync (storage key 'ml-theme', data-theme, meta color-scheme).
function applyThemeMode() {
  document.documentElement.dataset.theme = themeMode;
  // An explicit choice is "only" that scheme, so browsers with a forced dark mode
  // (Samsung Internet, Chrome's auto-dark) leave the page alone.
  document.querySelector('meta[name="color-scheme"]')?.setAttribute(
    'content',
    themeMode === 'auto' ? 'light dark' : `only ${themeMode}`,
  );
}
applyThemeMode();

const chart = createChart($('chart'), {
  theme: effectiveTheme(),
  locale: lang,
  dir: DIR[lang],
  labels: labels(d),
  ariaLabel: 'Price chart',
});
dark.addEventListener('change', () => chart.setOptions({ theme: effectiveTheme() }));
// Settings dialog (language, theme).
const dlg = $<HTMLDialogElement>('settings');
$('settings-open').addEventListener('click', () => dlg.showModal());
// Click on the backdrop closes it.
dlg.addEventListener('click', (e) => {
  if (e.target === dlg) dlg.close();
});

const themeSel = $<HTMLSelectElement>('theme');
themeSel.addEventListener('change', () => {
  themeMode = themeSel.value as ThemeMode;
  applyThemeMode();
  try {
    localStorage.setItem('ml-theme', themeMode);
  } catch {
    // Not critical: the choice just will not be remembered.
  }
  chart.setOptions({ theme: effectiveTheme() });
});
// Chart type and volume (setSeries): remembered in this browser.
const seriesSel = $<HTMLSelectElement>('series-type');
const volBox = $<HTMLInputElement>('volume');
let seriesType: SeriesType = 'candles';
try {
  const v = localStorage.getItem('ml-series');
  if (v === 'line' || v === 'area' || v === 'candles') seriesType = v;
  volBox.checked = localStorage.getItem('ml-volume') !== 'off';
} catch {
  // Defaults: candles with volume.
}
chart.setSeries({ type: seriesType, volume: volBox.checked });
seriesSel.addEventListener('change', () => {
  seriesType = seriesSel.value as SeriesType;
  chart.setSeries({ type: seriesType });
  try {
    localStorage.setItem('ml-series', seriesType);
  } catch {
    // Not critical.
  }
});
volBox.addEventListener('change', () => {
  chart.setSeries({ volume: volBox.checked });
  try {
    localStorage.setItem('ml-volume', volBox.checked ? 'on' : 'off');
  } catch {
    // Not critical.
  }
});
function renderSeriesOptions() {
  seriesSel.innerHTML = (['candles', 'line', 'area'] as const).map((m) => `<option value="${m}">${d[m]}</option>`).join('');
  seriesSel.value = seriesType;
}

function renderThemeOptions() {
  themeSel.innerHTML = (['auto', 'light', 'dark'] as const)
    .map((m) => `<option value="${m}">${d[m === 'auto' ? 'themeAuto' : m === 'light' ? 'themeLight' : 'themeDark']}</option>`)
    .join('');
  themeSel.value = themeMode;
}

let status: FeedStatus = 'connecting';
let sources: SourcesResponse = [];
let source: SourceId = 'sim';
const feed = new FeedClient(chart, 'sim', 'NOVA', (s) => {
  status = s;
  renderStatus();
});

// Source and symbol controls. Symbols come from the server; values are escaped.
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const sourceSel = $<HTMLSelectElement>('source');
const symbolSel = $<HTMLSelectElement>('symbol');
function renderSources() {
  sourceSel.innerHTML = sources
    .map((s) => `<option value="${s.id}" ${s.available ? '' : 'disabled'}>${esc(s.id === 'live' ? d.srcLive : d.srcSim)}${s.available ? '' : ` (${esc(d.unavailable)})`}</option>`)
    .join('');
  sourceSel.value = source;
  const cur = sources.find((s) => s.id === source);
  const keep = symbolSel.value;
  symbolSel.innerHTML = (cur?.symbols ?? []).map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  if (cur?.symbols.includes(keep)) symbolSel.value = keep;
  const live = sources.find((s) => s.id === 'live');
  $('srcnote').textContent = live && !live.available ? `${d.liveOff}: ${live.reason ?? ''}` : '';
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-sim-only]')) b.disabled = source !== 'sim';
}
sourceSel.addEventListener('change', () => {
  source = sourceSel.value as SourceId;
  renderSources();
  void feed.setSymbol(source, symbolSel.value);
});
symbolSel.addEventListener('change', () => void feed.setSymbol(source, symbolSel.value));
async function loadSources() {
  try {
    const body: unknown = await (await fetch('/api/sources')).json();
    if (!Value.Check(SourcesResponseSchema, body)) return;
    sources = body;
    // Prefer real data when the server has it.
    const live = sources.find((s) => s.id === 'live' && s.available);
    if (live && live.symbols.length) source = 'live';
    renderSources();
    await feed.setSymbol(source, symbolSel.value);
  } catch {
    renderSources();
    await feed.start();
  }
}

const tfs: Timeframe[] = ['1m', '5m', '15m', '1h', '4h', '1d'];
const tfBox = $('tfs');
tfBox.innerHTML = tfs.map((t) => `<button type="button" data-tf="${t}" aria-pressed="${t === '1m'}">${t}</button>`).join('');
tfBox.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b?.dataset.tf) return;
  chart.setTimeframe(b.dataset.tf as Timeframe);
  for (const x of tfBox.querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
});

// Language.
const langSel = $<HTMLSelectElement>('lang');
const names: Record<string, string> = { en: 'English', ru: 'Русский', ar: 'العربية' };
langSel.innerHTML = Object.keys(DICTS).map((l) => `<option value="${l}">${names[l] ?? l}</option>`).join('');
langSel.value = lang;
langSel.addEventListener('change', () => {
  lang = langSel.value as Lang;
  try {
    localStorage.setItem('ml-lang', lang);
  } catch {
    // Not critical: the choice just will not be remembered.
  }
  applyLang();
});

function applyLang() {
  d = DICTS[lang];
  document.documentElement.lang = lang;
  document.documentElement.dir = DIR[lang];
  for (const el of document.querySelectorAll<HTMLElement>('[data-i18n]')) el.textContent = d[el.dataset.i18n as keyof Dict];
  for (const el of document.querySelectorAll<HTMLElement>('[data-i18n-label]')) el.setAttribute('aria-label', d[el.dataset.i18nLabel as keyof Dict]);
  document.title = d.title;
  chart.setOptions({ locale: lang, dir: DIR[lang], labels: labels(d) });
  renderStatus();
  renderCounters();
  renderPct();
  renderSources();
  renderThemeOptions();
  renderSeriesOptions();
}

function renderStatus() {
  const el = $('status');
  el.dataset.state = status;
  el.textContent = `${d.status}: ${d[status]}`;
}

// Percent anchor (feature C).
let anchor: number | null = null;
let hoverT: number | null = null;
chart.on('crosshair', (c) => {
  if (c?.bar) hoverT = c.bar.t;
});
chart.on('anchor', (t) => {
  anchor = t;
  renderPct();
});
$('pct').addEventListener('click', () => {
  if (anchor !== null) chart.setPercentAnchor(null);
  else if (hoverT !== null) chart.setPercentAnchor(hoverT);
});
function renderPct() {
  const b = $('pct');
  b.textContent = anchor === null ? d.percent : d.percentOff;
  b.setAttribute('aria-pressed', String(anchor !== null));
}
$('now').addEventListener('click', () => chart.scrollToRealtime());

// Fault panel: faults apply to this browser's connection only.
const chaos: ChaosState = { duplicates: false, reorder: false, drop: false };
for (const k of Object.keys(chaos) as (keyof ChaosState)[]) {
  const box = $<HTMLInputElement>(k);
  box.checked = false;
  box.addEventListener('change', () => {
    chaos[k] = box.checked;
    feed.setChaos(chaos);
  });
}
for (const b of document.querySelectorAll<HTMLButtonElement>('[data-action]')) {
  b.addEventListener('click', () => feed.action(b.dataset.action as ChaosAction));
}

function renderCounters() {
  const s = chart.stats();
  const lost = s.seqGaps.reduce((n, g) => n + g.to - g.from + 1, 0);
  const rows: [keyof Dict, number, boolean][] = [
    ['applied', s.applied, false],
    ['late', s.late, s.late > 0],
    ['duplicate', s.duplicate, s.duplicate > 0],
    ['invalid', s.invalid + feed.invalidMessages, false],
    ['revised', s.revised, s.revised > 0],
    ['lost', lost, lost > 0],
    ['backfills', feed.backfills, false],
    ['reconnects', feed.reconnects, false],
    ['gapsInView', chart.gapsInView().length, false],
  ];
  const nf = new Intl.NumberFormat(lang);
  $('counters').innerHTML = rows
    .map(([k, v, hot]) => `<dt>${d[k]}</dt><dd class="${hot ? 'hot' : ''}">${nf.format(v)}</dd>`)
    .join('');
}
setInterval(renderCounters, 500);

// Test hook, only with ?e2e in the URL: read-only summaries (no raw series), for the
// checklist tests in packages/chart/e2e.
if (new URLSearchParams(location.search).has('e2e')) {
  (window as unknown as Record<string, unknown>).__ml = {
    describe: () => chart.describe(),
    stats: () => chart.stats(),
    feed: () => ({ backfills: feed.backfills, reconnects: feed.reconnects, invalid: feed.invalidMessages }),
  };
}

applyLang();
void loadSources();
