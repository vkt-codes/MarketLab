import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['smoke/**/*.test.ts', 'src/**/*.test.ts', 'packages/**/*.test.ts'],
  },
});
