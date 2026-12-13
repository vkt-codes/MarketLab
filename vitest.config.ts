import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Own cache, apart from the library and demo builds (suspected cause of a flaky runner load).
  cacheDir: 'node_modules/.vite-vitest',
  test: {
    include: ['smoke/**/*.test.ts', 'src/**/*.test.ts', 'packages/**/*.test.ts'],
  },
});
