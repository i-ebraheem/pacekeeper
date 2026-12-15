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
} finally {
  rmSync(dir, { recursive: true, force: true });
}
