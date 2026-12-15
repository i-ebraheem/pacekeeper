import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (file: string): string => fileURLToPath(new URL(`./src/${file}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@iebraheem\/pacekeeper\/fetch$/, replacement: src('fetch.ts') },
      { find: /^@iebraheem\/pacekeeper\/axios$/, replacement: src('axios.ts') },
      { find: /^@iebraheem\/pacekeeper$/, replacement: src('index.ts') },
    ],
  },
  test: {
    include: ['test/**/*.test.ts'],
    passWithNoTests: true,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      thresholds: { lines: 95, functions: 95, branches: 90 },
    },
  },
});
