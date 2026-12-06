import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const runtimePath = require.resolve('../runtime/agents/codex.cjs');
const thread = { id: 'test-thread', sessionId: 'test-session', name: 'Named thread', forkedFromId: 'parent-thread' };

function fixture(t, { rejectFirstInitialize = false } = {}) {
  const root = realpathSync(tmpdir());
  const prefix = realpathSync(mkdtempSync(join(root, 'thoughtdag codex atlas ')));
  const starts = join(prefix, 'starts');
  const oldPath = process.env.PATH;
  const oldCodexHome = process.env.CODEX_HOME;
  process.env.PATH = `${prefix}${delimiter}${oldPath ?? ''}`;
  process.env.CODEX_HOME = prefix;
  let runtime;
  t.after(() => {
    runtime?.shutdown();
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldCodexHome;
    assert.equal(dirname(prefix), root);
    rmSync(prefix, { recursive: true, force: true });
  });

  let cli = join(prefix, 'codex');
  if (process.platform === 'win32') {
    const pkg = join(prefix, 'node_modules', '@openai', 'codex');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: { codex: 'cli.cjs' } }));
    writeFileSync(join(prefix, 'codex.cmd'), 'node "%~dp0node_modules\\@openai\\codex\\cli.cjs" %*\r\n');
    cli = join(pkg, 'cli.cjs');
  }
  writeFileSync(cli, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const readline = require('node:readline');
const starts = ${JSON.stringify(starts)};
const thread = ${JSON.stringify(thread)};
const rejectInitialize = ${rejectFirstInitialize} && !fs.existsSync(starts);
fs.appendFileSync(starts, process.pid + '\\n');
assert.deepEqual(process.argv.slice(2), ['app-server']);
let initialized = false;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (payload) => console.log(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
  if (method === 'initialize') {
    if (rejectInitialize) reply({ error: { code: -32603, message: 'initialize failed' } });
    else reply({ result: {} });
    return;
  }
  if (method === 'initialized') { initialized = true; return; }
  assert.equal(initialized, true);
  if (method === 'thread/list') {
    assert.deepEqual(params, { limit: 200 });
    reply({ result: { data: [thread] } });
  } else if (method === 'thread/read') {
    assert.deepEqual(params, { threadId: thread.id, includeTurns: true });
    reply({ result: { thread: { ...thread, turns: [] } } });
  } else if (method === 'model/list') {
    reply({ result: { data: [{ model: 'test-model', isDefault: true }] } });
  } else {
    assert.fail('unexpected request: ' + method);
  }
});
`, { mode: 0o755 });
  delete require.cache[runtimePath];
  runtime = require(runtimePath).createCodexRuntime();
  return { runtime, started: () => readFileSync(starts, 'utf8').trim().split('\n').length };
}

test('concurrent Atlas and model requests share one initialized Codex server', { timeout: 15000 }, async (t) => {
  const { runtime, started } = fixture(t);
  const [threads, detail, catalog] = await Promise.all([runtime.listThreads(), runtime.readThread(thread.id), runtime.models()]);
  assert.deepEqual(threads, [thread]);
  assert.deepEqual(detail, { ...thread, turns: [] });
  assert.equal(catalog.default, 'codex/test-model');
  assert.equal(started(), 1);
});

test('the next Atlas request starts a fresh server after initialization fails', { timeout: 15000 }, async (t) => {
  const { runtime, started } = fixture(t, { rejectFirstInitialize: true });
  await assert.rejects(runtime.listThreads(), /initialize failed/);
  assert.deepEqual(await runtime.listThreads(), [thread]);
  assert.equal(started(), 2);
});
