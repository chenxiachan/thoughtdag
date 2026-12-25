import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const where = require('../runtime/agents/where.cjs');
const runtimePath = require.resolve('../runtime/agents/codex.cjs');
const message = (id, phase, text) => ({ type: 'agentMessage', id, phase, text });
const note = message('note', 'commentary', 'Checking files');
const answer = message('answer', 'final_answer', 'Two files found');
const turn = (items = []) => ({ id: 'current', status: 'completed', items });

// Feed the real JSON-RPC dispatcher a synthetic turn. No CLI, account or
// session files required. Notifications may arrive with the start reply.
async function replay(t, play, saved = null, { approval = false, legacy = false } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'thoughtdag-turn-'));
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
  });
  t.mock.method(where, 'locate', async () => ({ path: 'fake-cli' }));
  t.mock.method(where, 'childEnv', () => ({}));
  t.mock.method(where, 'spawnAgent', () => child);
  delete require.cache[runtimePath];
  const runtime = require(runtimePath).createCodexRuntime();
  t.after(() => { runtime.shutdown(); delete require.cache[runtimePath]; rmdirSync(cwd); });
  const threadId = 'thread';
  const send = (payload) => child.stdout.write(JSON.stringify(payload) + '\n');
  const emit = (method, params) => send({ method, params: { threadId, ...params } });
  const item = (item, turnId = 'current') => emit('item/completed', { item, turnId });
  const finish = (result = turn()) => emit('turn/completed', { turn: result });
  const queries = [];
  let start;
  child.stdin.on('data', (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (id === 'approval' && result?.decision === 'decline') { start(); return; }
    const reply = (result) => send({ id, result });
    switch (method) {
      case 'initialize': reply({}); break;
      case 'initialized': break;
      case 'thread/start': reply({ thread: { id: threadId } }); break;
      case 'turn/start':
        start = () => {
          reply({ turn: { id: 'current', status: 'inProgress' } });
          play({ item, emit, finish, stdout: child.stdout });
        };
        if (approval) send({ id: 'approval', method: 'item/fileChange/requestApproval', params: { threadId } });
        else start();
        break;
      case 'thread/turns/list':
        if (legacy) { send({ id, error: { message: 'method not found' } }); break; }
        queries.push(params.threadId);
        reply({ data: saved ? [saved] : [] });
        break;
      case 'thread/read':
        queries.push(params.threadId);
        reply({ thread: { id: threadId, turns: saved ? [saved] : [] } });
        break;
      default: send({ id, error: { message: 'unexpected method ' + method } });
    }
  });
  const events = [];
  let resolveEnd;
  const ended = new Promise((resolve) => { resolveEnd = resolve; });
  await runtime.run({ cwd, model: { id: 'model' }, prompt: 'Count files' }, ({ runId, event }) => {
    events.push(event);
    if (event.type === 'question') runtime.answer(runId, event.id, { confirmed: false });
    if (event.type === 'run_end') resolveEnd();
  });
  await ended;
  assert.equal(events.filter((e) => e.type === 'run_end').length, 1);
  return { end: events.at(-1), errors: events.filter((e) => e.type === 'run_error'), queries };
}

const options = { timeout: 5000 };
test('a turn snapshot supplies a missing final item', options, async (t) => {
  const { end, queries } = await replay(t, ({ item, finish }) => {
    item(note);
    finish(turn([note, answer]));
  });
  assert.deepEqual(end, { type: 'run_end', how: 'end', text: answer.text });
  assert.deepEqual(queries, []);
});

test('later progress and stale turn events cannot replace a final answer', options, async (t) => {
  const { end, queries } = await replay(t, ({ item, finish }) => {
    item(answer);
    item(message('other', 'final_answer', 'Another answer'), 'other');
    item(message('part', 'partial_answer', 'Progress'));
    finish();
  });
  assert.equal(end.text, answer.text);
  assert.deepEqual(queries, []);
});

test('an empty snapshot falls back to the exact saved turn', options, async (t) => {
  const { end, queries } = await replay(t, ({ item, finish }) => { item(note); finish(); }, turn([note, answer]));
  assert.equal(end.text, answer.text);
  assert.deepEqual(queries, ['thread']);
});

test('neither commentary nor a different saved turn is an answer', options, async (t) => {
  const { end, errors } = await replay(t, ({ item, finish }) => { item(note); finish(); }, { ...turn([answer]), id: 'other' });
  assert.equal(errors.length, 1);
  assert.deepEqual(end, { type: 'run_end', how: 'error', text: '' });
});

test('legacy unphased replies still work', options, async (t) => {
  const { end, queries } = await replay(t, ({ item, finish }) => { item(message('reply', null, 'Done')); finish(); });
  assert.equal(end.text, 'Done');
  assert.deepEqual(queries, []);
});

test('a legacy progress note followed by a tool is not an answer', options, async (t) => {
  const { end } = await replay(t, ({ item, finish }) => {
    item(message('reply', null, 'Checking files'));
    item({ type: 'commandExecution', id: 'tool', status: 'completed' });
    finish();
  });
  assert.equal(end.how, 'error');
});

test('older servers can supply the matching turn through thread/read', options, async (t) => {
  const { end } = await replay(t, ({ finish }) => finish(), turn([answer]), { legacy: true });
  assert.equal(end.text, answer.text);
});

test('a split UTF-8 final delta is kept separate from a preceding note', options, async (t) => {
  const { end } = await replay(t, ({ item, emit, finish, stdout }) => {
    item(note);
    emit('item/started', { turnId: 'current', item: message('a', 'final_answer', '') });
    const line = Buffer.from(JSON.stringify({ method: 'item/agentMessage/delta', params: {
      threadId: 'thread', turnId: 'current', itemId: 'a', delta: '文件',
    } }) + '\n');
    const split = line.indexOf('文') + 1;
    stdout.write(line.subarray(0, split));
    stdout.write(line.subarray(split));
    finish(turn([note]));
  });
  assert.equal(end.text, '文件');
});

test('approvals can be answered before turn/start returns', options, async (t) => {
  const { end } = await replay(t, ({ item, finish }) => { item(answer); finish(); }, null, { approval: true });
  assert.equal(end.text, answer.text);
});

test('interrupted runs keep the partial text without fetching history', options, async (t) => {
  const { end, queries } = await replay(t, ({ item, finish }) => {
    item(note);
    finish({ ...turn(), status: 'interrupted' });
  });
  assert.deepEqual(end, { type: 'run_end', how: 'aborted', text: note.text });
  assert.deepEqual(queries, []);
});
