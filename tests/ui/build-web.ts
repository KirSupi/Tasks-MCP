import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

export default function buildWeb() {
  const cwd = resolve(import.meta.dirname, '..', '..');
  execFileSync(process.execPath, [
    'node_modules/vite/bin/vite.js', 'build', 'web', '--outDir', '../dist/web', '--emptyOutDir',
  ], { cwd, stdio: 'inherit' });
}
