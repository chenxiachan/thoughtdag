import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import { win32 } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const where = require('../runtime/agents/where.cjs');
const runtimePath = require.resolve('../runtime/agents/codex.cjs');
const family = 'OpenAI.Codex_2p2nqsd0c76g0';
const root = 'D:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.0_x64__2p2nqsd0c76g0';
const pkg = { PackageFamilyName: family, InstallLocation: root };
const dir = win32.join(root, 'app', 'resources');
const exe = win32.join(dir, 'codex.exe');

// Exercise discovery on every CI host, without a Windows Store installation or CLI.
function fixture(t, { platform = 'win32', cli = null, output = JSON.stringify(pkg), error = null, present = true } = {}) {
  const systemRoot = process.env.SystemRoot;
  process.env.SystemRoot = 'C:\\Windows';
  t.after(() => {
    if (systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = systemRoot;
    delete require.cache[runtimePath];
  });
  t.mock.method(os, 'platform', () => platform);
  t.mock.method(where, 'locate', async () => ({ path: cli, searched: ['bin'] }));
  const query = t.mock.method(childProcess, 'execFile', (_file, _args, _options, cb) => cb(error, output));
  const stat = t.mock.method(fs, 'stat', async () => ({ isFile: () => present }));
  delete require.cache[runtimePath];
  return { ...require(runtimePath), query, stat };
}

test('discovers the registered Codex package on a non-system drive', async (t) => {
  const { findCodex, query, stat } = fixture(t);
  assert.deepEqual(await findCodex(), { path: exe, searched: ['bin', dir] });
  assert.equal(stat.mock.calls[0].arguments[0], exe);
  const [file, args, options] = query.mock.calls[0].arguments;
  assert.equal(file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.ok(args.includes('-NonInteractive') && args.includes('-NoProfile'));
  assert.match(args.at(-1), /Get-AppxPackage -Name OpenAI\.Codex/);
  assert.ok(options.windowsHide && !options.shell && options.timeout > 0 && options.timeout <= 5000);
});

test('an existing CLI takes precedence over the Store', async (t) => {
  const cli = 'C:\\npm\\codex.cmd';
  const { findCodex, query } = fixture(t, { cli });
  assert.equal((await findCodex()).path, cli);
  assert.equal(query.mock.callCount(), 0);
});

test('concurrent lookups share a query and use only the matching package family', async (t) => {
  const other = { PackageFamilyName: 'OpenAI.Codex_other', InstallLocation: 'C:\\Other' };
  const { findCodex, query } = fixture(t, { output: JSON.stringify([other, pkg]) });
  const [first, second] = await Promise.all([findCodex(), findCodex()]);
  assert.equal(first.path, exe);
  assert.equal(second.path, exe);
  assert.equal(query.mock.callCount(), 1);
});

test('non-Windows hosts never start PowerShell', async (t) => {
  const { findCodex, query } = fixture(t, { platform: 'linux' });
  assert.deepEqual(await findCodex(), { path: null, searched: ['bin'] });
  assert.equal(query.mock.callCount(), 0);
});

for (const [name, options] of [
  ['PowerShell unavailable', { error: new Error('ENOENT') }],
  ['no package', { output: '' }],
  ['invalid output', { output: 'unexpected' }],
  ['different publisher', { output: JSON.stringify({ ...pkg, PackageFamilyName: 'OpenAI.Codex_other' }) }],
  ['relative location', { output: JSON.stringify({ ...pkg, InstallLocation: 'relative' }) }],
]) {
  test('reports no CLI when discovery fails: ' + name, async (t) => {
    const { findCodex, stat } = fixture(t, options);
    assert.deepEqual(await findCodex(), { path: null, searched: ['bin'] });
    assert.equal(stat.mock.callCount(), 0);
  });
}

test('a missing bundled executable is reported once per lookup and can be retried', async (t) => {
  const { createCodexRuntime, query, stat } = fixture(t, { present: false });
  const runtime = createCodexRuntime();
  t.after(() => runtime.shutdown());
  assert.deepEqual(await runtime.models(), { installed: false, models: [], default: null, searched: ['bin', dir] });
  assert.equal(query.mock.callCount(), 1);
  stat.mock.mockImplementation(async () => ({ isFile: () => true }));
  assert.equal(await runtime.available(), exe);
  assert.equal(query.mock.callCount(), 2);
});

test('an inaccessible package directory does not break the model picker', async (t) => {
  const { findCodex, stat } = fixture(t);
  stat.mock.mockImplementation(async () => { throw new Error('EACCES'); });
  assert.deepEqual(await findCodex(), { path: null, searched: ['bin', dir] });
});
