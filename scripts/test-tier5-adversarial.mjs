#!/usr/bin/env node
// Tier-5 White-Box Adversarial Regression Suite (M5.5 Phase 2):
//   1. agy.cjs: empty/whitespace tool_info.error must not shadow output/result; error objects without .message surface over output
//   2. use-models.ts: getModelsOnce() clears inflight on failure & guards !r.ok (no 502 cache poisoning),
//      allowing recovery of getModelsOnce(), recheckAgents(), and judge() .env discovery
//   3. server.mjs: whitespace-only DASHSCOPE_API_KEY & empty "Bearer   " -> dashscopeEnv: false & /api/judge 401
//   4. functions/api/[[path]].js: handleJudge strips blank and empty-Bearer Authorization headers (CF Worker parity)
//   5. judge.ts: storedDashScopeKey().region === 'intl' endpoint routing + 400-fallback non-JSON HTML error
//   6. http-bridge.ts: /agents/models !r.ok guard against 502 HTML/JSON error responses
//   7. r3-scroll-memory.mjs: switchNodeByClickOrArrow enforces panelBox.x - 16 clearance without w*0.75 blind fallback
//   8. agent-runtime.ts: agy explore-from-selection branch starts fresh & preserves branchContext
//   9. JudgeSettings.tsx (Chromium DOM): typing explicit key preserves stored intl region until user explicitly switches to cn
//  10. agy.cjs: >256KiB prompt (--input-format stream-json) early child exit survives EPIPE without crashing host
//  11. ModelPicker.tsx (Chromium DOM): opening picker while /api/models is populated and installAgentsHttpBridge is pending triggers /api/agents/models & renders Antigravity once td:agents-ready fires
//
// Run: node scripts/test-tier5-adversarial.mjs

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, copyFileSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
let checks = 0;
let failures = 0;
const ok = (name, cond, extra = '') => {
  checks++;
  if (!cond) failures++;
  console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => r(p));
  });
});

const tmp = realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'tdag-tier5-')));
const children = [];

try {
  // ── 1. agy.cjs empty-string tool_info.error ──
  const { createAgyRuntime } = require(join(ROOT, 'runtime/agents/agy.cjs'));
  const binDir = join(tmp, 'bin');
  const workDir = join(tmp, 'work');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const mockAgy = join(binDir, 'agy');
  writeFileSync(mockAgy, `#!${process.execPath}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
out({ event: 'init', conversation_id: 't5-conv-1', init: { conversation_id: 't5-conv-1', model: 'gemini-4-neon-low' } });
out({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', state: 'DONE', tool_name: 'read_file', tool_info: { call_id: 'c1', error: '', output: 'EXPECTED_OUTPUT_CASE_1' } } });
out({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'DONE', tool_name: 'read_file', tool_info: { call_id: 'c2', error: { message: '' }, result: 'EXPECTED_RESULT_CASE_2' } } });
out({ event: 'step_update', step_update: { step_index: 3, step_type: 'tool', state: 'DONE', tool_name: 'read_file', tool_info: { call_id: 'c3', error: '   ', output: 'EXPECTED_WS_CASE_3' } } });
out({ event: 'step_update', step_update: { step_index: 4, step_type: 'tool', state: 'ERROR', tool_name: 'run_command', tool_info: { call_id: 'c4', error: { message: '' }, output: 'ERR_FALLBACK_4' } } });
out({ event: 'step_update', step_update: { step_index: 5, step_type: 'tool', state: 'DONE', tool_name: 'run_command', tool_info: { call_id: 'c5', error: { message: 'boom' }, output: 'ignored' } } });
out({ event: 'step_update', step_update: { step_index: 6, step_type: 'tool', state: 'DONE', tool_name: 'run_command', tool_info: { call_id: 'c6', error: { detail: 'real detail' }, output: 'ignored' } } });
out({ event: 'result', result: { conversation_id: 't5-conv-1', status: 'SUCCESS', response: 'done' } });
process.exit(0);
`);
  chmodSync(mockAgy, 0o755);
  const rt = createAgyRuntime({ locateBin: async () => ({ path: mockAgy, searched: [binDir] }) });
  const agyEvents = [];
  await new Promise((resolve, reject) => {
    rt.run({ cwd: workDir, prompt: 'test' }, ({ event }) => {
      agyEvents.push(event);
      if (event.type === 'run_end') resolve();
    }).catch(reject);
  });
  rt.shutdown();
  const byCall = (id) => agyEvents.find((e) => e.type === 'tool_execution_end' && e.toolCallId === id);
  ok(
    'agy.cjs: empty/whitespace tool_info.error falls through to output/result & preserves real errors',
    byCall('c1')?.result === 'EXPECTED_OUTPUT_CASE_1' && byCall('c1')?.isError === false
      && byCall('c2')?.result === 'EXPECTED_RESULT_CASE_2' && byCall('c2')?.isError === false
      && byCall('c3')?.result === 'EXPECTED_WS_CASE_3' && byCall('c3')?.isError === false
      && byCall('c4')?.result === 'ERR_FALLBACK_4' && byCall('c4')?.isError === true
      && byCall('c5')?.result === 'boom' && byCall('c5')?.isError === true
      && byCall('c6')?.result === '{"detail":"real detail"}' && byCall('c6')?.isError === true,
    JSON.stringify({ c1: byCall('c1'), c2: byCall('c2'), c3: byCall('c3'), c4: byCall('c4'), c5: byCall('c5'), c6: byCall('c6') }),
  );

  // ── 1B. agy.cjs large prompt (>256KiB) early-exit EPIPE survival ──
  const mockAgyEpipe = join(binDir, 'agy-epipe');
  writeFileSync(mockAgyEpipe, `#!${process.execPath}
process.stderr.write('Error: early exit before reading stdin\\n');
process.exit(1);
`);
  chmodSync(mockAgyEpipe, 0o755);
  const rtEpipe = createAgyRuntime({ locateBin: async () => ({ path: mockAgyEpipe, searched: [binDir] }) });
  const epipeEvents = [];
  await new Promise((resolve, reject) => {
    rtEpipe.run({ cwd: workDir, prompt: 'z'.repeat(300000) }, ({ event }) => {
      epipeEvents.push(event);
      if (event.type === 'run_end') resolve();
    }).catch(reject);
  });
  rtEpipe.shutdown();
  ok(
    'agy.cjs: >256KiB prompt early child exit survives EPIPE and emits run_error + run_end(error)',
    epipeEvents.some((e) => e.type === 'run_error' && /early exit before reading stdin/.test(e.message))
      && epipeEvents.find((e) => e.type === 'run_end')?.how === 'error',
    JSON.stringify(epipeEvents),
  );

  // ── 2. use-models.ts + judge.ts recovery & 502 non-poisoning + storedDashScopeKey().region ──
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  let modelsMode = 'down';
  let modelsCalls = 0;
  let judgeCalls = 0;
  let agentModelsCalls = 0;
  const seenJudgePosts = [];
  globalThis.window = {
    location: { search: '', hash: '', pathname: '/', hostname: 'localhost', origin: 'http://localhost', href: 'http://localhost/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    desktopAgents: {
      capabilities: { nativePicker: false },
      available: async () => ({}),
      models: async () => {
        agentModelsCalls++;
        return { installed: false, models: [], default: null };
      },
      run: async () => 'r1',
      abort: async () => true,
      workspace: async () => workDir,
      guardWrite: async () => true,
      writeMaterials: async () => ({ dir: null, written: [] }),
      onEvent: () => {},
    },
  };
  globalThis.location = globalThis.window.location;
  globalThis.document = { addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' };
  if (!globalThis.navigator) {
    Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true });
  }

  let dashMockMode = 'normal';
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/models')) {
      modelsCalls++;
      if (modelsMode === 'down') throw new Error('ECONNREFUSED');
      if (modelsMode === '502-json') {
        return new Response(JSON.stringify({ error: 'Bad Gateway' }), { status: 502, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        models: [{ id: 'qwen-plus', name: 'Qwen Plus', provider: 'Qwen', vision: false }],
        default: 'qwen-plus',
        capabilities: { webSearch: true, searchEngine: 'anysearch', scholarSearch: true, vision: false, dashscopeEnv: true },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.endsWith('/api/judge')) {
      judgeCalls++;
      const payload = JSON.parse(String(init?.body || '{}'));
      seenJudgePosts.push(payload);
      if (dashMockMode === '400-html') {
        if ('enable_thinking' in (payload.body || {})) {
          return new Response(JSON.stringify({ error: { message: 'Unsupported parameter: enable_thinking' } }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        return new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } });
      }
      return new Response(JSON.stringify({
        model: 'qwen-plus',
        choices: [{ message: { content: '{"q":{"noul":0.9}}' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch URL in tier5 test: ${u}`);
  };

  const bundlePath = join(tmp, 'tier5-front.mjs');
  await build({
    stdin: {
      contents: [
        "export { getModelsOnce, recheckAgents } from './lib/use-models';",
        "export { judge, judgeReset, DEFAULT_JUDGE, storedDashScopeKey } from './lib/judge';",
        "export { installAgentsHttpBridge } from './lib/agents/http-bridge';",
      ].join('\n'),
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: bundlePath,
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ DEV: false, VITE_API_BASE: '' }),
      'import.meta.env.DEV': 'false',
      'import.meta.env.VITE_API_BASE': '""',
    },
  });
  const mod = await import(pathToFileURL(bundlePath).href);

  // 2A: down -> 502 JSON -> 200 recovery
  const mDown = await mod.getModelsOnce();
  const m502 = await (async () => { modelsMode = '502-json'; return mod.getModelsOnce(); })();
  let judgeDownErr = '';
  try {
    await mod.judge({ x: 1 }, { q: { type: 'noul', instructions: 'Yes?' } }, { settings: { ...mod.DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '' } });
  } catch (e) {
    judgeDownErr = e.message;
  }
  modelsMode = 'ok';
  const callsBeforeRecovery = modelsCalls;
  const mRecovered = await mod.getModelsOnce();
  await mod.recheckAgents();
  mod.judgeReset();
  const jRecovered = await mod.judge({ x: 1 }, { q: { type: 'noul', instructions: 'Yes?' } }, { settings: { ...mod.DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '' } });

  ok(
    'use-models.ts: getModelsOnce() does not cache null or 502 JSON & recovers recheckAgents + judge() .env lookup',
    mDown === null && m502 === null && /no judge configured/.test(judgeDownErr)
      && mRecovered?.models?.some((m) => m.id === 'qwen-plus')
      && modelsCalls === callsBeforeRecovery + 1
      && agentModelsCalls >= 4
      && jRecovered?.answers?.q?.noul === 0.9,
    JSON.stringify({ mDown, m502, judgeDownErr, callsBeforeRecovery, modelsCalls, agentModelsCalls, jRecovered }),
  );

  // 2B: storedDashScopeKey().region === 'intl' routing vs explicit override vs explicit key
  store.set('thoughtdag.providers', JSON.stringify([{
    preset: 'dashscope',
    name: 'DashScope Intl',
    baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    apiKey: 'sk-intl-only-key',
    models: [{ id: 'qwen-plus' }],
  }]));
  seenJudgePosts.length = 0;
  await mod.judge({ x: 1 }, { q: { type: 'noul', instructions: 'Yes?' } }, { settings: { ...mod.DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '', dashscopeRegion: 'cn' } });
  await mod.judge({ x: 1 }, { q: { type: 'noul', instructions: 'Yes?' } }, { settings: { ...mod.DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '', dashscopeRegion: 'cn', dashscopeRegionExplicit: true } });
  await mod.judge({ x: 1 }, { q: { type: 'noul', instructions: 'Yes?' } }, { settings: { ...mod.DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: 'sk-explicit', dashscopeRegion: 'cn' } });
  ok(
    'judge.ts: storedDashScopeKey().region=intl honored by default; explicit region & explicit key override cleanly',
    seenJudgePosts[0]?.url === 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions'
      && seenJudgePosts[0]?.headers?.Authorization === 'Bearer sk-intl-only-key'
      && seenJudgePosts[1]?.url === 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
      && seenJudgePosts[2]?.url === 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
      && seenJudgePosts[2]?.headers?.Authorization === 'Bearer sk-explicit',
    JSON.stringify(seenJudgePosts.map((p) => ({ url: p.url, auth: p.headers?.Authorization }))),
  );
  store.delete('thoughtdag.providers');

  // 2C: 400-fallback returning non-JSON HTML
  dashMockMode = '400-html';
  let html400Err = '';
  try {
    await mod.judge({ x: 1 }, { q: { type: 'noul', instructions: 'Yes?' } }, { settings: { ...mod.DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: 'sk-1' }, force: true });
  } catch (e) {
    html400Err = e.message;
  }
  dashMockMode = 'normal';
  ok('judge.ts: 400-fallback returning non-JSON HTML throws clean non-JSON error', /502 with non-JSON/i.test(html400Err), html400Err);

  // ── 3. http-bridge.ts !r.ok guard on /agents/models ──
  delete globalThis.window.desktopAgents;
  globalThis.EventSource = class { close() {} };
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/agents/available')) return new Response(JSON.stringify({ agy: '/usr/bin/agy' }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/agents/models')) return new Response('<html>502</html>', { status: 502, headers: { 'content-type': 'text/html' } });
    return new Response('{}', { status: 200 });
  };
  const installed = await mod.installAgentsHttpBridge('http://127.0.0.1:3001/api');
  const httpBridgeModels = await globalThis.window.desktopAgents.models('agy');
  ok(
    'http-bridge.ts: /agents/models guards !r.ok on 502 HTML without crashing',
    installed === true && httpBridgeModels.installed === false && /HTTP 502/.test(httpBridgeModels.error ?? ''),
    JSON.stringify(httpBridgeModels),
  );

  // ── 4. server.mjs whitespace-only DASHSCOPE_API_KEY ──
  const upstreamPort = await freePort();
  let upstreamAuthSeen = null;
  const upstreamSrv = createServer((req, res) => {
    upstreamAuthSeen = req.headers.authorization ?? null;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => upstreamSrv.listen(upstreamPort, '127.0.0.1', r));
  try {
    const srvDir = join(tmp, 'srv');
    mkdirSync(srvDir, { recursive: true });
    copyFileSync(join(ROOT, 'server.mjs'), join(srvDir, 'server.mjs'));
    symlinkSync(join(ROOT, 'node_modules'), join(srvDir, 'node_modules'));
    const port = await freePort();
    const env = { ...process.env, PORT: String(port), DASHSCOPE_API_KEY: '   \t  ', DASHSCOPE_BASE_URL: `http://127.0.0.1:${upstreamPort}/compatible-mode/v1` };
    for (const k of ['ZHIPU_API_KEY', 'OPENROUTER_API_KEY', 'DEEPSEEK_API_KEY', 'MOONSHOT_API_KEY', 'OLLAMA_MODELS']) delete env[k];
    const srv = spawn(process.execPath, [join(srvDir, 'server.mjs')], { cwd: srvDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(srv);
    let log = '';
    srv.stdout.on('data', (d) => { log += d; });
    srv.stderr.on('data', (d) => { log += d; });
    for (let i = 0; i < 100 && !/running on/.test(log); i++) await sleep(50);
    const realFetch = (await import('node:http')) ? globalThis.__origFetch || undefined : undefined;
    // Restore Node's built-in fetch via undici/globalThis? We overwrote globalThis.fetch above — use node:http directly!
    void realFetch;
    const httpReq = (path, method = 'GET', bodyObj = null) => new Promise((resolve, reject) => {
      const req = require('node:http').request({ host: '127.0.0.1', port, path, method, headers: bodyObj ? { 'content-type': 'application/json' } : {} }, (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw || '{}') }));
      });
      req.on('error', reject);
      if (bodyObj) req.write(JSON.stringify(bodyObj));
      req.end();
    });
    const mWs = await httpReq('/api/models');
    const jWs = await httpReq('/api/judge', 'POST', { url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', headers: {}, body: {} });
    const jEmptyBearer = await httpReq('/api/judge', 'POST', { url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', headers: { Authorization: 'Bearer   ' }, body: {} });
    ok(
      'server.mjs: whitespace DASHSCOPE_API_KEY & empty "Bearer   " header return 401 without calling upstream',
      mWs.body?.capabilities?.dashscopeEnv === false && jWs.status === 401 && jEmptyBearer.status === 401 && upstreamAuthSeen === null,
      JSON.stringify({ caps: mWs.body?.capabilities, jWs, jEmptyBearer, upstreamAuthSeen }),
    );
  } finally {
    upstreamSrv.close();
  }

  // ── 5. functions/api/[[path]].js blank Authorization parity ──
  const hosted = await import(pathToFileURL(join(ROOT, 'functions', 'api', '[[path]].js')).href);
  let cfHeadersSeen = null;
  globalThis.fetch = async (_url, init) => {
    cfHeadersSeen = init?.headers;
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const cfRes = await hosted.onRequest({
    request: new Request('https://example.com/api/judge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
        headers: { Authorization: '   ', authorization: '' },
        body: {},
      }),
    }),
    params: { path: ['judge'] },
  });
  const cfHeadersBlank = cfHeadersSeen;
  const cfResBearer = await hosted.onRequest({
    request: new Request('https://example.com/api/judge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
        headers: { Authorization: 'Bearer   ', authorization: 'bearer' },
        body: {},
      }),
    }),
    params: { path: ['judge'] },
  });
  ok(
    'functions/api/[[path]].js: handleJudge strips blank and empty-Bearer Authorization headers',
    cfRes.status === 200 && cfResBearer.status === 200
      && !('Authorization' in (cfHeadersBlank || {})) && !('authorization' in (cfHeadersBlank || {}))
      && !('Authorization' in (cfHeadersSeen || {})) && !('authorization' in (cfHeadersSeen || {})),
    JSON.stringify({ cfHeadersBlank, cfHeadersSeen }),
  );

  // ── 6. r3-scroll-memory.mjs click clearance guard check ──
  const r3Src = readFileSync(join(ROOT, 'scripts/e2e/suites/r3-scroll-memory.mjs'), 'utf8');
  const switchFn = r3Src.slice(r3Src.indexOf('export async function switchNodeByClickOrArrow'), r3Src.indexOf('function twoIndependentLongNodesFixture'));
  ok(
    'r3-scroll-memory.mjs: switchNodeByClickOrArrow checks maxSafeX=panelBox.x-16 and removes unconditional w*0.75 fallback',
    switchFn.includes('arg.pb.x - 16') && !switchFn.includes('return { x: Math.max(40, w * 0.75)') && switchFn.includes('assert('),
  );

  // ── 7. agent-runtime.ts: agy explore-from-selection branch must start fresh & preserve branchContext ──
  const agyBundle = join(tmp, 'tier5-agy-rt.mjs');
  await build({
    entryPoints: [join(ROOT, 'src/lib/agents/agent-runtime.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: agyBundle,
    logLevel: 'silent',
    define: { 'import.meta.env.DEV': 'false' },
    plugins: [{
      name: 'stubs',
      setup(b) {
        const STUBS = {
          store: 'export const useStore = { getState: () => globalThis.__t5Canvas, setState: () => {} };',
          projects: 'export const useProjects = { getState: () => globalThis.__t5Projects };',
          'ui-store': 'export const useUiStore = { getState: () => ({ agentEffort: "max" }) };',
          'dsh-bridge': 'export const currentDshSession = () => null;',
          adapters: 'export {};',
          'attachment-vault': 'export {};',
        };
        b.onResolve({ filter: /^\.\.?\/.*(store|projects|ui-store|dsh-bridge|adapters|attachment-vault)$/ }, (a) => ({ path: a.path.split('/').pop(), namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }));
      },
    }],
  });
  const agyRt = await import(pathToFileURL(agyBundle).href);
  const AGY_SID = 'conv-main-tier5';
  globalThis.__t5Projects = { activeId: 'p1', projects: [{ id: 'p1', agentCwd: workDir }] };
  globalThis.__t5Canvas = {
    nodes: [
      { id: 'A', data: { question: 'root q', response: 'root answer', agentSession: { runtime: 'agy', sessionId: AGY_SID, sessionFile: null, cwd: workDir } } },
      { id: 'E', data: { question: 'Why does this matter?', response: '', branchContext: 'CRITICAL_EXPLORE_TARGET_PHRASE' } },
      { id: 'B', data: { question: 'Normal follow-up', response: '' } },
    ],
    edges: [
      { id: 'edge-A-E', source: 'A', target: 'E', data: { isBranchFromSelection: true, branchYRatio: 0.5 } },
      { id: 'edge-A-B', source: 'A', target: 'B' },
    ],
  };
  let seenBridgeReq = null;
  let bridgeCb = null;
  globalThis.window.desktopAgents = {
    workspace: async () => workDir,
    guardWrite: async () => true,
    writeMaterials: async () => ({ dir: null, written: [] }),
    onEvent: (cb) => { bridgeCb = cb; },
    run: async (req) => {
      seenBridgeReq = req;
      setTimeout(() => {
        bridgeCb?.({ runId: 'r-t5', event: { type: 'session', sessionId: 'conv-new-explore', sessionFile: null, cwd: workDir } });
        bridgeCb?.({ runId: 'r-t5', event: { type: 'run_end', text: 'explore ok', how: 'end' } });
      }, 10);
      return 'r-t5';
    },
    abort: async () => true,
  };
  const routeExplore = await agyRt.agentOutbound('agy/agy/gemini-4-neon-low', 'E');
  const routeFollow = await agyRt.agentOutbound('agy/agy/gemini-4-neon-low', 'B');
  await agyRt.agentCallStream(
    [
      { role: 'user', content: 'root q' },
      { role: 'assistant', content: 'root answer' },
      { role: 'user', content: '[Regarding this passage: "CRITICAL_EXPLORE_TARGET_PHRASE"]' },
      { role: 'user', content: 'Why does this matter?' },
    ],
    () => {},
    undefined,
    [],
    undefined,
    'agy/agy/gemini-4-neon-low',
    routeExplore,
    'E',
  );
  ok(
    'agent-runtime.ts: agy explore-from-selection starts fresh, preserves branchContext, & normal follow-up still continues',
    routeExplore?.cwd === workDir && !routeExplore.continue && !routeExplore.sessionId
      && routeFollow?.continue === true && routeFollow.sessionId === AGY_SID
      && seenBridgeReq?.sessionId === undefined
      && seenBridgeReq?.prompt.includes('CRITICAL_EXPLORE_TARGET_PHRASE'),
    JSON.stringify({ routeExplore, routeFollow, seenBridgeReq }),
  );

  // ── 8. JudgeSettings.tsx (Playwright Chromium DOM): stored intl region preserved when typing key ──
  const { launchBrowser } = await import(pathToFileURL(join(ROOT, 'scripts/e2e/lib/harness.mjs')).href);
  const uiBundle = join(tmp, 'judge-settings-ui.js');
  await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import JudgeSettings from './components/ui/JudgeSettings';
        createRoot(document.getElementById('root')).render(React.createElement(JudgeSettings));
      `,
      resolveDir: join(ROOT, 'src'),
      loader: 'tsx',
    },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    outfile: uiBundle,
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ DEV: false, VITE_API_BASE: '' }),
      'import.meta.env.DEV': 'false',
      'import.meta.env.VITE_API_BASE': '""',
    },
  });
  const uiJs = readFileSync(uiBundle, 'utf8');
  const seenBrowserJudgePosts = [];
  const uiSrv = createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>');
      return;
    }
    if (req.url === '/app.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(uiJs);
      return;
    }
    if (req.url === '/api/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [], default: null, capabilities: {} }));
      return;
    }
    if (req.url === '/api/judge' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        seenBrowserJudgePosts.push({ url: parsed.url, auth: parsed.headers?.Authorization });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          model: 'qwen-plus',
          choices: [{ message: { content: '{"urgent":{"noul":0.9},"department":{"choice":"billing","probabilities":{"billing":0.9,"technical":0.05,"other":0.05}}}' } }],
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const uiPort = await freePort();
  await new Promise((r) => uiSrv.listen(uiPort, '127.0.0.1', r));
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext();
    await context.addInitScript(() => {
      localStorage.setItem('thoughtdag.providers', JSON.stringify([{
        preset: 'dashscope',
        name: 'DashScope Intl',
        baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        apiKey: 'sk-stored-intl',
        models: [{ id: 'qwen-plus' }],
      }]));
      localStorage.removeItem('thoughtdag.judge');
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    await page.goto(`http://127.0.0.1:${uiPort}/`, { waitUntil: 'networkidle' });
    await page.locator('[data-judge-provider]').waitFor({ state: 'visible', timeout: 8000 }).catch(async (e) => {
      throw new Error(`${e.message}; pageErrors=${JSON.stringify(pageErrors)}; html=${await page.evaluate(() => document.body.innerHTML)}`);
    });
    await page.locator('[data-judge-provider]').selectOption('dashscope');
    const regionBefore = await page.locator('[data-judge-dashscope-region]').inputValue();
    await page.locator('[data-judge-dashscope-key]').fill('sk-typed-intl-override');
    const regionAfter = await page.locator('[data-judge-dashscope-region]').inputValue();
    await page.locator('[data-judge-test]').click();
    await page.locator('[data-judge-test-result]').waitFor({ state: 'visible', timeout: 8000 });
    const postAfterType = seenBrowserJudgePosts[seenBrowserJudgePosts.length - 1];
    await page.locator('[data-judge-dashscope-region]').selectOption('cn');
    await page.locator('[data-judge-test]').click();
    await page.locator('[data-judge-test-result]').waitFor({ state: 'visible', timeout: 8000 });
    const postAfterExplicitCn = seenBrowserJudgePosts[seenBrowserJudgePosts.length - 1];
    ok(
      'JudgeSettings.tsx: typing explicit key preserves stored intl region until user explicitly switches to cn',
      regionBefore === 'intl'
        && regionAfter === 'intl'
        && postAfterType?.url === 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions'
        && postAfterType?.auth === 'Bearer sk-typed-intl-override'
        && postAfterExplicitCn?.url === 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      JSON.stringify({ regionBefore, regionAfter, seenBrowserJudgePosts }),
    );
    await context.close();

    // ── 9. ModelPicker.tsx (Playwright Chromium DOM): open before td:agents-ready race ──
    const pickerBundle = join(tmp, 'model-picker-ui.js');
    await build({
      stdin: {
        contents: `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import ModelPicker from './components/ui/ModelPicker';
          import { installAgentsHttpBridge } from './lib/agents/http-bridge';
          setTimeout(() => {
            void installAgentsHttpBridge('/api').then((ok) => {
              if (ok) window.dispatchEvent(new CustomEvent('td:agents-ready'));
            });
          }, 150);
          createRoot(document.getElementById('root')).render(React.createElement(ModelPicker));
        `,
        resolveDir: join(ROOT, 'src'),
        loader: 'ts',
      },
      bundle: true,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      outfile: pickerBundle,
      logLevel: 'silent',
      define: {
        'import.meta.env': JSON.stringify({ DEV: false, VITE_API_BASE: '' }),
        'import.meta.env.DEV': 'false',
        'import.meta.env.VITE_API_BASE': '""',
      },
    });
    const pickerJs = readFileSync(pickerBundle, 'utf8');
    let agentModelsRequests = 0;
    const seenAgentModelRuntimes = [];
    const pickerSrv = createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>');
        return;
      }
      if (u.pathname === '/app.js') {
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
        res.end(pickerJs);
        return;
      }
      if (u.pathname === '/api/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          models: [{ id: 'qwen-plus', name: 'Qwen Plus', provider: 'Qwen', vision: false }],
          default: 'qwen-plus',
          capabilities: { webSearch: false, searchEngine: 'none', scholarSearch: false, vision: false },
        }));
        return;
      }
      if (u.pathname === '/api/agents/available') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ pi: null, codex: null, claude: null, agy: '/usr/local/bin/agy' }));
        return;
      }
      if (u.pathname === '/api/agents/models') {
        agentModelsRequests++;
        const rtName = u.searchParams.get('runtime') || '';
        seenAgentModelRuntimes.push(rtName);
        res.writeHead(200, { 'content-type': 'application/json' });
        if (rtName === 'agy') {
          res.end(JSON.stringify({
            installed: true,
            models: [{
              provider: 'agy',
              id: 'gemini-4-neon-low',
              name: 'Gemini 4 Neon (Low)',
              reasoning: true,
              vision: true,
              efforts: [],
              defaultEffort: null,
            }],
            default: 'agy/agy/gemini-4-neon-low',
          }));
        } else {
          res.end(JSON.stringify({ installed: false, models: [], default: null, searched: ['/usr/bin'] }));
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const pickerPort = await freePort();
    await new Promise((r) => pickerSrv.listen(pickerPort, '127.0.0.1', r));
    const pickerContext = await browser.newContext();
    try {
      const pickerPage = await pickerContext.newPage();
      const pickerErrors = [];
      pickerPage.on('pageerror', (e) => pickerErrors.push(String(e)));
      await pickerPage.goto(`http://127.0.0.1:${pickerPort}/`, { waitUntil: 'domcontentloaded' });
      const triggerBtn = pickerPage.locator('button', { hasText: 'Qwen Plus' });
      await triggerBtn.waitFor({ state: 'visible', timeout: 8000 });
      const hadBridgeBeforeClick = await pickerPage.evaluate(() => Boolean(window.desktopAgents));
      await triggerBtn.click();
      await pickerPage.locator('[data-picker-answer-header]').waitFor({ state: 'visible', timeout: 8000 });
      const hadBridgeAtOpen = await pickerPage.evaluate(() => Boolean(window.desktopAgents));
      await pickerPage.locator('[data-runtime-group="Antigravity"]').waitFor({ state: 'visible', timeout: 8000 });
      const agyModelVisible = await pickerPage.locator('[data-runtime-group="Antigravity"]', { hasText: 'Gemini 4 Neon (Low)' }).isVisible();
      ok(
        'ModelPicker.tsx: opening before td:agents-ready triggers /api/agents/models & renders Antigravity once ready',
        hadBridgeBeforeClick === false
          && hadBridgeAtOpen === false
          && agentModelsRequests >= 1
          && seenAgentModelRuntimes.includes('agy')
          && agyModelVisible
          && pickerErrors.length === 0,
        JSON.stringify({ hadBridgeBeforeClick, hadBridgeAtOpen, agentModelsRequests, seenAgentModelRuntimes, agyModelVisible, pickerErrors }),
      );
    } finally {
      await pickerContext.close();
      pickerSrv.close();
    }
  } finally {
    await browser.close();
    uiSrv.close();
  }
} finally {
  for (const c of children) {
    try { c.kill('SIGKILL'); } catch { /* ignore */ }
  }
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
