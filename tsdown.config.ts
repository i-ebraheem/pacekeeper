import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts', 'src/fetch.ts', 'src/axios.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  platform: 'neutral',
  target: 'es2022',
  // No source maps: the output is unminified and readable, and maps with
  // embedded sources would double the package size.
  sourcemap: false,
  clean: true,
  tsconfig: 'tsconfig.json',
  outExtensions: ({ format }) =>
    format === 'cjs' ? { js: '.cjs', dts: '.d.cts' } : { js: '.js', dts: '.d.ts' },
  // `Pacer` declares `[Symbol.asyncDispose]`. Without this directive, a
  // consumer whose `lib` predates ESNext (and who has no @types/node or
  // skipLibCheck) gets an error inside our declarations. The bundler drops
  // triple-slash directives written in the sources, so add it here.
  banner: ({ fileName }) =>
    /^index\.d\.c?ts$/.test(fileName)
      ? { dts: '/// <reference lib="esnext.disposable" />' }
      : undefined,
});
