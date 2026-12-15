// Pack the package, install the tarball into a temporary project, and run the
// ESM and CommonJS smoke scripts there, exactly as a user would.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'pacekeeper-smoke-'));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

try {
  execFileSync(npm, ['pack', '--pack-destination', dir], { cwd: root, stdio: 'ignore' });
  const tarball = readdirSync(dir).find((f) => f.endsWith('.tgz'));
  if (tarball === undefined) throw new Error('npm pack produced no tarball');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'smoke', private: true }));
  execFileSync(npm, ['install', '--no-audit', '--no-fund', join(dir, tarball)], {
    cwd: dir,
    stdio: 'ignore',
  });
  for (const file of ['check.mjs', 'esm.mjs', 'cjs.cjs']) {
    copyFileSync(join(here, file), join(dir, file));
  }
  for (const file of ['esm.mjs', 'cjs.cjs']) {
    execFileSync(process.execPath, [file], { cwd: dir, stdio: 'inherit' });
  }

  // Typecheck the published declarations as a strict consumer would see them.
  copyFileSync(join(here, 'consumer.ts'), join(dir, 'consumer.ts'));
  copyFileSync(join(here, 'consumer.ts'), join(dir, 'consumer.mts'));
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        exactOptionalPropertyTypes: true,
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        types: [],
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        skipLibCheck: false,
        noEmit: true,
      },
      files: ['consumer.ts', 'consumer.mts'],
    }),
  );
  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tsc, '-p', dir], { cwd: dir, stdio: 'inherit' });
  console.log('types: ok');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
