import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  ROOT,
  assert,
  assertNoOverlaps,
  assertVerticalChain,
  collectNodeBoxesAcrossViewport,
  getNodeBoxes,
  getZoomInfo,
  openAppContext,
  panNodeIntoView,
  sleep,
  startAppServer,
  zoomToTier,
} from '../lib/harness.mjs';
import {
  buildAwaitingAskFixture,
  buildChainFixture,
  buildMultiBranchDagFixture,
  buildThoughtNode,
  buildEdge,
  importFixtureViaUi,
  longMarkdown,
} from '../lib/fixtures.mjs';
import { createMockChatLlmServer } from '../lib/mocks.mjs';
import { addCustomChatProviderViaUi } from '../lib/fixtures.mjs';

const execFileAsync = promisify(execFile);

async function triggerAutoLayoutViaToolbar(page) {
  const moreBtn = page.locator('[data-toolbar-more]').first();
  await moreBtn.waitFor({ state: 'visible', timeout: 5000 });
  await moreBtn.click();

  const relayoutBtn = page
    .locator('button:has(svg.lucide-layout-grid)')
    .filter({ hasText: /Tidy layout|一键排版/i })
    .first();
  await relayoutBtn.waitFor({ state: 'visible', timeout: 3000 });
  await relayoutBtn.click();

  const confirmDlg = page
    .locator('div.fixed.inset-0')
    .filter({ has: page.locator('h3:has-text("Tidy layout"), h3:has-text("一键排版")') })
    .first();
  await confirmDlg.waitFor({ state: 'visible', timeout: 3000 });
  const confirmBtn = confirmDlg
    .locator('button:has-text("Tidy layout"), button:has-text("一键排版")')
    .first();
  await confirmBtn.click();
  await confirmDlg.waitFor({ state: 'detached', timeout: 3000 });

  const undoBtn = page.locator('button[title*="Undo"], button[title*="撤销"]').first();
  assert(!(await undoBtn.isDisabled()), 'Expected relayout() to push history and enable Undo');
  // Wait for App.tsx setTimeout(50ms) + fitView({ duration: 400 })
  await sleep(550);
  return true;
}

async function measureVisibleGaps(page, orderedIds) {
  const boxes = await collectNodeBoxesAcrossViewport(page, orderedIds);
  const map = new Map();
  for (const b of boxes) {
    if (!orderedIds.includes(b.id)) continue;
    const vw = b.visualWorld || b.world;
    map.set(b.id, {
      wrapperTop: b.world.top,
      wrapperBottom: b.world.bottom,
      wrapperHeight: b.world.height,
      visualTop: vw.top,
      visualBottom: vw.bottom,
      visualHeight: vw.height,
    });
  }
  const gaps = [];
  for (let i = 0; i < orderedIds.length - 1; i++) {
    const a = map.get(orderedIds[i]);
    const b = map.get(orderedIds[i + 1]);
    if (!a || !b) continue;
    gaps.push({
      from: orderedIds[i],
      to: orderedIds[i + 1],
      wrapperGap: b.wrapperTop - a.wrapperBottom,
      visualGap: b.visualTop - a.visualBottom,
      parentVisualHeight: a.visualHeight,
      parentWrapperHeight: a.wrapperHeight,
    });
  }
  return { nodes: Object.fromEntries(map), gaps };
}

export function getR2Tests() {
  return [
    // ── Tier 1 ──
    {
      id: 'T1-R2-01',
      tier: 1,
      area: 'R2',
      features: ['F5'],
      name: '3-node vertical chain aligns vertically without overlap at work zoom (1.0)',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const fixture = buildChainFixture({ name: 'R2-Work-Chain', count: 3, longContent: true, longQuestions: false });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await triggerAutoLayoutViaToolbar(ctx.page);
          await zoomToTier(ctx.page, 'work');

          const boxes = await collectNodeBoxesAcrossViewport(ctx.page, ['n1', 'n2', 'n3']);
          assert(boxes.length === 3, `Expected 3 nodes, got ${boxes.length}`);
          assertNoOverlaps(boxes, 'T1-R2-01 work');
          assertVerticalChain(boxes, ['n1', 'n2', 'n3'], { minGap: 12, maxGap: 220, label: 'T1-R2-01 work' });
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T1-R2-02',
      tier: 1,
      area: 'R2',
      features: ['F5', 'F6'],
      name: 'Zooming out to map tier preserves bounded vertical gaps and handle anchors',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const fixture = buildChainFixture({ name: 'R2-Map-Chain', count: 3, longContent: true, longQuestions: false });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await triggerAutoLayoutViaToolbar(ctx.page);
          await zoomToTier(ctx.page, 'work');
          const workStats = await measureVisibleGaps(ctx.page, ['n1', 'n2', 'n3']);
          const workBoxes = await collectNodeBoxesAcrossViewport(ctx.page, ['n1', 'n2', 'n3']);
          assertNoOverlaps(workBoxes, 'work');

          await zoomToTier(ctx.page, 'map');
          const mapBoxes = await collectNodeBoxesAcrossViewport(ctx.page, ['n1', 'n2', 'n3']);
          assertNoOverlaps(mapBoxes, 'T1-R2-02 map');
          const mapStats = await measureVisibleGaps(ctx.page, ['n1', 'n2', 'n3']);

          for (let i = 0; i < mapStats.gaps.length; i++) {
            const g = mapStats.gaps[i];
            const wg = workStats.gaps[i];
            assert(g.wrapperGap >= 10, `Map wrapper overlap ${g.from}->${g.to}: gap=${g.wrapperGap}`);
            assert(g.visualGap >= 10, `Map visual overlap ${g.from}->${g.to}: gap=${g.visualGap}`);
            // Defect check (screenshot cdf8e591.png): gap must NOT inflate abnormally on zoom out
            const inflation = g.visualGap - wg.visualGap;
            assert(
              inflation <= 80 && g.visualGap <= Math.max(180, wg.visualGap + 80),
              `Map zoom caused abnormal vertical void ${g.from}->${g.to}: workGap=${wg.visualGap.toFixed(1)}, mapGap=${g.visualGap.toFixed(1)} (inflation=${inflation.toFixed(1)})`,
            );
          }
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T1-R2-03',
      tier: 1,
      area: 'R2',
      features: ['F5', 'F6'],
      name: 'Zooming out to glyph tier avoids 300px stretched voids and keeps handles attached',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const fixture = buildChainFixture({ name: 'R2-Glyph-Chain', count: 3, longContent: true, longQuestions: false });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await triggerAutoLayoutViaToolbar(ctx.page);
          await zoomToTier(ctx.page, 'work');
          const workStats = await measureVisibleGaps(ctx.page, ['n1', 'n2', 'n3']);

          await zoomToTier(ctx.page, 'glyph');
          const glyphBoxes = await collectNodeBoxesAcrossViewport(ctx.page, ['n1', 'n2', 'n3']);
          assertNoOverlaps(glyphBoxes, 'T1-R2-03 glyph');
          const glyphStats = await measureVisibleGaps(ctx.page, ['n1', 'n2', 'n3']);

          for (let i = 0; i < glyphStats.gaps.length; i++) {
            const g = glyphStats.gaps[i];
            const wg = workStats.gaps[i];
            assert(g.wrapperGap >= 10, `Glyph wrapper overlap ${g.from}->${g.to}: gap=${g.wrapperGap}`);
            assert(
              g.visualGap <= Math.max(200, wg.visualGap + 90),
              `Glyph zoom produced screenshot-like void ${g.from}->${g.to}: workGap=${wg.visualGap.toFixed(1)}, glyphGap=${g.visualGap.toFixed(1)}`,
            );
          }

          // Verify handles stay inside/on their node boxes unconditionally
          for (const b of glyphBoxes) {
            assert(b.topHandleWorld && b.bottomHandleWorld, `Missing top/bottom handle on ${b.id} in glyph tier`);
            assert(
              b.topHandleWorld.width > 0 && b.bottomHandleWorld.width > 0,
              `Zero-size handle on ${b.id} in glyph tier`,
            );
            assert(
              b.topHandleWorld.top >= b.world.top - 25 && b.bottomHandleWorld.bottom <= b.world.bottom + 25,
              `Handle detached on ${b.id} in glyph tier`,
            );
          }
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T1-R2-04',
      tier: 1,
      area: 'R2',
      features: ['F5', 'F6'],
      name: 'Relayout/pan at glyph tier then zooming back to work produces zero node overlap',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const fixture = buildChainFixture({ name: 'R2-Glyph-Roundtrip', count: 3, longContent: true, longQuestions: true });
          fixture.nodes[1].position = { x: 280, y: 120 };
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await zoomToTier(ctx.page, 'glyph');
          const beforeBoxes = await collectNodeBoxesAcrossViewport(ctx.page, ['n1', 'n2', 'n3']);
          const n1Before = beforeBoxes.find((b) => b.id === 'n1');
          const n2Before = beforeBoxes.find((b) => b.id === 'n2');
          assert(
            n1Before && n2Before && Math.abs(n2Before.world.left - n1Before.world.left) > 50,
            'Expected n2 to start misaligned at glyph tier before relayout',
          );
          await triggerAutoLayoutViaToolbar(ctx.page);
          await sleep(300);

          await zoomToTier(ctx.page, 'work');
          await sleep(400);
          const boxes = await collectNodeBoxesAcrossViewport(ctx.page, ['n1', 'n2', 'n3']);
          assertNoOverlaps(boxes, 'T1-R2-04 return to work');
          assertVerticalChain(boxes, ['n1', 'n2', 'n3'], { minGap: 12, maxGap: 240, label: 'T1-R2-04 return to work' });
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T1-R2-05',
      tier: 1,
      area: 'R2',
      features: ['F5'],
      name: 'Awaiting ask & human input blocks stay gap-free and non-overlapping across work <-> map <-> glyph',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const fixture = buildAwaitingAskFixture({ name: 'R2-Awaiting' });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await triggerAutoLayoutViaToolbar(ctx.page);
          await zoomToTier(ctx.page, 'work');
          const workBoxes = await collectNodeBoxesAcrossViewport(ctx.page, ['n1', 'n2', 'n3', 'n4']);
          assertNoOverlaps(workBoxes, 'work awaiting');
          const workStats = await measureVisibleGaps(ctx.page, ['n1', 'n2']);
          const workHumanStats = await measureVisibleGaps(ctx.page, ['n3', 'n4']);
          assert(workHumanStats.nodes.n3 && workHumanStats.gaps.length === 1, 'Expected n3 -> n4 human block pair in work tier');

          for (const tier of ['map', 'glyph', 'work']) {
            await zoomToTier(ctx.page, tier);
            const boxes = await collectNodeBoxesAcrossViewport(ctx.page, ['n1', 'n2', 'n3', 'n4']);
            assertNoOverlaps(boxes, `T1-R2-05 ${tier}`);
            const stats = await measureVisibleGaps(ctx.page, ['n1', 'n2']);
            assert(stats.gaps[0].wrapperGap >= 10, `Awaiting node overlap at ${tier}: ${stats.gaps[0].wrapperGap}`);
            const humanStats = await measureVisibleGaps(ctx.page, ['n3', 'n4']);
            assert(humanStats.gaps.length === 1 && humanStats.gaps[0].wrapperGap >= 10, `Human node overlap at ${tier}: ${humanStats.gaps[0]?.wrapperGap}`);
            assert(
              Math.abs(humanStats.nodes.n3.visualHeight - workHumanStats.nodes.n3.visualHeight) <= 15,
              `Human block n3 height shifted at ${tier}: work=${workHumanStats.nodes.n3.visualHeight.toFixed(1)}, ${tier}=${humanStats.nodes.n3.visualHeight.toFixed(1)}`,
            );
            if (tier !== 'work') {
              assert(
                stats.gaps[0].visualGap <= Math.max(200, workStats.gaps[0].visualGap + 90),
                `Abnormal gap above awaiting node at ${tier}: work=${workStats.gaps[0].visualGap.toFixed(1)}, ${tier}=${stats.gaps[0].visualGap.toFixed(1)}`,
              );
              assert(
                humanStats.gaps[0].visualGap <= Math.max(200, workHumanStats.gaps[0].visualGap + 90),
                `Abnormal gap below human node at ${tier}: work=${workHumanStats.gaps[0].visualGap.toFixed(1)}, ${tier}=${humanStats.gaps[0].visualGap.toFixed(1)}`,
              );
            }
          }

          // Verify awaiting ask & human composer textareas are still usable at work tier
          await panNodeIntoView(ctx.page, 'n2');
          const askTa = ctx.page.locator('.react-flow__node[data-id="n2"] textarea').first();
          await askTa.waitFor({ state: 'visible', timeout: 5000 });
          await askTa.fill('Still editable after zoom roundtrip');
          assert((await askTa.inputValue()).includes('Still editable'), 'Awaiting composer unusable after zoom cycle');

          await panNodeIntoView(ctx.page, 'n3');
          const humanTa = ctx.page.locator('.react-flow__node[data-id="n3"] .human-node textarea').first();
          await humanTa.waitFor({ state: 'visible', timeout: 5000 });
          await humanTa.fill('Human turn still editable after zoom');
          assert((await humanTa.inputValue()).includes('Human turn still editable'), 'Human block textarea unusable after zoom cycle');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T1-R2-06',
      tier: 1,
      area: 'R2',
      features: ['F6'],
      name: 'Collapse/expand shifts downstream nodes cleanly and npm run test:layout passes 100%',
      async run({ browser, mode }) {
        // 1. Run repo layout invariant suite
        const { stdout } = await execFileAsync(process.execPath, [path.join(ROOT, 'scripts/test-layout.mjs')], {
          cwd: ROOT,
          timeout: 30000,
        });
        assert(!/FAIL/.test(stdout), `scripts/test-layout.mjs failed:\n${stdout}`);

        // 2. Test collapse/expand on multi-branch DAG in real browser
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const fixture = buildMultiBranchDagFixture({ name: 'R2-Collapse-DAG', count: 8 });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          const dagIds = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8'];
          const beforeBoxes = await collectNodeBoxesAcrossViewport(ctx.page, dagIds);
          assertNoOverlaps(beforeBoxes, 'before collapse');
          const n3Before = beforeBoxes.find((b) => b.id === 'n3');
          assert(n3Before, 'Expected n3 in beforeBoxes');

          // Expand collapsed n2 then collapse it again
          await panNodeIntoView(ctx.page, 'n2');
          const n2CollapseBtn = ctx.page.locator('.react-flow__node[data-id="n2"] .thought-node > div.drag-handle button').first();
          await n2CollapseBtn.click();
          await sleep(400);
          const expandedBoxes = await collectNodeBoxesAcrossViewport(ctx.page, dagIds);
          assertNoOverlaps(expandedBoxes, 'after expand n2');
          const n3Expanded = expandedBoxes.find((b) => b.id === 'n3');
          assert(n3Expanded && n3Expanded.world.top > n3Before.world.top, 'Expected downstream n3 to shift down after expanding n2');

          await panNodeIntoView(ctx.page, 'n2');
          await n2CollapseBtn.click();
          await sleep(400);
          const recollapsedBoxes = await collectNodeBoxesAcrossViewport(ctx.page, dagIds);
          assertNoOverlaps(recollapsedBoxes, 'after re-collapse n2');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },

    // ── Tier 2 ──
    {
      id: 'T2-R2-01',
      tier: 2,
      area: 'R2',
      features: ['F5'],
      name: 'Rapid wheel oscillation across hysteresis thresholds (0.92 <-> 0.78 <-> 0.30 <-> 0.92) causes zero overlap or thrashing',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const fixture = buildChainFixture({ name: 'R2-Oscillation', count: 4, longContent: true, longQuestions: false });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          for (let round = 0; round < 3; round++) {
            await zoomToTier(ctx.page, 'map', { settleMs: 120 });
            await zoomToTier(ctx.page, 'glyph', { settleMs: 120 });
            await zoomToTier(ctx.page, 'work', { settleMs: 180 });
          }

          const boxes = await collectNodeBoxesAcrossViewport(ctx.page, ['n1', 'n2', 'n3', 'n4']);
          assertNoOverlaps(boxes, 'T2-R2-01 post-oscillation');
          assertVerticalChain(boxes, ['n1', 'n2', 'n3', 'n4'], { minGap: 12, maxGap: 250, label: 'T2-R2-01' });
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T2-R2-02',
      tier: 2,
      area: 'R2',
      features: ['F5', 'F6'],
      name: 'Mixed short card (1-line) and tall KaTeX/code card in same vertical chain obey bounding-box invariants',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const nodes = [
            buildThoughtNode('short1', {
              position: { x: 100, y: 0 },
              data: { question: 'Tiny question?', response: 'Tiny answer.', responses: ['Tiny answer.'], responseIndex: 0, isRoot: true },
            }),
            buildThoughtNode('tall2', {
              position: { x: 100, y: 360 },
              data: { question: 'Tall analytical question?', response: longMarkdown('TallCard', 24), responses: [longMarkdown('TallCard', 24)], responseIndex: 0 },
            }),
            buildThoughtNode('short3', {
              position: { x: 100, y: 1200 },
              data: { question: 'Final short?', response: 'Done.', responses: ['Done.'], responseIndex: 0 },
            }),
          ];
          const edges = [buildEdge('short1', 'tall2'), buildEdge('tall2', 'short3')];
          await importFixtureViaUi(ctx.page, { version: 1, name: 'ShortAndTall', nodes, edges }, srv.tmpRoot);

          await triggerAutoLayoutViaToolbar(ctx.page);
          await zoomToTier(ctx.page, 'work');
          assertNoOverlaps(await collectNodeBoxesAcrossViewport(ctx.page, ['short1', 'tall2', 'short3']), 'T2-R2-02 work');

          for (const tier of ['map', 'glyph', 'work']) {
            await zoomToTier(ctx.page, tier);
            const boxes = await collectNodeBoxesAcrossViewport(ctx.page, ['short1', 'tall2', 'short3']);
            assertNoOverlaps(boxes, `T2-R2-02 ${tier}`);
            assertVerticalChain(boxes, ['short1', 'tall2', 'short3'], { minGap: 10, maxGap: 260, label: `T2-R2-02 ${tier}` });
          }
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T2-R2-03',
      tier: 2,
      area: 'R2',
      features: ['F6'],
      name: 'Active question editor / inline composer during zoom cycle preserves layout stability',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const fixture = buildChainFixture({ name: 'R2-Edit-Zoom', count: 3, longContent: true, longQuestions: false });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          // Enter inline question edit on n1 by double-clicking .question-md
          await panNodeIntoView(ctx.page, 'n1');
          const qMd = ctx.page.locator('.react-flow__node[data-id="n1"] .question-md').first();
          await qMd.dblclick();
          await ctx.page.locator('.react-flow__node[data-id="n1"] textarea').first().waitFor({ state: 'visible', timeout: 5000 });

          await zoomToTier(ctx.page, 'map');
          assertNoOverlaps(await collectNodeBoxesAcrossViewport(ctx.page, ['n1', 'n2', 'n3']), 'T2-R2-03 map while editing');

          await zoomToTier(ctx.page, 'work');
          const workBoxes = await collectNodeBoxesAcrossViewport(ctx.page, ['n1', 'n2', 'n3']);
          assertNoOverlaps(workBoxes, 'T2-R2-03 back to work');
          assertVerticalChain(workBoxes, ['n1', 'n2', 'n3'], { minGap: 10, maxGap: 260, label: 'T2-R2-03' });
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T2-R2-04',
      tier: 2,
      area: 'R2',
      features: ['F5', 'F6'],
      name: 'Streaming node growth across zoom transitions maintains zero overlap with child node',
      async run({ browser, mode }) {
        const mockChat = await createMockChatLlmServer();
        mockChat.setNextResponse(longMarkdown('StreamedGrowth', 16));
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          await addCustomChatProviderViaUi(ctx.page, { name: 'MockChat', baseURL: mockChat.baseUrl });
          const fixture = buildChainFixture({ name: 'R2-Stream-Zoom', count: 2, longContent: false, longQuestions: false });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          // Trigger regenerate on n1 while n2 is directly below
          const regenBtn = ctx.page.locator('.react-flow__node[data-id="n1"] button[title*="Regenerate"], .react-flow__node[data-id="n1"] button[title*="重新生成"]').first();
          await regenBtn.click();
          await zoomToTier(ctx.page, 'map', { settleMs: 150 });
          await zoomToTier(ctx.page, 'work', { settleMs: 300 });
          await pageWaitDone(ctx.page);

          const boxes = await collectNodeBoxesAcrossViewport(ctx.page, ['n1', 'n2']);
          assertNoOverlaps(boxes, 'T2-R2-04 post-stream');
          assertVerticalChain(boxes, ['n1', 'n2'], { minGap: 10, maxGap: 260, label: 'T2-R2-04' });
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          await mockChat.close();
        }
      },
    },
    {
      id: 'T2-R2-05',
      tier: 2,
      area: 'R2',
      features: ['F6'],
      name: '20-node mixed multi-branch DAG maintains zero overlaps & vertical alignment across work -> glyph -> work',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const allIds = Array.from({ length: 20 }, (_, i) => `n${i + 1}`);
          const fixture = buildMultiBranchDagFixture({ name: 'R2-20-Node-Stress', count: 20 });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await triggerAutoLayoutViaToolbar(ctx.page);
          await zoomToTier(ctx.page, 'work');
          const initWorkBoxes = await collectNodeBoxesAcrossViewport(ctx.page, allIds);
          assert(initWorkBoxes.length === 20, `Expected 20 rendered nodes at initial work, got ${initWorkBoxes.length}`);
          assertNoOverlaps(initWorkBoxes, 'T2-R2-05 initial work');

          await zoomToTier(ctx.page, 'glyph');
          await ctx.page.locator('.react-flow__controls-fitview').first().click();
          await sleep(300);
          assert((await getZoomInfo(ctx.page)).tier === 'glyph', 'Expected fitView on 20-node DAG to remain at glyph tier');
          const glyphBoxes = await getNodeBoxes(ctx.page);
          assert(glyphBoxes.length === 20, `Expected 20 rendered nodes at glyph fitView, got ${glyphBoxes.length}`);
          assertNoOverlaps(glyphBoxes, 'T2-R2-05 glyph');

          await zoomToTier(ctx.page, 'work');
          const boxes = await collectNodeBoxesAcrossViewport(ctx.page, allIds);
          assert(boxes.length === 20, `Expected 20 rendered nodes, got ${boxes.length}`);
          assertNoOverlaps(boxes, 'T2-R2-05 return work');
          assertVerticalChain(boxes, ['n1', 'n2', 'n3', 'n4', 'n10'], { minGap: 10, maxGap: 280, label: 'T2-R2-05 main spine' });
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
  ];
}

async function pageWaitDone(page) {
  await page.waitForFunction(
    () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
    null,
    { timeout: 15000 },
  );
  await sleep(400);
}
