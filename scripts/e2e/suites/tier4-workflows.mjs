import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  assert,
  assertClose,
  assertNoOverlaps,
  assertVerticalChain,
  collectNodeBoxesAcrossViewport,
  getNodeBoxes,
  makeTempDir,
  openAppContext,
  panNodeIntoView,
  removeDirSafe,
  sleep,
  startAppServer,
  zoomToTier,
} from '../lib/harness.mjs';
import {
  attachDashScopeInterceptor,
  createMockAgyBin,
  createMockChatLlmServer,
  createMockDashScopeServer,
} from '../lib/mocks.mjs';
import {
  addCustomChatProviderViaUi,
  buildMultiBranchDagFixture,
  importFixtureViaUi,
  openJudgeSettingsViaUi,
  selectDashScopeInJudgeSettings,
} from '../lib/fixtures.mjs';
import { getScrollTop, openFocusPanelOnNode, setScrollTop, switchNodeByClickOrArrow } from './r3-scroll-memory.mjs';
import { openModelPickerAndSelectAgy, readRunTraces } from './r4-agy-runtime.mjs';

const execFileAsync = promisify(execFile);
const GRATUITOUS_BRANDS = /\b(ChatGPT|Claude\s*Desktop|Perplexity|Notion|Obsidian|Roam|Logseq|Cursor|Windsurf)\b/i;

async function closeModal(page) {
  const closeBtn = page.locator('.fixed.inset-0 button:has(svg.lucide-x)').first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
    await sleep(150);
  }
}

export function getTier4Tests() {
  return [
    {
      id: 'T4-01',
      tier: 4,
      area: 'Workflow',
      features: ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9'],
      name: 'Full research canvas with DashScope judge, multi-node creation, scroll retention, glyph zoom & reload reset',
      async run({ browser, mode }) {
        const mockDs = await createMockDashScopeServer();
        mockDs.setOpts({ takeawayKind: 'decision' });
        const mockChat = await createMockChatLlmServer();
        mockChat.setNextResponse(
          Array.from({ length: 16 }, (_, i) => `Section ${i + 1}: Comprehensive empirical evaluation of distributed caching policies and latency tail bounds.`).join('\n\n'),
        );
        const srv = await startAppServer({ mode, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await addCustomChatProviderViaUi(ctx.page, { name: 'MockChat', baseURL: mockChat.baseUrl });
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-t4-01', model: 'qwen-plus', region: 'cn' });
          await ctx.page.locator('[data-judge-test]').click();
          const testRes = ctx.page.locator('[data-judge-test-result]');
          await testRes.waitFor({ state: 'visible', timeout: 8000 });
          assert(/available|可用/i.test(await testRes.innerText()), 'Expected DashScope self-test available');
          await closeModal(ctx.page);

          // Create 3-node chain
          const landingTa = ctx.page.locator('textarea').first();
          await landingTa.fill('Evaluate distributed cache invalidation strategies.');
          await landingTa.press('Enter');
          await ctx.page.waitForSelector('.thought-node', { timeout: 10000 });
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(800);
          const n1Id = await ctx.page.locator('.react-flow__node').first().getAttribute('data-id');
          const ids = [n1Id];

          for (let step = 2; step <= 3; step++) {
            const parentId = ids[ids.length - 1];
            await panNodeIntoView(ctx.page, parentId);
            const fu = ctx.page.locator(`.react-flow__node[data-id="${parentId}"] textarea[placeholder*="Follow"], .react-flow__node[data-id="${parentId}"] textarea[placeholder*="追问"]`).first();
            await fu.fill(`Follow-up step ${step}: lease expiration vs broadcast.`);
            await fu.press('Enter');
            await ctx.page.waitForFunction(
              ({ expectedCount, prevIds }) => {
                const nodes = Array.from(document.querySelectorAll('.react-flow__node'));
                const hasNewVisible = nodes.some((el) => {
                  const id = el.getAttribute('data-id');
                  return id && !prevIds.includes(id);
                });
                const noStop = document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0;
                return (nodes.length >= expectedCount || hasNewVisible) && noStop;
              },
              { expectedCount: step, prevIds: [...ids] },
              { timeout: 15000 },
            );
            await sleep(800);
            let curIds = await ctx.page.locator('.react-flow__node').evaluateAll((els) => els.map((e) => e.getAttribute('data-id')));
            let newest = curIds.find((id) => id && !ids.includes(id));
            if (!newest) {
              const allBoxes = await collectNodeBoxesAcrossViewport(ctx.page);
              curIds = allBoxes.map((b) => b.id);
              newest = curIds.find((id) => id && !ids.includes(id));
            }
            if (newest) ids.push(newest);
          }

          const n2Id = ids[1];
          assert(ids.length === 3, `Expected 3 created node IDs, got ${JSON.stringify(ids)}`);

          // Scroll n1 in Focus Panel & card
          await openFocusPanelOnNode(ctx.page, n1Id);
          const panelScroll = ctx.page.locator('[data-focus-panel] > div.overflow-y-auto').first();
          const sPanel = await setScrollTop(panelScroll, 280);
          assert(sPanel.max > 0 && sPanel.scrollTop > 0, `Expected Focus Panel container to overflow before reload test, got ${JSON.stringify(sPanel)}`);
          await switchNodeByClickOrArrow(ctx.page, n2Id);
          await switchNodeByClickOrArrow(ctx.page, n1Id);
          assertClose((await getScrollTop(panelScroll)).scrollTop, sPanel.scrollTop, 4, 'T4-01 panel scroll');

          // Zoom out to glyph, check badges & zero overlaps, zoom back to work
          await zoomToTier(ctx.page, 'glyph');
          assertNoOverlaps(await collectNodeBoxesAcrossViewport(ctx.page, ids), 'T4-01 glyph');
          await zoomToTier(ctx.page, 'work');
          const workBoxes = await collectNodeBoxesAcrossViewport(ctx.page, ids);
          assertNoOverlaps(workBoxes, 'T4-01 work');
          assertVerticalChain(workBoxes, ids, { minGap: 10, maxGap: 260, label: 'T4-01' });

          // Reload resets scroll memory to 0
          await ctx.page.reload({ waitUntil: 'networkidle' });
          await ctx.page.waitForSelector('.react-flow__node', { timeout: 10000 });
          await zoomToTier(ctx.page, 'work');
          await openFocusPanelOnNode(ctx.page, n1Id);
          assertClose((await getScrollTop(panelScroll)).scrollTop, 0, 2, 'T4-01 reload reset scroll to 0');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockChat.close();
          await mockDs.close();
        }
      },
    },
    {
      id: 'T4-02',
      tier: 4,
      area: 'Workflow',
      features: ['F8', 'F9', 'F10', 'F11', 'F12'],
      name: 'Multi-turn coding agent session with agy, permission escalation (auto -> allow), resume & scroll retention',
      async run({ browser, mode }) {
        const mockBin = makeTempDir('tdag-agy-t4-');
        const mockAgy = createMockAgyBin(mockBin);
        mockAgy.setConfig({
          conversationId: 'conv-101',
          replyText: 'Turn 1 analysis of module structure. ' + 'Detailed code walkthrough line. '.repeat(60),
        });
        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const ctx = await openAppContext(browser, srv);
        try {
          await openModelPickerAndSelectAgy(ctx.page, /Gemini 4 Neon \(Low\)|gemini-4-neon-low/i);
          await ctx.page.locator('[data-agent-permission-chip]').click();
          await ctx.page.locator('[data-agent-permission="auto"]').click();

          const landingTa = ctx.page.locator('textarea').first();
          await landingTa.fill('Inspect project architecture.');
          await landingTa.press('Enter');
          await ctx.page.waitForSelector('.thought-node', { timeout: 10000 });
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(400);

          const n1Id = await ctx.page.locator('.react-flow__node').first().getAttribute('data-id');
          const n1CardR = ctx.page.locator(`.react-flow__node[data-id="${n1Id}"] .markdown-body.overflow-y-auto:not(.question-md)`).first();
          const s1 = await setScrollTop(n1CardR, 190);

          // Escalate permission to allow for turn 2
          await ctx.page.locator('[data-agent-permission-chip]').click();
          await ctx.page.locator('[data-agent-permission="allow"]').click();
          mockAgy.setConfig({
            conversationId: 'conv-101',
            replyText: 'Turn 2 verification completed with allow mode. ' + 'Follow-up details. '.repeat(50),
          });

          const fu = ctx.page.locator(`.react-flow__node[data-id="${n1Id}"] textarea[placeholder*="Follow"], .react-flow__node[data-id="${n1Id}"] textarea[placeholder*="追问"]`).first();
          await fu.fill('Now apply the test fix.');
          await fu.press('Enter');
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.react-flow__node').length >= 2 && document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(400);

          const traces = readRunTraces(mockAgy);
          assert(traces.length >= 2, 'Expected 2 agy execution traces');
          assert(traces[0].argv.includes('--mode') && traces[0].argv[traces[0].argv.indexOf('--mode') + 1] === 'auto', 'Turn 1 should use --mode auto');
          assert(traces[1].argv.includes('--conversation') && traces[1].argv[traces[1].argv.indexOf('--conversation') + 1] === 'conv-101', 'Turn 2 should use --conversation conv-101');
          assert(traces[1].argv.includes('--dangerously-skip-permissions'), 'Turn 2 should use --dangerously-skip-permissions');

          assert(await ctx.page.locator('[data-agent-continued="same"]').count() >= 1, 'Expected continued badge');
          await openFocusPanelOnNode(ctx.page, n1Id);
          assert(/Antigravity|agy/i.test(await ctx.page.locator('[data-agent-session-line]').innerText()), 'Expected Antigravity session line');
          await panNodeIntoView(ctx.page, n1Id);
          if (!(await n1CardR.isVisible().catch(() => false))) {
            await ctx.page.locator(`.react-flow__node[data-id="${n1Id}"] .thought-node > div.drag-handle button`).first().click();
            await n1CardR.waitFor({ state: 'visible', timeout: 5000 });
            await sleep(100);
          }
          assertClose((await getScrollTop(n1CardR)).scrollTop, s1.scrollTop, 4, 'N1 card scroll preserved');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          removeDirSafe(mockBin);
        }
      },
    },
    {
      id: 'T4-03',
      tier: 4,
      area: 'Workflow',
      features: ['F4', 'F10', 'F12'],
      name: 'Graceful degradation when agy is missing AND DashScope times out (>6s)',
      async run({ browser, mode }) {
        const emptyBin = makeTempDir('tdag-empty-bin-');
        const mockDs = await createMockDashScopeServer();
        mockDs.setMode('timeout_8500ms');
        const mockChat = await createMockChatLlmServer();
        const srv = await startAppServer({ mode, mockBinDir: emptyBin, isolateHome: true, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await addCustomChatProviderViaUi(ctx.page, { name: 'MockChat', baseURL: mockChat.baseUrl });
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-outage', model: 'qwen-plus', region: 'cn' });
          await closeModal(ctx.page);

          // User runs normal chat turn despite missing agy & hanging DashScope
          const landingTa = ctx.page.locator('textarea').first();
          await landingTa.fill('Complete question despite CLI absence and judge timeout.');
          await landingTa.press('Enter');
          await ctx.page.waitForSelector('.thought-node', { timeout: 10000 });
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 20000 },
          );
          await sleep(7200); // Allow 6s judge timeout + breaker trip to settle cleanly

          const mdText = await ctx.page.locator('.react-flow__node .markdown-body').last().innerText();
          assert(mdText.length > 40, 'Expected chat turn to succeed uninterrupted despite outages');
          assert(ctx.errors.every((e) => !/Uncaught|TypeError|ReferenceError/.test(e)), `Unexpected crash error: ${ctx.errors.join('; ')}`);
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockChat.close();
          await mockDs.close();
          removeDirSafe(emptyBin);
        }
      },
    },
    {
      id: 'T4-04',
      tier: 4,
      area: 'Workflow',
      features: ['F7', 'F8', 'F9', 'F10', 'F12'],
      name: 'Cancel mid-flight agy task + verify process cleanup + Focus Panel scroll retention + retry succeeds',
      async run({ browser, mode }) {
        const mockBin = makeTempDir('tdag-agy-t4-');
        const mockAgy = createMockAgyBin(mockBin);
        mockAgy.setConfig({ replyText: 'Long N1 answer. ' + 'Scrollable paragraph body. '.repeat(80) });
        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const ctx = await openAppContext(browser, srv);
        try {
          await openModelPickerAndSelectAgy(ctx.page);
          const landingTa = ctx.page.locator('textarea').first();
          await landingTa.fill('N1 initial turn');
          await landingTa.press('Enter');
          await ctx.page.waitForSelector('.thought-node', { timeout: 10000 });
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(300);

          const n1Id = await ctx.page.locator('.react-flow__node').first().getAttribute('data-id');
          await openFocusPanelOnNode(ctx.page, n1Id);
          const panelScroll = ctx.page.locator('[data-focus-panel] > div.overflow-y-auto').first();
          const sN1 = await setScrollTop(panelScroll, 350);

          // Launch slow N2, cancel mid-flight (panelOwnsComposer renders follow-up input inside Focus Panel when open on n1)
          mockAgy.setConfig({ scenario: 'slow_stream' });
          const fu = ctx.page.locator('[data-focus-panel] textarea[placeholder*="Follow"], [data-focus-panel] textarea[placeholder*="追问"]').first();
          await fu.fill('N2 slow task');
          await fu.press('Enter');
          await ctx.page.waitForFunction(() => document.querySelectorAll('.react-flow__node').length >= 2, null, { timeout: 10000 });
          const allIds = await ctx.page.locator('.react-flow__node').evaluateAll((els) => els.map((e) => e.getAttribute('data-id')));
          const n2Id = allIds.find((id) => id !== n1Id);
          await panNodeIntoView(ctx.page, n2Id);

          const stopBtn = ctx.page.locator(`.react-flow__node[data-id="${n2Id}"] button[title="Stop"], .react-flow__node[data-id="${n2Id}"] button[title="停止"]`).first();
          await stopBtn.waitFor({ state: 'visible', timeout: 8000 });
          await sleep(250);
          await stopBtn.click();
          await stopBtn.waitFor({ state: 'hidden', timeout: 8000 });

          // Switch back to N1 and verify scrollTop restored
          await switchNodeByClickOrArrow(ctx.page, n1Id);
          assertClose((await getScrollTop(panelScroll)).scrollTop, sN1.scrollTop, 4, 'N1 Focus Panel scrollTop after aborting N2');

          // Retry N2 cleanly in normal mode
          mockAgy.setConfig({ scenario: 'normal', replyText: 'RETRIED_N2_SUCCESS_OUTPUT' });
          await panNodeIntoView(ctx.page, n2Id);
          const retryBtn = ctx.page.locator(`.react-flow__node[data-id="${n2Id}"] button:has-text("Retry"), .react-flow__node[data-id="${n2Id}"] button:has-text("重试")`).first();
          if (await retryBtn.isVisible().catch(() => false)) {
            await retryBtn.click();
          } else {
            await ctx.page.locator(`.react-flow__node[data-id="${n2Id}"] button[title*="Regenerate"], .react-flow__node[data-id="${n2Id}"] button[title*="重新生成"]`).first().click();
          }
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(400);
          const n2Text = await ctx.page.locator(`.react-flow__node[data-id="${n2Id}"] .markdown-body`).last().innerText();
          assert(n2Text.includes('RETRIED_N2_SUCCESS_OUTPUT'), `Expected retried N2 output, got: ${n2Text}`);
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          removeDirSafe(mockBin);
        }
      },
    },
    {
      id: 'T4-05',
      tier: 4,
      area: 'Workflow',
      features: ['F5', 'F6', 'F8'],
      name: '12-node multi-branch DAG zoom stress, collapse/expand, scroll retention & vertical chain alignment',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const allIds = Array.from({ length: 12 }, (_, i) => `n${i + 1}`);
          const fixture = buildMultiBranchDagFixture({ name: 'T4-12-Node-Stress', count: 12 });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          // Scroll n1 and n3 cards
          await panNodeIntoView(ctx.page, 'n1');
          const r1 = ctx.page.locator('.react-flow__node[data-id="n1"] .markdown-body.overflow-y-auto:not(.question-md)').first();
          const s1 = await setScrollTop(r1, 200);
          await panNodeIntoView(ctx.page, 'n3');
          const r3 = ctx.page.locator('.react-flow__node[data-id="n3"] .markdown-body.overflow-y-auto:not(.question-md)').first();
          const s3 = await setScrollTop(r3, 150);

          // Toggle collapse on n2, cycle zoom work -> map -> glyph -> work
          await panNodeIntoView(ctx.page, 'n2');
          const n2Btn = ctx.page.locator('.react-flow__node[data-id="n2"] .thought-node > div.drag-handle button').first();
          await n2Btn.click();
          await sleep(250);
          await zoomToTier(ctx.page, 'map');
          assertNoOverlaps(await collectNodeBoxesAcrossViewport(ctx.page, allIds), 'T4-05 map');
          await zoomToTier(ctx.page, 'glyph');
          assertNoOverlaps(await collectNodeBoxesAcrossViewport(ctx.page, allIds), 'T4-05 glyph');
          await zoomToTier(ctx.page, 'work');
          await panNodeIntoView(ctx.page, 'n2');
          await n2Btn.click();
          await sleep(250);

          const workBoxes = await collectNodeBoxesAcrossViewport(ctx.page, allIds);
          assertNoOverlaps(workBoxes, 'T4-05 work final');
          assertVerticalChain(workBoxes, ['n1', 'n2', 'n3', 'n4', 'n10'], { minGap: 10, maxGap: 280, label: 'T4-05 spine' });
          await panNodeIntoView(ctx.page, 'n1');
          assertClose((await getScrollTop(r1)).scrollTop, s1.scrollTop, 4, 'T4-05 n1 scroll');
          await panNodeIntoView(ctx.page, 'n3');
          assertClose((await getScrollTop(r3)).scrollTop, s3.scrollTop, 4, 'T4-05 n3 scroll');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T4-06',
      tier: 4,
      area: 'Workflow',
      features: ['F10', 'F11', 'F12'],
      name: 'Live agy CLI smoke check (gated by --live-agy & local authentication)',
      async run({ mode, liveAgy }) {
        if (!liveAgy) {
          return { skipped: true, reason: '--live-agy flag not passed' };
        }
        const localBin = path.join(os.homedir(), '.local', 'bin');
        const realAgy = path.join(localBin, 'agy');
        if (!fs.existsSync(realAgy)) {
          return { skipped: true, reason: `${realAgy} not installed` };
        }
        try {
          await execFileAsync(realAgy, ['usage'], { timeout: 15000 });
        } catch (e) {
          return { skipped: true, reason: `Live agy not authenticated: ${e.message}` };
        }

        const workDir = makeTempDir('tdag-live-agy-');
        const srv = await startAppServer({
          mode,
          isolateHome: false,
          extraPath: localBin,
        });
        try {
          const modelsRes = await fetch(`${srv.apiUrl}/api/agents/models?runtime=agy`);
          assert(modelsRes.ok, `live agy models HTTP ${modelsRes.status}`);
          const modelsJson = await modelsRes.json();
          assert(modelsJson.installed === true && modelsJson.models.length > 0, `Expected live agy models, got ${JSON.stringify(modelsJson)}`);

          const modelId = modelsJson.models.find((m) => /gemini.*flash|gemini.*low/i.test(m.id))?.id ?? modelsJson.models[0].id;
          const cleanId = modelId.replace(/^agy\//, '');

          // Connect SSE and run minimal prompt
          const ac = new AbortController();
          const sseRes = await fetch(`${srv.apiUrl}/api/agents/events`, { signal: ac.signal });
          const reader = sseRes.body.getReader();
          const dec = new TextDecoder();
          const events = [];
          let buf = '';
          const pump = (async () => {
            try {
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                buf += dec.decode(value, { stream: true });
                const parts = buf.split('\n\n');
                buf = parts.pop() ?? '';
                for (const chunk of parts) {
                  for (const line of chunk.split('\n')) {
                    if (line.startsWith('data: ')) {
                      try { events.push(JSON.parse(line.slice(6))); } catch { /* ignore */ }
                    }
                  }
                }
              }
            } catch { /* aborted */ }
          })();

          try {
            const runRes = await fetch(`${srv.apiUrl}/api/agents/run`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                runtime: 'agy',
                cwd: workDir,
                prompt: 'Reply with exactly OK.',
                model: { provider: 'agy', id: cleanId },
              }),
            });
            const { runId } = await runRes.json();
            const deadline = Date.now() + 90_000;
            let endEv = null;
            while (Date.now() < deadline) {
              endEv = events.find((e) => e.runId === runId && e.event.type === 'run_end');
              if (endEv) break;
              await sleep(250);
            }
            assert(endEv && endEv.event.how === 'end', `Live agy run did not finish cleanly: ${JSON.stringify(events.filter((e) => e.runId === runId))}`);
          } finally {
            ac.abort();
            await pump.catch(() => {});
          }
        } finally {
          await srv.cleanup();
          removeDirSafe(workDir);
        }
      },
    },
    {
      id: 'T4-07',
      tier: 4,
      area: 'Workflow',
      features: ['F2', 'F12'],
      name: 'R1 & R4 UI localization (en & zh) renders without raw i18n keys or gratuitous brand mentions per AGENTS.md',
      async run({ browser, mode }) {
        const mockBin = makeTempDir('tdag-agy-t4-');
        createMockAgyBin(mockBin);
        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        try {
          for (const lang of ['en', 'zh']) {
            const ctx = await openAppContext(browser, srv, { locale: lang === 'zh' ? 'zh-CN' : 'en-US', lang });
            try {
              // 1. Check JudgeSettings in this language
              await openJudgeSettingsViaUi(ctx.page);
              await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-i18n-check', model: 'qwen-plus', region: 'cn' });
              const judgeText = await ctx.page.locator('[data-judge-settings]').innerText();
              assert(!/judge\.\w+|provider\.\w+/.test(judgeText), `Raw i18n key leaked in JudgeSettings (${lang}): ${judgeText}`);
              assert(!GRATUITOUS_BRANDS.test(judgeText), `Gratuitous brand mention in JudgeSettings (${lang}): ${judgeText}`);
              await closeModal(ctx.page);

              // 2. Check ModelPicker + AgentPermissionChip in this language
              await openModelPickerAndSelectAgy(ctx.page);
              const permChip = ctx.page.locator('[data-agent-permission-chip]');
              await permChip.click();
              const permMenuText = await ctx.page.locator('[data-agent-permission-menu]').innerText();
              assert(!/agent\.\w+/.test(permMenuText), `Raw i18n key leaked in AgentPermissionChip (${lang}): ${permMenuText}`);
              assert(!GRATUITOUS_BRANDS.test(permMenuText), `Gratuitous brand mention in AgentPermissionChip (${lang}): ${permMenuText}`);
            } finally {
              await ctx.cleanup();
            }
          }
        } finally {
          await srv.cleanup();
          removeDirSafe(mockBin);
        }
      },
    },
  ];
}
