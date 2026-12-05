#!/usr/bin/env node
// Comprehensive test suite for the Antigravity CLI (`agy`) ACP runtime:
//   1. Binary discovery, stdout-only `models()` parsing, auth error handling
//   2. ACP handshake (`initialize`, `session/new`, `session/load`, `session/set_model`, `session/set_mode`, `session/prompt`)
//   3. Streaming `session/update` (thoughts, text, UTF-8 split, tool start/end/error, replay ignored on `session/load`)
//   4. Interactive `session/request_permission` <-> `question` / `answer()` (allow once, allow session, reject, allow-all auto-approve)
//   5. Image materialization + native ACP image blocks, oversized prompt offloading, `fs_changes`
//   6. Process-group `abort()` + `session/cancel`, idle watchdog (paused during pending approval), `shutdown()`
//   7. `http.cjs` & `terminal.cjs` registration
//   8. Frontend `agent-runtime.ts` (`agentOutbound`, `agentCallStream`, file pointers, tool error forwarding)
//   9. Optional live ACP smoke test including real `session/request_permission` when `TD_TEST_LIVE_AGY=1`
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
  const { createAgyRuntime } = require(join(ROOT, 'runtime/agents/agy.cjs'));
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

  // ── Mock `agy` (models + ACP stdio server) ──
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
  if (mode === 'model-cmd-fail') process.exit(1);
  process.stdout.write(JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    response: 'Active model',
    command: { name: 'model', data: { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' } },
  }) + '\\n');
  process.exit(0);
}

// ACP stdio JSON-RPC server
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const rpcLog = [];
let permOutcomes = [];
let cancelled = false;
const saveCapture = () => {
  fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
    args,
    cwd: process.cwd(),
    rpcLog,
    permOutcomes,
    cancelled,
  }));
};

if (mode === 'early-exit-epipe') {
  process.stderr.write('Error: auth failure before ACP handshake\\n');
  saveCapture();
  process.exit(1);
}

let activeSid = ${JSON.stringify(CONV_1)};
let pendingPerm = null;
let promptRpcId = null;

function finishPrompt(stopReason = 'end_turn') {
  saveCapture();
  if (promptRpcId != null) {
    const id = promptRpcId;
    promptRpcId = null;
    out({ jsonrpc: '2.0', id, result: { stopReason } });
  }
}

function handlePrompt(id, params) {
  promptRpcId = id;
  saveCapture();

  if (mode === 'hang-with-child') {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
    return;
  }

  if (mode === 'idle-hang') {
    return;
  }

  if (mode === 'rpc-error') {
    saveCapture();
    out({ jsonrpc: '2.0', id, error: { code: -32000, message: 'network interrupted' } });
    return;
  }

  if (mode === 'crash-mid-prompt') {
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } } } });
    process.stderr.write('unexpected crash mid-prompt\\n');
    saveCapture();
    process.exit(1);
  }

  if (mode === 'tool-error-empty') {
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-fail-1', name: 'run_command', args: { CommandLine: 'ls /Volumes/Data' }, status: 'in_progress' } } });
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-fail-1', name: 'run_command', status: 'completed', rawOutput: { exit_code: 1, output: 'ls: /Volumes/Data: Operation not permitted' } } } });
    finishPrompt('end_turn');
    return;
  }

  if (mode === 'utf8-split') {
    const sample = '你好🚀世界';
    const line = Buffer.from(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: activeSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: sample } } },
    }) + '\\n', 'utf8');
    const idx = line.indexOf(Buffer.from(sample, 'utf8'));
    process.stdout.write(line.subarray(0, idx + 1));
    setTimeout(() => {
      process.stdout.write(line.subarray(idx + 1, idx + 8));
      setTimeout(() => {
        process.stdout.write(line.subarray(idx + 8));
        finishPrompt('end_turn');
      }, 15);
    }, 15);
    return;
  }

  if (mode === 'empty-error-fields') {
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-empty-1', name: 'read_file', status: 'completed', rawOutput: { error: '', output: 'EXPECTED_OUTPUT_CASE_1' } } } });
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-empty-2', name: 'read_file', status: 'completed', rawOutput: { error: { message: '' }, result: 'EXPECTED_RESULT_CASE_2' } } } });
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-empty-3', name: 'read_file', status: 'completed', rawOutput: { error: '   ', output: 'EXPECTED_WHITESPACE_CASE_3' } } } });
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-empty-4', name: 'run_command', status: 'failed', rawOutput: { error: { message: '   ' }, output: 'STDERR_FALLBACK' } } } });
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-real-5', name: 'run_command', status: 'completed', rawOutput: { error: { message: 'real err' }, output: 'ignored' } } } });
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-err-obj-6', name: 'run_command', status: 'completed', rawOutput: { error: { detail: 'real detail' }, output: 'ignored' } } } });
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'empty-err-ok' } } } });
    finishPrompt('end_turn');
    return;
  }

  if (mode === 'ask-permission' || mode === 'ask-permission-session' || mode === 'ask-permission-slow') {
    const options = mode === 'ask-permission-session'
      ? [
          { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ]
      : [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ];
    const askOnce = (reqRpcId, callId, cmd, onDone) => {
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'tool_call', toolCallId: callId, name: 'run_command', args: { BypassSandbox: true, CommandLine: cmd }, status: 'pending', title: cmd } } });
      pendingPerm = { id: reqRpcId, onDone };
      out({
        jsonrpc: '2.0',
        id: reqRpcId,
        method: 'session/request_permission',
        params: {
          sessionId: activeSid,
          toolCall: { toolCallId: callId, name: 'run_command', kind: 'execute', title: cmd, rawInput: { BypassSandbox: true, CommandLine: cmd } },
          options,
        },
      });
    };

    askOnce('perm-1', 'tc-perm-1', 'ls -la /Volumes', (outcome) => {
      const picked = outcome?.outcome === 'selected' ? outcome.optionId : 'cancelled';
      const allowed = picked === 'allow' || picked === 'allow_once' || picked === 'allow_always';
      out({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: activeSid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-perm-1',
            name: 'run_command',
            status: allowed ? 'completed' : 'failed',
            rawOutput: allowed ? { exit_code: 0, output: 'Storage\\nData' } : { exit_code: 1, error: 'user denied permission' },
          },
        },
      });
      if (mode === 'ask-permission-session' && allowed) {
        askOnce('perm-2', 'tc-perm-2', 'ls -la /Volumes/Data', (outcome2) => {
          const p2 = outcome2?.outcome === 'selected' ? outcome2.optionId : 'cancelled';
          out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-perm-2', name: 'run_command', status: 'completed', rawOutput: { exit_code: 0, output: 'paper.pdf' } } } });
          out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Perm2:' + p2 } } } });
          finishPrompt('end_turn');
        });
        return;
      }
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: allowed ? 'Listed /Volumes OK' : 'Permission rejected' } } } });
      finishPrompt('end_turn');
    });
    return;
  }

  if (mode === 'create-file') {
    fs.writeFileSync(path.join(process.cwd(), 'created-by-agy.txt'), 'hello');
  }

  out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'let me check' } } } });
  out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'read_file', args: { path: 'a.txt' }, status: 'in_progress' } } });
  out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'read_file', status: 'completed', rawOutput: { output: 'file contents' } } } });
  out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-2', name: 'run_command', args: { command: 'false' }, status: 'failed', rawOutput: { error: { message: 'exit 1' } } } } });
  out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } } } });
  out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } } } });
  finishPrompt('end_turn');
}

let inBuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  inBuf += chunk;
  let nl;
  while ((nl = inBuf.indexOf('\\n')) >= 0) {
    const line = inBuf.slice(0, nl).trim();
    inBuf = inBuf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }

    // Response to our session/request_permission
    if (msg.id != null && !msg.method && pendingPerm && String(msg.id) === String(pendingPerm.id)) {
      const cb = pendingPerm.onDone;
      pendingPerm = null;
      permOutcomes.push({ id: msg.id, outcome: msg.result?.outcome });
      saveCapture();
      cb(msg.result?.outcome);
      continue;
    }

    rpcLog.push({ method: msg.method, params: msg.params });

    if (msg.method === 'initialize') {
      out({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
        },
      });
    } else if (msg.method === 'session/new') {
      activeSid = ${JSON.stringify(CONV_1)};
      out({
        jsonrpc: '2.0',
        id: msg.id,
        result: { sessionId: activeSid, models: { currentModelId: 'gemini-4-neon-high' } },
      });
    } else if (msg.method === 'session/load') {
      activeSid = msg.params?.sessionId || ${JSON.stringify(CONV_2)};
      // Simulate ACP history replay during session/load — must be ignored by agy.cjs!
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED_OLD_ANSWER_MUST_NOT_APPEAR' } } } });
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'tool_call', toolCallId: 'old-tc', name: 'old_tool', status: 'completed' } } });
      out({
        jsonrpc: '2.0',
        id: msg.id,
        result: { sessionId: activeSid, models: { currentModelId: 'gemini-4-neon-low' } },
      });
    } else if (msg.method === 'session/set_model') {
      out({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/set_mode') {
      out({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/prompt') {
      handlePrompt(msg.id, msg.params);
    } else if (msg.method === 'session/cancel') {
      cancelled = true;
      saveCapture();
      finishPrompt('cancelled');
    }
  }
});
process.stdin.on('end', () => {
  saveCapture();
  process.exit(0);
});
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

  const runTurn = (req, extraEnv = {}, onAnyEvent = null) => new Promise((resolve, reject) => {
    for (const [k, v] of Object.entries(extraEnv)) process.env[k] = v;
    const events = [];
    let runIdOut = '';
    rt.run({ cwd: workDir, prompt: 'test prompt', model: { provider: 'agy', id: 'gemini-4-neon-low' }, ...req }, ({ runId, event }) => {
      runIdOut = runId;
      events.push(event);
      onAnyEvent?.({ runId, event });
      if (event.type === 'run_end') {
        for (const k of Object.keys(extraEnv)) delete process.env[k];
        resolve({ runId: runIdOut, events, capture: existsSync(captureFile) ? JSON.parse(readFileSync(captureFile, 'utf8')) : null });
      }
    }).catch((err) => {
      for (const k of Object.keys(extraEnv)) delete process.env[k];
      reject(err);
    });
  });

  // ── 3. ACP handshake, streaming, tools, fs_changes, images ──
  const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const t1 = await runTurn({
    prompt: 'create file and inspect image',
    effort: 'max',
    images: [{ type: 'image', data: png1x1, mimeType: 'image/png' }],
  }, { MOCK_AGY_MODE: 'create-file' });

  ok('run() spawns agy acp --stdio --sandbox inside req.cwd',
    t1.capture?.cwd === workDir
    && t1.capture.args[0] === 'acp'
    && t1.capture.args.includes('--stdio')
    && t1.capture.args.includes('--sandbox')
    && !t1.capture.args.includes('--effort'),
    JSON.stringify(t1.capture?.args));
  ok('run() calls initialize -> session/new -> session/set_model -> session/prompt',
    t1.capture.rpcLog.map((r) => r.method).join('>') === 'initialize>session/new>session/set_model>session/prompt',
    JSON.stringify(t1.capture.rpcLog.map((r) => r.method)));
  ok('run() emits session event', t1.events.some((e) => e.type === 'session' && e.sessionId === CONV_1));
  ok('run() emits thinking_delta and text_delta cleanly',
    t1.events.some((e) => e.type === 'message_update' && e.assistantMessageEvent?.type === 'thinking_delta' && e.assistantMessageEvent.delta === 'let me check')
    && t1.events.find((e) => e.type === 'run_end')?.text === 'Hello world',
    JSON.stringify(t1.events.find((e) => e.type === 'run_end')));
  ok('run() maps tool in_progress->completed and failed accurately',
    t1.events.some((e) => e.type === 'tool_execution_start' && e.toolName === 'read_file')
    && t1.events.some((e) => e.type === 'tool_execution_end' && e.toolName === 'read_file' && e.isError === false && e.result === 'file contents')
    && t1.events.some((e) => e.type === 'tool_execution_end' && e.toolName === 'run_command' && e.isError === true && e.result === 'exit 1'));
  const fsEv = t1.events.find((e) => e.type === 'fs_changes');
  ok('run() emits fs_changes for created file and ignores .thoughtdag/materials',
    !!fsEv && fsEv.added.some((p) => p.endsWith('created-by-agy.txt')) && !fsEv.added.some((p) => p.includes('.thoughtdag')),
    JSON.stringify(fsEv));
  const promptCall1 = t1.capture.rpcLog.find((r) => r.method === 'session/prompt');
  const promptText1 = promptCall1?.params?.prompt?.find((b) => b.type === 'text')?.text ?? '';
  const promptImg1 = promptCall1?.params?.prompt?.find((b) => b.type === 'image');
  ok('req.images materialized on disk AND sent as native ACP image blocks',
    promptText1.includes(join(workDir, '.thoughtdag', 'materials'))
    && existsSync(join(workDir, '.thoughtdag', 'materials'))
    && promptImg1?.data === png1x1 && promptImg1?.mimeType === 'image/png');

  // Regression: multi-byte UTF-8 sequence split across stdout chunks
  const tUtf8 = await runTurn({}, { MOCK_AGY_MODE: 'utf8-split' });
  const utf8Deltas = tUtf8.events
    .filter((e) => e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta')
    .map((e) => e.assistantMessageEvent.delta)
    .join('');
  const utf8End = tUtf8.events.find((e) => e.type === 'run_end');
  ok(
    'run() decodes split multi-byte UTF-8 stdout chunks without U+FFFD corruption',
    utf8End?.how === 'end' && utf8Deltas === '你好🚀世界' && utf8End?.text === '你好🚀世界' && !utf8Deltas.includes('\uFFFD'),
    JSON.stringify({ utf8Deltas, utf8End }),
  );

  // Empty/whitespace error fields fall through to output/result while real errors surface
  const tEmptyErr = await runTurn({}, { MOCK_AGY_MODE: 'empty-error-fields' });
  const ee1 = tEmptyErr.events.find((e) => e.type === 'tool_execution_end' && e.toolCallId === 'tc-empty-1');
  const ee2 = tEmptyErr.events.find((e) => e.type === 'tool_execution_end' && e.toolCallId === 'tc-empty-2');
  const ee3 = tEmptyErr.events.find((e) => e.type === 'tool_execution_end' && e.toolCallId === 'tc-empty-3');
  const ee4 = tEmptyErr.events.find((e) => e.type === 'tool_execution_end' && e.toolCallId === 'tc-empty-4');
  const ee5 = tEmptyErr.events.find((e) => e.type === 'tool_execution_end' && e.toolCallId === 'tc-real-5');
  const ee6 = tEmptyErr.events.find((e) => e.type === 'tool_execution_end' && e.toolCallId === 'tc-err-obj-6');
  ok(
    'run() empty/whitespace rawOutput.error falls through to output/result while real errors surface',
    ee1?.result === 'EXPECTED_OUTPUT_CASE_1' && ee1?.isError === false
      && ee2?.result === 'EXPECTED_RESULT_CASE_2' && ee2?.isError === false
      && ee3?.result === 'EXPECTED_WHITESPACE_CASE_3' && ee3?.isError === false
      && ee4?.result === 'STDERR_FALLBACK' && ee4?.isError === true
      && ee5?.result === 'real err' && ee5?.isError === true
      && ee6?.result === '{"detail":"real detail"}' && ee6?.isError === true,
    JSON.stringify({ ee1, ee2, ee3, ee4, ee5, ee6 }),
  );

  // ── 4. Session resume (`session/load`) + replay suppression ──
  const tResumeId = await runTurn({ sessionId: CONV_2 });
  const loadCall = tResumeId.capture.rpcLog.find((r) => r.method === 'session/load');
  ok('run() calls session/load from req.sessionId and ignores replayed history updates',
    loadCall?.params?.sessionId === CONV_2
    && !tResumeId.events.some((e) => e.type === 'tool_execution_start' && e.toolCallId === 'old-tc')
    && tResumeId.events.find((e) => e.type === 'run_end')?.text === 'Hello world',
    JSON.stringify({ loadCall, endText: tResumeId.events.find((e) => e.type === 'run_end')?.text }));

  const tResumeNonUuid = await runTurn({ sessionId: 'conv-turn-1' });
  ok('run() calls session/load for non-UUID safe req.sessionId',
    tResumeNonUuid.capture.rpcLog.find((r) => r.method === 'session/load')?.params?.sessionId === 'conv-turn-1');

  for (const badId of ['-flag', 'foo/../bar', 'has space']) {
    const tBadId = await runTurn({ sessionId: badId });
    ok(`run() rejects unsafe req.sessionId (${JSON.stringify(badId)}) and uses session/new`,
      tBadId.capture.rpcLog.some((r) => r.method === 'session/new') && !tBadId.capture.rpcLog.some((r) => r.method === 'session/load'));
  }

  const tResumePath = await runTurn({ sessionPath: `/home/user/.gemini/antigravity-cli/brain/${CONV_2}/.system_generated/logs/transcript.jsonl` });
  ok('run() extracts UUID from req.sessionPath for session/load',
    tResumePath.capture.rpcLog.find((r) => r.method === 'session/load')?.params?.sessionId === CONV_2);

  // ── 5. Oversized prompt offloading & early crash ──
  const tEarlyCrash = await runTurn({ prompt: 'y'.repeat(300000) }, { MOCK_AGY_MODE: 'early-exit-epipe' });
  ok('immediate exit before ACP handshake surfaces stderr run_error + run_end(error)',
    tEarlyCrash.events.some((e) => e.type === 'run_error' && /auth failure before ACP handshake/.test(e.message))
    && tEarlyCrash.events.find((e) => e.type === 'run_end')?.how === 'error',
    JSON.stringify(tEarlyCrash.events));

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
  const sentPdfPrompt = tPdfOffload.capture.rpcLog.find((r) => r.method === 'session/prompt')?.params?.prompt?.[0]?.text ?? '';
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
      && sentPdfPrompt.includes('FINAL_USER_QUESTION_MARKER: Which innovation angle should we refine?')
      && ctxFileExists && ctxFileText === pdfCanvasPrompt && ctxLineAtStart === '[user]' && noSpuriousFsChange,
    `sentBytes=${Buffer.byteLength(sentPdfPrompt, 'utf8')} ctxExists=${ctxFileExists}`,
  );

  const cjkBlock = '中文长对话上下文测试内容，验证多字节字符截断不会产生乱码。'.repeat(3000);
  const cjkPrompt = `HEAD_INSTRUCTION_MARKER\n\n${cjkBlock}\n\n---\n\nTAIL_CJK_QUESTION_MARKER：请基于完整上下文回答`;
  const tCjkOffload = await runTurn({ prompt: cjkPrompt });
  const sentCjkPrompt = tCjkOffload.capture.rpcLog.find((r) => r.method === 'session/prompt')?.params?.prompt?.[0]?.text ?? '';
  ok(
    'oversized pure-text CJK prompt falls back to UTF-8-safe head+tail under 125KiB preserving question',
    Buffer.byteLength(cjkPrompt, 'utf8') > 200 * 1024
      && Buffer.byteLength(sentCjkPrompt, 'utf8') <= 125 * 1024
      && !sentCjkPrompt.includes('\uFFFD')
      && sentCjkPrompt.includes('HEAD_INSTRUCTION_MARKER')
      && sentCjkPrompt.includes('TAIL_CJK_QUESTION_MARKER：请基于完整上下文回答'),
    `sentBytes=${Buffer.byteLength(sentCjkPrompt, 'utf8')}`,
  );

  // ── 6. Interactive ACP approval (`session/request_permission` <-> `question` / `answer()`) ──
  const tPermAllow = await runTurn({ prompt: 'ls /Volumes' }, { MOCK_AGY_MODE: 'ask-permission' }, ({ runId, event }) => {
    if (event.type === 'question') {
      rt.answer(runId, event.id, { confirmed: true });
    }
  });
  ok('ACP session/request_permission emits question, answer(confirmed:true) approves tool and completes turn',
    tPermAllow.events.some((e) => e.type === 'question' && /run_command/.test(e.title) && /ls -la \/Volumes/.test(e.message))
    && tPermAllow.events.some((e) => e.type === 'question_answered' && e.outcome === 'allowed-once')
    && tPermAllow.capture.permOutcomes[0]?.outcome?.optionId === 'allow'
    && tPermAllow.events.find((e) => e.type === 'run_end')?.text === 'Listed /Volumes OK',
    JSON.stringify({ permOutcomes: tPermAllow.capture.permOutcomes, end: tPermAllow.events.find((e) => e.type === 'run_end') }));

  const tPermReject = await runTurn({ prompt: 'ls /Volumes' }, { MOCK_AGY_MODE: 'ask-permission' }, ({ runId, event }) => {
    if (event.type === 'question') {
      rt.answer(runId, event.id, { confirmed: false });
    }
  });
  ok('ACP session/request_permission answer(confirmed:false) sends deny option and records rejected',
    tPermReject.events.some((e) => e.type === 'question_answered' && e.outcome === 'rejected')
    && tPermReject.capture.permOutcomes[0]?.outcome?.optionId === 'deny'
    && tPermReject.events.find((e) => e.type === 'run_end')?.text === 'Permission rejected');

  let sessionQuestionCount = 0;
  const tPermSession = await runTurn({ prompt: 'ls twice' }, { MOCK_AGY_MODE: 'ask-permission-session' }, ({ runId, event }) => {
    if (event.type === 'question') {
      sessionQuestionCount++;
      rt.answer(runId, event.id, { confirmed: true, scope: 'session' });
    }
  });
  ok('ACP allow-for-session caches rule and auto-approves subsequent matching tool permission',
    sessionQuestionCount === 1
    && tPermSession.events.some((e) => e.type === 'question_answered' && e.outcome === 'allowed-session' && !e.auto)
    && tPermSession.events.some((e) => e.type === 'question_answered' && e.outcome === 'allowed-session' && e.auto === true)
    && tPermSession.events.find((e) => e.type === 'run_end')?.text === 'Perm2:allow_always',
    JSON.stringify({ sessionQuestionCount, answered: tPermSession.events.filter((e) => e.type === 'question_answered') }));

  // ── 7. RPC error, crash mid-prompt, and failed tool with empty output ──
  const tRpcErr = await runTurn({}, { MOCK_AGY_MODE: 'rpc-error' });
  ok('ACP JSON-RPC error -> run_error + run_end(error)',
    tRpcErr.events.some((e) => e.type === 'run_error' && /network interrupted/.test(e.message))
    && tRpcErr.events.find((e) => e.type === 'run_end')?.how === 'error');

  const tCrashMid = await runTurn({}, { MOCK_AGY_MODE: 'crash-mid-prompt' });
  ok('process exit mid-prompt -> run_error + run_end(error)',
    tCrashMid.events.some((e) => e.type === 'run_error' && /unexpected crash mid-prompt/.test(e.message))
    && tCrashMid.events.find((e) => e.type === 'run_end')?.how === 'error');

  const tToolErrEmpty = await runTurn({}, { MOCK_AGY_MODE: 'tool-error-empty' });
  ok('failed tool (exit_code!=0) with empty response emits explicit run_error instead of silent empty success',
    tToolErrEmpty.events.some((e) => e.type === 'tool_execution_end' && e.isError === true && /Operation not permitted/.test(e.result))
    && tToolErrEmpty.events.some((e) => e.type === 'run_error' && /Operation not permitted/.test(e.message))
    && tToolErrEmpty.events.find((e) => e.type === 'run_end')?.how === 'error',
    JSON.stringify(tToolErrEmpty.events));

  // ── 8. guard.json permission flags & allow-all auto-approval ──
  const tdDir = join(workDir, '.thoughtdag');
  mkdirSync(tdDir, { recursive: true });
  writeFileSync(join(tdDir, 'guard.json'), JSON.stringify({ mode: 'ask', allow: ['/extra/dir'] }));
  const tAsk = await runTurn({});
  ok('guard ask -> acp --stdio --sandbox + --add-dir',
    tAsk.capture.args.includes('acp') && tAsk.capture.args.includes('--sandbox')
    && !tAsk.capture.args.includes('--dangerously-skip-permissions')
    && tAsk.capture.args.includes('--add-dir') && tAsk.capture.args[tAsk.capture.args.indexOf('--add-dir') + 1] === '/extra/dir');

  writeFileSync(join(tdDir, 'guard.json'), JSON.stringify({ mode: 'auto', allow: [] }));
  const tAuto = await runTurn({});
  ok('guard auto -> calls session/set_mode(auto)',
    tAuto.capture.rpcLog.some((r) => r.method === 'session/set_mode' && r.params?.modeId === 'auto'));

  writeFileSync(join(tdDir, 'guard.json'), JSON.stringify({ mode: 'allow', allow: ['/extra/two'] }));
  const tAllow = await runTurn({}, { MOCK_AGY_MODE: 'ask-permission' });
  ok('guard allow -> --dangerously-skip-permissions + --add-dir + auto-approves any permission request',
    tAllow.capture.args.includes('--dangerously-skip-permissions')
    && tAllow.capture.args.includes('--add-dir') && tAllow.capture.args[tAllow.capture.args.indexOf('--add-dir') + 1] === '/extra/two'
    && !tAllow.events.some((e) => e.type === 'question')
    && tAllow.events.find((e) => e.type === 'run_end')?.text === 'Listed /Volumes OK');
  writeFileSync(join(tdDir, 'guard.json'), JSON.stringify({ mode: 'ask', allow: [] }));

  // ── 9. abort() + session/cancel, process-group kill, idle watchdog (paused during approval) ──
  process.env.MOCK_AGY_MODE = 'hang-with-child';
  const abortEvents = [];
  let abortResolve;
  const abortDone = new Promise((r) => { abortResolve = r; });
  const abortRunId = await rt.run({ cwd: workDir, prompt: 'hang' }, ({ event }) => {
    abortEvents.push(event);
    if (event.type === 'run_end') abortResolve();
  });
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

  // Idle watchdog pauses while waiting for user approval!
  process.env.MOCK_AGY_MODE = 'ask-permission-slow';
  process.env.TD_AGENT_IDLE_MS = '180';
  const slowPermTurn = await runTurn({ prompt: 'wait for user' }, {}, ({ runId, event }) => {
    if (event.type === 'question') {
      setTimeout(() => rt.answer(runId, event.id, { confirmed: true }), 320);
    }
  });
  delete process.env.MOCK_AGY_MODE;
  delete process.env.TD_AGENT_IDLE_MS;
  ok('idle watchdog pauses while awaiting user permission approval',
    slowPermTurn.events.find((e) => e.type === 'run_end')?.how === 'end'
    && slowPermTurn.events.find((e) => e.type === 'run_end')?.text === 'Listed /Volumes OK',
    JSON.stringify(slowPermTurn.events.find((e) => e.type === 'run_end')));

  // Idle watchdog still fires when genuinely silent with no pending approval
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

  // ── 10. http.cjs & terminal.cjs registration ──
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
  ok('http.cjs /agents/available includes agy', availResp.handled && availResp.status === 200 && Object.prototype.hasOwnProperty.call(availResp.json, 'agy'));
  const modelsResp = await callHttp('GET', '/agents/models?runtime=agy');
  ok('http.cjs /agents/models?runtime=agy returns agy catalog', modelsResp.handled && modelsResp.status === 200 && modelsResp.json?.installed === true && modelsResp.json?.models?.length === 3);
  process.env.MOCK_AGY_MODE = 'idle-hang';
  const runHttpResp = await callHttp('POST', '/agents/run', { runtime: 'agy', cwd: workDir, prompt: 'http hang', model: { provider: 'agy', id: 'gemini-4-neon-low' } });
  const httpRunId = runHttpResp.json?.runId;
  const ansHttpResp = await callHttp('POST', '/agents/answer', { runId: httpRunId, requestId: 'unknown-q', response: { confirmed: true } });
  const abortHttpResp = await callHttp('POST', '/agents/abort', { runId: httpRunId });
  delete process.env.MOCK_AGY_MODE;
  ok('http.cjs /agents/run, /agents/answer, /agents/abort route to agy',
    runHttpResp.status === 200 && !!httpRunId && ansHttpResp.json?.ok === false && abortHttpResp.json?.ok === true);
  ok('terminal.cjs PROGRAMS.agy formats agy --conversation', PROGRAMS.agy('conv-1234') === "agy --conversation 'conv-1234'");
  httpSvc.shutdown();

  // ── 11. Frontend agent-runtime.ts bundle verification ──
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

  globalThis.__canvas = {
    nodes: [
      { id: 'A', data: { question: 'q1', response: 'r1', agentSession: { runtime: 'agy', sessionId: S_AGY, sessionFile: null, cwd: workDir } } },
      { id: 'B', data: { question: 'q2', response: '' } },
    ],
    edges: [{ id: 'A-B', source: 'A', target: 'B' }],
  };
  const routeCont = await agentOutbound(AGY_MODEL, 'B');
  ok('agentOutbound continues agy turn via agentSession.sessionId without sessionFile',
    routeCont?.continue === true && routeCont.sessionId === S_AGY && routeCont.cwd === workDir);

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
    routeSibling?.cwd === workDir && !routeSibling.continue && !routeSibling.sessionId);

  const routeRegen = await agentOutbound(AGY_MODEL, 'B');
  ok('agentOutbound allows regenerating existing child node B with S_AGY',
    routeRegen?.continue === true && routeRegen.sessionId === S_AGY);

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
    routeExplore?.cwd === workDir && !routeExplore.continue && !routeExplore.sessionId);
  const routeBranchCtxOnly = await agentOutbound(AGY_MODEL, 'E_NO_FLAG');
  ok('agentOutbound defense-in-depth: branchContext node starts fresh off agy parent',
    routeBranchCtxOnly?.cwd === workDir && !routeBranchCtxOnly.continue && !routeBranchCtxOnly.sessionId);
  const routeNormalBesideExplore = await agentOutbound(AGY_MODEL, 'F');
  ok('agentOutbound normal follow-up beside explore branch continues parent agy session',
    routeNormalBesideExplore?.continue === true && routeNormalBesideExplore.sessionId === S_AGY);

  globalThis.__canvas = {
    nodes: [
      { id: 'P', data: { question: 'q1', response: 'r1', agentSession: { runtime: 'pi', sessionId: S_PI, sessionFile: null, cwd: workDir } } },
      { id: 'N', data: { question: 'q2', response: '' } },
    ],
    edges: [{ id: 'P-N', source: 'P', target: 'N' }],
  };
  const routeCross = await agentOutbound(AGY_MODEL, 'N');
  ok('agentOutbound starts fresh when switching from pi parent to agy',
    routeCross?.cwd === workDir && !routeCross.continue && !routeCross.sessionId);
  const routePiReg = await agentOutbound('pi/anthropic/claude', 'N');
  ok('agentOutbound regression: pi without ledger does NOT continue via agentSession.sessionId',
    routePiReg?.cwd === workDir && !routePiReg.continue && !routePiReg.sessionId);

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
    () => {}, undefined, [], undefined, AGY_MODEL, { cwd: workDir, sessionId: S_AGY, continue: true }, 'B',
  );
  ok('agentCallStream continuing agy turn forwards sessionId, sends only question, and drops global agentEffort',
    resText === 'ok2' && capturedBridgeReq?.sessionId === S_AGY && capturedBridgeReq?.prompt === 'follow-up question' && capturedBridgeReq?.effort === undefined);

  // PDF & large non-PDF file pointers
  const giantPdfBody = 'EXTRACTED_PDF_SENTENCE_SHOULD_NOT_BE_INLINED '.repeat(2500);
  const giantCsvBody = 'colA,colB,colC\n' + '1,2,LONG_CSV_ROW_SHOULD_NOT_BE_INLINED\n'.repeat(400);
  const smallTxtBody = 'SHORT_CONFIG_LINE=42';
  ok('agentPointerInfo classifies PDF, large File (>8KiB), and skips small File (<=8KiB)',
    agentPointerInfo('[PDF: Paper.pdf]\nhello')?.name === 'Paper.pdf'
    && agentPointerInfo(`[File: big.csv]\n${giantCsvBody}`)?.name === 'big.csv'
    && agentPointerInfo(`[File: small.txt]\n${smallTxtBody}`) === null);

  const compiledMixedFiles = compileForAgent(
    [
      { role: 'user', content: `[PDF: Paper-2024.pdf]\n${giantPdfBody}` },
      { role: 'user', content: `[File: big.csv]\n${giantCsvBody}` },
      { role: 'user', content: `[File: small.txt]\n${smallTxtBody}` },
      { role: 'user', content: '[Note]\nKEEP_NOTE_TEXT' },
      { role: 'user', content: 'Summarize all.' },
    ],
    new Map([
      ['Paper-2024.pdf', '/ws/.thoughtdag/materials/Paper-2024.pdf'],
      ['big.csv', '/ws/.thoughtdag/materials/big.csv'],
      ['small.txt', '/ws/.thoughtdag/materials/small.txt'],
    ]),
  );
  ok('compileForAgent replaces materialized PDFs & >8KiB files with pointers while keeping small files & notes inline',
    !compiledMixedFiles.context.includes('EXTRACTED_PDF_SENTENCE_SHOULD_NOT_BE_INLINED')
    && !compiledMixedFiles.context.includes('LONG_CSV_ROW_SHOULD_NOT_BE_INLINED')
    && compiledMixedFiles.context.includes('/ws/.thoughtdag/materials/Paper-2024.pdf')
    && compiledMixedFiles.context.includes('/ws/.thoughtdag/materials/big.csv')
    && compiledMixedFiles.context.includes('SHORT_CONFIG_LINE=42')
    && compiledMixedFiles.context.includes('KEEP_NOTE_TEXT'));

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
      { id: 'ANC_PDF', data: { question: 'turn 1', response: 'ans 1', agentSession: { runtime: 'agy', sessionId: S_AGY, sessionFile: null, cwd: workDir }, attachments: [{ id: 'att-anc', name: 'Ancestor.pdf', type: 'application/pdf', content: Buffer.from('%PDF-anc').toString('base64') }] } },
      { id: 'CONT_NEW_ATT', data: { question: 'Check appendix.', response: '', attachments: [{ id: 'att-new', name: 'Appendix.pdf', type: 'application/pdf', content: Buffer.from('%PDF-new').toString('base64') }] } },
    ],
    edges: [{ id: 'e-cont-att', source: 'ANC_PDF', target: 'CONT_NEW_ATT', data: {} }],
  };
  capturedBridgeReq = null;
  await agentCallStream(
    [{ role: 'user', content: 'turn 1' }, { role: 'assistant', content: 'ans 1' }, { role: 'user', content: 'Check appendix.' }],
    () => {}, undefined, [], undefined, AGY_MODEL, { cwd: workDir, sessionId: S_AGY, continue: true }, 'CONT_NEW_ATT',
  );
  ok('continuing turn materializes ONLY current node attachments and appends file pointer to question',
    writtenBatches.length === 1 && writtenBatches[0].length === 1 && writtenBatches[0][0] === 'Appendix.pdf'
    && (capturedBridgeReq?.prompt ?? '').includes(`${workDir}/.thoughtdag/materials/Appendix.pdf`)
    && !(capturedBridgeReq?.prompt ?? '').includes('Ancestor.pdf'));

  // tool_execution_end error forwarding
  const observedTools = [];
  globalThis.window.desktopAgents.run = async () => {
    setTimeout(() => {
      eventCb?.({ runId: 'run-tool-err', event: { type: 'tool_execution_start', toolCallId: 'tc-e1', toolName: 'run_command', args: { CommandLine: 'ls /Volumes' } } });
      eventCb?.({ runId: 'run-tool-err', event: { type: 'tool_execution_end', toolCallId: 'tc-e1', toolName: 'run_command', isError: true, result: 'permission check failed' } });
      eventCb?.({ runId: 'run-tool-err', event: { type: 'run_error', message: 'Tool failed' } });
    }, 10);
    return 'run-tool-err';
  };
  let caughtToolErr = '';
  try {
    await agentCallStream([{ role: 'user', content: 'ls /Volumes' }], () => {}, undefined, [], { onAgentTool: (c) => observedTools.push(c) }, AGY_MODEL, { cwd: workDir }, 'CONT_NEW_ATT');
  } catch (e) { caughtToolErr = e instanceof Error ? e.message : String(e); }
  const endCall = observedTools.find((c) => c.phase === 'end' && c.id === 'tc-e1');
  ok('agentCallStream forwards tool_execution_end error details to onAgentTool and throws run_error',
    endCall?.isError === true && /permission check failed/.test(endCall?.error ?? '') && /Tool failed/.test(caughtToolErr));

  // ── 12. Optional Live ACP Smoke Test (TD_TEST_LIVE_AGY=1) ──
  if (process.env.TD_TEST_LIVE_AGY === '1') {
    process.env.HOME = origHome;
    process.env.PATH = origPath;
    const { locate } = require(join(ROOT, 'runtime/agents/where.cjs'));
    const liveLocate = () => locate('agy', origHome ? [join(origHome, '.local', 'bin')] : []);
    const liveRt = createAgyRuntime({ locateBin: liveLocate });
    const liveBin = await liveRt.available();
    ok('live agy binary found', !!liveBin, liveBin ?? 'not found');
    const liveCat = await liveRt.models();
    ok('live agy models() succeeds', liveCat.installed === true && liveCat.models.length > 0, `count=${liveCat.models.length}`);
    if (liveCat.models.length > 0) {
      const liveWork = join(tmp, 'live-work');
      mkdirSync(liveWork, { recursive: true });
      const pickModel = liveCat.models.find((m) => m.id.includes('low')) ?? liveCat.models[0];
      const runLive = (req, onAny = null) => new Promise((resolve) => {
        const events = [];
        void liveRt.run({ cwd: liveWork, model: { provider: 'agy', id: pickModel.id }, ...req }, ({ runId, event }) => {
          events.push(event);
          onAny?.({ runId, event });
          if (event.type === 'run_end') resolve(events);
        });
      });

      // Turn 1: live interactive permission approval on /Volumes under --sandbox!
      let liveAsked = false;
      const live1 = await runLive(
        { prompt: 'Run `ls /Volumes` with run_command and reply with token AGY_ACP_VOLUMES_OK plus the count of entries.' },
        ({ runId, event }) => {
          if (event.type === 'question') {
            liveAsked = true;
            liveRt.answer(runId, event.id, { confirmed: true });
          }
        },
      );
      const live1Sid = live1.find((e) => e.type === 'session')?.sessionId;
      const live1End = live1.find((e) => e.type === 'run_end');
      ok('live agy ACP turn 1 triggers interactive approval for /Volumes and succeeds after answer(confirmed:true)',
        live1End?.how === 'end' && !!live1Sid && liveAsked && /AGY_ACP_VOLUMES_OK/.test(live1End?.text ?? ''),
        JSON.stringify({ liveAsked, how: live1End?.how, sid: live1Sid, text: (live1End?.text ?? '').slice(0, 160) }));

      if (live1Sid) {
        const live2 = await runLive({ sessionId: live1Sid, prompt: 'What exact token starting with AGY_ACP_ did I ask you to include in your previous answer? Reply with just that token.' });
        const live2End = live2.find((e) => e.type === 'run_end');
        ok('live agy ACP turn 2 session/load remembers turn 1 without duplicating history',
          live2End?.how === 'end' && /AGY_ACP_VOLUMES_OK/.test(live2End?.text ?? ''),
          JSON.stringify({ how: live2End?.how, text: (live2End?.text ?? '').slice(0, 160) }));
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
