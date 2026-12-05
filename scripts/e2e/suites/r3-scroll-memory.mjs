import {
  assert,
  assertClose,
  openAppContext,
  panCanvasBy,
  panNodeIntoView,
  sleep,
  startAppServer,
  zoomToTier,
} from '../lib/harness.mjs';
import {
  buildChainFixture,
  buildMultiVersionFixture,
  buildThoughtNode,
  importFixtureViaUi,
  longMarkdown,
  longQuestion,
} from '../lib/fixtures.mjs';

export async function setScrollTop(locator, target) {
  await locator.waitFor({ state: 'visible', timeout: 8000 });
  const stats = await locator.evaluate(async (el, val) => {
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = val;
    el.dispatchEvent(new Event('scroll', { bubbles: false }));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, max };
  }, target);
  await sleep(60);
  return stats;
}

export async function getScrollTop(locator) {
  await locator.waitFor({ state: 'visible', timeout: 8000 });
  return locator.evaluate((el) => ({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    max: Math.max(0, el.scrollHeight - el.clientHeight),
  }));
}

export async function openFocusPanelOnNode(page, nodeId) {
  await panNodeIntoView(page, nodeId);
  const header = page.locator(`.react-flow__node[data-id="${nodeId}"] .thought-node > div.drag-handle`).first();
  await header.waitFor({ state: 'visible', timeout: 8000 });
  await header.dblclick();
  await page.locator('[data-focus-panel]').waitFor({ state: 'visible', timeout: 8000 });
  await sleep(150);
}

export async function switchNodeByClickOrArrow(page, targetId) {
  await panNodeIntoView(page, targetId);
  const header = page.locator(`.react-flow__node[data-id="${targetId}"] .thought-node > div.drag-handle`).first();
  const panel = page.locator('[data-focus-panel]').first();
  const vp = page.viewportSize() ?? { width: 1440, height: 900 };

  const getPanelBox = async () => ((await panel.isVisible().catch(() => false))
    ? await panel.boundingBox().catch(() => null)
    : null);

  const findSafePos = async (pb) => header.evaluate((el, arg) => {
    const r = el.getBoundingClientRect();
    const cy = r.top + r.height * 0.5;
    if (r.width < 20 || r.height < 10 || cy < 56 || cy > arg.vp.height - 20) return null;
    const w = el.offsetWidth || r.width;
    const h = el.offsetHeight || r.height;
    const maxSafeX = arg.pb ? Math.min(arg.vp.width - 20, arg.pb.x - 16) : (arg.vp.width - 20);
    for (const frac of [0.75, 0.65, 0.82, 0.55, 0.5, 0.35, 0.25, 0.15]) {
      const px = r.left + r.width * frac;
      if (px < 20 || px >= maxSafeX) continue;
      const hit = document.elementFromPoint(px, cy);
      if (hit && el.contains(hit) && !hit.closest('button')) {
        return { x: w * frac, y: Math.max(4, h * 0.5) };
      }
    }
    return null;
  }, { pb, vp }).catch(() => null);

  let panelBox = await getPanelBox();
  let headerBox = await header.boundingBox().catch(() => null);
  let safePos = await findSafePos(panelBox);

  const isClear = (hb, pb, pos) => {
    if (!hb || hb.width < 20 || hb.height < 10 || !pos) return false;
    const cy = hb.y + hb.height * 0.5;
    if (cy < 56 || cy > vp.height - 20) return false;
    if (pb && hb.x + hb.width * 0.5 >= pb.x - 16) return false;
    if (pb && hb.x + hb.width >= pb.x - 16 && hb.x + hb.width * 0.75 >= pb.x - 16) {
      // Ensure the resolved click coordinate itself stays strictly clear of panelBox.x - 16
      const resolvedViewportX = hb.x + (pos.x / Math.max(1, hb.width)) * hb.width;
      if (resolvedViewportX >= pb.x - 16) return false;
    }
    return true;
  };

  for (let attempt = 0; attempt < 3 && !isClear(headerBox, panelBox, safePos); attempt++) {
    if (!headerBox || headerBox.x < 20 || headerBox.y < 56 || headerBox.y + headerBox.height > vp.height - 20) {
      const fitBtn = page.locator('.react-flow__controls-fitview').first();
      if (await fitBtn.count()) {
        await fitBtn.click();
        await sleep(250);
      }
    }
    panelBox = await getPanelBox();
    headerBox = await header.boundingBox().catch(() => null);
    safePos = await findSafePos(panelBox);
    if (isClear(headerBox, panelBox, safePos)) break;

    const pBox = await page.locator('.react-flow__pane').boundingBox().catch(() => null);
    if (headerBox && panelBox && pBox) {
      const targetRight = Math.max(120, panelBox.x - 24);
      const shiftX = (headerBox.x + headerBox.width > targetRight)
        ? Math.min(-80, targetRight - (headerBox.x + headerBox.width))
        : (Math.max(120, panelBox.x * 0.45) - (headerBox.x + headerBox.width * 0.5));
      await panCanvasBy(page, shiftX, 0, { settleMs: 180 });
      panelBox = await getPanelBox();
      headerBox = await header.boundingBox().catch(() => null);
      safePos = await findSafePos(panelBox);
    }
  }

  await header.waitFor({ state: 'visible', timeout: 8000 });
  panelBox = await getPanelBox();
  safePos = safePos ?? await findSafePos(panelBox);
  assert(
    safePos,
    `switchNodeByClickOrArrow(${targetId}): no unoccluded non-button header point clear of Focus Panel (panelBox=${JSON.stringify(panelBox)}, headerBox=${JSON.stringify(headerBox)})`,
  );
  await header.click({ position: safePos });
  await sleep(180);
}

function twoIndependentLongNodesFixture(name = 'R3-Two-Nodes') {
  const mk = (id, x) => buildThoughtNode(id, {
    position: { x, y: 80 },
    data: {
      question: longQuestion(`Q-${id}`, 16),
      response: longMarkdown(`Resp-${id}`, 22),
      responses: [longMarkdown(`Resp-${id}`, 22)],
      responseIndex: 0,
      isRoot: true,
    },
  });
  return { version: 1, name, nodes: [mk('n1', 40), mk('n2', 620)], edges: [] };
}

export function getR3Tests() {
  return [
    // ── Tier 1 ──
    {
      id: 'T1-R3-01',
      tier: 1,
      area: 'R3',
      features: ['F7', 'F9'],
      name: 'Focus Panel main container restores per-node scrollTop across A -> B -> A switches',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          await importFixtureViaUi(ctx.page, twoIndependentLongNodesFixture('R3-Panel-Main'), srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          await openFocusPanelOnNode(ctx.page, 'n1');
          const panelScroll = ctx.page.locator('[data-focus-panel] > div.overflow-y-auto').first();
          const s1 = await setScrollTop(panelScroll, 420);
          assert(s1.max >= 300, `Expected Focus Panel main container to overflow, got max=${s1.max}`);

          await switchNodeByClickOrArrow(ctx.page, 'n2');
          const s2 = await setScrollTop(panelScroll, 110);
          assert(s2.max >= 110, `Expected n2 panel to overflow, got max=${s2.max}`);

          await switchNodeByClickOrArrow(ctx.page, 'n1');
          const restored1 = await getScrollTop(panelScroll);
          assertClose(restored1.scrollTop, s1.scrollTop, 3, 'n1 Focus Panel main scrollTop');

          await switchNodeByClickOrArrow(ctx.page, 'n2');
          const restored2 = await getScrollTop(panelScroll);
          assertClose(restored2.scrollTop, s2.scrollTop, 3, 'n2 Focus Panel main scrollTop');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T1-R3-02',
      tier: 1,
      area: 'R3',
      features: ['F9'],
      name: 'Focus Panel QuestionSection (.question-md) restores per-node scrollTop independently',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          await importFixtureViaUi(ctx.page, twoIndependentLongNodesFixture('R3-Panel-Question'), srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          await openFocusPanelOnNode(ctx.page, 'n1');
          const panelQ = ctx.page.locator('[data-focus-panel] .question-md').first();
          const sq1 = await setScrollTop(panelQ, 95);
          assert(sq1.max >= 60, `Expected QuestionSection to overflow, got max=${sq1.max}`);

          await switchNodeByClickOrArrow(ctx.page, 'n2');
          const sq2 = await getScrollTop(panelQ);
          assertClose(sq2.scrollTop, 0, 2, 'n2 QuestionSection should start at 0');

          await switchNodeByClickOrArrow(ctx.page, 'n1');
          const restoredQ1 = await getScrollTop(panelQ);
          assertClose(restoredQ1.scrollTop, sq1.scrollTop, 3, 'n1 QuestionSection scrollTop');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T1-R3-03',
      tier: 1,
      area: 'R3',
      features: ['F8'],
      name: 'Canvas card question & response scrollTop restore after zoom work -> glyph -> work',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const fixture = buildChainFixture({ name: 'R3-Card-Zoom', count: 1, longContent: true, longQuestions: true, withSummaries: false });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          const cardQ = ctx.page.locator('.react-flow__node[data-id="n1"] .question-md').first();
          const cardR = ctx.page.locator('.react-flow__node[data-id="n1"] .markdown-body.overflow-y-auto:not(.question-md)').first();
          const sq = await setScrollTop(cardQ, 65);
          const sr = await setScrollTop(cardR, 260);
          assert(sq.max >= 40 && sr.max >= 200, `Expected card question & response to overflow (qMax=${sq.max}, rMax=${sr.max})`);

          await zoomToTier(ctx.page, 'glyph');
          await zoomToTier(ctx.page, 'work');

          const restoredQ = await getScrollTop(cardQ);
          const restoredR = await getScrollTop(cardR);
          assertClose(restoredQ.scrollTop, sq.scrollTop, 3, 'Card question scrollTop after zoom roundtrip');
          assertClose(restoredR.scrollTop, sr.scrollTop, 3, 'Card response scrollTop after zoom roundtrip');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T1-R3-04',
      tier: 1,
      area: 'R3',
      features: ['F8'],
      name: 'Canvas card response scrollTop restores after collapse and expand',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const fixture = buildChainFixture({ name: 'R3-Card-Collapse', count: 1, longContent: true, longQuestions: true, withSummaries: false });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          const cardR = ctx.page.locator('.react-flow__node[data-id="n1"] .markdown-body.overflow-y-auto:not(.question-md)').first();
          const sr = await setScrollTop(cardR, 240);
          assert(sr.max >= 200, `Expected card response to overflow, got max=${sr.max}`);

          const collapseBtn = ctx.page.locator('.react-flow__node[data-id="n1"] .thought-node > div.drag-handle button').first();
          await collapseBtn.click();
          await sleep(150);
          await collapseBtn.click();
          await sleep(150);

          const restored = await getScrollTop(cardR);
          assertClose(restored.scrollTop, sr.scrollTop, 3, 'Card response scrollTop after collapse/expand');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T1-R3-05',
      tier: 1,
      area: 'R3',
      features: ['F7', 'F8'],
      name: 'Session-only scroll memory resets to 0 on page reload and never writes to localStorage or IndexedDB',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const fixture = buildChainFixture({ name: 'R3-Session-Only', count: 1, longContent: true, longQuestions: true, withSummaries: false });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          const cardR = ctx.page.locator('.react-flow__node[data-id="n1"] .markdown-body.overflow-y-auto:not(.question-md)').first();
          await setScrollTop(cardR, 220);

          await openFocusPanelOnNode(ctx.page, 'n1');
          const panelScroll = ctx.page.locator('[data-focus-panel] > div.overflow-y-auto').first();
          await setScrollTop(panelScroll, 350);
          await sleep(1200); // Allow any persistence debounces to flush if buggy

          // Check localStorage & IndexedDB (both keys and serialized values) for zero scroll-state persistence
          const storageLeak = await ctx.page.evaluate(async () => {
            const lsKeys = Object.keys(localStorage).filter((k) => /scroll/i.test(k));
            const lsVals = Object.entries(localStorage).filter(([, v]) => /scrollTop|scrollMemory|scroll_memory|scroll-memory|"scrollOffsets"/i.test(v));
            let idbLeak = false;
            const req = indexedDB.open('keyval-store');
            const idbResult = await new Promise((resolve) => {
              req.onsuccess = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains('keyval')) return resolve({ keys: [], values: [] });
                const tx = db.transaction('keyval', 'readonly');
                const store = tx.objectStore('keyval');
                let keys = [];
                let values = [];
                const rk = store.getAllKeys();
                rk.onsuccess = () => { keys = rk.result || []; };
                const rv = store.getAll();
                rv.onsuccess = () => { values = rv.result || []; };
                tx.oncomplete = () => resolve({ keys, values });
                tx.onerror = () => resolve({ keys: [], values: [] });
              };
              req.onerror = () => resolve({ keys: [], values: [] });
            });
            if (idbResult.keys.some((k) => /scroll/i.test(String(k)))) idbLeak = true;
            if (idbResult.values.some((v) => /scrollTop|scrollMemory|scroll_memory|scroll-memory|"scrollOffsets"/i.test(JSON.stringify(v) || ''))) idbLeak = true;
            return { lsKeys, lsVals, idbLeak };
          });
          assert(storageLeak.lsKeys.length === 0 && storageLeak.lsVals.length === 0, `Scroll leaked into localStorage: ${JSON.stringify(storageLeak)}`);
          assert(!storageLeak.idbLeak, 'Scroll leaked into IndexedDB keys or values');

          await ctx.page.reload({ waitUntil: 'networkidle' });
          await ctx.page.waitForSelector('.react-flow__node[data-id="n1"]', { timeout: 10000 });
          await sleep(300);

          const cardAfterReload = await getScrollTop(cardR);
          assertClose(cardAfterReload.scrollTop, 0, 2, 'Card scrollTop must reset to 0 after reload');

          await openFocusPanelOnNode(ctx.page, 'n1');
          const panelAfterReload = await getScrollTop(panelScroll);
          assertClose(panelAfterReload.scrollTop, 0, 2, 'Focus Panel scrollTop must reset to 0 after reload');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T1-R3-06',
      tier: 1,
      area: 'R3',
      features: ['F7', 'F8', 'F9'],
      name: 'Multiple nodes retain independent scroll offsets across viewport pan/culling',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          await importFixtureViaUi(ctx.page, twoIndependentLongNodesFixture('R3-Pan-Cull'), srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          const cardR1 = ctx.page.locator('.react-flow__node[data-id="n1"] .markdown-body.overflow-y-auto:not(.question-md)').first();
          const cardR2 = ctx.page.locator('.react-flow__node[data-id="n2"] .markdown-body.overflow-y-auto:not(.question-md)').first();
          const s1 = await setScrollTop(cardR1, 300);
          const s2 = await setScrollTop(cardR2, 80);

          // Pan canvas far away and back
          await panCanvasBy(ctx.page, -2500, -1500, { settleMs: 250 });
          await ctx.page.locator('.react-flow__controls-fitview').first().click();
          await zoomToTier(ctx.page, 'work');

          const r1 = await getScrollTop(cardR1);
          const r2 = await getScrollTop(cardR2);
          assertClose(r1.scrollTop, s1.scrollTop, 3, 'n1 card scrollTop after pan');
          assertClose(r2.scrollTop, s2.scrollTop, 3, 'n2 card scrollTop after pan');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },

    // ── Tier 2 ──
    {
      id: 'T2-R3-01',
      tier: 2,
      area: 'R3',
      features: ['F8'],
      name: 'Version-scoped scroll memory preserves independent offsets across v1/2 <-> v2/2 paging',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          await importFixtureViaUi(ctx.page, buildMultiVersionFixture({ name: 'R3-Versions' }), srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          const cardR = ctx.page.locator('.react-flow__node[data-id="n1"] .markdown-body.overflow-y-auto:not(.question-md)').first();
          const sV1 = await setScrollTop(cardR, 290);

          // Click next version button (ChevronRight next to v1/2)
          const nextBtn = ctx.page.locator('.react-flow__node[data-id="n1"] button:has(svg.lucide-chevron-right)').last();
          await nextBtn.click();
          await sleep(150);

          const v2Initial = await getScrollTop(cardR);
          assertClose(v2Initial.scrollTop, 0, 2, 'v2/2 should initially be at scrollTop 0');
          const sV2 = await setScrollTop(cardR, 120);

          // Navigate back to v1/2
          const prevBtn = ctx.page.locator('.react-flow__node[data-id="n1"] button:has(svg.lucide-chevron-left)').last();
          await prevBtn.click();
          await sleep(150);
          const v1Restored = await getScrollTop(cardR);
          assertClose(v1Restored.scrollTop, sV1.scrollTop, 3, 'v1/2 scrollTop restored');

          await nextBtn.click();
          await sleep(150);
          const v2Restored = await getScrollTop(cardR);
          assertClose(v2Restored.scrollTop, sV2.scrollTop, 3, 'v2/2 scrollTop restored');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T2-R3-02',
      tier: 2,
      area: 'R3',
      features: ['F8', 'F9'],
      name: 'Non-overflowing short content (scrollHeight <= clientHeight) records and restores 0 cleanly',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const fixture = buildChainFixture({ name: 'R3-Short', count: 2, longContent: false, longQuestions: false });
          await importFixtureViaUi(ctx.page, fixture, srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          const cardR = ctx.page.locator('.react-flow__node[data-id="n1"] .markdown-body.overflow-y-auto:not(.question-md)').first();
          await setScrollTop(cardR, 0);
          await openFocusPanelOnNode(ctx.page, 'n1');
          const panelScroll = ctx.page.locator('[data-focus-panel] > div.overflow-y-auto').first();
          await switchNodeByClickOrArrow(ctx.page, 'n2');
          await switchNodeByClickOrArrow(ctx.page, 'n1');

          const pStats = await getScrollTop(panelScroll);
          assert(Number.isFinite(pStats.scrollTop) && pStats.scrollTop === 0, `Expected 0 scrollTop for short content, got ${pStats.scrollTop}`);
          assert(ctx.errors.length === 0, `Errors on short scroll: ${ctx.errors.join('; ')}`);
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T2-R3-03',
      tier: 2,
      area: 'R3',
      features: ['F8', 'F9'],
      name: 'Shrinking edited response clamps stored scroll offset safely without exception',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          await importFixtureViaUi(ctx.page, twoIndependentLongNodesFixture('R3-Clamp'), srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          const cardR = ctx.page.locator('.react-flow__node[data-id="n1"] .markdown-body.overflow-y-auto:not(.question-md)').first();
          await setScrollTop(cardR, 600);

          // Edit n1 response via UI to a single short line
          await ctx.page.locator('.react-flow__node[data-id="n1"] [data-edit-response]').click();
          const ta = ctx.page.locator('.react-flow__node[data-id="n1"] textarea').first();
          await ta.fill('Shortened response.');
          await ctx.page.locator('.react-flow__node[data-id="n1"] button:has-text("Save"), .react-flow__node[data-id="n1"] button:has-text("保存")').first().click();
          await sleep(200);

          await zoomToTier(ctx.page, 'map');
          await zoomToTier(ctx.page, 'work');
          const clamped = await getScrollTop(cardR);
          assert(Number.isFinite(clamped.scrollTop) && clamped.scrollTop <= clamped.max + 1, `Expected safe clamped scrollTop, got ${JSON.stringify(clamped)}`);
          assert(ctx.errors.length === 0, `Errors after shrink clamp: ${ctx.errors.join('; ')}`);
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T2-R3-04',
      tier: 2,
      area: 'R3',
      features: ['F7', 'F8', 'F9'],
      name: 'Deleting scrolled node cleans its scroll memory and new nodes start at scrollTop 0',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          await importFixtureViaUi(ctx.page, twoIndependentLongNodesFixture('R3-Delete-Cleanup'), srv.tmpRoot);
          await zoomToTier(ctx.page, 'work');

          const cardR1 = ctx.page.locator('.react-flow__node[data-id="n1"] .markdown-body.overflow-y-auto:not(.question-md)').first();
          await setScrollTop(cardR1, 250);
          await openFocusPanelOnNode(ctx.page, 'n1');
          const panelScroll = ctx.page.locator('[data-focus-panel] > div.overflow-y-auto').first();
          await setScrollTop(panelScroll, 300);

          // Right-click n1 header -> Delete -> Confirm
          const header1 = ctx.page.locator('.react-flow__node[data-id="n1"] .thought-node > div.drag-handle').first();
          await header1.click({ button: 'right' });
          await ctx.page.locator('button:has-text("Delete"), button:has-text("删除")').last().click();
          await sleep(100);
          // Confirm dialog
          const confirmBtn = ctx.page.locator('.fixed.inset-0 button:has-text("Delete"), .fixed.inset-0 button:has-text("删除")').last();
          if (await confirmBtn.isVisible().catch(() => false)) await confirmBtn.click();
          await sleep(250);

          assert(await ctx.page.locator('.react-flow__node[data-id="n1"]').count() === 0, 'Expected n1 to be deleted');
          const cardR2 = ctx.page.locator('.react-flow__node[data-id="n2"] .markdown-body.overflow-y-auto:not(.question-md)').first();
          const s2 = await getScrollTop(cardR2);
          assertClose(s2.scrollTop, 0, 2, 'Remaining node n2 should remain unaffected at 0');

          // Restore n1 via Undo in the same session and verify deleted scroll memory was purged
          const undoBtn = ctx.page.locator('button:has(svg.lucide-undo-2)').first();
          await undoBtn.waitFor({ state: 'visible', timeout: 5000 });
          assert(!(await undoBtn.isDisabled()), 'Expected Undo button enabled after deleting n1');
          await undoBtn.click();
          await ctx.page.locator('.react-flow__node[data-id="n1"]').waitFor({ state: 'visible', timeout: 5000 });
          await sleep(200);

          const restoredCard1 = await getScrollTop(cardR1);
          assertClose(restoredCard1.scrollTop, 0, 2, 'Deleted and restored n1 card scrollTop must be 0');
          await openFocusPanelOnNode(ctx.page, 'n1');
          const restoredPanel1 = await getScrollTop(panelScroll);
          assertClose(restoredPanel1.scrollTop, 0, 2, 'Deleted and restored n1 Focus Panel scrollTop must be 0');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
    {
      id: 'T2-R3-05',
      tier: 2,
      area: 'R3',
      features: ['F8', 'F9'],
      name: 'Rapid A -> B -> C -> A Focus Panel switches under async markdown/KaTeX settle still restore A scrollTop',
      async run({ browser, mode }) {
        const srv = await startAppServer({ mode });
        const ctx = await openAppContext(browser, srv);
        try {
          const mk = (id, x, y, isCollapsed = false) => buildThoughtNode(id, {
            position: { x, y },
            data: {
              question: `Short question for ${id}.`,
              response: longMarkdown(`Rapid-${id}`, 22),
              responses: [longMarkdown(`Rapid-${id}`, 22)],
              responseIndex: 0,
              isCollapsed,
              isRoot: true,
            },
          });
          await importFixtureViaUi(
            ctx.page,
            {
              version: 1,
              name: 'R3-Rapid',
              nodes: [mk('n1', 40, 40, true), mk('n2', 40, 300, true), mk('n3', 40, 560, true)],
              edges: [],
            },
            srv.tmpRoot,
          );
          await zoomToTier(ctx.page, 'work');

          await openFocusPanelOnNode(ctx.page, 'n1');
          const panelScroll = ctx.page.locator('[data-focus-panel] > div.overflow-y-auto').first();
          const s1 = await setScrollTop(panelScroll, 380);

          // Ensure all three node headers sit in work-tier viewport clear of [data-focus-panel] before rapid clicks
          const panelBox = await ctx.page.locator('[data-focus-panel]').first().boundingBox();
          const safeMaxX = panelBox ? panelBox.x - 24 : 900;
          const n1HeaderLoc = ctx.page.locator('.react-flow__node[data-id="n1"] .thought-node > div.drag-handle').first();
          const n2HeaderLoc = ctx.page.locator('.react-flow__node[data-id="n2"] .thought-node > div.drag-handle').first();
          const n3HeaderLoc = ctx.page.locator('.react-flow__node[data-id="n3"] .thought-node > div.drag-handle').first();
          await panNodeIntoView(ctx.page, 'n1');
          const n1Box = await n1HeaderLoc.boundingBox();
          assert(n1Box, 'Expected n1 header boundingBox before rapid switch');
          await panCanvasBy(
            ctx.page,
            Math.min(180, Math.max(40, safeMaxX - n1Box.width - 20)) - n1Box.x,
            78 - n1Box.y,
            { settleMs: 250 },
          );
          await n2HeaderLoc.waitFor({ state: 'visible', timeout: 5000 });
          await n3HeaderLoc.waitFor({ state: 'visible', timeout: 5000 });
          const b1 = await n1HeaderLoc.boundingBox();
          const b2 = await n2HeaderLoc.boundingBox();
          const b3 = await n3HeaderLoc.boundingBox();
          for (const [label, b] of [['n1', b1], ['n2', b2], ['n3', b3]]) {
            assert(b, `Missing header box for ${label}`);
            assert(b.x >= 0 && b.x + b.width <= safeMaxX + 24 && b.y >= 64 && b.y + b.height <= 880, `${label} header box (${b.x.toFixed(1)}, ${b.y.toFixed(1)}, ${b.width.toFixed(1)}) outside safe viewport`);
          }

          // Rapid clicks A -> B -> C -> A without sleeping between switches
          await n2HeaderLoc.click({ position: { x: Math.max(60, b2.width * 0.5), y: Math.max(8, b2.height * 0.5) } });
          await n3HeaderLoc.click({ position: { x: Math.max(60, b3.width * 0.5), y: Math.max(8, b3.height * 0.5) } });
          await n1HeaderLoc.click({ position: { x: Math.max(60, b1.width * 0.5), y: Math.max(8, b1.height * 0.5) } });
          await sleep(350);

          const restored = await getScrollTop(panelScroll);
          assertClose(restored.scrollTop, s1.scrollTop, 4, 'Rapid A->B->C->A Focus Panel scrollTop');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
        }
      },
    },
  ];
}
