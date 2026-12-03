import {
  assert,
  assertClose,
  assertNoOverlaps,
  assertVerticalChain,
  collectNodeBoxesAcrossViewport,
  getNodeBoxes,
  makeTempDir,
  openAppContext,
  panCanvasBy,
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
  buildChainFixture,
  importFixtureViaUi,
  longMarkdown,
  openJudgeSettingsViaUi,
  selectDashScopeInJudgeSettings,
} from '../lib/fixtures.mjs';
import { getScrollTop, openFocusPanelOnNode, setScrollTop, switchNodeByClickOrArrow } from './r3-scroll-memory.mjs';
import { openModelPickerAndSelectAgy, readRunTraces } from './r4-agy-runtime.mjs';

async function closeModal(page) {
  const closeBtn = page.locator('.fixed.inset-0 button:has(svg.lucide-x)').first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
    await sleep(150);
  }
}

export function getTier3Tests() {
  return [
    {
      id: 'T3-01',
      tier: 3,
      area: 'R1×R2',
      features: ['F3', 'F5', 'F6'],
      name: 'R1×R2: DashScope takeaway badge on map/glyph plaque preserves zoom bounding-box & chain spacing',
      async run({ browser, mode }) {
        const mockDs = await createMockDashScopeServer();
        mockDs.setOpts({ takeawayKind: 'pivot' });
        const mockChat = await createMockChatLlmServer();
        const srv = await startAppServer({ mode, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await addCustomChatProviderViaUi(ctx.page, { name: 'MockChat', baseURL: mockChat.baseUrl });
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-t3-01', model: 'qwen-plus', region: 'cn' });
          await ctx.page.locator('[data-judge-test]').click();
          await ctx.page.locator('[data-judge-test-result]').waitFor({ state: 'visible', timeout: 8000 });
          await closeModal(ctx.page);

          // Create 2-node chain via landing + follow-up
          const landingTa = ctx.page.locator('textarea').first();
          await landingTa.fill('Compare monolith vs event-driven pipeline for pivot decision.');
          await landingTa.press('Enter');
          await ctx.page.waitForSelector('.thought-node', { timeout: 10000 });
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(800);

          const followUp = ctx.page.locator('.react-flow__node textarea[placeholder*="Follow"], .react-flow__node textarea[placeholder*="追问"]').first();
          await followUp.fill('Follow-up exploring edge latency impact.');
          await followUp.press('Enter');
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.react-flow__node').length >= 2 && document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(1200);

          const ids = await ctx.page.locator('.react-flow__node').evaluateAll((els) => els.map((e) => e.getAttribute('data-id')));
          for (const tier of ['map', 'glyph', 'work']) {
            await zoomToTier(ctx.page, tier);
            if (tier === 'map') {
              assert(await ctx.page.locator('[data-map-badge]').count() >= 1, 'Expected DashScope takeaway badge in map tier');
            }
            const boxes = await getNodeBoxes(ctx.page);
            assertNoOverlaps(boxes, `T3-01 ${tier}`);
            assertVerticalChain(boxes, ids, { minGap: 10, maxGap: 260, label: `T3-01 ${tier}` });
          }
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockChat.close();
          await mockDs.close();
        }
      },
    },
    {
      id: 'T3-02',
      tier: 3,
      area: 'R1×R3',
      features: ['F3', 'F8', 'F9'],
      name: 'R1×R3: Upstream edit triggers DashScope decideStaleness & stale badge without resetting scrolled child Focus Panel',
      async run({ browser, mode }) {
        const mockDs = await createMockDashScopeServer();
        mockDs.setOpts({ staleNoul: 0.93 });
        const mockChat = await createMockChatLlmServer();
        mockChat.setSkipSummary(true);
        mockChat.setNextResponse(longMarkdown('T3-Stale', 18));
        const srv = await startAppServer({ mode, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await addCustomChatProviderViaUi(ctx.page, { name: 'MockChat', baseURL: mockChat.baseUrl });
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-t3-02', model: 'qwen-plus', region: 'cn' });
          await ctx.page.waitForFunction(
            () => {
              const btn = document.querySelector('[data-judge-test]');
              const res = document.querySelector('[data-judge-test-result]');
              return !!res || (!!btn && !btn.hasAttribute('disabled'));
            },
            null,
            { timeout: 10000 },
          );
          if (!(await ctx.page.locator('[data-judge-test-result]').isVisible().catch(() => false))) {
            await ctx.page.locator('[data-judge-test]').click();
            await ctx.page.locator('[data-judge-test-result]').waitFor({ state: 'visible', timeout: 8000 });
          }
          await closeModal(ctx.page);

          // Generate 2-node chain via MockChat so n2 records genuine lastContextHash + lastContextParts
          const landingTa = ctx.page.locator('textarea').first();
          await landingTa.fill('Initial upstream architectural premise for staleness verification.');
          await landingTa.press('Enter');
          await ctx.page.waitForSelector('.thought-node', { timeout: 10000 });
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(400);

          const n1Id = await ctx.page.locator('.react-flow__node').first().getAttribute('data-id');
          const followUp = ctx.page.locator(`.react-flow__node[data-id="${n1Id}"] textarea[placeholder*="Follow"], .react-flow__node[data-id="${n1Id}"] textarea[placeholder*="追问"]`).first();
          await followUp.fill('Child follow-up relying on upstream premise.');
          await followUp.press('Enter');
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.react-flow__node').length >= 2 && document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(500);

          const allIds = await ctx.page.locator('.react-flow__node').evaluateAll((els) => els.map((e) => e.getAttribute('data-id')));
          const n2Id = allIds.find((id) => id !== n1Id);
          assert(n1Id && n2Id && n1Id !== n2Id, `Expected 2 distinct node IDs, got ${JSON.stringify(allIds)}`);

          // Scroll n2 Focus Panel & card
          const cardR2 = ctx.page.locator(`.react-flow__node[data-id="${n2Id}"] .markdown-body.overflow-y-auto:not(.question-md)`).first();
          const sCard2 = await setScrollTop(cardR2, 220);

          await openFocusPanelOnNode(ctx.page, n2Id);
          const panelScroll = ctx.page.locator('[data-focus-panel] > div.overflow-y-auto').first();
          const sPanel2 = await setScrollTop(panelScroll, 300);

          // Switch to n1 and edit n1's response to trigger staleness evaluation on n2
          await switchNodeByClickOrArrow(ctx.page, n1Id);
          mockDs.resetRequests();
          const n1EditBtn = ctx.page.locator(`.react-flow__node[data-id="${n1Id}"] [data-edit-response]`);
          if (!(await n1EditBtn.isVisible().catch(() => false))) {
            await ctx.page.locator(`.react-flow__node[data-id="${n1Id}"] .thought-node > div.drag-handle button`).first().click();
          }
          await n1EditBtn.waitFor({ state: 'visible', timeout: 5000 });
          const editBox = await n1EditBtn.boundingBox().catch(() => null);
          if (editBox && editBox.y + editBox.height > 760) {
            await panCanvasBy(ctx.page, 0, 700 - (editBox.y + editBox.height));
          }
          await n1EditBtn.click();
          const ta = ctx.page.locator(`.react-flow__node[data-id="${n1Id}"] textarea`).first();
          await ta.fill('Updated upstream parent conclusion that invalidates assumptions.');
          const saveBtn = ctx.page.locator(`.react-flow__node[data-id="${n1Id}"] button:has-text("Save"), .react-flow__node[data-id="${n1Id}"] button:has-text("保存")`).first();
          const saveBox = await saveBtn.boundingBox().catch(() => null);
          if (saveBox && saveBox.y + saveBox.height > 840) {
            await panCanvasBy(ctx.page, 0, 760 - (saveBox.y + saveBox.height));
          }
          await saveBtn.click();

          // Wait up to 6000ms for debounced recomputeStaleness -> decideStaleness (upstream_changes)
          const staleDeadline = Date.now() + 6000;
          let staleHit = false;
          while (Date.now() < staleDeadline) {
            staleHit = mockDs.requests.some((r) => /upstream_changes/i.test(r.rawBody));
            if (staleHit) break;
            await sleep(100);
          }
          await sleep(250);

          // Switch back to n2 and verify DashScope staleness evaluated + stale badge + scroll preserved
          await switchNodeByClickOrArrow(ctx.page, n2Id);
          const restoredPanel = await getScrollTop(panelScroll);
          const restoredCard = await getScrollTop(cardR2);
          assertClose(restoredPanel.scrollTop, sPanel2.scrollTop, 4, 'n2 Focus Panel scrollTop preserved across staleness');
          assertClose(restoredCard.scrollTop, sCard2.scrollTop, 4, 'n2 Card scrollTop preserved across staleness');
          assert(staleHit === true, 'Expected DashScope decideStaleness (upstream_changes) HTTP request after editing n1');
          const staleBadgeCount = await ctx.page.locator(`.react-flow__node[data-id="${n2Id}"] [data-stale-badge]`).count();
          assert(staleBadgeCount === 1, `Expected [data-stale-badge] count === 1 on n2 (${n2Id}), got ${staleBadgeCount}`);
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockChat.close();
          await mockDs.close();
        }
      },
    },
    {
      id: 'T3-03',
      tier: 3,
      area: 'R1×R4',
      features: ['F3', 'F10'],
      name: 'R1×R4: Completed agy agent turn triggers DashScope decideTakeaway and decideMemory cleanly',
      async run({ browser, mode }) {
        const mockBin = makeTempDir('tdag-agy-t3-');
        const mockAgy = createMockAgyBin(mockBin);
        mockAgy.setConfig({ replyText: 'I always prefer strict TypeScript interfaces and deterministic benchmarks. ' + 'Technical verification details. '.repeat(22) });
        const mockDs = await createMockDashScopeServer();
        mockDs.setOpts({ takeawayKind: 'decision', durable: 0.9 });

        const srv = await startAppServer({ mode, mockBinDir: mockBin, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-t3-03', model: 'qwen-plus', region: 'cn' });
          await ctx.page.locator('[data-judge-test]').click();
          await ctx.page.locator('[data-judge-test-result]').waitFor({ state: 'visible', timeout: 8000 });
          await closeModal(ctx.page);

          await openModelPickerAndSelectAgy(ctx.page);
          mockDs.resetRequests();
          const landingTa = ctx.page.locator('textarea').first();
          await landingTa.fill('Remember my strict TypeScript benchmark preference and summarize.');
          await landingTa.press('Enter');

          await ctx.page.waitForSelector('.thought-node', { timeout: 10000 });
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(1400);

          assert(mockDs.requests.length >= 1, `Expected DashScope judge requests after agy turn, got ${mockDs.requests.length}`);
          assert(ctx.errors.length === 0, `Errors in R1×R4 integration: ${ctx.errors.join('; ')}`);
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockDs.close();
          removeDirSafe(mockBin);
        }
      },
    },
    {
      id: 'T3-04',
      tier: 3,
      area: 'R2×R3',
      features: ['F5', 'F8', 'F9'],
      name: 'R2×R3: Scroll n1 card & Focus Panel -> zoom work->glyph -> switch n1->n2->n1 -> zoom glyph->work preserves layout & scrolls',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const fixture = buildChainFixture({ name: 'T3-Zoom-Scroll', count: 3, longContent: true, longQuestions: true, withSummaries: false });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');
          await panNodeIntoView(ctx.page, 'n1');

          const cardR1 = ctx.page.locator('.react-flow__node[data-id="n1"] .markdown-body.overflow-y-auto:not(.question-md)').first();
          const sCard = await setScrollTop(cardR1, 220);

          await openFocusPanelOnNode(ctx.page, 'n1');
          const panelScroll = ctx.page.locator('[data-focus-panel] > div.overflow-y-auto').first();
          const sPanel = await setScrollTop(panelScroll, 400);

          await zoomToTier(ctx.page, 'glyph');
          assertNoOverlaps(await getNodeBoxes(ctx.page), 'T3-04 glyph');

          // Switch in Focus Panel using ArrowDown/ArrowUp while in glyph tier
          await ctx.page.keyboard.press('ArrowDown');
          await sleep(200);
          await ctx.page.keyboard.press('ArrowUp');
          await sleep(200);

          await zoomToTier(ctx.page, 'work');
          const boxes = await collectNodeBoxesAcrossViewport(ctx.page, ['n1', 'n2', 'n3']);
          assertNoOverlaps(boxes, 'T3-04 back to work');
          assertVerticalChain(boxes, ['n1', 'n2', 'n3'], { minGap: 10, maxGap: 260, label: 'T3-04' });

          await panNodeIntoView(ctx.page, 'n1');
          const restoredPanel = await getScrollTop(panelScroll);
          const restoredCard = await getScrollTop(cardR1);
          assertClose(restoredPanel.scrollTop, sPanel.scrollTop, 4, 'n1 Focus Panel scrollTop');
          assertClose(restoredCard.scrollTop, sCard.scrollTop, 4, 'n1 Card scrollTop');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T3-05',
      tier: 3,
      area: 'R2×R4',
      features: ['F5', 'F10'],
      name: 'R2×R4: Streaming agy turn below parent node across work -> map -> glyph -> work stays overlap-free',
      async run({ browser, mode }) {
        const mockBin = makeTempDir('tdag-agy-t3-');
        const mockAgy = createMockAgyBin(mockBin);
        mockAgy.setConfig({ replyText: 'Parent completed response.' });
        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const ctx = await openAppContext(browser, srv);
        try {
          await openModelPickerAndSelectAgy(ctx.page);
          const landingTa = ctx.page.locator('textarea').first();
          await landingTa.fill('Parent agy turn');
          await landingTa.press('Enter');
          await ctx.page.waitForSelector('.react-flow__node', { timeout: 10000 });
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(300);

          // Child turn: slow stream during zoom cycle
          mockAgy.setConfig({ scenario: 'slow_stream' });
          const followUp = ctx.page.locator('.react-flow__node textarea[placeholder*="Follow"], .react-flow__node textarea[placeholder*="追问"]').first();
          await followUp.fill('Child streaming agy turn');
          await followUp.press('Enter');
          await ctx.page.waitForFunction(() => document.querySelectorAll('.react-flow__node').length >= 2, null, { timeout: 10000 });

          await zoomToTier(ctx.page, 'map', { settleMs: 180 });
          await zoomToTier(ctx.page, 'glyph', { settleMs: 180 });
          await zoomToTier(ctx.page, 'work', { settleMs: 250 });

          // Abort slow stream and check layout
          const stopBtn = ctx.page.locator('.thought-node button[title="Stop"], .thought-node button[title="停止"]').first();
          if (await stopBtn.isVisible().catch(() => false)) await stopBtn.click();
          await sleep(300);

          const ids = await ctx.page.locator('.react-flow__node').evaluateAll((els) => els.map((e) => e.getAttribute('data-id')));
          const boxes = await getNodeBoxes(ctx.page);
          assertNoOverlaps(boxes, 'T3-05 post-stream zoom');
          assertVerticalChain(boxes, ids, { minGap: 10, maxGap: 260, label: 'T3-05' });
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          removeDirSafe(mockBin);
        }
      },
    },
    {
      id: 'T3-06',
      tier: 3,
      area: 'R3×R4',
      features: ['F8', 'F9', 'F11'],
      name: 'R3×R4: Multi-turn agy conversation preserves per-node & per-version scroll offsets while resuming --conversation',
      async run({ browser, mode }) {
        const mockBin = makeTempDir('tdag-agy-t3-');
        const mockAgy = createMockAgyBin(mockBin);
        mockAgy.setConfig({ conversationId: 'conv-t3-06', replyText: 'AGY_T1_' + 'Long paragraph content for scroll verification. '.repeat(80) });
        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const ctx = await openAppContext(browser, srv);
        try {
          await openModelPickerAndSelectAgy(ctx.page);
          const landingTa = ctx.page.locator('textarea').first();
          await landingTa.fill('Root question for T3-06');
          await landingTa.press('Enter');
          await ctx.page.waitForSelector('.react-flow__node', { timeout: 10000 });
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(400);

          // Scroll N1 card
          const n1Id = await ctx.page.locator('.react-flow__node').first().getAttribute('data-id');
          const n1CardR = ctx.page.locator(`.react-flow__node[data-id="${n1Id}"] .markdown-body.overflow-y-auto:not(.question-md)`).first();
          const sN1 = await setScrollTop(n1CardR, 180);

          // Turn 2 on N2
          mockAgy.setConfig({ conversationId: 'conv-t3-06', replyText: 'AGY_T2_V1_' + 'Second turn long output for Focus Panel scrolling. '.repeat(80) });
          const followUp = ctx.page.locator(`.react-flow__node[data-id="${n1Id}"] textarea[placeholder*="Follow"], .react-flow__node[data-id="${n1Id}"] textarea[placeholder*="追问"]`).first();
          await followUp.fill('Follow-up turn for N2');
          await followUp.press('Enter');
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.react-flow__node').length >= 2 && document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(400);

          const allIds = await ctx.page.locator('.react-flow__node').evaluateAll((els) => els.map((e) => e.getAttribute('data-id')));
          const n2Id = allIds.find((id) => id !== n1Id);

          // Scroll N2 Focus Panel and N2 v1/1 card
          await openFocusPanelOnNode(ctx.page, n2Id);
          const panelScroll = ctx.page.locator('[data-focus-panel] > div.overflow-y-auto').first();
          const sN2Panel = await setScrollTop(panelScroll, 260);
          const n2CardR = ctx.page.locator(`.react-flow__node[data-id="${n2Id}"] .markdown-body.overflow-y-auto:not(.question-md)`).first();
          const sN2V1 = await setScrollTop(n2CardR, 210);

          // Regenerate N2 -> v2/2
          mockAgy.setConfig({ conversationId: 'conv-t3-06', replyText: 'AGY_T2_V2_' + 'Regenerated second version output. '.repeat(80) });
          await ctx.page.locator(`.react-flow__node[data-id="${n2Id}"] button[title*="Regenerate"], .react-flow__node[data-id="${n2Id}"] button[title*="重新生成"]`).first().click();
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(400);

          const sN2V2 = await setScrollTop(n2CardR, 90);
          // Switch to v1/2 on N2 card -> check 210px restored
          await ctx.page.locator(`.react-flow__node[data-id="${n2Id}"] button:has(svg.lucide-chevron-left)`).last().click();
          await sleep(150);
          assertClose((await getScrollTop(n2CardR)).scrollTop, sN2V1.scrollTop, 4, 'N2 v1/2 scrollTop');
          await ctx.page.locator(`.react-flow__node[data-id="${n2Id}"] button:has(svg.lucide-chevron-right)`).last().click();
          await sleep(150);
          assertClose((await getScrollTop(n2CardR)).scrollTop, sN2V2.scrollTop, 4, 'N2 v2/2 scrollTop');

          // Check N1 <-> N2 Focus Panel & N1 card
          await switchNodeByClickOrArrow(ctx.page, n1Id);
          await switchNodeByClickOrArrow(ctx.page, n2Id);
          assertClose((await getScrollTop(panelScroll)).scrollTop, sN2Panel.scrollTop, 4, 'N2 Focus Panel scrollTop');
          await panNodeIntoView(ctx.page, n1Id);
          if (!(await n1CardR.isVisible().catch(() => false))) {
            await ctx.page.locator(`.react-flow__node[data-id="${n1Id}"] .thought-node > div.drag-handle button`).first().click();
            await n1CardR.waitFor({ state: 'visible', timeout: 5000 });
            await sleep(100);
          }
          assertClose((await getScrollTop(n1CardR)).scrollTop, sN1.scrollTop, 4, 'N1 card scrollTop');

          const traces = readRunTraces(mockAgy);
          assert(traces.some((t) => t.argv.includes('--conversation') && t.argv.includes('conv-t3-06')), 'Expected --conversation conv-t3-06 in trace');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          removeDirSafe(mockBin);
        }
      },
    },
    {
      id: 'T3-07',
      tier: 3,
      area: 'R1×R2×R4',
      features: ['F3', 'F5', 'F11'],
      name: 'R1×R2×R4: agy in allow mode + DashScope takeaway badge + collapse/zoom cycle without overlap',
      async run({ browser, mode }) {
        const mockBin = makeTempDir('tdag-agy-t3-');
        const mockAgy = createMockAgyBin(mockBin);
        mockAgy.setConfig({ replyText: 'Verified conclusion backed by tests. '.repeat(20) });
        const mockDs = await createMockDashScopeServer();
        mockDs.setOpts({ takeawayKind: 'decision' });

        const srv = await startAppServer({ mode, mockBinDir: mockBin, env: { DASHSCOPE_BASE_URL: mockDs.baseUrl } });
        const ctx = await openAppContext(browser, srv);
        try {
          await attachDashScopeInterceptor(ctx.page, mockDs);
          await openJudgeSettingsViaUi(ctx.page);
          await selectDashScopeInJudgeSettings(ctx.page, { key: 'sk-t3-07', model: 'qwen-plus', region: 'cn' });
          await ctx.page.locator('[data-judge-test]').click();
          await ctx.page.locator('[data-judge-test-result]').waitFor({ state: 'visible', timeout: 8000 });
          await closeModal(ctx.page);

          await openModelPickerAndSelectAgy(ctx.page);
          await ctx.page.locator('[data-agent-permission-chip]').click();
          await ctx.page.locator('[data-agent-permission="allow"]').click();

          const landingTa = ctx.page.locator('textarea').first();
          await landingTa.fill('Run in allow mode and evaluate takeaway.');
          await landingTa.press('Enter');
          await ctx.page.waitForSelector('.thought-node', { timeout: 10000 });
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(1200);

          const traces = readRunTraces(mockAgy);
          assert(traces.some((t) => t.argv.includes('--dangerously-skip-permissions')), 'Expected --dangerously-skip-permissions for allow mode');

          // Collapse node, zoom to map (check badge), zoom back to work, expand
          const collapseBtn = ctx.page.locator('.thought-node > div.drag-handle button').first();
          await collapseBtn.click();
          await zoomToTier(ctx.page, 'map');
          assert(await ctx.page.locator('[data-map-badge]').count() >= 1, 'Expected DashScope badge in map tier');
          await zoomToTier(ctx.page, 'work');
          await collapseBtn.click();
          assertNoOverlaps(await getNodeBoxes(ctx.page), 'T3-07 expand/zoom');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockDs.close();
          removeDirSafe(mockBin);
        }
      },
    },
  ];
}
