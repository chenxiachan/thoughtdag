// Verification suite for Alibaba Cloud Bailian native Decision Model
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
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failed++;
    console.error(`  FAIL  ${name}\n        ${e instanceof Error ? e.stack || e.message : String(e)}`);
  }
}

// ── Minimal browser globals for importing judge.ts via Vite SSR ──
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
  const enMod = await vite.ssrLoadModule('/src/i18n/en.ts');
  const zhMod = await vite.ssrLoadModule('/src/i18n/zh.ts');

  const {
    DEFAULT_JUDGE,
    DASHSCOPE_MODELS,
    DASHSCOPE_REGIONS,
    JUDGE_LABELS,
    normalizeDashScopeRegion,
    extractBailianRegion,
    resolveDashScopeEndpoint,
    dashscopeModelOf,
    judgeConfigured,
    effectiveProvider,
    judgeCall,
    judge,
    judgeSelfTest,
    judgeTripped,
    judgeReset,
    setEnvDashScope,
  } = judgeMod;

  console.log('\n[1] Endpoint resolution, region normalization & model defaults');

  await test('defaults use decision-model and cn-beijing', () => {
    assert.equal(DEFAULT_JUDGE.dashscopeModel, 'decision-model');
    assert.equal(DEFAULT_JUDGE.dashscopeRegion, 'cn-beijing');
    assert.deepEqual([...DASHSCOPE_MODELS], ['decision-model', 'decision-model-preview']);
    assert.equal(DASHSCOPE_REGIONS.length, 6);
    assert.equal(JUDGE_LABELS.dashscope, 'DashScope · decision-model');
  });

  await test('legacy region/model values normalize cleanly', () => {
    assert.equal(normalizeDashScopeRegion('cn'), 'cn-beijing');
    assert.equal(normalizeDashScopeRegion('intl'), 'ap-southeast-1');
    assert.equal(normalizeDashScopeRegion('us-east-1'), 'us-east-1');
    assert.equal(dashscopeModelOf({ ...DEFAULT_JUDGE, dashscopeModel: 'qwen-plus' }), 'decision-model');
    assert.equal(dashscopeModelOf({ ...DEFAULT_JUDGE, dashscopeModel: '' }), 'decision-model');
    assert.equal(dashscopeModelOf({ ...DEFAULT_JUDGE, dashscopeModel: 'decision-model-preview' }), 'decision-model-preview');
  });

  await test('resolveDashScopeEndpoint accepts Workspace ID, API Host, OpenAI URL, DashScope URL, and full System One URL', () => {
    const expected = 'https://llm-demo0workspace1234.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone';
    assert.equal(resolveDashScopeEndpoint('llm-demo0workspace1234', 'cn-beijing'), expected);
    assert.equal(resolveDashScopeEndpoint('llm-demo0workspace1234.cn-beijing.maas.aliyuncs.com', 'ap-southeast-1'), expected);
    assert.equal(resolveDashScopeEndpoint('https://llm-demo0workspace1234.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'us-east-1'), expected);
    assert.equal(resolveDashScopeEndpoint('https://llm-demo0workspace1234.cn-beijing.maas.aliyuncs.com/api/v1', 'cn-beijing'), expected);
    assert.equal(resolveDashScopeEndpoint(expected, 'cn-beijing'), expected);
    assert.equal(
      resolveDashScopeEndpoint('llm-abc123', 'ap-southeast-1'),
      'https://llm-abc123.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/systemone',
    );
    assert.equal(resolveDashScopeEndpoint('', 'cn-beijing'), null);
  });

  await test('extractBailianRegion parses region from maas host', () => {
    assert.equal(extractBailianRegion('https://llm-abc.eu-central-1.maas.aliyuncs.com/compatible-mode/v1'), 'eu-central-1');
    assert.equal(extractBailianRegion('llm-abc.cn-hongkong.maas.aliyuncs.com'), 'cn-hongkong');
    assert.equal(extractBailianRegion('llm-abc'), null);
  });

  await test('judgeConfigured requires both workspace/endpoint and key (or env key)', () => {
    setEnvDashScope(false);
    assert.equal(judgeConfigured({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: 'sk-1', dashscopeWorkspace: '' }), false);
    assert.equal(judgeConfigured({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '', dashscopeWorkspace: 'llm-123' }), false);
    assert.equal(judgeConfigured({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: 'sk-1', dashscopeWorkspace: 'llm-123' }), true);
    setEnvDashScope(true);
    assert.equal(judgeConfigured({ ...DEFAULT_JUDGE, provider: 'dashscope', dashscopeKey: '', dashscopeWorkspace: 'llm-123' }), true);
    setEnvDashScope(false);
    assert.equal(effectiveProvider({ ...DEFAULT_JUDGE, provider: 'none', dashscopeKey: 'sk-1', dashscopeWorkspace: 'llm-123' }), 'dashscope');
    assert.equal(effectiveProvider({ ...DEFAULT_JUDGE, provider: 'none', dashscopeKey: 'sk-1', dashscopeWorkspace: '' }), 'none');
  });

  await test('judgeCall returns native System One descriptor for Bailian decision-model', () => {
    judgeReset();
    const call = judgeCall({
      ...DEFAULT_JUDGE,
      provider: 'dashscope',
      dashscopeWorkspace: 'llm-demo0workspace1234',
      dashscopeRegion: 'cn-beijing',
      dashscopeKey: 'sk-test-key',
      dashscopeModel: 'decision-model',
    });
    assert.ok(call);
    assert.equal(call.url, 'https://llm-demo0workspace1234.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone');
    assert.equal(call.headers.Authorization, 'Bearer sk-test-key');
    assert.equal(call.model, 'decision-model');
  });

  console.log('\n[2] Native System One /compatible-mode/v1/systemone round-trip through server.mjs /api/judge');

  mockServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const entry = { url: req.url, method: req.method, headers: req.headers, body: raw ? JSON.parse(raw) : null };
      mockRequests.push(entry);
      if (mockHandler) return mockHandler(entry, res);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: entry.body?.model || 'decision-model',
        request_id: 'req-bailian-test-1',
        answers: {
          urgent: { type: 'noul', noul: 0.94 },
          department: {
            type: 'choice',
            choice: 'billing',
            confidence: 0.89,
            probabilities: { billing: 0.93, technical: 0.05, other: 0.02 },
          },
          severity: {
            type: 'score',
            score: 2.35,
            confidence: 0.82,
            legend: { '0': 'low', '1': 'med', '2': 'high', '3': 'critical' },
            probabilities: { '0': 0.0, '1': 0.05, '2': 0.55, '3': 0.40 },
          },
        },
        usage: { input_tokens: 142 },
        latency_ms: 48.2,
      }));
    });
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockPort = mockServer.address().port;
  const mockSystemOneUrl = `http://127.0.0.1:${mockPort}/compatible-mode/v1/systemone`;

  const proxyPort = 39000 + Math.floor(Math.random() * 5000);
  appServer = spawn(process.execPath, ['server.mjs'], {
    env: {
      ...process.env,
      PORT: String(proxyPort),
      DASHSCOPE_API_KEY: 'sk-env-bailian-secret',
      DASHSCOPE_DECISION_URL: mockSystemOneUrl,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('server.mjs start timeout')), 10000);
    appServer.stdout.on('data', (d) => {
      if (String(d).includes(`localhost:${proxyPort}`)) {
        clearTimeout(deadline);
        resolve();
      }
    });
    appServer.on('exit', (code) => {
      clearTimeout(deadline);
      reject(new Error(`server.mjs exited early with code ${code}`));
    });
  });

  // Redirect frontend /api/judge calls to our test server.mjs instance
  const origFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const u = typeof input === 'string' ? input : input.url;
    const rewritten = u.startsWith('/api/') ? `http://127.0.0.1:${proxyPort}${u}`
      : u.replace(/^http:\/\/localhost:3001/, `http://127.0.0.1:${proxyPort}`);
    return origFetch(rewritten, init);
  };

  await test('native System One noul + choice + score call returns calibrated=true with exact wire payload', async () => {
    mockRequests = [];
    mockHandler = null;
    judgeReset();
    const res = await judge(
      { ticket: 'Payout failed for 3 days' },
      {
        urgent: { type: 'noul', instructions: 'Urgent?' },
        department: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'Billing', technical: 'Tech', other: 'Other' } },
        severity: { type: 'score', instructions: 'Severity?', criteria: ['low', 'med', 'high', 'critical'] },
      },
      {
        settings: {
          ...DEFAULT_JUDGE,
          provider: 'dashscope',
          dashscopeWorkspace: 'https://llm-demo0workspace1234.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
          dashscopeKey: 'sk-explicit-key',
          dashscopeModel: 'decision-model',
        },
        force: true,
      },
    );
    assert.equal(res.provider, 'dashscope');
    assert.equal(res.model, 'decision-model');
    assert.equal(res.calibrated, true);
    assert.equal(res.answers.urgent.noul, 0.94);
    assert.equal(res.answers.department.choice, 'billing');
    assert.equal(res.answers.severity.score, 2.35);
    assert.equal(mockRequests.length, 1);
    assert.equal(mockRequests[0].url, '/compatible-mode/v1/systemone');
    assert.equal(mockRequests[0].headers.authorization, 'Bearer sk-explicit-key');
    assert.equal(mockRequests[0].body.model, 'decision-model');
    assert.ok(mockRequests[0].body.state && mockRequests[0].body.questions);
    assert.equal(mockRequests[0].body.messages, undefined);
  });

  await test('empty UI key uses server .env DASHSCOPE_API_KEY when targeting *.maas.aliyuncs.com', async () => {
    mockRequests = [];
    mockHandler = null;
    setEnvDashScope(true);
    judgeReset();
    const res = await judgeSelfTest({
      ...DEFAULT_JUDGE,
      provider: 'dashscope',
      dashscopeWorkspace: 'llm-demo0workspace1234',
      dashscopeRegion: 'cn-beijing',
      dashscopeKey: '',
      dashscopeModel: '',
    });
    assert.equal(res.calibrated, true);
    assert.equal(res.model, 'decision-model');
    assert.equal(mockRequests.length, 1);
    assert.equal(mockRequests[0].headers.authorization, 'Bearer sk-env-bailian-secret');
  });

  await test('Bailian error payload surfaces message and trips 60s breaker', async () => {
    mockRequests = [];
    mockHandler = (_entry, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        code: 'InvalidParameter',
        error_code: 'MODEL_NOT_FOUND',
        message: 'Workspace does not have access to decision-model',
        request_id: 'req-err-1',
      }));
    };
    judgeReset();
    await assert.rejects(
      () => judge(
        { text: 'test' },
        { ok: { type: 'noul', instructions: 'ok?' } },
        {
          settings: {
            ...DEFAULT_JUDGE,
            provider: 'dashscope',
            dashscopeWorkspace: 'llm-demo0workspace1234',
            dashscopeKey: 'sk-key',
          },
        },
      ),
      /Workspace does not have access to decision-model/,
    );
    assert.ok(judgeTripped(), 'breaker should be tripped after failure');
    judgeReset();
  });

  console.log('\n[3] Hosted Cloudflare proxy allowlist & i18n keys');

  await test('functions/api/[[path]].js allows Bailian *.maas.aliyuncs.com hosts', () => {
    const cfSrc = readFileSync('functions/api/[[path]].js', 'utf8');
    assert.match(cfSrc, /maas\\\.aliyuncs\\\.com/);
    assert.match(cfSrc, /isAllowedJudgeHost/);
  });

  await test('en.ts and zh.ts define all Bailian decision-model i18n keys', () => {
    const required = [
      'judge.provider.dashscope',
      'judge.dashscopeWorkspace',
      'judge.dashscopeWorkspaceHint',
      'judge.dashscopeRegion',
      'judge.dashscopeRegion.cn-beijing',
      'judge.dashscopeRegion.ap-southeast-1',
      'judge.dashscopeRegion.us-east-1',
      'judge.dashscopeRegion.eu-central-1',
      'judge.dashscopeRegion.ap-northeast-1',
      'judge.dashscopeRegion.cn-hongkong',
      'judge.dashscopeKeyHint',
      'judge.dashscopeEnvHint',
      'judge.dashscopeModelHint',
    ];
    for (const k of required) {
      assert.ok(enMod.en[k], `missing en key: ${k}`);
      assert.ok(zhMod.zh[k], `missing zh key: ${k}`);
    }
  });
} finally {
  if (appServer) { try { appServer.kill('SIGTERM'); } catch {} }
  if (mockServer) { try { mockServer.close(); } catch {} }
  await vite.close();
}

console.log(`\n${passed}/${passed + failed} checks passed`);
if (failed > 0) process.exit(1);
