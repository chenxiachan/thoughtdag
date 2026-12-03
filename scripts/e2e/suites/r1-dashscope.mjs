import { assert, openAppContext, sleep, startAppServer, zoomToTier } from '../lib/harness.mjs';
import {
  attachDashScopeInterceptor,
  createMockChatLlmServer,
  createMockDashScopeServer,
} from '../lib/mocks.mjs';
import {
  addCustomChatProviderViaUi,
  openJudgeSettingsViaUi,
  selectDashScopeInJudgeSettings,
} from '../lib/fixtures.mjs';

const GRATUITOUS_BRANDS = /\b(ChatGPT|Claude\s*Desktop|Perplexity|Notion|Obsidian|Roam|Logseq|Cursor|Windsurf)\b/i;

async function closeModal(page) {
  const closeBtn = page.locator('.fixed.inset-0 button:has(svg.lucide-x)').first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
    await sleep(150);
  }
}

async function submitLandingQuestion(page, questionText) {
  const ta = page.locator('textarea').first();
  await ta.waitFor({ state: 'visible', timeout: 8000 });
  await ta.fill(questionText);
  await ta.press('Enter');
  await page.waitForSelector('.thought-node', { timeout: 10000 });
  // Wait for streaming completion (stop button disappears)
  await page.waitForFunction(
    () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
    null,
    { timeout: 15000 },
  );
  await sleep(700);
}

export function getR1Tests() {
  return [
    // ── Tier 1 ──
    {
      id: 'T1-R1-01',
      tier: 1,
      area: 'R1',
      features: ['F1', 'F2'],
      name: 'DashScope provider option, fields & localized brand-copy compliance (en & zh)',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        try {
          for (const lang of ['en', 'zh']) {
            const ctx = await openAppContext(browser, srv, { locale: lang === 'zh' ? 'zh-CN' : 'en-US', lang });
            try {
              await openJudgeSettingsViaUi(ctx.page);
              await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-test-copy', model: 'qwen-plus', region: 'cn' });
              const root = ctx.page.locator('[data-judge-settings]');
              const text = await root.innerText();
              assert(!GRATUITOUS_BRANDS.test(text), `Gratuitous brand mention in JudgeSettings (${lang}): ${text}`);
              assert(await root.locator('input[type="password"]').count() >= 1, `Missing API key password input (${lang})`);
              const modelInputs = await root.locator('input[type="text"]').count();
              const modelSelects = await root.locator('select').count();
              assert(modelInputs >= 1 || modelSelects >= 2, `Missing model/region controls for DashScope (${lang})`);
              assert(ctx.errors.length === 0, `Console/page errors in ${lang}: ${ctx.errors.join('; ')}`);
            } finally {
              await ctx.cleanup();
            }
          }
        } finally {
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T1-R1-02',
      tier: 1,
      area: 'R1',
      features: ['F1'],
      name: 'DashScope settings persist in localStorage and restore across reload',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-mock-dashscope', model: 'qwen-turbo', region: 'intl' });
          await sleep(250);

          const storedBefore = await ctx.page.evaluate(() => localStorage.getItem('thoughtdag.judge'));
          assert(storedBefore && storedBefore.includes('dashscope'), `Expected dashscope in thoughtdag.judge, got: ${storedBefore}`);
          const parsedBefore = JSON.parse(storedBefore);
          assert(parsedBefore.provider === 'dashscope', `Expected provider=dashscope, got ${parsedBefore.provider}`);

          await ctx.page.reload({ waitUntil: 'networkidle' });
          await ctx.page.waitForSelector('.react-flow', { timeout: 10000 });
          await openJudgeSettingsViaUi(ctx.page);

          const storedAfter = await ctx.page.evaluate(() => JSON.parse(localStorage.getItem('thoughtdag.judge') || '{}'));
          assert(storedAfter.provider === 'dashscope', `Reload lost provider: ${JSON.stringify(storedAfter)}`);
          const eff = await ctx.page.locator('[data-judge-effective]').getAttribute('data-judge-effective');
          assert(eff === 'dashscope', `Expected data-judge-effective=dashscope after reload, got ${eff}`);
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T1-R1-03',
      tier: 1,
      area: 'R1',
      features: ['F2', 'F4'],
      name: 'DashScope connection self-test returns model, latency ms, and clears breaker',
      async run({ browser, mode }) {
        const mockDs = await createMockDashScopeServer();
        const srv = await startAppServer({ mode, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-mock-selftest', model: 'qwen-plus', region: 'cn' });
          mockDs.resetRequests();
          await ctx.page.locator('[data-judge-test]').click();

          const resEl = ctx.page.locator('[data-judge-test-result]');
          await resEl.waitFor({ state: 'visible', timeout: 10000 });
          const resultText = await resEl.innerText();
          assert(/available|可用/i.test(resultText), `Expected available self-test result, got: ${resultText}`);
          assert(/qwen/i.test(resultText), `Expected model name in self-test result, got: ${resultText}`);
          assert(/\bms\b/i.test(resultText), `Expected latency ms in self-test result, got: ${resultText}`);
          assert(await ctx.page.locator('[data-judge-tripped]').count() === 0, 'Circuit breaker should not be tripped');
          assert(mockDs.requests.length >= 1, 'Expected mock DashScope server to receive self-test HTTP request');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockDs.close();
        }
      },
    },
    {
      id: 'T1-R1-04',
      tier: 1,
      area: 'R1',
      features: ['F3'],
      name: 'DashScope handles noul decision queries (memory/detail) via proxy/direct flow',
      async run({ browser, mode }) {
        const mockDs = await createMockDashScopeServer();
        const mockChat = await createMockChatLlmServer();
        const srv = await startAppServer({ mode, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await addCustomChatProviderViaUi(ctx.page, { name: 'MockChat', baseURL: mockChat.baseUrl });
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-mock-noul', model: 'qwen-plus', region: 'cn' });
          await ctx.page.locator('[data-judge-test]').click();
          await ctx.page.locator('[data-judge-test-result]').waitFor({ state: 'visible', timeout: 8000 });
          await closeModal(ctx.page);

          mockDs.resetRequests();
          await submitLandingQuestion(ctx.page, 'Remember that I always prefer concise TypeScript benchmarks with latency percentiles.');

          const noulDeadline = Date.now() + 6000;
          let memoryReq = null;
          while (Date.now() < noulDeadline) {
            memoryReq = mockDs.requests.find(
              (r) => r.method === 'POST' && /durable/i.test(r.rawBody) && /stated/i.test(r.rawBody) && /\(noul\)/i.test(r.rawBody),
            );
            if (memoryReq) break;
            await sleep(100);
          }
          assert(memoryReq, `Expected DashScope to receive noul query (durable + stated + (noul)), got: ${JSON.stringify(mockDs.requests.map((r) => r.rawBody.slice(0, 200)))}`);

          const profDeadline = Date.now() + 4000;
          let prefText = '';
          while (Date.now() < profDeadline) {
            prefText = await ctx.page.evaluate(() => {
              try {
                const raw = localStorage.getItem('thoughtdag.profile');
                return JSON.parse(raw || '{}')?.preferences?.text || '';
              } catch {
                return '';
              }
            });
            if (prefText.trim().length > 0) break;
            await sleep(100);
          }
          assert(prefText.trim().length > 0, `Expected thoughtdag.profile preferences.text to be populated after noul memory decision, got: ${JSON.stringify(prefText)}`);
          assert(ctx.errors.length === 0, `Unexpected errors: ${ctx.errors.join('; ')}`);
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockChat.close();
          await mockDs.close();
        }
      },
    },
    {
      id: 'T1-R1-05',
      tier: 1,
      area: 'R1',
      features: ['F3'],
      name: 'DashScope handles choice + score (decideTakeaway) and updates map badge',
      async run({ browser, mode }) {
        const mockDs = await createMockDashScopeServer();
        mockDs.setOpts({ takeawayKind: 'decision' });
        const mockChat = await createMockChatLlmServer();
        const srv = await startAppServer({ mode, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await addCustomChatProviderViaUi(ctx.page, { name: 'MockChat', baseURL: mockChat.baseUrl });
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-mock-takeaway', model: 'qwen-plus', region: 'cn' });
          await ctx.page.locator('[data-judge-test]').click();
          await ctx.page.locator('[data-judge-test-result]').waitFor({ state: 'visible', timeout: 8000 });
          await closeModal(ctx.page);

          mockDs.resetRequests();
          await submitLandingQuestion(ctx.page, 'Should we choose PostgreSQL or SQLite for local embedded state?');
          await sleep(1500);

          const takeawayReq = mockDs.requests.find((r) => /conclusive|ruleout|decision/i.test(r.rawBody));
          assert(takeawayReq, 'Expected DashScope to receive decideTakeaway (choice + score) request');

          await zoomToTier(ctx.page, 'map');
          const badge = ctx.page.locator('[data-map-badge]').first();
          await badge.waitFor({ state: 'visible', timeout: 6000 });
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockChat.close();
          await mockDs.close();
        }
      },
    },
    {
      id: 'T1-R1-06',
      tier: 1,
      area: 'R1',
      features: ['F2', 'F4'],
      name: 'HTTP 401 surfaces clear error in self-test and trips breaker + falls back on live decision',
      async run({ browser, mode }) {
        const mockDs = await createMockDashScopeServer();
        mockDs.setMode('401');
        const mockChat = await createMockChatLlmServer();
        const srv = await startAppServer({ mode, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await addCustomChatProviderViaUi(ctx.page, { name: 'MockChat', baseURL: mockChat.baseUrl });
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-bad-key', model: 'qwen-plus', region: 'cn' });
          await ctx.page.locator('[data-judge-test]').click();

          const resEl = ctx.page.locator('[data-judge-test-result]');
          await resEl.waitFor({ state: 'visible', timeout: 8000 });
          const txt = await resEl.innerText();
          assert(/unavailable|不可用|Invalid|401/i.test(txt), `Expected unavailable error on 401, got: ${txt}`);
          await closeModal(ctx.page);

          // Live decision should trip breaker and fall back without crashing
          await submitLandingQuestion(ctx.page, 'Trigger background decision on 401 failure.');
          const cardBody = ctx.page.locator('.react-flow__node .markdown-body').last();
          assert((await cardBody.innerText()).trim().length > 10, 'Expected generated answer to render cleanly on 401 judge failure');
          assert(
            await ctx.page.locator('.react-flow__node button[title*="Retry"], .react-flow__node button[title*="重试"]').count() === 0,
            'Expected zero Retry buttons on normal answer when judge fails with 401',
          );
          await sleep(1200);

          // Rule fallback summary must render in map tier without judged confidence badge text
          await zoomToTier(ctx.page, 'map');
          const mapCard = ctx.page.locator('.thought-node.map-node').first();
          await mapCard.waitFor({ state: 'visible', timeout: 6000 });
          const mapText = await mapCard.innerText();
          assert(/Confirmed architecture choice|Mock analysis/i.test(mapText) || mapText.trim().length > 10, `Expected fallback summary in map tier, got: ${mapText}`);
          const mapBadges = ctx.page.locator('[data-map-badge]');
          if (await mapBadges.count() > 0) {
            const badgeTitle = (await mapBadges.first().getAttribute('title')) || '';
            assert(!/judged\s*·\s*confidence|由判断模型判定/i.test(badgeTitle), `Fallback badge should not claim judged confidence: ${badgeTitle}`);
          }

          // Subsequent question while tripped must send 0 requests to DashScope and complete cleanly
          await zoomToTier(ctx.page, 'work');
          mockDs.resetRequests();
          const fu = ctx.page.locator('.react-flow__node textarea[placeholder*="Follow"], .react-flow__node textarea[placeholder*="追问"]').first();
          await fu.fill('Second question while judge breaker is tripped.');
          await fu.press('Enter');
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.react-flow__node').length >= 2 && document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(1000);
          assert(mockDs.requests.length === 0, `Expected 0 DashScope requests while tripped, got ${mockDs.requests.length}`);

          await openJudgeSettingsViaUi(ctx.page);
          const tripped = await ctx.page.locator('[data-judge-tripped]').count();
          assert(tripped >= 1, 'Expected [data-judge-tripped] indicator after live 401 decision failure');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockChat.close();
          await mockDs.close();
        }
      },
    },
    {
      id: 'T1-R1-07',
      tier: 1,
      area: 'R1',
      features: ['F1', 'F3'],
      name: 'Empty UI DashScope key falls back to .env DASHSCOPE_API_KEY via /api/judge proxy without secret leakage',
      async run({ browser, mode }) {
        const mockDs = await createMockDashScopeServer();
        const srv = await startAppServer({
          mode,
          env: { DASHSCOPE_API_KEY: 'sk-server-secret-value', DASHSCOPE_BASE_URL: mockDs.baseUrl },
        });
        const ctx = await openAppContext(browser, srv);
        try {
          let proxyHit = false;
          let browserSawSecret = false;
          ctx.page.on('request', (req) => {
            if (req.url().includes('/api/judge') && req.method() === 'POST') {
              proxyHit = true;
              const postData = req.postData() || '';
              if (postData.includes('sk-server-secret-value')) browserSawSecret = true;
              try {
                const parsed = JSON.parse(postData);
                if (parsed?.headers?.authorization || parsed?.headers?.Authorization) browserSawSecret = true;
              } catch { /* ignore */ }
            }
          });

          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: '', model: 'qwen-plus', region: 'cn' });

          const settingsText = await ctx.page.locator('[data-judge-settings]').innerText();
          assert(/\.env|DASHSCOPE_API_KEY/i.test(settingsText), `Expected .env DASHSCOPE_API_KEY hint in JudgeSettings, got: ${settingsText}`);

          const testBtn = ctx.page.locator('[data-judge-test]');
          const resEl = ctx.page.locator('[data-judge-test-result]');
          await ctx.page.waitForFunction(
            () => {
              const btn = document.querySelector('[data-judge-test]');
              const res = document.querySelector('[data-judge-test-result]');
              return !!res || (!!btn && !btn.hasAttribute('disabled'));
            },
            null,
            { timeout: 10000 },
          );
          if (!(await resEl.isVisible().catch(() => false))) {
            assert(!(await testBtn.isDisabled()), 'Expected [data-judge-test] enabled when DASHSCOPE_API_KEY is available in .env');
            await testBtn.click();
            await resEl.waitFor({ state: 'visible', timeout: 10000 });
          }

          const txt = await resEl.innerText();
          assert(/available|可用/i.test(txt), `Expected .env DASHSCOPE_API_KEY proxy test to succeed, got: ${txt}`);
          assert(proxyHit && mockDs.requests.length >= 1, `Expected request via /api/judge to reach mock DashScope (proxyHit=${proxyHit}, reqs=${mockDs.requests.length})`);
          assert(!browserSawSecret, 'Server-side DASHSCOPE_API_KEY must never appear in browser /api/judge request');
          assert(
            mockDs.requests.at(-1)?.headers?.authorization === 'Bearer sk-server-secret-value',
            `Expected upstream Authorization header from .env key, got: ${JSON.stringify(mockDs.requests.at(-1)?.headers)}`,
          );
          const storedJudge = await ctx.page.evaluate(() => localStorage.getItem('thoughtdag.judge') || '');
          assert(!txt.includes('sk-server-secret-value') && !settingsText.includes('sk-server-secret-value') && !storedJudge.includes('sk-server-secret-value'), 'Server secret key leaked into UI or localStorage');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockDs.close();
        }
      },
    },

    // ── Tier 2 ──
    {
      id: 'T2-R1-01',
      tier: 2,
      area: 'R1',
      features: ['F1', 'F4'],
      name: 'Whitespace-only DashScope key keeps judgeConfigured=false and makes zero network requests',
      async run({ browser, mode }) {
        const mockDs = await createMockDashScopeServer();
        const mockChat = await createMockChatLlmServer();
        const srv = await startAppServer({ mode, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await addCustomChatProviderViaUi(ctx.page, { name: 'MockChat', baseURL: mockChat.baseUrl });
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: '   ', model: 'qwen-plus', region: 'cn' });

          const disabled = await ctx.page.locator('[data-judge-test]').isDisabled();
          assert(disabled, 'Expected [data-judge-test] to be disabled for whitespace-only DashScope key');
          await closeModal(ctx.page);

          mockDs.resetRequests();
          await submitLandingQuestion(ctx.page, 'Fallback silently without sending judge network calls.');
          await sleep(1000);
          assert(mockDs.requests.length === 0, `Expected 0 DashScope requests with blank key, got ${mockDs.requests.length}`);
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockChat.close();
          await mockDs.close();
        }
      },
    },
    {
      id: 'T2-R1-02',
      tier: 2,
      area: 'R1',
      features: ['F3', 'F4'],
      name: 'DashScope >6s hang aborts cleanly near JUDGE_TIMEOUT_MS and trips breaker',
      async run({ browser, mode }) {
        const mockDs = await createMockDashScopeServer();
        const mockChat = await createMockChatLlmServer();
        const srv = await startAppServer({ mode, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await addCustomChatProviderViaUi(ctx.page, { name: 'MockChat', baseURL: mockChat.baseUrl });
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-timeout-test', model: 'qwen-plus', region: 'cn' });

          // Wait for any initial auto-test (under healthy 'ok' mode) to settle before switching to timeout mode
          await sleep(250);
          await ctx.page.waitForFunction(
            () => {
              const btn = document.querySelector('[data-judge-test]');
              return !!btn && !btn.hasAttribute('disabled') && !btn.querySelector('.animate-spin');
            },
            null,
            { timeout: 8000 },
          );

          mockDs.setMode('timeout_8500ms');
          mockDs.resetRequests();
          const t0 = Date.now();
          await ctx.page.locator('[data-judge-test]').click();
          const resEl = ctx.page.locator('[data-judge-test-result]');
          await resEl.waitFor({ state: 'visible', timeout: 10000 });
          const elapsed = Date.now() - t0;
          const txt = await resEl.innerText();
          assert(elapsed >= 5000 && elapsed < 8300, `Expected abort near 6000ms, got ${elapsed}ms`);
          assert(/unavailable|timeout|timed out|超时|不可用|abort/i.test(txt), `Expected timeout error message, got: ${txt}`);

          // Self-test runs with force: true; now submit a live turn so background judge timeout trips the breaker
          await closeModal(ctx.page);
          await submitLandingQuestion(ctx.page, 'Trigger circuit breaker on live 6s judge timeout.');
          await sleep(6800);

          await openJudgeSettingsViaUi(ctx.page);
          assert(await ctx.page.locator('[data-judge-tripped]').count() >= 1, 'Expected [data-judge-tripped] indicator after live decision timeout');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockChat.close();
          await mockDs.close();
        }
      },
    },
    {
      id: 'T2-R1-03',
      tier: 2,
      area: 'R1',
      features: ['F3'],
      name: 'Malformed JSON, non-JSON prose, and empty choices handled cleanly without crash/NaN',
      async run({ browser, mode }) {
        const mockDs = await createMockDashScopeServer();
        const srv = await startAppServer({ mode, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-bad-payload', model: 'qwen-plus', region: 'cn' });

          for (const badMode of ['malformed_json', 'prose_non_json', 'empty_choices']) {
            mockDs.setMode(badMode);
            await ctx.page.locator('[data-judge-test]').click();
            const resEl = ctx.page.locator('[data-judge-test-result]');
            await resEl.waitFor({ state: 'visible', timeout: 8000 });
            const txt = await resEl.innerText();
            assert(/unavailable|不可用|error|JSON|choices|answer/i.test(txt), `Mode ${badMode} should show error, got: ${txt}`);
            assert(!/NaN/.test(txt), `Mode ${badMode} produced NaN in output: ${txt}`);
          }
          assert(ctx.errors.length === 0 || ctx.errors.every((e) => !/TypeError|SyntaxError/.test(e)), `Uncaught parse crash: ${ctx.errors.join('; ')}`);
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockDs.close();
        }
      },
    },
    {
      id: 'T2-R1-04',
      tier: 2,
      area: 'R1',
      features: ['F3'],
      name: 'Unnormalized probabilities and out-of-range noul values are clamped/renormalized',
      async run({ browser, mode }) {
        const mockDs = await createMockDashScopeServer();
        mockDs.setMode('unnormalized_probs');
        const mockChat = await createMockChatLlmServer();
        const srv = await startAppServer({ mode, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await addCustomChatProviderViaUi(ctx.page, { name: 'MockChat', baseURL: mockChat.baseUrl });
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-unnorm', model: 'qwen-plus', region: 'cn' });
          await ctx.page.locator('[data-judge-test]').click();
          const resEl = ctx.page.locator('[data-judge-test-result]');
          await resEl.waitFor({ state: 'visible', timeout: 8000 });
          const txt = await resEl.innerText();
          assert(/available|可用/i.test(txt), `Expected unnormalized probs to normalize cleanly, got: ${txt}`);
          await closeModal(ctx.page);

          await submitLandingQuestion(ctx.page, 'Test normalization on takeaway decision.');
          await sleep(1200);
          await zoomToTier(ctx.page, 'map');
          const badge = ctx.page.locator('[data-map-badge]').first();
          await badge.waitFor({ state: 'visible', timeout: 6000 });
          const title = (await badge.getAttribute('title')) || '';
          const probMatch = title.match(/(?:confidence|置信)\s*([0-9]+(?:\.[0-9]+)?)/i);
          assert(probMatch, `Expected normalized confidence in [data-map-badge] title, got: ${title}`);
          const p = Number(probMatch[1]);
          assert(p >= 0 && p <= 1 && Math.abs(p - 0.75) <= 0.02, `Expected normalized confidence ~0.75, got ${p} (${title})`);
          assert(/definite|明确/i.test(title), `Expected settledness level definite in title, got: ${title}`);
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockChat.close();
          await mockDs.close();
        }
      },
    },
    {
      id: 'T2-R1-05',
      tier: 2,
      area: 'R1',
      features: ['F4'],
      name: 'Self-test bypasses tripped circuit breaker and resets breaker on success',
      async run({ browser, mode }) {
        const mockDs = await createMockDashScopeServer();
        mockDs.setMode('502');
        const mockChat = await createMockChatLlmServer();
        const srv = await startAppServer({ mode, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await addCustomChatProviderViaUi(ctx.page, { name: 'MockChat', baseURL: mockChat.baseUrl });
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-breaker-reset', model: 'qwen-plus', region: 'cn' });
          await closeModal(ctx.page);

          // Trip the breaker via background call
          mockDs.resetRequests();
          await submitLandingQuestion(ctx.page, 'Trip circuit breaker on 502 error.');
          const tripDeadline = Date.now() + 8000;
          while (Date.now() < tripDeadline) {
            if (mockDs.requests.some((r) => r.method === 'POST')) break;
            await sleep(100);
          }
          assert(mockDs.requests.some((r) => r.method === 'POST'), 'Expected background DashScope 502 decision request');
          await sleep(250);

          await openJudgeSettingsViaUi(ctx.page);
          assert(await ctx.page.locator('[data-judge-tripped]').count() >= 1, 'Expected breaker to be tripped before recovery test');

          // Restore healthy DashScope and click Test (force: true)
          mockDs.setMode('ok');
          await ctx.page.locator('[data-judge-test]').click();
          const resEl = ctx.page.locator('[data-judge-test-result]');
          await resEl.waitFor({ state: 'visible', timeout: 8000 });
          const txt = await resEl.innerText();
          assert(/available|可用/i.test(txt), `Expected forced self-test to succeed, got: ${txt}`);
          assert(await ctx.page.locator('[data-judge-tripped]').count() === 0, 'Expected [data-judge-tripped] to clear after self-test success');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockChat.close();
          await mockDs.close();
        }
      },
    },
    {
      id: 'T2-R1-06',
      tier: 2,
      area: 'R1',
      features: ['F3'],
      name: 'cleanForJudge strips lone UTF-16 surrogates and ASCII control characters before DashScope request',
      async run({ browser, mode }) {
        const mockDs = await createMockDashScopeServer();
        const mockChat = await createMockChatLlmServer();
        const srv = await startAppServer({ mode, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await addCustomChatProviderViaUi(ctx.page, { name: 'MockChat', baseURL: mockChat.baseUrl });
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-unicode-clean', model: 'qwen-plus', region: 'cn' });
          await ctx.page.locator('[data-judge-test]').click();
          await ctx.page.locator('[data-judge-test-result]').waitFor({ state: 'visible', timeout: 8000 });
          await closeModal(ctx.page);

          mockDs.resetRequests();
          const dirty = 'Analyze \uD83D lone surrogate and \u0000\u0007 control chars safely.';
          await submitLandingQuestion(ctx.page, dirty);
          await sleep(1200);

          assert(mockDs.requests.length >= 1, 'Expected DashScope request for dirty input');
          for (const req of mockDs.requests) {
            const payloadStr = JSON.stringify(req.body ?? {});
            assert(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(payloadStr), `Control char leaked into DashScope payload: ${payloadStr}`);
            assert(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(payloadStr), 'Lone surrogate leaked into DashScope payload');
          }
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockChat.close();
          await mockDs.close();
        }
      },
    },
  ];
}
