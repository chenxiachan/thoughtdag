#!/usr/bin/env node
// Comprehensive test suite for the Antigravity CLI (`agy`) runtime (M4 F10-F12):
//   1. Binary discovery, stdout-only `models()` parsing, auth error handling
//   2. Streaming events, image materialization, large-prompt stdin fallback,
//      dual exit-code + result.status verification, fs_changes
//   3. Permission flags (`ask`, `auto`, `allow`, `guard.allow`)
//   4. Process-group `abort()`, `answer() === false`, idle watchdog, `shutdown()`
//   5. `http.cjs` & `terminal.cjs` registration
//   6. Frontend `agent-runtime.ts` (`agentOutbound`, `agentCallStream`, `siblingClaimed`,
//      `pi`/`codex`/`claude-code` regression safety)
//   7. Optional live smoke test when `TD_TEST_LIVE_AGY=1`
//
// Run: node scripts/test-agy-runtime.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
let failures = 0;
let checks = 0;
const ok = (name, cond, extra = '') => {
  checks++;
  if (!cond) failures++;
  console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
};

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'tdag-agy-')));
const origHome = process.env.HOME;
const origPath = process.env.PATH;

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

try {
  const { createAgyRuntime, findAgy } = require(join(ROOT, 'runtime/agents/agy.cjs'));
  const { PROGRAMS } = require(join(ROOT, 'runtime/terminal.cjs'));
  const { createAgentsHttp } = require(join(ROOT, 'runtime/agents/http.cjs'));

  // ── 1. Missing binary ──
  const missingRt = createAgyRuntime({
    locateBin: async () => ({ path: null, searched: ['/mock/bin', '/mock/local/bin'] }),
  });
  const missingAvail = await missingRt.available();
  const missingModels = await missingRt.models();
  ok('missing binary: available() is null', missingAvail === null);
  ok(
    'missing binary: models() returns installed: false without crashing',
    missingModels.installed === false && Array.isArray(missingModels.models) && missingModels.models.length === 0 && missingModels.default === null && missingModels.searched?.length === 2,
    JSON.stringify(missingModels),
  );
  let missingRunErr = false;
  try {
    await missingRt.run({ cwd: tmp, prompt: 'hi' }, () => {});
  } catch {
    missingRunErr = true;
  }
  ok('missing binary: run() rejects cleanly', missingRunErr);
  missingRt.shutdown();

  // ── Mock `agy` setup ──
  const binDir = join(tmp, 'bin');
  const homeDir = join(tmp, 'home');
  const workDir = join(tmp, 'work');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const mockBin = join(binDir, 'agy');
  const captureFile = join(tmp, 'capture.json');
  const childPidFile = join(tmp, 'child.pid');
  const CONV_1 = '11111111-1111-4111-8111-111111111111';
  const CONV_2 = '22222222-2222-4222-8222-222222222222';

  const mockScript = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const mode = process.env.MOCK_AGY_MODE || 'normal';

if (args[0] === 'models') {
  process.stderr.write('\\r\\x1b[2K⠋ Fetching available models...\\n');
  if (mode === 'models-auth-fail') {
    process.stderr.write('Error: timed out waiting for authentication\\n');
    process.exit(1);
  }
  process.stdout.write([
    'gemini-4-neon-low\\tGemini 4 Neon (Low)',
    'gemini-4-hydrogen-xhigh\\tGemini 4 Hydrogen (XHigh)',
    'claude-sonnet-5-5-medium\\tClaude Sonnet 5.5 (Medium)',
  ].join('\\n') + '\\n');
  process.exit(0);
}

if (args.includes('/model') && args.includes('--output-format')) {
  if (mode === 'model-cmd-fail') {
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    response: 'Active model',
    command: { name: 'model', data: { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' } },
  }) + '\\n');
  process.exit(0);
}

const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const record = (extra = {}) => fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ args, cwd: process.cwd(), ...extra }));

if (args.includes('--input-format')) {
  if (mode === 'early-exit-epipe') {
    process.stderr.write('Error: auth failure before reading stdin\\n');
    process.exit(1);
  }
  const stdinChunks = [];
  process.stdin.on('data', (c) => { stdinChunks.push(c); });
  process.stdin.on('end', () => {
    const stdinBuf = Buffer.concat(stdinChunks).toString('utf8');
    record({ stdin: stdinBuf });
    out({ event: 'init', conversation_id: ${JSON.stringify(CONV_1)}, init: { conversation_id: ${JSON.stringify(CONV_1)}, model: 'gemini-4-neon-low' } });
    out({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'large-ok' } });
    out({ event: 'result', result: { conversation_id: ${JSON.stringify(CONV_1)}, status: 'SUCCESS', response: 'large-ok' } });
    process.exit(0);
  });
  return;
}

record();

if (mode === 'hang-with-child') {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
  out({ event: 'init', conversation_id: ${JSON.stringify(CONV_1)}, init: { conversation_id: ${JSON.stringify(CONV_1)} } });
  setInterval(() => {}, 1000);
  return;
}

if (mode === 'idle-hang') {
  out({ event: 'init', conversation_id: ${JSON.stringify(CONV_1)}, init: { conversation_id: ${JSON.stringify(CONV_1)} } });
  setInterval(() => {}, 1000);
  return;
}

const cid = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : ${JSON.stringify(CONV_1)};
out({ event: 'init', conversation_id: cid, init: { conversation_id: cid, model: 'gemini-4-neon-low' } });

if (mode === 'result-error-exit0') {
  out({ event: 'result', result: { conversation_id: cid, status: 'ERROR', error: 'network interrupted', response: 'partial' } });
  process.exit(0);
}

if (mode === 'result-success-exit1') {
  out({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'hi' } });
  out({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'hi' } });
  process.stderr.write('unexpected crash after result\\n');
  process.exit(1);
}

if (mode === 'no-result-exit0') {
  out({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'incomplete' } });
  process.exit(0);
}

if (mode === 'utf8-split') {
  const sample = '你好🚀世界';
  const line = Buffer.from(JSON.stringify({
    event: 'step_update',
    step_update: { step_type: 'agent_response', text_delta: sample },
  }) + '\\n', 'utf8');
  const idx = line.indexOf(Buffer.from(sample, 'utf8'));
  // Split mid-UTF-8-sequence: byte 1 of '你' (idx + 1) and byte 2 of '🚀' (idx + 8)
  process.stdout.write(line.subarray(0, idx + 1));
  setTimeout(() => {
    process.stdout.write(line.subarray(idx + 1, idx + 8));
    setTimeout(() => {
      process.stdout.write(line.subarray(idx + 8));
      out({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: sample } });
      process.exit(0);
    }, 15);
  }, 15);
  return;
}

if (mode === 'step-aliases') {
  out({ event: 'step_update', step_update: { step_index: 0, step_type: 'thinking', state: 'streaming', thinking_delta: 'alias thinking' } });
  out({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool_call', state: 'running', tool_info: { call_id: 'tc-alias-1', name: 'view_file', args: { path: 'b.txt' } } } });
  out({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool_call', state: 'completed', tool_info: { call_id: 'tc-alias-1', name: 'view_file', result: 'alias ok', is_error: false } } });
  out({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool_call', state: 'failed', tool_info: { name: 'run_command', args: { cmd: 'bad' }, result: 'alias fail', is_error: true } } });
  out({ event: 'step_update', step_update: { step_index: 3, step_type: 'model_response', state: 'streaming', text_delta: 'Alias reply' } });
  out({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'Alias reply' } });
  process.exit(0);
}

if (mode === 'empty-error-fields') {
  out({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', state: 'DONE', tool_name: 'read_file', tool_info: { call_id: 'tc-empty-1', name: 'read_file', error: '', output: 'EXPECTED_OUTPUT_CASE_1' } } });
  out({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'DONE', tool_name: 'read_file', tool_info: { call_id: 'tc-empty-2', name: 'read_file', error: { message: '' }, result: 'EXPECTED_RESULT_CASE_2' } } });
  out({ event: 'step_update', step_update: { step_index: 3, step_type: 'tool', state: 'DONE', tool_name: 'read_file', tool_info: { call_id: 'tc-empty-3', name: 'read_file', error: '   ', output: 'EXPECTED_WHITESPACE_CASE_3' } } });
  out({ event: 'step_update', step_update: { step_index: 4, step_type: 'tool', state: 'ERROR', tool_name: 'run_command', tool_info: { call_id: 'tc-empty-4', name: 'run_command', error: { message: '   ' }, output: 'STDERR_FALLBACK' } } });
  out({ event: 'step_update', step_update: { step_index: 5, step_type: 'tool', state: 'DONE', tool_name: 'run_command', tool_info: { call_id: 'tc-real-5', name: 'run_command', error: { message: 'real err' }, output: 'ignored' } } });
  out({ event: 'step_update', step_update: { step_index: 6, step_type: 'tool', state: 'DONE', tool_name: 'run_command', tool_info: { call_id: 'tc-err-obj-6', name: 'run_command', error: { detail: 'real detail' }, output: 'ignored' } } });
  out({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'empty-err-ok' } });
  process.exit(0);
}

if (mode === 'create-file') {
  fs.writeFileSync(path.join(process.cwd(), 'created-by-agy.txt'), 'hello');
}

out({ event: 'step_update', step_update: { step_type: 'agent_response', thinking_delta: 'let me check' } });
out({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { path: 'a.txt' } } } });
out({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', state: 'DONE', tool_name: 'read_file', tool_info: { name: 'read_file', output: 'file contents' } } });
out({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'ERROR', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { command: 'false' }, error: { message: 'exit 1' } } } });
out({ event: 'step_update', step_update: { step_index: 3, step_type: 'subagent', state: 'ACTIVE', tool_name: 'invoke_subagent', subagent_info: { subagents: [{ type_name: 'explorer', conversation_id: 'sub-1' }] } } });
out({ event: 'step_update', step_update: { step_index: 3, step_type: 'subagent', state: 'DONE', tool_name: 'invoke_subagent', tool_info: { output: 'sub done' } } });
out({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Hello ' } });
out({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'world' } });
out({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'Hello world' } });
process.exit(0);
`;
  writeFileSync(mockBin, mockScript);
  chmodSync(mockBin, 0o755);
  process.env.HOME = homeDir;
  process.env.PATH = `${binDir}:${origPath}`;

  const rt = createAgyRuntime({ locateBin: async () => ({ path: mockBin, searched: [binDir] }) });

  // ── 2. Installed models() parsing & auth error ──
  const cat = await rt.models();
  ok(
    'models() parses stdout only and ignores stderr spinner',
    cat.installed === true && cat.models.length === 3 && cat.models[0].id === 'gemini-4-neon-low' && cat.models[0].name === 'Gemini 4 Neon (Low)',
    JSON.stringify(cat),
  );
  ok(
    'models() sets efforts: [], defaultEffort: null, provider: agy, reasoning/vision true',
    cat.models.every((m) => m.provider === 'agy' && Array.isArray(m.efforts) && m.efforts.length === 0 && m.defaultEffort === null && m.reasoning === true && m.vision === true),
  );
  ok('models() resolves default from /model JSON', cat.default === 'agy/agy/gemini-4-hydrogen-xhigh', cat.default);

  process.env.MOCK_AGY_MODE = 'model-cmd-fail';
  const catFallback = await rt.models();
  ok('models() falls back to first model when /model fails', catFallback.installed === true && catFallback.default === 'agy/agy/gemini-4-neon-low', catFallback.default);

  process.env.MOCK_AGY_MODE = 'models-auth-fail';
  const catErr = await rt.models();
  ok(
    'models() returns installed: true, models: [], error on auth failure',
    catErr.installed === true && catErr.models.length === 0 && catErr.default === null && /authentication/i.test(catErr.error ?? ''),
    JSON.stringify(catErr),
  );
  delete process.env.MOCK_AGY_MODE;

  const runTurn = (req, extraEnv = {}) => new Promise((resolve, reject) => {
    for (const [k, v] of Object.entries(extraEnv)) process.env[k] = v;
    const events = [];
    let runIdOut = '';
    rt.run({ cwd: workDir, prompt: 'test prompt', model: { provider: 'agy', id: 'gemini-4-neon-low' }, ...req }, ({ runId, event }) => {
      runIdOut = runId;
      events.push(event);
      if (event.type === 'run_end') {
        for (const k of Object.keys(extraEnv)) delete process.env[k];
        resolve({ runId: runIdOut, events, capture: existsSync(captureFile) ? JSON.parse(readFileSync(captureFile, 'utf8')) : null });
      }
    }).catch((err) => {
      for (const k of Object.keys(extraEnv)) delete process.env[k];
      reject(err);
    });
  });

  // ── 3. Streaming, tool, subagent, fs_changes, images, no text duplication ──
  const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const t1 = await runTurn({
    prompt: 'create file and inspect image',
    effort: 'max', // must NEVER be passed to agy
    images: [{ type: 'image', data: png1x1, mimeType: 'image/png' }],
  }, { MOCK_AGY_MODE: 'create-file' });

  ok('run() spawns inside req.cwd and omits --cwd / --effort', t1.capture?.cwd === workDir && !t1.capture.args.includes('--cwd') && !t1.capture.args.includes('--effort'), JSON.stringify(t1.capture?.args));
  ok('run() passes --print, --output-format stream-json, --disable-slash-commands, --model',
    t1.capture.args.includes('--print') && t1.capture.args.includes('--output-format') && t1.capture.args.includes('stream-json') && t1.capture.args.includes('--disable-slash-commands') && t1.capture.args.includes('--model'));
  ok('run() emits session event', t1.events.some((e) => e.type === 'session' && e.sessionId === CONV_1));
  ok('run() emits thinking_delta and text_delta without duplicating result.response',
    t1.events.some((e) => e.type === 'message_update' && e.assistantMessageEvent?.type === 'thinking_delta')
    && t1.events.find((e) => e.type === 'run_end')?.text === 'Hello world',
    JSON.stringify(t1.events.find((e) => e.type === 'run_end')));
  ok('run() maps tool ACTIVE->DONE and ERROR accurately',
    t1.events.some((e) => e.type === 'tool_execution_start' && e.toolName === 'read_file')
    && t1.events.some((e) => e.type === 'tool_execution_end' && e.toolName === 'read_file' && e.isError === false)
    && t1.events.some((e) => e.type === 'tool_execution_end' && e.toolName === 'run_command' && e.isError === true));
  ok('run() maps subagent step_update with subagents metadata',
    t1.events.some((e) => e.type === 'tool_execution_start' && e.toolName === 'invoke_subagent' && /explorer:sub-1/.test(e.args?.subagents ?? '')));
  const fsEv = t1.events.find((e) => e.type === 'fs_changes');
  ok('run() emits fs_changes for created file and ignores .thoughtdag/materials',
    !!fsEv && fsEv.added.some((p) => p.endsWith('created-by-agy.txt')) && !fsEv.added.some((p) => p.includes('.thoughtdag')),
    JSON.stringify(fsEv));
  const promptArg = t1.capture.args[t1.capture.args.indexOf('--print') + 1] ?? '';
  ok('req.images materialized under .thoughtdag/materials and referenced in prompt',
    promptArg.includes(join(workDir, '.thoughtdag', 'materials')) && existsSync(join(workDir, '.thoughtdag', 'materials')));

  // Regression: multi-byte UTF-8 sequence split across stdout chunks
  const tUtf8 = await runTurn({}, { MOCK_AGY_MODE: 'utf8-split' });
  const utf8Deltas = tUtf8.events
    .filter((e) => e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta')
    .map((e) => e.assistantMessageEvent.delta)
    .join('');
  const utf8End = tUtf8.events.find((e) => e.type === 'run_end');
  ok(
    'run() decodes split multi-byte UTF-8 stdout chunks without U+FFFD corruption',
    utf8End?.how === 'end'
      && utf8Deltas === '你好🚀世界'
      && utf8End?.text === '你好🚀世界'
      && !utf8Deltas.includes('\uFFFD')
      && !String(utf8End?.text || '').includes('\uFFFD'),
    JSON.stringify({ utf8Deltas, utf8End }),
  );

  // Step update aliases (`thinking` / `tool_call` / `model_response`)
  const tAliases = await runTurn({}, { MOCK_AGY_MODE: 'step-aliases' });
  const aliasStart1 = tAliases.events.find((e) => e.type === 'tool_execution_start' && e.toolCallId === 'tc-alias-1');
  const aliasEnd1 = tAliases.events.find((e) => e.type === 'tool_execution_end' && e.toolCallId === 'tc-alias-1');
  const aliasEnd2 = tAliases.events.find((e) => e.type === 'tool_execution_end' && e.toolName === 'run_command');
  ok('run() parses step_update aliases (thinking, tool_call running/completed/failed, model_response)',
    tAliases.events.some((e) => e.type === 'message_update' && e.assistantMessageEvent?.type === 'thinking_delta' && e.assistantMessageEvent.delta === 'alias thinking')
    && aliasStart1?.toolName === 'view_file' && aliasStart1?.args?.path === 'b.txt'
    && aliasEnd1?.result === 'alias ok' && aliasEnd1?.isError === false
    && aliasEnd2?.toolCallId === `${CONV_1}-step-2` && aliasEnd2?.result === 'alias fail' && aliasEnd2?.isError === true
    && tAliases.events.some((e) => e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta' && e.assistantMessageEvent.delta === 'Alias reply')
    && tAliases.events.find((e) => e.type === 'run_end')?.text === 'Alias reply',
    JSON.stringify(tAliases.events));

  // Tier-5 regression: empty/whitespace tool_info.error must NOT shadow output/result
  const tEmptyErr = await runTurn({}, { MOCK_AGY_MODE: 'empty-error-fields' });
  const ee1 = tEmptyErr.events.find((e) => e.type === 'tool_execution_end' && e.toolCallId === 'tc-empty-1');
  const ee2 = tEmptyErr.events.find((e) => e.type === 'tool_execution_end' && e.toolCallId === 'tc-empty-2');
  const ee3 = tEmptyErr.events.find((e) => e.type === 'tool_execution_end' && e.toolCallId === 'tc-empty-3');
  const ee4 = tEmptyErr.events.find((e) => e.type === 'tool_execution_end' && e.toolCallId === 'tc-empty-4');
  const ee5 = tEmptyErr.events.find((e) => e.type === 'tool_execution_end' && e.toolCallId === 'tc-real-5');
  const ee6 = tEmptyErr.events.find((e) => e.type === 'tool_execution_end' && e.toolCallId === 'tc-err-obj-6');
  ok(
    'run() empty/whitespace tool_info.error falls through to output/result while real errors surface',
    ee1?.result === 'EXPECTED_OUTPUT_CASE_1' && ee1?.isError === false
      && ee2?.result === 'EXPECTED_RESULT_CASE_2' && ee2?.isError === false
      && ee3?.result === 'EXPECTED_WHITESPACE_CASE_3' && ee3?.isError === false
      && ee4?.result === 'STDERR_FALLBACK' && ee4?.isError === true
      && ee5?.result === 'real err' && ee5?.isError === true
      && ee6?.result === '{"detail":"real detail"}' && ee6?.isError === true,
    JSON.stringify({ ee1, ee2, ee3, ee4, ee5, ee6 }),
  );

  // ── 4. Multi-turn resume (--conversation) & large prompt stdin fallback ──
  const tResumeId = await runTurn({ sessionId: CONV_2 });
  ok('run() passes --conversation from req.sessionId',
    tResumeId.capture.args.includes('--conversation') && tResumeId.capture.args[tResumeId.capture.args.indexOf('--conversation') + 1] === CONV_2);

  const tResumeNonUuid = await runTurn({ sessionId: 'conv-turn-1' });
  ok('run() passes non-UUID safe req.sessionId to --conversation',
    tResumeNonUuid.capture.args.includes('--conversation') && tResumeNonUuid.capture.args[tResumeNonUuid.capture.args.indexOf('--conversation') + 1] === 'conv-turn-1',
    JSON.stringify(tResumeNonUuid.capture.args));

  for (const badId of ['-flag', 'foo/../bar', 'has space']) {
    const tBadId = await runTurn({ sessionId: badId });
    ok(`run() rejects unsafe req.sessionId (${JSON.stringify(badId)})`,
      !tBadId.capture.args.includes('--conversation'),
      JSON.stringify(tBadId.capture.args));
  }

  const tResumePath = await runTurn({ sessionPath: `/home/user/.gemini/antigravity-cli/brain/${CONV_2}/.system_generated/logs/transcript.jsonl` });
  ok('run() extracts UUID from req.sessionPath for --conversation',
    tResumePath.capture.args.includes('--conversation') && tResumePath.capture.args[tResumePath.capture.args.indexOf('--conversation') + 1] === CONV_2);

  const bigPrompt = 'x'.repeat(20000);
  const tLarge = await runTurn({ prompt: bigPrompt });
  ok('large prompt (>16KiB) uses --input-format stream-json instead of --print',
    !tLarge.capture.args.includes('--print') && tLarge.capture.args.includes('--input-format') && tLarge.capture.args[tLarge.capture.args.indexOf('--input-format') + 1] === 'stream-json'
    && JSON.parse(tLarge.capture.stdin.trim()).message?.content === bigPrompt
    && tLarge.events.find((e) => e.type === 'run_end')?.text === 'large-ok');

  const hugePrompt = 'y'.repeat(300000);
  const tEpipe = await runTurn({ prompt: hugePrompt }, { MOCK_AGY_MODE: 'early-exit-epipe' });
  ok(
    'large prompt (>256KiB) immediate exit without reading stdin survives EPIPE and emits run_error + run_end(error)',
    tEpipe.events.some((e) => e.type === 'run_error' && /auth failure before reading stdin/.test(e.message))
      && tEpipe.events.find((e) => e.type === 'run_end')?.how === 'error',
    JSON.stringify(tEpipe.events),
  );

  // Oversized canvas prompt (>120KiB) with inlined PDFs: offload PDFs to disk while preserving full Q&A + question
  const pdfChunk = Array.from({ length: 1200 }, (_, i) => `Line ${i + 1}: polymer hydration molecular dynamics simulation text.`).join('\n');
  const pdfCanvasPrompt = [
    '[ThoughtDAG canvas context] The question that follows was asked from a ThoughtDAG canvas. Treat the material below as the conversation so far; answer the question at the end.',
    'The conversation the canvas wired into this question, oldest first:',
    `[user]\n[PDF: Paper-1.pdf]\n${pdfChunk}`,
    `[user]\n[PDF: Paper-2.pdf]\n${pdfChunk}`,
    `[user]\n[PDF: Paper-3.pdf]\n${pdfChunk}`,
    '[user]\nPrior conversation question about hydration shell.',
    '[assistant]\nPrior conversation answer explaining protein orientation effects.',
    "The canvas's materials are also on disk, readable with your tools, under /tmp/materials:\n- Paper-1.pdf\n- Paper-2.pdf\n- Paper-3.pdf",
    '---',
    'FINAL_USER_QUESTION_MARKER: Which innovation angle should we refine?',
  ].join('\n\n');
  const tPdfOffload = await runTurn({ prompt: pdfCanvasPrompt });
  const sentPdfPrompt = tPdfOffload.capture.args.includes('--print')
    ? tPdfOffload.capture.args[tPdfOffload.capture.args.indexOf('--print') + 1]
    : JSON.parse(tPdfOffload.capture.stdin.trim()).message?.content;
  const ctxPathMatch = sentPdfPrompt.match(/saved in ([^\s]+agy-context-[0-9a-f]+\.md) \(lines (\d+)-(\d+)\)/);
  const ctxFileExists = !!(ctxPathMatch && existsSync(ctxPathMatch[1]));
  const ctxFileText = ctxFileExists ? readFileSync(ctxPathMatch[1], 'utf8') : '';
  const ctxLineAtStart = ctxPathMatch ? ctxFileText.split('\n')[Number(ctxPathMatch[2]) - 1] : '';
  const noSpuriousFsChange = !tPdfOffload.events.some((e) => e.type === 'fs_changes' && (e.added || []).some((f) => f.includes('agy-context-')));
  ok(
    'oversized PDF-heavy prompt (>120KiB) offloads PDF blocks to disk, keeps Q&A + question intact, and stays <120KiB',
    Buffer.byteLength(pdfCanvasPrompt, 'utf8') > 200 * 1024
      && Buffer.byteLength(sentPdfPrompt, 'utf8') <= 120 * 1024
      && sentPdfPrompt.includes('Prior conversation question about hydration shell.')
      && sentPdfPrompt.includes('Prior conversation answer explaining protein orientation effects.')
      && sentPdfPrompt.includes('FINAL_USER_QUESTION_MARKER: Which innovation angle should we refine?')
      && ctxFileExists
      && ctxFileText === pdfCanvasPrompt
      && ctxLineAtStart === '[user]'
      && noSpuriousFsChange,
    `sentBytes=${Buffer.byteLength(sentPdfPrompt, 'utf8')} ctxExists=${ctxFileExists} lineAtStart=${JSON.stringify(ctxLineAtStart)}`,
  );

  // Oversized pure-text CJK prompt (>120KiB without PDFs): Pass 2 head+tail fallback preserves UTF-8 & final question
  const cjkBlock = '中文长对话上下文测试内容，验证多字节字符截断不会产生乱码。'.repeat(3000);
  const cjkPrompt = `HEAD_INSTRUCTION_MARKER\n\n${cjkBlock}\n\n---\n\nTAIL_CJK_QUESTION_MARKER：请基于完整上下文回答`;
  const tCjkOffload = await runTurn({ prompt: cjkPrompt });
  const sentCjkPrompt = JSON.parse(tCjkOffload.capture.stdin.trim()).message?.content;
  ok(
    'oversized pure-text CJK prompt falls back to UTF-8-safe head+tail under 125KiB preserving question',
    Buffer.byteLength(cjkPrompt, 'utf8') > 200 * 1024
      && Buffer.byteLength(sentCjkPrompt, 'utf8') <= 125 * 1024
      && !sentCjkPrompt.includes('\uFFFD')
      && sentCjkPrompt.includes('HEAD_INSTRUCTION_MARKER')
      && sentCjkPrompt.includes('TAIL_CJK_QUESTION_MARKER：请基于完整上下文回答'),
    `sentBytes=${Buffer.byteLength(sentCjkPrompt, 'utf8')}`,
  );

  // ── 5. Dual exit-code + result.status verification ──
  const tResErr = await runTurn({}, { MOCK_AGY_MODE: 'result-error-exit0' });
  ok('exit 0 + result.status ERROR -> run_error + run_end(error)',
    tResErr.events.some((e) => e.type === 'run_error' && /network interrupted/.test(e.message))
    && tResErr.events.find((e) => e.type === 'run_end')?.how === 'error');

  const tExit1 = await runTurn({}, { MOCK_AGY_MODE: 'result-success-exit1' });
  ok('exit 1 + result.status SUCCESS -> run_error + run_end(error)',
    tExit1.events.some((e) => e.type === 'run_error')
    && tExit1.events.find((e) => e.type === 'run_end')?.how === 'error');

  const tNoRes = await runTurn({}, { MOCK_AGY_MODE: 'no-result-exit0' });
  ok('exit 0 without result event -> run_error + run_end(error)',
    tNoRes.events.some((e) => e.type === 'run_error' && /without a result/.test(e.message))
    && tNoRes.events.find((e) => e.type === 'run_end')?.how === 'error');

  // ── 6. Guard permission mapping ──
  const tdDir = join(workDir, '.thoughtdag');
  mkdirSync(tdDir, { recursive: true });
  writeFileSync(join(tdDir, 'guard.json'), JSON.stringify({ mode: 'ask', allow: ['/extra/dir'] }));
  const tAsk = await runTurn({});
  ok('guard ask -> --sandbox + --add-dir',
    tAsk.capture.args.includes('--sandbox') && !tAsk.capture.args.includes('--dangerously-skip-permissions') && !tAsk.capture.args.includes('--mode')
    && tAsk.capture.args.includes('--add-dir') && tAsk.capture.args[tAsk.capture.args.indexOf('--add-dir') + 1] === '/extra/dir');

  writeFileSync(join(tdDir, 'guard.json'), JSON.stringify({ mode: 'auto', allow: [] }));
  const tAuto = await runTurn({});
  ok('guard auto -> --mode auto',
    tAuto.capture.args.includes('--mode') && tAuto.capture.args[tAuto.capture.args.indexOf('--mode') + 1] === 'auto');

  writeFileSync(join(tdDir, 'guard.json'), JSON.stringify({ mode: 'allow', allow: ['/extra/two'] }));
  const tAllow = await runTurn({});
  ok('guard allow -> --dangerously-skip-permissions + --add-dir',
    tAllow.capture.args.includes('--dangerously-skip-permissions')
    && tAllow.capture.args.includes('--add-dir') && tAllow.capture.args[tAllow.capture.args.indexOf('--add-dir') + 1] === '/extra/two');

  // ── 7. abort(), process-group kill, answer(), idle watchdog ──
  process.env.MOCK_AGY_MODE = 'hang-with-child';
  const abortEvents = [];
  let abortResolve;
  const abortDone = new Promise((r) => { abortResolve = r; });
  const abortRunId = await rt.run({ cwd: workDir, prompt: 'hang' }, ({ event }) => {
    abortEvents.push(event);
    if (event.type === 'run_end') abortResolve();
  });
  ok('answer() returns false for headless agy runtime', rt.answer(abortRunId, 'q-1', { confirmed: true }) === false);

  // Wait until mock agy has spawned its child and written child.pid
  const deadline = Date.now() + 5000;
  while (!existsSync(childPidFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  const spawnedChildPid = existsSync(childPidFile) ? Number(readFileSync(childPidFile, 'utf8').trim()) : 0;
  ok('abort(runId) returns true on active run', rt.abort(abortRunId) === true);
  await abortDone;
  delete process.env.MOCK_AGY_MODE;
  await new Promise((r) => setTimeout(r, 150));
  ok('abort(runId) emits run_end how=aborted and kills subprocess group',
    abortEvents.find((e) => e.type === 'run_end')?.how === 'aborted' && spawnedChildPid > 0 && !isPidAlive(spawnedChildPid),
    `childPid=${spawnedChildPid} alive=${isPidAlive(spawnedChildPid)}`);

  // Idle watchdog
  process.env.MOCK_AGY_MODE = 'idle-hang';
  process.env.TD_AGENT_IDLE_MS = '150';
  const idleEvents = [];
  await new Promise((resolve) => {
    void rt.run({ cwd: workDir, prompt: 'idle' }, ({ event }) => {
      idleEvents.push(event);
      if (event.type === 'run_end') resolve();
    });
  });
  delete process.env.MOCK_AGY_MODE;
  delete process.env.TD_AGENT_IDLE_MS;
  ok('TD_AGENT_IDLE_MS triggers idle watchdog run_error + run_end(error)',
    idleEvents.some((e) => e.type === 'run_error' && /no activity/.test(e.message))
    && idleEvents.find((e) => e.type === 'run_end')?.how === 'error');

  rt.shutdown();

  // ── 8. http.cjs & terminal.cjs registration ──
  const httpSvc = createAgentsHttp({ workspaceRoot: join(tmp, 'ws') });
  const callHttp = async (method, urlPath, body = null) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = urlPath;
    let status = 0;
    let raw = '';
    const res = {
      writeHead(s) { status = s; },
      end(chunk) { raw = String(chunk || ''); },
      write() {},
    };
    const handled = await httpSvc.handle(req, res, urlPath.split('?')[0], body);
    return { handled, status, json: raw ? JSON.parse(raw) : null };
  };
  const availResp = await callHttp('GET', '/agents/available');
  ok('http.cjs /agents/available includes agy', availResp.handled && availResp.status === 200 && Object.prototype.hasOwnProperty.call(availResp.json, 'agy'), JSON.stringify(availResp.json));
  const modelsResp = await callHttp('GET', '/agents/models?runtime=agy');
  ok('http.cjs /agents/models?runtime=agy returns agy catalog', modelsResp.handled && modelsResp.status === 200 && modelsResp.json?.installed === true && modelsResp.json?.models?.length === 3, JSON.stringify(modelsResp.json));
  process.env.MOCK_AGY_MODE = 'idle-hang';
  const runHttpResp = await callHttp('POST', '/agents/run', { runtime: 'agy', cwd: workDir, prompt: 'http hang', model: { provider: 'agy', id: 'gemini-4-neon-low' } });
  const httpRunId = runHttpResp.json?.runId;
  const ansHttpResp = await callHttp('POST', '/agents/answer', { runId: httpRunId, requestId: 'q1', response: { confirmed: true } });
  const abortHttpResp = await callHttp('POST', '/agents/abort', { runId: httpRunId });
  delete process.env.MOCK_AGY_MODE;
  ok('http.cjs /agents/run, /agents/answer, /agents/abort route to agy',
    runHttpResp.status === 200 && !!httpRunId && ansHttpResp.json?.ok === false && abortHttpResp.json?.ok === true,
    JSON.stringify({ runHttpResp: runHttpResp.json, ansHttpResp: ansHttpResp.json, abortHttpResp: abortHttpResp.json }));
  ok('terminal.cjs PROGRAMS.agy formats agy --conversation', PROGRAMS.agy('conv-1234') === "agy --conversation 'conv-1234'", PROGRAMS.agy('conv-1234'));
  httpSvc.shutdown();

  // ── 9. Frontend agent-runtime.ts bundle verification ──
  const STUBS = {
    store: 'export const useStore = { getState: () => globalThis.__canvas, setState: () => {} };',
    projects: 'export const useProjects = { getState: () => globalThis.__projects };',
    'ui-store': 'export const useUiStore = { getState: () => ({ agentEffort: "max" }) };',
    'dsh-bridge': 'export const currentDshSession = () => null;',
    adapters: 'export {};',
    'attachment-vault': 'export {};',
  };
  const bundle = join(tmp, 'agent-runtime-bundle.mjs');
  await build({
    entryPoints: [join(ROOT, 'src/lib/agents/agent-runtime.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: bundle,
    logLevel: 'silent',
    define: { 'import.meta.env.DEV': 'false' },
    plugins: [{
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /^\.\.?\/.*(store|projects|ui-store|dsh-bridge|adapters|attachment-vault)$/ }, (a) => ({ path: a.path.split('/').pop(), namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }));
      },
    }],
  });
  const { AGENT_RUNTIMES, LIVE_RUNTIMES, runtimeOf, isAgentModel, agentTarget, agentOutbound, compileForAgent, agentPointerInfo, agentCallStream } = await import(pathToFileURL(bundle).href);

  ok('AGENT_RUNTIMES & LIVE_RUNTIMES include agy',
    AGENT_RUNTIMES.agy?.prefix === 'agy/' && AGENT_RUNTIMES.agy?.label === 'Antigravity' && LIVE_RUNTIMES.includes('agy'));
  ok('runtimeOf / isAgentModel / agentTarget parse agy/agy/gemini-4-neon-low',
    runtimeOf('agy/agy/gemini-4-neon-low') === 'agy' && isAgentModel('agy/agy/gemini-4-neon-low')
    && agentTarget('agy/agy/gemini-4-neon-low')?.id === 'gemini-4-neon-low');

  const WS = '/td/workspaces/p1';
  const AGY_MODEL = 'agy/agy/gemini-4-neon-low';
  const S_AGY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const S_PI = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  globalThis.__projects = { activeId: 'p1', projects: [{ id: 'p1', agentCwd: workDir }] };
  globalThis.window = {
    desktopAgents: {
      workspace: async () => WS,
      guardWrite: async () => true,
      writeMaterials: async () => ({ dir: null, written: [] }),
      onEvent: () => {},
      run: async () => 'run-1',
      abort: async () => true,
    },
    desktopSessions: { roots: async () => [], list: async () => [] },
  };

  // Turn 2 off single agy parent -> continues with sessionId
  globalThis.__canvas = {
    nodes: [
      { id: 'A', data: { question: 'q1', response: 'r1', agentSession: { runtime: 'agy', sessionId: S_AGY, sessionFile: null, cwd: workDir } } },
      { id: 'B', data: { question: 'q2', response: '' } },
    ],
    edges: [{ id: 'A-B', source: 'A', target: 'B' }],
  };
  const routeCont = await agentOutbound(AGY_MODEL, 'B');
  ok('agentOutbound continues agy turn via agentSession.sessionId without sessionFile',
    routeCont?.continue === true && routeCont.sessionId === S_AGY && routeCont.cwd === workDir, JSON.stringify(routeCont));

  // Sibling branch off A when B already claimed S_AGY -> starts fresh
  globalThis.__canvas = {
    nodes: [
      { id: 'A', data: { question: 'q1', response: 'r1', agentSession: { runtime: 'agy', sessionId: S_AGY, sessionFile: null, cwd: workDir } } },
      { id: 'B', data: { question: 'q2', response: 'r2', agentSession: { runtime: 'agy', sessionId: S_AGY, sessionFile: null, cwd: workDir, continued: true } } },
      { id: 'C', data: { question: 'q3', response: '' } },
    ],
    edges: [{ id: 'A-B', source: 'A', target: 'B' }, { id: 'A-C', source: 'A', target: 'C' }],
  };
  const routeSibling = await agentOutbound(AGY_MODEL, 'C');
  ok('agentOutbound starts fresh on sibling branch off claimed agy parent',
    routeSibling?.cwd === workDir && !routeSibling.continue && !routeSibling.sessionId, JSON.stringify(routeSibling));

  // Regenerating B itself still continues S_AGY
  const routeRegen = await agentOutbound(AGY_MODEL, 'B');
  ok('agentOutbound allows regenerating existing child node B with S_AGY',
    routeRegen?.continue === true && routeRegen.sessionId === S_AGY, JSON.stringify(routeRegen));

  // Explore-from-selection branch off agy parent -> must start fresh (never continue parent --conversation)
  globalThis.__canvas = {
    nodes: [
      { id: 'A', data: { question: 'q1', response: 'r1', agentSession: { runtime: 'agy', sessionId: S_AGY, sessionFile: null, cwd: workDir } } },
      { id: 'E', data: { question: 'Why does this matter?', response: '', branchContext: 'CRITICAL_EXPLORE_TARGET_PHRASE' } },
      { id: 'E_NO_FLAG', data: { question: 'branchContext only', response: '', branchContext: 'PASSAGE_DEFENSE_IN_DEPTH' } },
      { id: 'F', data: { question: 'normal follow-up', response: '' } },
    ],
    edges: [
      { id: 'A-E', source: 'A', target: 'E', data: { isBranchFromSelection: true, branchYRatio: 0.5 } },
      { id: 'A-E2', source: 'A', target: 'E_NO_FLAG' },
      { id: 'A-F', source: 'A', target: 'F' },
    ],
  };
  const routeExplore = await agentOutbound(AGY_MODEL, 'E');
  ok('agentOutbound starts fresh on explore-from-selection branch off agy parent',
    routeExplore?.cwd === workDir && !routeExplore.continue && !routeExplore.sessionId && !routeExplore.sessionPath,
    JSON.stringify(routeExplore));
  const routeBranchCtxOnly = await agentOutbound(AGY_MODEL, 'E_NO_FLAG');
  ok('agentOutbound defense-in-depth: branchContext node starts fresh off agy parent',
    routeBranchCtxOnly?.cwd === workDir && !routeBranchCtxOnly.continue && !routeBranchCtxOnly.sessionId,
    JSON.stringify(routeBranchCtxOnly));
  const routeNormalBesideExplore = await agentOutbound(AGY_MODEL, 'F');
  ok('agentOutbound normal follow-up beside explore branch continues parent agy session',
    routeNormalBesideExplore?.continue === true && routeNormalBesideExplore.sessionId === S_AGY,
    JSON.stringify(routeNormalBesideExplore));

  // Even when subscribed sourceSession tail matches A, explore-from-selection must start fresh
  globalThis.__projects = {
    activeId: 'p1',
    projects: [{ id: 'p1', agentCwd: workDir, sourceSession: { sessionId: S_AGY, runner: 'agy', importedCount: 1, tailNodeId: 'A' } }],
  };
  const routeExploreLedger = await agentOutbound(AGY_MODEL, 'E');
  ok('agentOutbound starts fresh on explore-from-selection even when parent is subscribed agy tail',
    routeExploreLedger?.cwd === workDir && !routeExploreLedger.continue && !routeExploreLedger.sessionId,
    JSON.stringify(routeExploreLedger));
  globalThis.__projects = { activeId: 'p1', projects: [{ id: 'p1', agentCwd: workDir }] };

  // Cross-runtime parent (Pi -> agy) starts fresh
  globalThis.__canvas = {
    nodes: [
      { id: 'P', data: { question: 'q1', response: 'r1', agentSession: { runtime: 'pi', sessionId: S_PI, sessionFile: null, cwd: workDir } } },
      { id: 'N', data: { question: 'q2', response: '' } },
    ],
    edges: [{ id: 'P-N', source: 'P', target: 'N' }],
  };
  const routeCross = await agentOutbound(AGY_MODEL, 'N');
  ok('agentOutbound starts fresh when switching from pi parent to agy',
    routeCross?.cwd === workDir && !routeCross.continue && !routeCross.sessionId, JSON.stringify(routeCross));

  // Regression: Pi parent without ledger / sessionFile must NOT use agy's sessionId fallback
  const routePiReg = await agentOutbound('pi/anthropic/claude', 'N');
  ok('agentOutbound regression: pi without ledger does NOT continue via agentSession.sessionId',
    routePiReg?.cwd === workDir && !routePiReg.continue && !routePiReg.sessionId, JSON.stringify(routePiReg));

  // agentCallStream forwards sessionId, omits compiled context when continuing, and drops stale global agentEffort for agy
  let capturedBridgeReq = null;
  let eventCb = null;
  globalThis.window.desktopAgents = {
    workspace: async () => WS,
    guardWrite: async () => true,
    writeMaterials: async () => ({ dir: null, written: [] }),
    onEvent: (cb) => { eventCb = cb; },
    run: async (req) => {
      capturedBridgeReq = req;
      setTimeout(() => {
        eventCb?.({ runId: 'run-mock', event: { type: 'session', sessionId: S_AGY, sessionFile: null, cwd: workDir } });
        eventCb?.({ runId: 'run-mock', event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok2' } } });
        eventCb?.({ runId: 'run-mock', event: { type: 'run_end', text: 'ok2', how: 'end' } });
      }, 10);
      return 'run-mock';
    },
    abort: async () => true,
  };
  const resText = await agentCallStream(
    [{ role: 'user', content: 'prior question' }, { role: 'assistant', content: 'prior answer' }, { role: 'user', content: 'follow-up question' }],
    () => {},
    undefined,
    [],
    undefined,
    AGY_MODEL,
    { cwd: workDir, sessionId: S_AGY, continue: true },
    'B',
  );
  ok('agentCallStream continuing agy turn forwards sessionId, sends only question, and drops global agentEffort',
    resText === 'ok2' && capturedBridgeReq?.sessionId === S_AGY && capturedBridgeReq?.prompt === 'follow-up question' && capturedBridgeReq?.effort === undefined,
    JSON.stringify(capturedBridgeReq));

  capturedBridgeReq = null;
  const exploreRoute = await agentOutbound(AGY_MODEL, 'E');
  const exploreText = await agentCallStream(
    [
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'r1 with CRITICAL_EXPLORE_TARGET_PHRASE' },
      { role: 'user', content: '[Regarding this passage: "CRITICAL_EXPLORE_TARGET_PHRASE"]' },
      { role: 'user', content: 'Why does this matter?' },
    ],
    () => {},
    undefined,
    [],
    undefined,
    AGY_MODEL,
    exploreRoute,
    'E',
  );
  ok('agentCallStream on agy explore branch omits sessionId and preserves branchContext in prompt',
    exploreText === 'ok2'
      && capturedBridgeReq?.sessionId === undefined
      && capturedBridgeReq?.prompt.includes('CRITICAL_EXPLORE_TARGET_PHRASE')
      && capturedBridgeReq?.prompt.includes('Why does this matter?'),
    JSON.stringify(capturedBridgeReq));

  // PDF file pointers for ALL agent runtimes: materialized PDFs send compact pointers instead of full extracted text
  const giantPdfBody = 'EXTRACTED_PDF_SENTENCE_SHOULD_NOT_BE_INLINED '.repeat(2500);
  const compiledWithPtr = compileForAgent(
    [
      { role: 'user', content: `[PDF: Paper-2024.pdf]\n${giantPdfBody}` },
      { role: 'user', content: '[PDF: Scanned.pdf — no extracted text yet (scanned or still extracting). The reader\'s Recognize can turn its pages into readable text.]' },
      { role: 'user', content: '[PDF: Unwritten.pdf]\nKEEP_UNWRITTEN_PDF_TEXT' },
      { role: 'user', content: '[Note]\nKEEP_NOTE_TEXT' },
      { role: 'user', content: 'Compare the two papers.' },
    ],
    new Map([
      ['Paper-2024.pdf', '/ws/.thoughtdag/materials/Paper-2024.pdf'],
      ['Scanned.pdf', '/ws/.thoughtdag/materials/Scanned.pdf'],
    ]),
  );
  ok('compileForAgent replaces materialized PDFs with compact file pointers while preserving unwritten PDFs & notes',
    !compiledWithPtr.context.includes('EXTRACTED_PDF_SENTENCE_SHOULD_NOT_BE_INLINED')
      && compiledWithPtr.context.includes('/ws/.thoughtdag/materials/Paper-2024.pdf')
      && compiledWithPtr.context.includes('/ws/.thoughtdag/materials/Scanned.pdf')
      && compiledWithPtr.context.includes('KEEP_UNWRITTEN_PDF_TEXT')
      && compiledWithPtr.context.includes('KEEP_NOTE_TEXT')
      && compiledWithPtr.question === 'Compare the two papers.',
    `contextLen=${compiledWithPtr.context.length}`);

  // End-to-end agentCallStream PDF pointer flow across all agent runtimes (e.g. claude-code & agy)
  globalThis.__canvas = {
    nodes: [
      {
        id: 'PDF_NODE',
        data: {
          stepKind: 'file',
          question: '',
          response: '',
          attachments: [
            {
              id: 'att-pdf-1',
              name: 'Song:2024.pdf',
              type: 'application/pdf',
              content: Buffer.from('%PDF-1.4 mock').toString('base64'),
              extractedText: giantPdfBody,
            },
          ],
        },
      },
      { id: 'Q_PDF', data: { question: 'Analyze Song 2024', response: '' } },
    ],
    edges: [{ id: 'e-pdf', source: 'PDF_NODE', target: 'Q_PDF', data: {} }],
  };
  globalThis.window.desktopAgents.writeMaterials = async (dir, files) => ({
    dir: `${dir}/.thoughtdag/materials`,
    written: files.map((f) => `${dir}/.thoughtdag/materials/${f.name.replace(/[/\\:*?"<>|]/g, '_')}`),
  });
  let allRuntimesUsePointers = true;
  for (const modelId of [AGY_MODEL, 'claude/anthropic/claude-sonnet-4-5', 'codex/openai/gpt-5', 'pi/openai/gpt-5']) {
    capturedBridgeReq = null;
    await agentCallStream(
      [
        { role: 'user', content: `[PDF: Song:2024.pdf]\n${giantPdfBody}` },
        { role: 'user', content: 'Analyze Song 2024' },
      ],
      () => {},
      undefined,
      [],
      undefined,
      modelId,
      { cwd: workDir },
      'Q_PDF',
    );
    const p = capturedBridgeReq?.prompt ?? '';
    if (p.includes('EXTRACTED_PDF_SENTENCE_SHOULD_NOT_BE_INLINED')
      || !p.includes(`${workDir}/.thoughtdag/materials/Song_2024.pdf`)
      || !p.includes('Analyze Song 2024')) {
      allRuntimesUsePointers = false;
    }
  }
  ok('agentCallStream sends compact PDF file pointers (no full text) for agy, claude-code, codex, and pi', allRuntimesUsePointers);

  // Fallback: when writeMaterials fails, extracted PDF text is preserved inline so no data is lost
  globalThis.window.desktopAgents.writeMaterials = async () => ({ dir: null, written: [] });
  capturedBridgeReq = null;
  await agentCallStream(
    [
      { role: 'user', content: '[PDF: Song:2024.pdf]\nFALLBACK_INLINE_PDF_BODY' },
      { role: 'user', content: 'Analyze fallback' },
    ],
    () => {},
    undefined,
    [],
    undefined,
    AGY_MODEL,
    { cwd: workDir },
    'Q_PDF',
  );
  ok('agentCallStream preserves inline PDF text when writeMaterials fails',
    (capturedBridgeReq?.prompt ?? '').includes('FALLBACK_INLINE_PDF_BODY'));

  // Large non-PDF files (> 8 KiB) use file pointers while small non-PDF files (<= 8 KiB) stay inline
  const giantCsvBody = 'colA,colB,colC\n' + '1,2,LONG_CSV_ROW_SHOULD_NOT_BE_INLINED\n'.repeat(400);
  const smallTxtBody = 'SHORT_CONFIG_LINE=42';
  ok('agentPointerInfo classifies PDF, large File (>8KiB), and skips small File (<=8KiB)',
    agentPointerInfo(`[PDF: Paper.pdf]\nhello`)?.name === 'Paper.pdf'
    && agentPointerInfo(`[File: big.csv]\n${giantCsvBody}`)?.name === 'big.csv'
    && agentPointerInfo(`[File: small.txt]\n${smallTxtBody}`) === null);

  const compiledMixedFiles = compileForAgent(
    [
      { role: 'user', content: `[File: big.csv]\n${giantCsvBody}` },
      { role: 'user', content: `[File: small.txt]\n${smallTxtBody}` },
      { role: 'user', content: 'Summarize both files.' },
    ],
    new Map([
      ['big.csv', '/ws/.thoughtdag/materials/big.csv'],
      ['small.txt', '/ws/.thoughtdag/materials/small.txt'],
    ]),
  );
  ok('compileForAgent offloads large non-PDF files (>8KiB) to pointers while keeping small files inline',
    !compiledMixedFiles.context.includes('LONG_CSV_ROW_SHOULD_NOT_BE_INLINED')
    && compiledMixedFiles.context.includes('/ws/.thoughtdag/materials/big.csv')
    && compiledMixedFiles.context.includes('SHORT_CONFIG_LINE=42'),
    `contextLen=${compiledMixedFiles.context.length}`);

  // Continuing turn with newly dropped attachment on the current node only materializes own attachments & appends pointer
  const writtenBatches = [];
  globalThis.window.desktopAgents.writeMaterials = async (dir, files) => {
    writtenBatches.push(files.map((f) => f.name));
    return {
      dir: `${dir}/.thoughtdag/materials`,
      written: files.map((f) => `${dir}/.thoughtdag/materials/${f.name.replace(/[/\\:*?"<>|]/g, '_')}`),
    };
  };
  globalThis.__canvas = {
    nodes: [
      {
        id: 'ANC_PDF',
        data: {
          question: 'turn 1',
          response: 'ans 1',
          agentSession: { runtime: 'agy', sessionId: S_AGY, sessionFile: null, cwd: workDir },
          attachments: [
            { id: 'att-anc', name: 'Ancestor.pdf', type: 'application/pdf', content: Buffer.from('%PDF-anc').toString('base64') },
          ],
        },
      },
      {
        id: 'CONT_NEW_ATT',
        data: {
          question: 'Now check this newly dropped appendix.',
          response: '',
          attachments: [
            { id: 'att-new', name: 'Appendix.pdf', type: 'application/pdf', content: Buffer.from('%PDF-new').toString('base64') },
          ],
        },
      },
    ],
    edges: [{ id: 'e-cont-att', source: 'ANC_PDF', target: 'CONT_NEW_ATT', data: {} }],
  };
  capturedBridgeReq = null;
  await agentCallStream(
    [
      { role: 'user', content: 'turn 1' },
      { role: 'assistant', content: 'ans 1' },
      { role: 'user', content: 'Now check this newly dropped appendix.' },
    ],
    () => {},
    undefined,
    [],
    undefined,
    AGY_MODEL,
    { cwd: workDir, sessionId: S_AGY, continue: true },
    'CONT_NEW_ATT',
  );
  ok('continuing turn materializes ONLY current node attachments and appends file pointer to question',
    writtenBatches.length === 1
    && writtenBatches[0].length === 1
    && writtenBatches[0][0] === 'Appendix.pdf'
    && (capturedBridgeReq?.prompt ?? '').includes('Now check this newly dropped appendix.')
    && (capturedBridgeReq?.prompt ?? '').includes(`${workDir}/.thoughtdag/materials/Appendix.pdf`)
    && !(capturedBridgeReq?.prompt ?? '').includes('Ancestor.pdf'),
    JSON.stringify({ writtenBatches, prompt: capturedBridgeReq?.prompt }));

  // ── 10. Optional Live Smoke Test (TD_TEST_LIVE_AGY=1) ──
  if (process.env.TD_TEST_LIVE_AGY === '1') {
    process.env.HOME = origHome;
    process.env.PATH = origPath;
    const { locate } = require(join(ROOT, 'runtime/agents/where.cjs'));
    const liveLocate = () => locate('agy', origHome ? [join(origHome, '.local', 'bin')] : []);
    const liveRt = createAgyRuntime({ locateBin: liveLocate });
    const liveBin = await liveRt.available();
    ok('live agy binary found', !!liveBin, liveBin ?? 'not found');
    const liveCat = await liveRt.models();
    ok('live agy models() succeeds', liveCat.installed === true && liveCat.models.length > 0, `count=${liveCat.models.length}, default=${liveCat.default}, err=${liveCat.error ?? ''}`);
    if (liveCat.models.length > 0) {
      const liveWork = join(tmp, 'live-work');
      mkdirSync(liveWork, { recursive: true });
      const pickModel = liveCat.models.find((m) => m.id.includes('low')) ?? liveCat.models[0];
      const runLive = (req) => new Promise((resolve) => {
        const events = [];
        void liveRt.run({ cwd: liveWork, model: { provider: 'agy', id: pickModel.id }, ...req }, ({ event }) => {
          events.push(event);
          if (event.type === 'run_end') resolve(events);
        });
      });
      const live1 = await runLive({ prompt: 'Reply with exact token AGY_LIVE_ONE and nothing else. Do not call any tools.' });
      const live1Sid = live1.find((e) => e.type === 'session')?.sessionId;
      const live1End = live1.find((e) => e.type === 'run_end');
      ok('live agy turn 1 succeeds with sessionId', live1End?.how === 'end' && !!live1Sid, JSON.stringify({ how: live1End?.how, text: live1End?.text, sid: live1Sid }));
      if (live1Sid) {
        const live2 = await runLive({ sessionId: live1Sid, prompt: 'What exact token did I ask you to reply with in the previous message? Reply with just that token.' });
        const live2End = live2.find((e) => e.type === 'run_end');
        ok('live agy turn 2 --conversation remembers turn 1', live2End?.how === 'end' && /AGY_LIVE_ONE/.test(live2End?.text ?? ''), JSON.stringify(live2End));
      }
    }
    liveRt.shutdown();
  }
} finally {
  process.env.HOME = origHome;
  process.env.PATH = origPath;
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
