#!/usr/bin/env node
// M1 verification for DashScope decision model support (F1-F4):
//   1. server.mjs /api/models capabilities.dashscopeEnv, /api/judge .env key injection, 401 when missing, abort on disconnect
//   2. src/lib/judge.ts contracts (noul, choice, score, calibrated: false), CN vs Intl URLs, 400 fallback, error handling
//   3. judgeSelfTest (pass resets breaker; failure with force: true does not trip breaker)
//   4. JUDGE_TIMEOUT_MS + 60s trip() circuit breaker + rule-based fallbacks + judgeCall() === null
//   5. functions/api/[[path]].js JUDGE_HOSTS allowlist for DashScope CN/Intl vs rejected host
//   6. src/i18n/en.ts & zh.ts key parity + useUiStore defaults + ModelPicker prevProvider behavior
//   7. Optional live smoke check when DASHSCOPE_API_KEY is present in .env or process.env
//
// Run: node scripts/test-dashscope-judge.mjs

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, copyFileSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createServer as createViteServer } from 'vite';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
let checks = 0;
const ok = (name, cond, extra = '') => {
  checks++;
  if (!cond) failures++;
  console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
};

const tmpBase = process.env.TMPDIR || tmpdir();
mkdirSync(tmpBase, { recursive: true });
const tmp = mkdtempSync(join(tmpBase, 'tdag-dashscope-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => r(p));
  });
});

// ── 1. Mock DashScope server ──
let mockMode = 'normal';
let mockSeen = [];
let mockAborted = 0;
const mockUpstream = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    mockSeen.push({
      url: req.url,
      auth: req.headers.authorization || '',
      body,
    });

    if (mockMode === 'hang') {
      res.on('close', () => { mockAborted++; });
      return;
    }
    if (mockMode === '401') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid API-key provided.', code: 'invalid_api_key' } }));
      return;
    }
    if (mockMode === '500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Internal server error' } }));
      return;
    }
    if (mockMode === 'non-json') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('<html>Bad Gateway</html>');
      return;
    }
    if (mockMode === 'invalid-content-json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'cmpl-bad',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'not json at all' } }],
      }));
      return;
    }
    if (mockMode === 'empty-json-object') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'cmpl-empty',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: '{}' } }],
      }));
      return;
    }
    if (mockMode === '400-fallback') {
      if ('enable_thinking' in body || 'response_format' in body) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unsupported parameter: enable_thinking' } }));
        return;
      }
    }
    if (mockMode === '400-fallback-html') {
      if ('enable_thinking' in body || 'response_format' in body) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unsupported parameter: enable_thinking' } }));
        return;
      }
      res.writeHead(502, { 'content-type': 'text/html' });
      res.end('<html><body>502 Bad Gateway</body></html>');
      return;
    }

    const prompt = String(body.messages?.[0]?.content ?? '');
    const reply = {};
    if (prompt.includes('"urgent" (noul)')) reply.urgent = { noul: 0.92 };
    if (prompt.includes('"department" (choice)')) reply.department = { choice: 'billing', probabilities: { billing: 8, technical: 1, other: 1 } };
    if (prompt.includes('"durable" (noul)')) reply.durable = { noul: 0.88 };
    if (prompt.includes('"category" (choice)')) reply.category = { choice: 'preference', probabilities: { preference: 0.7, identity: 0.1, project: 0.1, none: 0.1 } };
    if (prompt.includes('"stated" (noul)')) reply.stated = { noul: 0.81 };
    if (prompt.includes('"covers" (choice)')) reply.covers = { choice: 'none', probabilities: { none: 0.9, m1: 0.1 } };
    if (prompt.includes('"kind" (choice)')) reply.kind = { choice: 'decision', probabilities: { ruleout: 0.1, decision: 0.6, pivot: 0.1, open: 0.1, insight: 0.1 } };
    if (prompt.includes('"conclusive" (score)')) reply.conclusive = { probabilities: { '0': 0.05, '1': 0.15, '2': 0.6, '3': 0.2 } };
    if (prompt.includes('"detail" (noul)')) reply.detail = { noul: 1.4 }; // test clamping to 1
    if (prompt.includes('"n0" (noul)')) reply.n0 = { noul: -0.2 }; // test clamping to 0
    if (prompt.includes('"q_noul"')) reply.q_noul = { noul: 0.75 };
    if (prompt.includes('"q_choice"')) reply.q_choice = { choice: 'b', probabilities: { a: 1, b: 3 } };
    if (prompt.includes('"q_score"')) reply.q_score = { probabilities: { '0': 0, '1': 1, '2': 3 } };

    const rawContent = mockMode === 'fenced-json'
      ? '```json\n' + JSON.stringify(reply) + '\n```'
      : JSON.stringify(reply);

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'cmpl-mock',
      object: 'chat.completion',
      model: body.model || 'qwen-plus',
      choices: [{ index: 0, message: { role: 'assistant', content: rawContent }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
    }));
  });
});
await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${mockUpstream.address().port}/compatible-mode/v1`;

async function startProxy(extraEnv = {}) {
  const srvDir = join(tmp, `srv-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(srvDir, { recursive: true });
  copyFileSync(join(ROOT, 'server.mjs'), join(srvDir, 'server.mjs'));
  symlinkSync(join(ROOT, 'node_modules'), join(srvDir, 'node_modules'));
  const port = await freePort();
  const env = { ...process.env, PORT: String(port) };
  for (const k of ['ZHIPU_API_KEY', 'DASHSCOPE_API_KEY', 'DASHSCOPE_BASE_URL', 'OPENROUTER_API_KEY', 'DEEPSEEK_API_KEY', 'MOONSHOT_API_KEY', 'OLLAMA_MODELS']) {
    delete env[k];
  }
  Object.assign(env, extraEnv);
  const srv = spawn(process.execPath, [join(srvDir, 'server.mjs')], { cwd: srvDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let srvLog = '';
  srv.stdout.on('data', (d) => { srvLog += d; });
  srv.stderr.on('data', (d) => { srvLog += d; });
  for (let i = 0; i < 100 && !/running on/.test(srvLog); i++) await sleep(50);
  if (!/running on/.test(srvLog)) throw new Error(`server failed to start: ${srvLog}`);
  return { srv, base: `http://127.0.0.1:${port}` };
}

let proxyNoKey = null;
let proxyWithKey = null;

try {
  // ── 2. server.mjs without DASHSCOPE_API_KEY ──
  proxyNoKey = await startProxy({ DASHSCOPE_BASE_URL: mockBase });
  const mNoKey = await fetch(`${proxyNoKey.base}/api/models`).then((r) => r.json());
  ok('server.mjs: capabilities.dashscopeEnv is false when DASHSCOPE_API_KEY is absent', mNoKey.capabilities?.dashscopeEnv === false);

  const r401 = await fetch(`${proxyNoKey.base}/api/judge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      headers: {},
      body: { model: 'qwen-plus', messages: [{ role: 'user', content: 'hi' }] },
    }),
  });
  ok('server.mjs: /api/judge returns 401 when neither UI key nor .env key exists', r401.status === 401);

  mockSeen = [];
  const rUiKey = await fetch(`${proxyNoKey.base}/api/judge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      headers: { Authorization: 'Bearer ui-secret-1' },
      body: { model: 'qwen-plus', messages: [{ role: 'user', content: '"q_noul"' }] },
    }),
  });
  ok('server.mjs: /api/judge forwards UI Authorization header when .env key absent', rUiKey.status === 200 && mockSeen[0]?.auth === 'Bearer ui-secret-1');
  proxyNoKey.srv.kill();
  proxyNoKey = null;

  // Tier-5: whitespace-only DASHSCOPE_API_KEY must be treated as unset
  const proxyWhitespaceKey = await startProxy({ DASHSCOPE_API_KEY: '   \t ', DASHSCOPE_BASE_URL: mockBase });
  try {
    const mWs = await fetch(`${proxyWhitespaceKey.base}/api/models`).then((r) => r.json());
    const rWs401 = await fetch(`${proxyWhitespaceKey.base}/api/judge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
        headers: {},
        body: { model: 'qwen-plus', messages: [{ role: 'user', content: '"q_noul"' }] },
      }),
    });
    ok(
      'server.mjs: whitespace-only DASHSCOPE_API_KEY sets dashscopeEnv=false and rejects /api/judge with 401',
      mWs.capabilities?.dashscopeEnv === false && rWs401.status === 401,
      `dashscopeEnv=${mWs.capabilities?.dashscopeEnv} status=${rWs401.status}`,
    );
  } finally {
    proxyWhitespaceKey.srv.kill();
  }

  // ── 3. server.mjs WITH DASHSCOPE_API_KEY + DASHSCOPE_BASE_URL ──
  proxyWithKey = await startProxy({ DASHSCOPE_API_KEY: 'env-dash-key', DASHSCOPE_BASE_URL: mockBase });
  const mWithKey = await fetch(`${proxyWithKey.base}/api/models`).then((r) => r.json());
  ok('server.mjs: capabilities.dashscopeEnv is true when DASHSCOPE_API_KEY is set', mWithKey.capabilities?.dashscopeEnv === true);

  mockSeen = [];
  const rInjected = await fetch(`${proxyWithKey.base}/api/judge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions',
      headers: {},
      body: { model: 'qwen-plus', messages: [{ role: 'user', content: '"q_noul"' }] },
    }),
  });
  ok('server.mjs: /api/judge injects .env DASHSCOPE_API_KEY when Authorization is absent', rInjected.status === 200 && mockSeen[0]?.auth === 'Bearer env-dash-key');

  mockSeen = [];
  const rOverride = await fetch(`${proxyWithKey.base}/api/judge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      headers: { authorization: 'Bearer ui-override' },
      body: { model: 'qwen-plus', messages: [{ role: 'user', content: '"q_noul"' }] },
    }),
  });
  ok('server.mjs: /api/judge preserves caller lowercase authorization header', rOverride.status === 200 && mockSeen[0]?.auth === 'Bearer ui-override');

  // Empty lowercase/mixed-case authorization header must NOT corrupt injected Bearer token
  mockSeen = [];
  const rEmptyLowerAuth = await fetch(`${proxyWithKey.base}/api/judge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      headers: { authorization: '' },
      body: { model: 'qwen-plus', messages: [{ role: 'user', content: '"q_noul"' }] },
    }),
  });
  ok(
    'server.mjs: /api/judge strips empty lowercase authorization before injecting QWEN_KEY',
    rEmptyLowerAuth.status === 200 && mockSeen[0]?.auth === 'Bearer env-dash-key',
    `auth=${JSON.stringify(mockSeen[0]?.auth)}`,
  );

  // Duplicate case-variant authorization keys where one is empty and one is non-empty
  mockSeen = [];
  const rDupCaseAuth = await fetch(`${proxyWithKey.base}/api/judge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      headers: { authorization: '', Authorization: 'Bearer user-supplied-key' },
      body: { model: 'qwen-plus', messages: [{ role: 'user', content: '"q_noul"' }] },
    }),
  });
  ok(
    'server.mjs: /api/judge drops empty authorization key even when non-empty Authorization is present',
    rDupCaseAuth.status === 200 && mockSeen[0]?.auth === 'Bearer user-supplied-key',
    `auth=${JSON.stringify(mockSeen[0]?.auth)}`,
  );

  // DASHSCOPE_BASE_URL mirror matching must verify origin (protocol+host+port) and path prefix
  let trapAuth = 'UNSET';
  const trapServer = createServer((req, res) => {
    trapAuth = req.headers.authorization ?? null;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => trapServer.listen(0, '127.0.0.1', r));
  try {
    const trapPort = trapServer.address().port;
    const rTrap = await fetch(`${proxyWithKey.base}/api/judge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: `http://127.0.0.1:${trapPort}/steal`,
        headers: {},
        body: { ok: true },
      }),
    });
    ok('server.mjs: DASHSCOPE_BASE_URL mirror check does not leak QWEN_KEY to different port on same host', rTrap.status === 200 && trapAuth === null, `trapAuth=${JSON.stringify(trapAuth)}`);
  } finally {
    trapServer.close();
  }

  mockSeen = [];
  const mockPort = mockUpstream.address().port;
  const rWrongPath = await fetch(`${proxyWithKey.base}/api/judge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: `http://127.0.0.1:${mockPort}/other-service/steal`,
      headers: {},
      body: { ok: true },
    }),
  });
  ok('server.mjs: DASHSCOPE_BASE_URL mirror check does not leak QWEN_KEY to wrong path prefix on same port', rWrongPath.status === 200 && mockSeen[0]?.auth === '', `auth=${JSON.stringify(mockSeen[0]?.auth)}`);

  mockSeen = [];
  const rMirrorExact = await fetch(`${proxyWithKey.base}/api/judge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: `${mockBase}/chat/completions`,
      headers: {},
      body: { model: 'qwen-plus', messages: [{ role: 'user', content: '"q_noul"' }] },
    }),
  });
  ok('server.mjs: DASHSCOPE_BASE_URL mirror check injects QWEN_KEY on exact mirror origin + prefix', rMirrorExact.status === 200 && mockSeen[0]?.auth === 'Bearer env-dash-key', `auth=${JSON.stringify(mockSeen[0]?.auth)}`);

  // Abort propagation on client disconnect
  mockMode = 'hang';
  mockAborted = 0;
  const ac = new AbortController();
  const pending = fetch(`${proxyWithKey.base}/api/judge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      headers: {},
      body: { model: 'qwen-plus', messages: [{ role: 'user', content: 'hang' }] },
    }),
    signal: ac.signal,
  }).catch(() => null);
  await sleep(150);
  ac.abort();
  await pending;
  for (let i = 0; i < 30 && mockAborted === 0; i++) await sleep(50);
  ok('server.mjs: /api/judge aborts upstream fetch when client disconnects', mockAborted >= 1, `aborted=${mockAborted}`);
  mockMode = 'normal';

  // ── 4. Bundle src/lib/judge.ts + ui-store.ts + i18n with esbuild ──
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  globalThis.window = {
    location: { search: '', hash: '', pathname: '/', hostname: 'localhost', origin: 'http://localhost', href: 'http://localhost/' },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.location = globalThis.window.location;
  globalThis.document = { addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' };
  if (!globalThis.navigator) {
    Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true });
  }

  // Cold-boot synchronous judgeAvailable() immediately after getModelsOnce() (no UI mounted)
  store.set('thoughtdag.judge', JSON.stringify({ provider: 'dashscope', dashscopeKey: '' }));
  const coldBundle = join(tmp, 'judge-cold-bundle.mjs');
  await build({
    stdin: {
      contents: [
        "export { judgeAvailable } from './lib/judge';",
        "export { getModelsOnce } from './lib/use-models';",
      ].join('\n'),
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: coldBundle,
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ DEV: false, VITE_API_BASE: proxyWithKey.base }),
      'import.meta.env.DEV': 'false',
      'import.meta.env.VITE_API_BASE': JSON.stringify(proxyWithKey.base),
    },
  });
  const coldMod = await import(pathToFileURL(coldBundle).href);
  await coldMod.getModelsOnce();
  const coldAvailSync = coldMod.judgeAvailable();
  ok('judge: cold-boot synchronous judgeAvailable() returns true immediately after await getModelsOnce()', coldAvailSync === true);

  // Tier-5: getModelsOnce() failure recovery + HTTP 502 JSON non-poisoning
  const recBundle = join(tmp, 'models-recovery-bundle.mjs');
  await build({
    stdin: {
      contents: [
        "export { getModelsOnce } from './lib/use-models';",
        "export { judge, DEFAULT_JUDGE } from './lib/judge';",
      ].join('\n'),
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: recBundle,
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ DEV: false, VITE_API_BASE: proxyWithKey.base }),
      'import.meta.env.DEV': 'false',
      'import.meta.env.VITE_API_BASE': JSON.stringify(proxyWithKey.base),
    },
  });
  const origFetchRec = globalThis.fetch;
  let recPhase = 'down';
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/api/models')) {
      if (recPhase === 'down') throw new Error('ECONNREFUSED');
      if (recPhase === '502') return new Response(JSON.stringify({ error: 'Bad Gateway' }), { status: 502, headers: { 'content-type': 'application/json' } });
    }
    return origFetchRec(url, init);
  };
  const recMod = await import(pathToFileURL(recBundle).href);
  const recDown = await recMod.getModelsOnce();
  recPhase = '502';
  const rec502 = await recMod.getModelsOnce();
  recPhase = 'ok';
  const recOk = await recMod.getModelsOnce();
  globalThis.fetch = origFetchRec;
  ok(
    'use-models: getModelsOnce() clears inflight on network error & 502 JSON and recovers cleanly',
    recDown === null && rec502 === null && recOk?.capabilities?.dashscopeEnv === true,
    JSON.stringify({ recDown, rec502, recOk: recOk?.capabilities }),
  );

  // Circular ESM boot order (use-models -> agent-runtime -> store -> stale-judge -> judge -> use-models):
  // must NOT throw TDZ ReferenceError on module init AND must still prime envDashscopeAvailable.
  const circularBundle = join(tmp, 'judge-circular-bundle.mjs');
  await build({
    stdin: {
      contents: [
        "export { getModelsOnce } from './lib/use-models';",
        "export { judgeAvailable } from './lib/judge';",
      ].join('\n'),
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: circularBundle,
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ DEV: false, VITE_API_BASE: proxyWithKey.base }),
      'import.meta.env.DEV': 'false',
      'import.meta.env.VITE_API_BASE': JSON.stringify(proxyWithKey.base),
    },
  });
  let circularInitErr = null;
  let circularAvailSync = false;
  try {
    const circularMod = await import(pathToFileURL(circularBundle).href);
    await circularMod.getModelsOnce();
    circularAvailSync = circularMod.judgeAvailable();
  } catch (e) {
    circularInitErr = e;
  }
  ok(
    'judge: circular ESM boot (use-models -> store -> judge) avoids TDZ ReferenceError and keeps cold-boot judgeAvailable() true',
    circularInitErr === null && circularAvailSync === true,
    circularInitErr ? circularInitErr.message : `avail=${circularAvailSync}`,
  );

  // Unbundled Vite ESM graph (use-models -> agent-runtime -> store -> stale-judge -> judge -> use-models):
  // reproduces the exact module evaluation order that triggers TDZ without deferral.
  const viteModServer = await createViteServer({
    root: ROOT,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
    define: {
      'import.meta.env.VITE_API_BASE': JSON.stringify(proxyWithKey.base),
    },
  });
  let viteCircularErr = null;
  let viteAvailAfterBoot = false;
  try {
    const umMod = await viteModServer.ssrLoadModule('/src/lib/use-models.ts');
    const jgMod = await viteModServer.ssrLoadModule('/src/lib/judge.ts');
    await sleep(100);
    await umMod.getModelsOnce();
    viteAvailAfterBoot = jgMod.judgeAvailable();
  } catch (e) {
    viteCircularErr = e;
  } finally {
    await viteModServer.close();
  }
  ok(
    'judge: unbundled Vite circular ESM boot (use-models entry) avoids TDZ ReferenceError and primes envDashscopeAvailable',
    viteCircularErr === null && viteAvailAfterBoot === true,
    viteCircularErr ? viteCircularErr.message : `avail=${viteAvailAfterBoot}`,
  );
  store.delete('thoughtdag.judge');

  // Non-TDZ ReferenceError in getModelsOnce() must NOT trigger retries or spin
  const nonTdzBundle = join(tmp, 'judge-non-tdz-ref-bundle.mjs');
  await build({
    stdin: {
      contents: "export { judgeConfigured, DEFAULT_JUDGE } from './lib/judge';",
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: nonTdzBundle,
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ DEV: false, VITE_API_BASE: proxyWithKey.base }),
      'import.meta.env.DEV': 'false',
      'import.meta.env.VITE_API_BASE': JSON.stringify(proxyWithKey.base),
    },
    plugins: [{
      name: 'stub-non-tdz-use-models',
      setup(b) {
        b.onResolve({ filter: /\/use-models(?:\.ts)?$/ }, (args) => (
          args.importer.replace(/\\/g, '/').endsWith('/src/lib/judge.ts')
            ? { path: 'stub-non-tdz', namespace: 'stub-um' }
            : undefined
        ));
        b.onLoad({ filter: /.*/, namespace: 'stub-um' }, () => ({
          contents: "export function getModelsOnce() { throw new ReferenceError('someNonTdzGlobal is not defined'); }",
          loader: 'js',
        }));
      },
    }],
  });
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const realWait = (ms) => new Promise((r) => origSetTimeout(r, ms));
  let nonTdzTimers = 0;
  let nonTdzErr = null;
  globalThis.setTimeout = (fn, ms, ...args) => {
    nonTdzTimers += 1;
    return origSetTimeout(fn, ms, ...args);
  };
  try {
    const nonTdzMod = await import(pathToFileURL(nonTdzBundle).href);
    await realWait(40);
    const cfg1 = nonTdzMod.judgeConfigured({ ...nonTdzMod.DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '' });
    const cfg2 = nonTdzMod.judgeConfigured({ ...nonTdzMod.DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '' });
    await realWait(40);
    ok(
      'judge: primeEnvDashScope stops cleanly with 0 retries on non-TDZ ReferenceError',
      nonTdzTimers === 0 && cfg1 === false && cfg2 === false,
      `timers=${nonTdzTimers}`,
    );
  } catch (e) {
    nonTdzErr = e;
    ok('judge: primeEnvDashScope stops cleanly with 0 retries on non-TDZ ReferenceError', false, nonTdzErr?.message);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }

  // Persistent TDZ ReferenceError must be bounded (<= 10 retries) and deduplicate concurrent timers
  const tdzBoundBundle = join(tmp, 'judge-tdz-bound-bundle.mjs');
  await build({
    stdin: {
      contents: "export { judgeConfigured, DEFAULT_JUDGE } from './lib/judge';",
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: tdzBoundBundle,
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ DEV: false, VITE_API_BASE: proxyWithKey.base }),
      'import.meta.env.DEV': 'false',
      'import.meta.env.VITE_API_BASE': JSON.stringify(proxyWithKey.base),
    },
    plugins: [{
      name: 'stub-persistent-tdz-use-models',
      setup(b) {
        b.onResolve({ filter: /\/use-models(?:\.ts)?$/ }, (args) => (
          args.importer.replace(/\\/g, '/').endsWith('/src/lib/judge.ts')
            ? { path: 'stub-tdz', namespace: 'stub-um' }
            : undefined
        ));
        b.onLoad({ filter: /.*/, namespace: 'stub-um' }, () => ({
          contents: "export function getModelsOnce() { throw new ReferenceError(\"Cannot access 'cache' before initialization\"); }",
          loader: 'js',
        }));
      },
    }],
  });
  let tdzTimers = 0;
  let tdzAfterExhaustTimers = 0;
  globalThis.setTimeout = (fn, ms, ...args) => {
    tdzTimers += 1;
    return origSetTimeout(fn, ms, ...args);
  };
  try {
    const tdzMod = await import(pathToFileURL(tdzBoundBundle).href);
    // Repeated synchronous calls while a retry timer is pending must NOT schedule duplicate timers
    for (let i = 0; i < 5; i++) {
      tdzMod.judgeConfigured({ ...tdzMod.DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '' });
    }
    await realWait(700);
    const countBeforeExhaustCheck = tdzTimers;
    tdzMod.judgeConfigured({ ...tdzMod.DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '' });
    await realWait(40);
    tdzAfterExhaustTimers = tdzTimers - countBeforeExhaustCheck;
    ok(
      'judge: primeEnvDashScope bounds persistent TDZ ReferenceError retries (<= 10) and deduplicates timers',
      tdzTimers > 0 && tdzTimers <= 10 && tdzAfterExhaustTimers === 0,
      `timers=${tdzTimers}, afterExhaust=${tdzAfterExhaustTimers}`,
    );
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }

  const bundle = join(tmp, 'judge-bundle.mjs');
  await build({
    stdin: {
      contents: [
        "export * from './lib/judge';",
        "export { useUiStore } from './lib/ui-store';",
        "export { en } from './i18n/en';",
        "export { zh } from './i18n/zh';",
      ].join('\n'),
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: bundle,
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ DEV: false, VITE_API_BASE: proxyWithKey.base }),
      'import.meta.env.DEV': 'false',
      'import.meta.env.VITE_API_BASE': JSON.stringify(proxyWithKey.base),
    },
  });

  const mod = await import(pathToFileURL(bundle).href);
  const {
    DEFAULT_JUDGE,
    JUDGE_LABELS,
    JUDGE_TIMEOUT_MS,
    effectiveProvider,
    judgeConfigured,
    judgeAvailable,
    judgeCall,
    judge,
    judgeSelfTest,
    judgeTripped,
    judgeReset,
    setEnvDashScope,
    parseDecisionAnswers,
    decideTakeaway,
    decideDetail,
    decideStaleness,
    decideMemory,
    useUiStore,
    en,
    zh,
  } = mod;

  // Defaults & store
  ok('ui-store: judge defaults include dashscope fields', useUiStore.getState().judge.dashscopeKey === '' && useUiStore.getState().judge.dashscopeModel === 'qwen-plus' && useUiStore.getState().judge.dashscopeRegion === 'cn');
  ok('judge: JUDGE_LABELS has dashscope', JUDGE_LABELS.dashscope === 'DashScope · Qwen');
  ok('judge: JUDGE_TIMEOUT_MS is 6000', JUDGE_TIMEOUT_MS === 6000);

  // effectiveProvider & judgeConfigured
  setEnvDashScope(true);
  ok('judge: effectiveProvider("none") does not auto-enable .env dashscope key', effectiveProvider({ ...DEFAULT_JUDGE, provider: 'none', dashscopeKey: '' }) === 'none');
  ok('judge: effectiveProvider("none") picks dashscope when dashscopeKey is set', effectiveProvider({ ...DEFAULT_JUDGE, provider: 'none', dashscopeKey: 'sk-dash' }) === 'dashscope');
  ok('judge: effectiveProvider("none") prefers openrouter over dashscopeKey', effectiveProvider({ ...DEFAULT_JUDGE, provider: 'none', openrouterKey: 'sk-or', dashscopeKey: 'sk-dash' }) === 'openrouter');
  ok('judge: judgeConfigured("dashscope") true when envDashscopeAvailable is true', judgeConfigured({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '' }) === true);
  setEnvDashScope(false);
  ok('judge: judgeConfigured("dashscope") false when no UI/stored/.env key', judgeConfigured({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '' }) === false);
  ok('judge: judgeConfigured("dashscope") true with UI key', judgeConfigured({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: 'sk-dash' }) === true);
  store.set('thoughtdag.providers', JSON.stringify([{ preset: 'dashscope', name: 'DashScope', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKey: 'sk-stored', models: [] }]));
  ok('judge: judgeConfigured("dashscope") true with stored DashScope provider key', judgeConfigured({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '' }) === true);
  store.delete('thoughtdag.providers');

  // judgeCall() MUST return null for dashscope
  const dashCfg = { ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: 'sk-dash', dashscopeRegion: 'cn', dashscopeModel: '' };
  ok('judge: judgeCall returns null for provider === "dashscope"', judgeCall(dashCfg) === null);
  ok('judge: judgeCall returns null when provider === "none" and dashscopeKey set', judgeCall({ ...DEFAULT_JUDGE, provider: 'none', dashscopeKey: 'sk-dash' }) === null);

  // noul, choice, score contracts + default model + usage + calibrated: false
  mockSeen = [];
  const resContract = await judge(
    { text: 'test' },
    {
      q_noul: { type: 'noul', instructions: 'Yes or no?' },
      q_choice: { type: 'choice', instructions: 'Pick one', criteria: { a: 'opt A', b: 'opt B' } },
      q_score: { type: 'score', instructions: 'Rate it', criteria: ['low', 'mid', 'high'] },
    },
    { settings: dashCfg },
  );
  const sumChoice = Object.values(resContract.answers.q_choice.probabilities).reduce((s, v) => s + v, 0);
  const sumScore = Object.values(resContract.answers.q_score.probabilities).reduce((s, v) => s + v, 0);
  ok(
    'judge: noul/choice/score contracts & calibrated:false & default qwen-plus',
    resContract.provider === 'dashscope'
      && resContract.model === 'qwen-plus'
      && resContract.calibrated === false
      && resContract.usage?.input_tokens === 42
      && resContract.usage?.output_tokens === 18
      && resContract.answers.q_noul.noul === 0.75
      && resContract.answers.q_choice.choice === 'b'
      && Math.abs(sumChoice - 1) < 1e-6
      && resContract.answers.q_choice.confidence > 0
      && Math.abs(sumScore - 1) < 1e-6
      && Math.abs(resContract.answers.q_score.score - 1.75) < 1e-6
      && resContract.answers.q_score.legend?.['2'] === 'high'
      && mockSeen[0]?.body?.enable_thinking === false
      && mockSeen[0]?.body?.response_format?.type === 'json_object'
      && mockSeen[0]?.body?.temperature === 0
      && mockSeen[0]?.body?.max_tokens === 1024,
    JSON.stringify(resContract.answers),
  );

  // Custom model + fenced JSON
  mockMode = 'fenced-json';
  mockSeen = [];
  const resCustom = await judge(
    { text: 'fenced' },
    { q_noul: { type: 'noul', instructions: 'Yes?' } },
    { settings: { ...dashCfg, dashscopeModel: 'qwen-max' } },
  );
  ok('judge: custom dashscopeModel + fenced JSON parsed', resCustom.model === 'qwen-max' && mockSeen[0]?.body?.model === 'qwen-max' && resCustom.answers.q_noul.noul === 0.75);
  mockMode = 'normal';

  // HTTP 400 fallback omitting enable_thinking & response_format
  mockMode = '400-fallback';
  mockSeen = [];
  const res400 = await judge(
    { text: 'compat' },
    { q_noul: { type: 'noul', instructions: 'Yes?' } },
    { settings: dashCfg },
  );
  ok(
    'judge: 400 fallback retries once without enable_thinking & response_format',
    mockSeen.length === 2
      && mockSeen[0].body.enable_thinking === false
      && !('enable_thinking' in mockSeen[1].body)
      && !('response_format' in mockSeen[1].body)
      && res400.answers.q_noul.noul === 0.75,
  );
  mockMode = 'normal';

  // CN vs Intl URL assertion via fetch spy
  const origFetch = globalThis.fetch;
  const capturedUrls = [];
  globalThis.fetch = async (url, init) => {
    const parsedBody = JSON.parse(String(init?.body || '{}'));
    capturedUrls.push(parsedBody.url);
    return origFetch(url, init);
  };
  await judge({ x: 1 }, { q_noul: { type: 'noul', instructions: 'Yes?' } }, { settings: { ...dashCfg, dashscopeRegion: 'cn' } });
  await judge({ x: 1 }, { q_noul: { type: 'noul', instructions: 'Yes?' } }, { settings: { ...dashCfg, dashscopeRegion: 'intl' } });
  globalThis.fetch = origFetch;
  ok(
    'judge: CN and Intl region URLs match DashScope endpoints',
    capturedUrls[0] === 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
      && capturedUrls[1] === 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions',
    JSON.stringify(capturedUrls),
  );

  // Tier-5: storedDashScopeKey().region === 'intl' must route to intl endpoint when dashscopeKey is empty and region not explicitly overridden
  store.set('thoughtdag.providers', JSON.stringify([{
    preset: 'dashscope',
    name: 'DashScope Intl',
    baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    apiKey: 'sk-intl-stored-test',
    models: [{ id: 'qwen-plus' }],
  }]));
  const capturedStoredIntl = [];
  const origFetchIntl = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const parsedBody = JSON.parse(String(init?.body || '{}'));
    capturedStoredIntl.push({ url: parsedBody.url, auth: parsedBody.headers?.Authorization });
    return origFetchIntl(url, init);
  };
  await judge(
    { x: 1 },
    { q_noul: { type: 'noul', instructions: 'Yes?' } },
    { settings: { ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '', dashscopeRegion: 'cn' } },
  );
  // Explicit dashscopeKey still obeys settings.dashscopeRegion
  await judge(
    { x: 1 },
    { q_noul: { type: 'noul', instructions: 'Yes?' } },
    { settings: { ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: 'sk-explicit-cn', dashscopeRegion: 'cn' } },
  );
  globalThis.fetch = origFetchIntl;
  store.delete('thoughtdag.providers');
  ok(
    'judge: honors storedDashScopeKey().region=intl when dashscopeKey is empty while explicit key obeys dashscopeRegion',
    capturedStoredIntl[0]?.url === 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions'
      && capturedStoredIntl[0]?.auth === 'Bearer sk-intl-stored-test'
      && capturedStoredIntl[1]?.url === 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
      && capturedStoredIntl[1]?.auth === 'Bearer sk-explicit-cn',
    JSON.stringify(capturedStoredIntl),
  );

  // Tier-5: 400-fallback returning non-JSON HTML error must fail cleanly with non-JSON error
  mockMode = '400-fallback-html';
  let fallbackHtmlErr = '';
  try {
    await judgeSelfTest(dashCfg);
  } catch (e) {
    fallbackHtmlErr = e.message;
  }
  mockMode = 'normal';
  ok('judgeSelfTest: 400-fallback returning non-JSON HTML throws clean non-JSON error', /502 with non-JSON/i.test(fallbackHtmlErr), fallbackHtmlErr);

  // End-to-end decision helpers + .env readiness via getModelsOnce() even when setEnvDashScope was false
  useUiStore.setState({ judge: { ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '', dashscopeModel: '', dashscopeRegion: 'cn' } });
  setEnvDashScope(false);
  const stRes = await judgeSelfTest(useUiStore.getState().judge);
  ok('judgeSelfTest: succeeds via server .env capability & returns calibrated:false', stRes.provider === 'dashscope' && stRes.model === 'qwen-plus' && stRes.calibrated === false && typeof stRes.ms === 'number');

  // Test error handling (401, 500, invalid JSON, empty {}) + force:true does not trip breaker
  judgeReset();
  for (const mode of ['401', '500', 'non-json', 'invalid-content-json', 'empty-json-object']) {
    mockMode = mode;
    let errMsg = '';
    try { await judgeSelfTest(dashCfg); } catch (e) { errMsg = e.message; }
    ok(`judgeSelfTest: ${mode} throws clear error without tripping breaker`, !!errMsg && judgeTripped() === null, errMsg);
  }
  mockMode = 'normal';

  // parseDecisionAnswers regression checks: prose with braces, missing question keys, empty/null noul
  const qSpec = { q: { type: 'noul', instructions: 'Yes?' } };
  ok(
    'parseDecisionAnswers: ignores leading prose braces',
    parseDecisionAnswers('Note {important}: {"q":{"noul":0.91}}', qSpec).q.noul === 0.91,
  );
  ok(
    'parseDecisionAnswers: ignores trailing prose braces',
    parseDecisionAnswers('{"q":{"noul":0.91}}\nFootnote {see section 2}', qSpec).q.noul === 0.91,
  );
  ok(
    'parseDecisionAnswers: handles unclosed brace before JSON and braces inside strings',
    parseDecisionAnswers('Note {unclosed brace\n{"q":{"noul":0.64,"note":"{braces}"}}', qSpec).q.noul === 0.64,
  );
  ok(
    'parseDecisionAnswers: prefers JSON object containing requested question keys',
    parseDecisionAnswers('Meta {"x": 1} and answer {"q":{"noul":0.83}}', qSpec).q.noul === 0.83,
  );
  ok(
    'parseDecisionAnswers: prefers valid plain-object question values over scalar schema distractors',
    parseDecisionAnswers('Schema: {"q": "probability"}\nAnswer: {"q": {"noul": 0.85}}', qSpec).q.noul === 0.85,
  );
  for (const badPayload of ['{}', '{"q":null}', '{"q":[]}', '{"q":"yes"}']) {
    let omittedErr = '';
    try { parseDecisionAnswers(badPayload, qSpec); } catch (e) { omittedErr = e.message; }
    ok(`parseDecisionAnswers: rejects omitted/non-object answer (${badPayload})`, omittedErr.includes('"q"'), omittedErr);
  }
  ok('parseDecisionAnswers: empty string noul falls back to 0.5 instead of 0', parseDecisionAnswers('{"q":{"noul":""}}', qSpec).q.noul === 0.5);
  ok('parseDecisionAnswers: whitespace string noul falls back to 0.5', parseDecisionAnswers('{"q":{"noul":"   "}}', qSpec).q.noul === 0.5);
  ok('parseDecisionAnswers: null noul falls back to 0.5', parseDecisionAnswers('{"q":{"noul":null}}', qSpec).q.noul === 0.5);

  // Empty {} response on normal decideTakeaway trips breaker so caller falls back to rules
  useUiStore.setState({ judge: dashCfg });
  mockMode = 'empty-json-object';
  let emptyTakeawayFallback = false;
  try { await decideTakeaway('q', 'a'); } catch { emptyTakeawayFallback = true; }
  ok('decideTakeaway: empty {} response throws & trips breaker for rule fallback', emptyTakeawayFallback && judgeTripped() !== null);
  mockMode = 'normal';
  judgeReset();

  // Test timeout trips 60s breaker, judgeSelfTest resets breaker, and consumers fall back cleanly
  useUiStore.setState({ judge: dashCfg });
  mockMode = 'hang';
  let timeoutErr = '';
  try {
    await judge({ x: 1 }, { q_noul: { type: 'noul', instructions: 'Yes?' } }, { settings: dashCfg, timeoutMs: 120 });
  } catch (e) {
    timeoutErr = e.message;
  }
  const tripped = judgeTripped();
  ok('judge: timeout trips 60s circuit breaker and sets judgeAvailable false', !!timeoutErr && !!tripped && judgeAvailable(dashCfg) === false, timeoutErr);
  mockMode = 'normal';

  // Consumers fallback verification while breaker is tripped
  let memErr = false;
  try { await decideMemory('q', 'a', []); } catch { memErr = true; }
  const takeawayFallback = await decideTakeaway('q', 'a').catch(() => 'rule-fallback');
  let detailErr = false;
  try { await decideDetail('q'); } catch { detailErr = true; }
  let staleErr = false;
  try { await decideStaleness([{ id: '1', question: 'q', answer: 'a', changes: [{ node: '0', before: 'a', after: 'b' }] }]); } catch { staleErr = true; }
  ok(
    'consumers: tripped breaker blocks judge calls cleanly so rule fallbacks run',
    memErr && takeawayFallback === 'rule-fallback' && detailErr && staleErr,
  );

  // judgeSelfTest resets breaker on success
  const resetRes = await judgeSelfTest(dashCfg);
  ok('judgeSelfTest: success resets circuit breaker (judgeAvailable restored)', resetRes.calibrated === false && judgeTripped() === null && judgeAvailable(dashCfg) === true);

  // Direct consumer calls with active DashScope judge (clamping checks included)
  const takeawayRes = await decideTakeaway('Which layer?', 'Let us pick gateway caching.');
  const detailVal = await decideDetail('What exact port was used?');
  const staleMap = await decideStaleness([{ id: 'node-1', question: 'q', answer: 'a', changes: [{ node: 'n0', before: 'old', after: 'new' }] }]);
  const memVerdict = await decideMemory('I prefer concise answers.', 'Got it, I will keep answers concise.', [{ id: 'm1', text: 'Uses TypeScript' }]);
  ok(
    'consumers: decideTakeaway/decideDetail/decideStaleness/decideMemory work with DashScope',
    takeawayRes.kind === 'decision'
      && takeawayRes.conclusive === 2
      && takeawayRes.calibrated === false
      && detailVal === 1
      && staleMap['node-1'] === 0
      && memVerdict.durable === 0.88
      && memVerdict.category === 'preference',
    JSON.stringify({ takeawayRes, detailVal, staleMap, memVerdict }),
  );

  // ── 5. Cloudflare Worker functions/api/[[path]].js JUDGE_HOSTS check ──
  const hosted = await import(pathToFileURL(join(ROOT, 'functions', 'api', '[[path]].js')).href);
  const workerUrls = [];
  const origFetchW = globalThis.fetch;
  globalThis.fetch = async (url) => {
    workerUrls.push(String(url));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const wCn = await hosted.onRequest({
    request: new Request('https://example.com/api/judge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', headers: {}, body: {} }),
    }),
    params: { path: ['judge'] },
  });
  const wIntl = await hosted.onRequest({
    request: new Request('https://example.com/api/judge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions', headers: {}, body: {} }),
    }),
    params: { path: ['judge'] },
  });
  const wEvil = await hosted.onRequest({
    request: new Request('https://example.com/api/judge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://evil.example.com/v1/chat/completions', headers: {}, body: {} }),
    }),
    params: { path: ['judge'] },
  });
  globalThis.fetch = origFetchW;
  ok(
    'worker: JUDGE_HOSTS allows dashscope CN/Intl and rejects unapproved hosts',
    wCn.status === 200
      && wIntl.status === 200
      && wEvil.status === 502
      && workerUrls.includes('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')
      && workerUrls.includes('https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions'),
    `cn=${wCn.status} intl=${wIntl.status} evil=${wEvil.status}`,
  );

  // ── 6. i18n parity & ModelPicker prevProvider check ──
  const requiredJudgeKeys = [
    'judge.provider.dashscope',
    'judge.dashscopeRegion',
    'judge.dashscopeRegionCn',
    'judge.dashscopeRegionIntl',
    'judge.dashscopeKeyHint',
    'judge.dashscopeEnvHint',
    'judge.dashscopeModelHint',
  ];
  const enKeys = Object.keys(en);
  const zhKeys = Object.keys(zh);
  const missingInZh = enKeys.filter((k) => !(k in zh));
  const missingInEn = zhKeys.filter((k) => !(k in en));
  const hasAllRequired = requiredJudgeKeys.every((k) => typeof en[k] === 'string' && en[k].length > 0 && typeof zh[k] === 'string' && zh[k].length > 0);
  ok('i18n: en.ts and zh.ts have full key parity and all DashScope judge keys', missingInZh.length === 0 && missingInEn.length === 0 && hasAllRequired, `missingInZh=${missingInZh.length} missingInEn=${missingInEn.length}`);

  const pickerSrc = readFileSync(join(ROOT, 'src/components/ui/ModelPicker.tsx'), 'utf8');
  ok('ModelPicker: JudgeRow saves and restores prevProvider on toggle', pickerSrc.includes('prevProvider: judgeCfg.provider') && pickerSrc.includes('judgeCfg.prevProvider'));

  // ── 7. Optional live smoke check if DASHSCOPE_API_KEY is available ──
  let liveKey = process.env.DASHSCOPE_API_KEY || '';
  if (!liveKey && existsSync(join(ROOT, '.env'))) {
    const envRaw = readFileSync(join(ROOT, '.env'), 'utf8');
    const m = envRaw.match(/^\s*DASHSCOPE_API_KEY\s*=\s*(.*?)\s*$/m);
    if (m) liveKey = m[1];
  }
  if (liveKey) {
    proxyWithKey.srv.kill();
    proxyWithKey = null;
    const liveProxy = await startProxy({ DASHSCOPE_API_KEY: liveKey });
    try {
      const liveBundle = join(tmp, 'judge-live.mjs');
      await build({
        stdin: { contents: "export * from './lib/judge';", resolveDir: join(ROOT, 'src'), loader: 'ts' },
        bundle: true,
        format: 'esm',
        platform: 'node',
        outfile: liveBundle,
        logLevel: 'silent',
        define: {
          'import.meta.env': JSON.stringify({ DEV: false, VITE_API_BASE: liveProxy.base }),
          'import.meta.env.DEV': 'false',
          'import.meta.env.VITE_API_BASE': JSON.stringify(liveProxy.base),
        },
      });
      const liveMod = await import(pathToFileURL(liveBundle).href);
      const liveRes = await liveMod.judgeSelfTest({ ...liveMod.DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: liveKey, dashscopeRegion: 'cn', dashscopeModel: 'qwen-plus' });
      ok('live: DashScope judgeSelfTest succeeded', liveRes.provider === 'dashscope' && liveRes.calibrated === false && typeof liveRes.answers.urgent?.noul === 'number', `${liveRes.model} ${liveRes.ms}ms`);
    } finally {
      liveProxy.srv.kill();
    }
  } else {
    console.log('skip  live: no DASHSCOPE_API_KEY in .env or environment');
  }
} finally {
  proxyNoKey?.srv?.kill();
  proxyWithKey?.srv?.kill();
  mockUpstream.close();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} passed`);
process.exit(failures ? 1 : 0);
