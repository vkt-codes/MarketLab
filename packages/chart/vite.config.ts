import { defineConfig } from 'vite';

// Two builds of the same source: ESM for bundlers/TypeScript, IIFE for a plain <script> tag
// (global `MarketLabChart`), e.g. inside a WebView or a CMS page.
export default defineConfig({
  // Keep Vite's cache out of the package: a node_modules folder here confuses Vitest.
  cacheDir: '../../node_modules/.vite-chart',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    lib: {
      entry: 'src/index.ts',
      name: 'MarketLabChart',
      formats: ['es', 'iife'],
      fileName: (format) => (format === 'es' ? 'marketlab-chart.js' : 'marketlab-chart.iife.js'),
    },
  },
});
