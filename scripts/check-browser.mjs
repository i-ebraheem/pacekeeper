// Bundle the built entry points for the browser and fail if anything
// Node-specific would be pulled in.
import { builtinModules } from 'node:module';
import { build } from 'esbuild';

const nodeBuiltins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const result = await build({
  entryPoints: ['dist/index.js', 'dist/fetch.js', 'dist/axios.js'],
  bundle: true,
  platform: 'browser',
  format: 'esm',
  write: false,
  minify: true, // drops comments, keeps real global references
  metafile: true,
  outdir: 'out',
  logLevel: 'silent',
});

const problems = [];
for (const [file, input] of Object.entries(result.metafile.inputs)) {
  for (const imp of input.imports) {
    if (imp.path.startsWith('node:') || nodeBuiltins.has(imp.path)) {
      problems.push(`${file} imports ${imp.path}`);
    }
  }
}
for (const output of result.outputFiles) {
  for (const name of ['process', 'Buffer']) {
    if (new RegExp(`\\b${name}\\b`).test(output.text)) {
      problems.push(`${output.path} references ${name}`);
    }
  }
}
// Minifying shortens class names; the names users see in logs must not change.
const minified = await build({
  stdin: {
    contents: `import { ClearedError, DisposedError, DroppedError, QueueFullError, TimeoutError } from './dist/index.js';
      export const names = [ClearedError, DisposedError, DroppedError, QueueFullError, TimeoutError].map((E) => new E('k', 1).name);`,
    resolveDir: '.',
  },
  bundle: true,
  platform: 'browser',
  format: 'esm',
  write: false,
  minify: true,
  logLevel: 'silent',
});
const source = encodeURIComponent(minified.outputFiles[0].text);
const { names } = await import(`data:text/javascript,${source}`);
const expected = 'ClearedError DisposedError DroppedError QueueFullError TimeoutError';
if (names.join(' ') !== expected) problems.push(`minified error names: ${names.join(' ')}`);
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('browser bundle: ok');
