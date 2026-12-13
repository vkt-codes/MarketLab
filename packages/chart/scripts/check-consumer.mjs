// Installs the built package into a throwaway project and type-checks a typical consumer
// with two module resolutions. A deliberate wrong call is marked @ts-expect-error, so if the
// types ever degrade to `any`, the check fails instead of passing silently.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..');
const tsc = join(pkg, '..', '..', 'node_modules', 'typescript', 'bin', 'tsc');
const dir = mkdtempSync(join(tmpdir(), 'mlc-consumer-'));
try {
  const target = join(dir, 'node_modules', '@marketlab', 'chart');
  mkdirSync(target, { recursive: true });
  cpSync(join(pkg, 'package.json'), join(target, 'package.json'));
  cpSync(join(pkg, 'dist'), join(target, 'dist'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
  writeFileSync(join(dir, 'app.ts'), `
import { createChart, type Bar, type Chart, type Trade } from '@marketlab/chart';
const el = document.createElement('div');
const chart: Chart = createChart(el, { theme: 'dark', locale: 'en' });
const bars: Bar[] = [{ t: 0, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }];
chart.setHistory(bars, { lastSeq: 0 });
const trades: Trade[] = [{ seq: 1, t: 60_000, p: 1.6, q: 1 }];
chart.pushTrades(trades);
chart.pushBars([{ t: 60_000, o: 1.5, h: 1.7, l: 1.4, c: 1.6, v: 3 }]);
chart.setSeries({ type: 'line' });
chart.on('seqGap', (gaps) => gaps.length);
chart.setTimeframe('1d');
// @ts-expect-error: not a timeframe; this line proves the types are real, not any
chart.setTimeframe('2h');
chart.destroy();
`);
  for (const [mode, resolution] of [['esnext', 'bundler'], ['node16', 'node16']]) {
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'es2022', module: mode, moduleResolution: resolution, strict: true, noEmit: true, lib: ['es2022', 'dom'] },
      files: ['app.ts'],
    }));
    execFileSync(process.execPath, [tsc, '-p', join(dir, 'tsconfig.json')], { stdio: 'inherit' });
    process.stdout.write(`consumer type-check (${resolution}): ok\n`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
