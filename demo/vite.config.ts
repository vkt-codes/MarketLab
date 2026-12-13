import { resolve } from 'node:path';
import { defineConfig } from 'vite';

const stand = process.env.STAND_URL ?? 'http://127.0.0.1:8787';
const proxy = {
  '/api': { target: stand },
  '/ws': { target: stand.replace('http', 'ws'), ws: true },
};

// `--mode e2e` builds a separate copy for the browser tests, with a read-only test hook
// (window.__ml). The production build has no hook at all: the flag is a compile-time constant.
export default defineConfig(({ mode }) => ({
  root: import.meta.dirname,
  define: { __E2E__: JSON.stringify(mode === 'e2e') },
  cacheDir: resolve(import.meta.dirname, '../node_modules/.vite-demo'),
  // The built library is served as static files, so embed.html can load it with a plain <script>.
  publicDir: resolve(import.meta.dirname, '../packages/chart/dist'),
  build: {
    outDir: resolve(import.meta.dirname, mode === 'e2e' ? 'dist-e2e' : 'dist'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, 'index.html'),
        embed: resolve(import.meta.dirname, 'embed.html'),
      },
    },
  },
  // The demo stand (src/server/feed) serves /api and /ws; in Docker, Nginx does the same routing.
  server: { host: true, proxy },
  preview: { host: true, proxy },
}));
