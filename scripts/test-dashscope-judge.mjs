#!/usr/bin/env node
// Unit & proxy tests for Alibaba Cloud Bailian native Decision Model
// (POST https://{WorkspaceId}.{region}.maas.aliyuncs.com/compatible-mode/v1/systemone)
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer as createViteServer } from 'vite';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.error(`  FAIL ${name}\n       ${e instanceof Error ? e.stack || e.message : String(e)}`);
  }
}

const memStorage = new Map();
globalThis.localStorage = {
  getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
  setItem: (k, v) => { memStorage.set(k, String(v)); },
  removeItem: (k) => { memStorage.delete(k); },
  clear: () => { memStorage.clear(); },
};
globalThis.document = {
  addEventListener: () => {},
  removeEventListener: () => {},
  visibilityState: 'visible',
};
globalThis.window = {
  location: { origin: 'http://localhost:5173', hostname: 'localhost', protocol: 'http:', search: '', hash: '' },
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => true,
};
globalThis.location = globalThis.window.location;

const vite = await createViteServer({
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
});

let mockServer;
let appServer;
let mockRequests = [];
let mockHandler = null;

try {
  const judgeMod = await vite.ssrLoadModule('/src/lib/judge.ts');
  const { setModelsCache } = await vite.ssrLoadModule('/src/lib/use-models.ts');
  // what the local proxy's model list says about DASHSCOPE_API_KEY in .env
  const setEnvDashScope = (on) => setModelsCache({ models: [], default: null, capabilities: { webSearch: false, searchEngine: '', scholarSearch: false, vision: false, dashscopeEnv: on } });
  const enMod = await vite.ssrLoadModule('/src/i18n/en.ts');
  const zhMod = await vite.ssrLoadModule('/src/i18n/zh.ts');

  const {
    DEFAULT_JUDGE,
    DASHSCOPE_REGIONS,
    JUDGE_LABELS,
    normalizeDashScopeRegion,
    resolveDashScopeEndpoint,
    dashscopeModelOf,
    judgeConfigured,
    effectiveProvider,
    judgeCall,
    judgeSelfTest,
    judgeReset,
  } = judgeMod;

  console.log('bailian decision-model unit & proxy tests\n');

  await test('defaults use decision-model and cn-beijing across all 6 official regions', () => {
    assert.equal(DEFAULT_JUDGE.dashscopeModel, 'decision-model');
    assert.equal(DEFAULT_JUDGE.dashscopeRegion, 'cn-beijing');
    assert.equal(DASHSCOPE_REGIONS.length, 6);
    assert.equal(JUDGE_LABELS.dashscope, 'DashScope · decision-model');
  });

  await test('region and model values normalize cleanly', () => {
    assert.equal(normalizeDashScopeRegion('us-east-1'), 'us-east-1');
    assert.equal(normalizeDashScopeRegion('nowhere-1'), 'cn-beijing');
    assert.equal(dashscopeModelOf({ ...DEFAULT_JUDGE, dashscopeModel: '' }), 'decision-model');
    assert.equal(dashscopeModelOf({ ...DEFAULT_JUDGE, dashscopeModel: 'decision-model-preview' }), 'decision-model-preview');
  });

  await test('resolveDashScopeEndpoint takes a workspace ID in a region, or a full address as it is', () => {
    assert.equal(resolveDashScopeEndpoint('llm-demo0workspace1234', 'cn-beijing'), 'https://llm-demo0workspace1234.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone');
    assert.equal(resolveDashScopeEndpoint('llm-sg01', 'ap-southeast-1'), 'https://llm-sg01.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/systemone');
    assert.equal(resolveDashScopeEndpoint('llm-sg01', 'nowhere-1'), 'https://llm-sg01.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone');
    const full = 'https://llm-ws1.us-east-1.maas.aliyuncs.com/compatible-mode/v1/systemone';
    assert.equal(resolveDashScopeEndpoint(`  ${full} `, 'cn-beijing'), full);
    assert.equal(resolveDashScopeEndpoint('llm-ws1.cn-beijing.maas.aliyuncs.com', 'cn-beijing'), null);
    assert.equal(resolveDashScopeEndpoint('', 'cn-beijing'), null);
  });

  await test('a key saved for chat models is not borrowed', () => {
    setEnvDashScope(false);
    localStorage.setItem('thoughtdag.providers', JSON.stringify([{ id: 'p1', preset: 'dashscope', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKey: 'sk-chat' }]));
    try {
      assert.equal(judgeConfigured({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '', dashscopeWorkspace: 'llm-ws1' }), false);
    } finally {
      localStorage.removeItem('thoughtdag.providers');
    }
  });

  await test('topic labelling gets no judge when only the proxy holds the key', () => {
    setEnvDashScope(true);
    assert.equal(judgeCall({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '', dashscopeWorkspace: 'llm-ws1' }), null);
    assert.ok(judgeCall({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: 'sk-dash', dashscopeWorkspace: 'llm-ws1' }));
    setEnvDashScope(false);
  });

  await test('provider="none" does NOT fall back to DashScope', () => {
    setEnvDashScope(true);
    const cfg = {
      ...DEFAULT_JUDGE,
      provider: 'none',
      dashscopeKey: 'sk-dash',
      dashscopeWorkspace: 'llm-demo0workspace1234',
    };
    assert.equal(effectiveProvider(cfg), 'none');
    assert.equal(judgeConfigured(cfg), false);
    setEnvDashScope(false);
  });

  await test('provider="dashscope" requires workspace + key (or server DASHSCOPE_API_KEY env)', () => {
    setEnvDashScope(false);
    assert.equal(judgeConfigured({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: 'sk-dash', dashscopeWorkspace: '' }), false);
    assert.equal(judgeConfigured({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '', dashscopeWorkspace: 'llm-ws1' }), false);
    assert.equal(judgeConfigured({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: 'sk-dash', dashscopeWorkspace: 'llm-ws1' }), true);
    setEnvDashScope(true);
    assert.equal(judgeConfigured({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '', dashscopeWorkspace: 'llm-ws1' }), true);
    const call = judgeCall({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: 'sk-dash', dashscopeWorkspace: 'llm-ws1', dashscopeRegion: 'ap-southeast-1' });
    assert.equal(call?.url, 'https://llm-ws1.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/systemone');
    assert.equal(call?.model, 'decision-model');
    setEnvDashScope(false);
  });

  await test('i18n en and zh keys stay in parity', () => {
    for (const k of Object.keys(enMod.en)) {
      if (k.startsWith('judge.dashscope') || k === 'judge.provider.dashscope') {
        assert.ok(zhMod.zh[k], `Missing zh key: ${k}`);
      }
    }
  });

  await test('hosted proxy (functions/api/[[path]].js) allows only Bailian /systemone path', async () => {
    const src = readFileSync('functions/api/[[path]].js', 'utf8');
    // Verify static regexes and check runtime behavior via isolated evaluation of isAllowedJudgeUrl
    const match = src.match(/const JUDGE_HOSTS[\s\S]*?const isAllowedJudgeUrl[\s\S]*?\);/);
    assert.ok(match, 'isAllowedJudgeUrl should be defined in hosted proxy');
    const isAllowedJudgeUrl = new Function(`${match[0]}\nreturn isAllowedJudgeUrl;`)();

    assert.equal(isAllowedJudgeUrl(new URL('https://llm-ws1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone')), true);
    assert.equal(isAllowedJudgeUrl(new URL('https://llm-ws1.ap-southeast-1.maas.aliyuncs.com/v1/systemone')), true);
    assert.equal(isAllowedJudgeUrl(new URL('https://llm-ws1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions')), false);
    assert.equal(isAllowedJudgeUrl(new URL('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')), false);
    assert.equal(isAllowedJudgeUrl(new URL('https://dashscope-intl.aliyuncs.com/compatible-mode/v1/systemone')), false);
    assert.equal(isAllowedJudgeUrl(new URL('http://llm-ws1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone')), false);
    assert.equal(isAllowedJudgeUrl(new URL('https://api.typesafe.ai/v1/systemone')), true);
  });

  // ── Start mock upstream + real server.mjs to verify /systemone-only key injection ──
  mockServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const entry = {
        url: req.url,
        headers: req.headers,
        body: raw ? JSON.parse(raw) : null,
      };
      mockRequests.push(entry);
      if (mockHandler) {
        mockHandler(entry, res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: entry.body?.model || 'decision-model',
        answers: {
          urgent: { type: 'noul', noul: 0.92 },
          department: { type: 'choice', choice: 'billing', probabilities: { billing: 0.9, technical: 0.08, other: 0.02 } },
        },
      }));
    });
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockPort = mockServer.address().port;

  const appPort = mockPort + 1000 > 60000 ? mockPort - 1000 : mockPort + 1000;
  // The proxy's outbound fetch to Bailian hosts is rerouted to the mock, path kept,
  // so the real host and path checks in server.mjs decide whether the key is added.
  const reroute = `const t=${JSON.stringify(`http://127.0.0.1:${mockPort}`)};const f=globalThis.fetch;`
    + 'globalThis.fetch=(i,o)=>{const u=new URL(typeof i==="string"?i:(i?.url??String(i)));'
    + 'return /\\.maas\\.aliyuncs\\.com$/i.test(u.hostname)?f(t+u.pathname+u.search,o):f(i,o);};';
  appServer = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(reroute)}`, 'server.mjs'], {
    env: {
      ...process.env,
      PORT: String(appPort),
      DASHSCOPE_API_KEY: 'sk-server-fallback-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server.mjs start timeout')), 8000);
    appServer.stdout.on('data', (d) => {
      if (String(d).includes('running on')) {
        clearTimeout(timer);
        resolve();
      }
    });
    appServer.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server.mjs exited early with code ${code}`));
    });
  });

  await test('server.mjs exposes capabilities.dashscopeEnv and injects DASHSCOPE_API_KEY on Bailian /systemone only', async () => {
    const modelsRes = await fetch(`http://127.0.0.1:${appPort}/api/models`);
    const modelsJson = await modelsRes.json();
    assert.equal(modelsJson.capabilities.dashscopeEnv, true);

    // 1. Bailian /systemone without client key -> server injects DASHSCOPE_API_KEY
    mockRequests = [];
    const r1 = await fetch(`http://127.0.0.1:${appPort}/api/judge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://llm-ws1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone',
        headers: {},
        body: { model: 'decision-model', state: {}, questions: {} },
      }),
    });
    assert.equal(r1.status, 200);
    assert.equal(mockRequests.length, 1);
    assert.equal(mockRequests[0].headers.authorization, 'Bearer sk-server-fallback-secret');

    // 2. Bailian /systemone WITH client key -> client key wins
    mockRequests = [];
    const r2 = await fetch(`http://127.0.0.1:${appPort}/api/judge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://llm-ws1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone',
        headers: { Authorization: 'Bearer sk-client-override' },
        body: { model: 'decision-model', state: {}, questions: {} },
      }),
    });
    assert.equal(r2.status, 200);
    assert.equal(mockRequests[0].headers.authorization, 'Bearer sk-client-override');

    // 3. Another path on the same Bailian host -> server MUST NOT inject DASHSCOPE_API_KEY
    mockRequests = [];
    const r3 = await fetch(`http://127.0.0.1:${appPort}/api/judge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://llm-ws1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions',
        headers: {},
        body: { model: 'qwen-plus', messages: [] },
      }),
    });
    assert.equal(r3.status, 200);
    assert.equal(mockRequests.length, 1);
    assert.equal(mockRequests[0].headers.authorization, undefined, 'server must not inject DASHSCOPE_API_KEY onto non-/systemone paths');
  });

  await test('judgeSelfTest runs end-to-end against native System One proxy and returns calibrated: true', async () => {
    judgeReset();
    setEnvDashScope(true);
    const origFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const s = String(input);
      if (s.startsWith('http://localhost:3001/')) {
        return origFetch(s.replace('http://localhost:3001', `http://127.0.0.1:${appPort}`), init);
      }
      if (s.startsWith('/api/')) {
        return origFetch(`http://127.0.0.1:${appPort}${s}`, init);
      }
      return origFetch(input, init);
    };
    try {
      const res = await judgeSelfTest({
        ...DEFAULT_JUDGE,
        provider: 'dashscope',
        dashscopeWorkspace: 'llm-ws1',
        dashscopeRegion: 'cn-beijing',
        dashscopeKey: '',
      });
      assert.equal(res.provider, 'dashscope');
      assert.equal(res.calibrated, true);
      assert.equal(res.model, 'decision-model');
      assert.equal(res.answers.urgent.noul, 0.92);
      assert.equal(res.answers.department.choice, 'billing');
    } finally {
      globalThis.fetch = origFetch;
      setEnvDashScope(false);
    }
  });
} finally {
  if (appServer) appServer.kill('SIGTERM');
  if (mockServer) mockServer.close();
  await vite.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
