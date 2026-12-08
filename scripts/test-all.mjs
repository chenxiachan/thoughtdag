#!/usr/bin/env node
// Every test:* script in package.json, one after another: the run before a
// release. A new test joins by being registered there, so nothing is listed
// here. Each entry is `node <args>` and runs on this same node, no shell.
// test:background and test:harness-workspace load the built plugin
// (dsh/lib), so a fresh clone runs `npm run dsh:build` first.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const names = Object.keys(scripts).filter((n) => n.startsWith('test:') && n !== 'test:all');
const failed = [];
for (const name of names) {
  const [bin, ...args] = scripts[name].trim().split(/\s+/);
  const t0 = Date.now();
  const r = bin === 'node'
    ? spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
    : { status: 1, stdout: '', stderr: `test-all runs node scripts only, got: ${scripts[name]}\n` };
  const ok = r.status === 0;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  if (!ok) {
    failed.push(name);
    process.stdout.write(String(r.stdout ?? '').slice(-4000));
    process.stderr.write(String(r.stderr ?? r.error ?? '').slice(-4000));
  }
}
console.log(`\n${names.length - failed.length}/${names.length} passed${failed.length ? `; failed: ${failed.join(', ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
