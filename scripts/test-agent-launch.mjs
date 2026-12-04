import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import launcher from '../runtime/agents/where.cjs';

const windowsOnly = { skip: process.platform !== 'win32' };
const options = () => ({ env: launcher.childEnv(), timeout: 10000 });
const runFile = (file, args) => new Promise((resolveOutput, reject) => {
  launcher.execAgentFile(file, args, options(), (err, stdout) => {
    if (err) reject(err);
    else resolveOutput(stdout.trim());
  });
});

function installPackage(prefix, cli, pkg, entry) {
  const packageDir = join(prefix, 'node_modules', pkg);
  const target = join(packageDir, entry);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: pkg, bin: { [cli]: entry } }));
  return target;
}

function installFixture(t, cli, pkg, entry, shimBase = '%dp0%\\') {
  const root = realpathSync(tmpdir());
  const prefix = realpathSync(mkdtempSync(join(root, 'thoughtdag agent & ')));
  t.after(() => {
    assert.equal(dirname(prefix), root);
    rmSync(prefix, { recursive: true, force: true });
  });
  const shim = join(prefix, `${cli}.cmd`);
  const target = installPackage(prefix, cli, pkg, entry);
  const relativeTarget = ['node_modules', pkg, entry].join('/').replaceAll('/', '\\');
  writeFileSync(shim, `@exit /b 71\r\n"${shimBase}${relativeTarget}" %*\r\n`);
  return { prefix, shim, target };
}

test('runs a native executable directly', async () => {
  assert.equal(await runFile(process.execPath, ['--version']), process.version);
});

test('bypasses the Pi npm shim and preserves literal arguments', windowsOnly, async (t) => {
  const { shim, target } = installFixture(t, 'pi', '@earendil-works/pi-coding-agent', 'dist/cli.js');
  writeFileSync(target, 'console.log(JSON.stringify(process.argv.slice(2)));');
  const args = ['a path with spaces', 'a & b', 'a | b', '%USERPROFILE%', 'say "hello"'];
  assert.deepEqual(JSON.parse(await runFile(shim, args)), args);

  const child = launcher.spawnAgent(shim, args, { ...options(), stdio: ['ignore', 'pipe', 'ignore'] });
  assert.equal(basename(child.spawnfile).toLowerCase(), 'node.exe');
  assert.deepEqual(child.spawnargs.slice(1), [target, ...args]);
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  assert.deepEqual(await once(child, 'close'), [0, null]);
  assert.deepEqual(JSON.parse(stdout), args);
});

test('follows the Pi shim when both npm packages are installed', windowsOnly, async (t) => {
  const { prefix, shim, target } = installFixture(t, 'pi', '@mariozechner/pi-coding-agent', 'dist/cli.js', '%~dp0');
  const other = installPackage(prefix, 'pi', '@earendil-works/pi-coding-agent', 'dist/cli.js');
  writeFileSync(target, 'console.log("selected package");');
  writeFileSync(other, 'console.log("other package");');
  assert.equal(await runFile(shim, []), 'selected package');
});

test('uses the native npm entry for Claude Code', windowsOnly, async (t) => {
  const { shim, target } = installFixture(t, 'claude', '@anthropic-ai/claude-code', 'bin/claude.exe');
  copyFileSync(process.execPath, target);
  assert.equal(await runFile(shim, ['--version']), process.version);
});

test('uses the Codex platform binary when installed', { skip: process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch) }, async (t) => {
  const { prefix, shim, target } = installFixture(t, 'codex', '@openai/codex', 'bin/codex.js');
  writeFileSync(target, 'process.exitCode = 71;');
  const platformPackage = `@openai/codex-win32-${process.arch}`;
  const architecture = process.arch === 'x64' ? 'x86_64' : 'aarch64';
  const packageDir = join(prefix, 'node_modules', platformPackage);
  const binary = join(packageDir, 'vendor', `${architecture}-pc-windows-msvc`, 'bin', 'codex.exe');
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: platformPackage }));
  copyFileSync(process.execPath, binary);
  assert.equal(await runFile(shim, ['--version']), process.version);
});

test('reports an npm shim that has no supported package entry', windowsOnly, (t) => {
  const { shim } = installFixture(t, 'pi', '@earendil-works/pi-coding-agent', 'missing.js');
  assert.throws(() => launcher.spawnAgent(shim, [], options()), /no supported npm executable or JavaScript entry/);
});

test('rejects a shim whose target disagrees with the package manifest', windowsOnly, (t) => {
  const { shim, target } = installFixture(t, 'pi', '@earendil-works/pi-coding-agent', 'dist/cli.js');
  writeFileSync(target, 'process.exitCode = 71;');
  writeFileSync(shim, '"%~dp0node_modules\\@earendil-works\\pi-coding-agent\\different.js" %*\r\n');
  assert.throws(() => launcher.spawnAgent(shim, [], options()), /no supported npm executable or JavaScript entry/);
});
