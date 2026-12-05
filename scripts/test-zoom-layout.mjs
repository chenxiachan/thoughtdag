// Zoom height & layout stability E2E test — drives local Chrome against the dev server.
// Prereq: `npm run dev` running on :5173 (or APP_URL). Usage: `node scripts/test-zoom-layout.mjs`.
import { chromium } from 'playwright-core';

const CHROME = process.env.CHROME_PATH
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const URL = process.env.APP_URL ?? 'http://localhost:5173';

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const ctx = await browser.newContext({ locale: 'en-US', viewport: { width: 1800, height: 1800 } });
const page = await ctx.newPage();
await page.route('**/api/approvals/**', async (route) => {
  await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
});
await page.addInitScript(() => {
  localStorage.setItem('thoughtdag.seeded', 'yes');
  localStorage.setItem('thoughtdag.tutorialDone', 'yes');
});

const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => {
  if (m.type() === 'error') {
    const txt = m.text();
    // Ignore expected offline resource fetches when standalone Vite runs without server.mjs/internet
    if (txt.startsWith('Failed to load resource:')) return;
    errors.push('console.error: ' + txt);
  }
});

const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

async function setZoomAndCenter(zoom, cx = 560, cy = 700) {
  await page.evaluate(async ({ zoom: z, cx: x, cy: y }) => {
    const rf = window.__rf;
    if (!rf) throw new Error('window.__rf missing');
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    await rf.setViewport({ x: vw / 2 - x * z, y: vh / 2 - y * z, zoom: z }, { duration: 0 });
  }, { zoom, cx, cy });
  // Wait for React render + ResizeObserver + useUpdateNodeInternals
  await page.waitForTimeout(350);
}

async function measureDOM(nodeIds) {
  return page.evaluate((ids) => {
    const rf = window.__rf;
    const zoom = rf.getZoom();
    const tier = document.querySelector('.react-flow')?.getAttribute('data-zoom-tier');
    const storeNodes = window.__store.getState().nodes;
    const out = { zoom, tier, nodes: {} };
    for (const id of ids) {
      const el = document.querySelector(`.react-flow__node[data-id="${id}"]`);
      const sn = storeNodes.find((n) => n.id === id);
      if (!el || !sn) {
        out.nodes[id] = { missing: true };
        continue;
      }
      const rect = el.getBoundingClientRect();
      const topH = el.querySelector('.react-flow__handle[data-handleid="top"]')?.getBoundingClientRect();
      const botH = el.querySelector('.react-flow__handle[data-handleid="continue"]')?.getBoundingClientRect();
      const rfNode = rf.getNode(id);
      out.nodes[id] = {
        x: sn.position.x,
        y: sn.position.y,
        domW: rect.width / zoom,
        domH: rect.height / zoom,
        measuredH: sn.measured?.height ?? null,
        rfMeasuredH: rfNode?.measured?.height ?? null,
        topCenterWorldY: topH ? (topH.top + topH.height / 2) : null,
        botCenterWorldY: botH ? (botH.top + botH.height / 2) : null,
        rectTop: rect.top,
        rectBottom: rect.bottom,
        rectLeft: rect.left,
        rectRight: rect.right,
        hasGlyph: !!el.querySelector('[data-glyph-node]'),
        hasMap: !!el.querySelector('.map-node'),
        hasWorkHeader: !!el.querySelector('.drag-handle button'),
      };
    }
    return out;
  }, nodeIds);
}

function assertNoOverlaps(snap, ids) {
  const zoom = snap.zoom;
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = snap.nodes[ids[i]];
      const b = snap.nodes[ids[j]];
      if (a.missing || b.missing) continue;
      // Compare in world space using store x/y and rendered domW/domH
      const overlapX = a.x < b.x + b.domW - 1 && b.x < a.x + a.domW - 1;
      const overlapY = a.y < b.y + b.domH - 1 && b.y < a.y + a.domH - 1;
      assert(!(overlapX && overlapY),
        `overlap at zoom=${zoom} (${snap.tier}) between ${ids[i]} [y=${a.y.toFixed(1)}..${(a.y + a.domH).toFixed(1)}] and ${ids[j]} [y=${b.y.toFixed(1)}..${(b.y + b.domH).toFixed(1)}]`);
    }
  }
}

function handleGapWorld(snap, parentId, childId) {
  const p = snap.nodes[parentId];
  const c = snap.nodes[childId];
  assert(!p.missing && !c.missing, `missing node for gap ${parentId}->${childId}`);
  assert(p.botCenterWorldY != null && c.topCenterWorldY != null, `missing handle for ${parentId}->${childId}`);
  return (c.topCenterWorldY - p.botCenterWorldY) / snap.zoom;
}

console.log('== zoom & layout stability E2E ==');
await page.goto(URL, { waitUntil: 'networkidle' });
await page.waitForTimeout(1000);

// Inject test graph with:
// Column 0 (x=0): qa-long -> qa-summary -> qa-child
// Column 1 (x=604): qa-collapsed -> qa-after-collapsed
// Column 2 (x=1208): ask-node -> ask-child
// Column 3 (x=1812): human-node -> prompt-child
const longQ = 'How do hydration metrics behave across different protein orientations on anti-fouling surfaces?\nLine 2 detail\nLine 3 detail\nLine 4 detail';
const longR = Array.from({ length: 24 }, (_, i) => `Paragraph ${i + 1}: Detailed experimental analysis comparing hydration thickness, residence time, hydrogen-bond lifetimes, and adsorption free energy across multiple protein orientations and salt conditions.`).join('\n\n');
const summaryText = 'Hydration metrics alone cannot predict orientation-independent ranking across proteins.';
const ladder = {
  tokens: [{ t: 'Hydration ', space: true }, { t: 'metrics ', space: true }, { t: 'cannot ', space: true }, { t: 'predict ', space: true }, { t: 'orientation ', space: true }, { t: 'ranking ', space: true }, { t: 'alone.', space: false }],
  abstract: 'Hydration metrics cannot predict orientation ranking alone. Detailed comparison across proteins shows orientation dependence.',
  sentences: [0],
  brief: [0, 1, 2, 3, 4, 5, 6],
  takeaway: [0, 1, 2, 3, 5],
  topic: [0, 1, 5],
};

await page.evaluate(({ longQ: q, longR: r, summaryText: s, ladder: lad }) => {
  const mkData = (over = {}) => ({
    question: q,
    response: r,
    responses: [r],
    responseIndex: 0,
    isCollapsed: false,
    isEditing: false,
    isEditingResponse: false,
    isLoading: false,
    tokenCount: 4591,
    highlights: [],
    highlightMode: 'tag',
    attachments: [],
    excludedAttachmentIds: [],
    includedAttachmentIds: [],
    roleMode: 'inherit',
    isRoot: false,
    isBranch: false,
    ...over,
  });

  const nodes = [
    { id: 'qa-long', type: 'thought', position: { x: 0, y: 0 }, dragHandle: '.drag-handle', data: mkData({ isRoot: true, summaryLadders: [lad] }) },
    { id: 'qa-summary', type: 'thought', position: { x: 0, y: 0 }, dragHandle: '.drag-handle', data: mkData({ summaries: [s], summaryLadders: [lad] }) },
    { id: 'qa-child', type: 'thought', position: { x: 0, y: 0 }, dragHandle: '.drag-handle', data: mkData({ question: 'Follow-up question', response: 'Concise follow-up answer.', responses: ['Concise follow-up answer.'], summaryLadders: [lad] }) },

    { id: 'qa-collapsed', type: 'thought', position: { x: 604, y: 0 }, dragHandle: '.drag-handle', data: mkData({ isRoot: true, isCollapsed: true, summaries: [s], summaryLadders: [lad] }) },
    { id: 'qa-after-collapsed', type: 'thought', position: { x: 604, y: 0 }, dragHandle: '.drag-handle', data: mkData({ question: 'Below collapsed', response: 'Child response.', responses: ['Child response.'], summaryLadders: [lad] }) },

    { id: 'ask-node', type: 'thought', position: { x: 1208, y: 0 }, dragHandle: '.drag-handle', data: mkData({ isRoot: true, question: '', response: '', responses: [], responseIndex: -1 }) },
    { id: 'ask-child', type: 'thought', position: { x: 1208, y: 0 }, dragHandle: '.drag-handle', data: mkData({ question: 'Child below awaiting ask', response: 'Waiting downstream.', responses: ['Waiting downstream.'] }) },

    { id: 'human-node', type: 'thought', position: { x: 1812, y: 0 }, dragHandle: '.drag-handle', data: mkData({ isRoot: true, stepKind: 'human', question: '', response: '', responses: [], responseIndex: -1 }) },
    { id: 'prompt-child', type: 'thought', position: { x: 1812, y: 0 }, dragHandle: '.drag-handle', data: mkData({ stepKind: 'prompt', question: 'Synthesize human input', response: '', responses: [], responseIndex: -1 }) },
  ];

  const edges = [
    { id: 'e1', source: 'qa-long', target: 'qa-summary', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
    { id: 'e2', source: 'qa-summary', target: 'qa-child', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
    { id: 'e3', source: 'qa-collapsed', target: 'qa-after-collapsed', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
    { id: 'e4', source: 'ask-node', target: 'ask-child', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
    { id: 'e5', source: 'human-node', target: 'prompt-child', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
  ];

  const st = window.__store.getState();
  st.setNodes(nodes);
  st.setEdges(edges);
  st.relayout();
}, { longQ, longR, summaryText, ladder });

await page.waitForTimeout(400);
// Re-run relayout once DOM measurements settle (typical user relayout on populated canvas)
await page.evaluate(() => window.__store.getState().relayout());
await page.waitForTimeout(400);
const allIds = ['qa-long', 'qa-summary', 'qa-child', 'qa-collapsed', 'qa-after-collapsed', 'ask-node', 'ask-child', 'human-node', 'prompt-child'];

// 1. Measure baseline work tier (1.0) across left (cols 0-1) and right (cols 2-3)
await setZoomAndCenter(1.0, 560, 820);
const workLeft = await measureDOM(['qa-long', 'qa-summary', 'qa-child', 'qa-collapsed', 'qa-after-collapsed']);
assert(workLeft.tier === 'work', `expected work tier, got ${workLeft.tier}`);
assertNoOverlaps(workLeft, ['qa-long', 'qa-summary', 'qa-child', 'qa-collapsed', 'qa-after-collapsed']);

// Check M3 scroll containers exist in work tier DOM on qa-long
const hasScrollSurfaces = await page.evaluate(() => {
  const card = document.querySelector('.react-flow__node[data-id="qa-long"]');
  return {
    questionMd: !!card?.querySelector('.question-md'),
    responseBox: !!card?.querySelector('.markdown-body.max-h-\\[400px\\]'),
  };
});
assert(hasScrollSurfaces.questionMd && hasScrollSurfaces.responseBox,
  `M3 scroll surfaces missing: ${JSON.stringify(hasScrollSurfaces)}`);

await setZoomAndCenter(1.0, 1650, 350);
const workRight = await measureDOM(['ask-node', 'ask-child', 'human-node', 'prompt-child']);
assertNoOverlaps(workRight, ['ask-node', 'ask-child', 'human-node', 'prompt-child']);

const baseHeights = {
  'qa-long': workLeft.nodes['qa-long'].domH,
  'qa-summary': workLeft.nodes['qa-summary'].domH,
  'qa-child': workLeft.nodes['qa-child'].domH,
};
const baseGaps = {
  'qa-long->qa-summary': handleGapWorld(workLeft, 'qa-long', 'qa-summary'),
  'qa-summary->qa-child': handleGapWorld(workLeft, 'qa-summary', 'qa-child'),
  'qa-collapsed->qa-after-collapsed': handleGapWorld(workLeft, 'qa-collapsed', 'qa-after-collapsed'),
  'ask->ask-child': handleGapWorld(workRight, 'ask-node', 'ask-child'),
  'human->prompt-child': handleGapWorld(workRight, 'human-node', 'prompt-child'),
};
console.log('work heights:', JSON.stringify(baseHeights));
console.log('work handle gaps:', JSON.stringify(baseGaps));

// 2. Zoom through map (0.65, 0.42) -> glyph (0.25) -> work (1.0)
for (const targetZoom of [0.65, 0.42, 0.25]) {
  await setZoomAndCenter(targetZoom, 900, 650);
  const snap = await measureDOM(allIds);
  const expectedTier = targetZoom <= 0.32 ? 'glyph' : 'map';
  assert(snap.tier === expectedTier, `expected tier ${expectedTier} at zoom=${targetZoom}, got ${snap.tier}`);
  assertNoOverlaps(snap, allIds);

  for (const id of ['qa-long', 'qa-summary', 'qa-child']) {
    const n = snap.nodes[id];
    assert(!n.missing, `${id} missing at zoom=${targetZoom}`);
    assert(Math.abs(n.domH - baseHeights[id]) <= 3,
      `${id} height drifted at zoom=${targetZoom}: work=${baseHeights[id].toFixed(1)} vs ${snap.tier}=${n.domH.toFixed(1)}`);
    assert(n.measuredH !== null && n.measuredH >= baseHeights[id] - 3,
      `${id} measured.height shrunk at zoom=${targetZoom}: ${n.measuredH} < ${baseHeights[id]}`);
  }

  // Collapsed node in map/glyph must stay at COLLAPSED_LAYOUT_HEIGHT (240), never 128
  const colN = snap.nodes['qa-collapsed'];
  assert(Math.abs(colN.domH - 240) <= 3, `qa-collapsed domH=${colN.domH.toFixed(1)} at zoom=${targetZoom}, expected 240`);
  assert(colN.measuredH === null || colN.measuredH >= 238, `qa-collapsed measuredH shrunk to ${colN.measuredH}`);

  // Check bounding-box gap (±2px) at all tiers.
  // In map tier, handles stay on the outer box edges (±6px from work).
  // In glyph tier, handles hug the centered seal/dot so edges run cleanly
  // dot-to-dot without floating above/below the seal.
  for (const [p, c, key] of [
    ['qa-long', 'qa-summary', 'qa-long->qa-summary'],
    ['qa-summary', 'qa-child', 'qa-summary->qa-child'],
  ]) {
    const gap = handleGapWorld(snap, p, c);
    const boxGap = snap.nodes[c].y - (snap.nodes[p].y + snap.nodes[p].domH);
    const baseBoxGap = workLeft.nodes[c].y - (workLeft.nodes[p].y + baseHeights[p]);
    assert(Math.abs(boxGap - baseBoxGap) <= 2,
      `bounding-box gap ${key} shifted at zoom=${targetZoom} (${snap.tier}): work=${baseBoxGap.toFixed(1)} vs ${boxGap.toFixed(1)}`);
    if (snap.tier === 'glyph') {
      assert(gap > boxGap,
        `glyph handle gap ${key} should span seal-to-seal (> boxGap ${boxGap.toFixed(1)}), got ${gap.toFixed(1)}`);
    } else {
      assert(Math.abs(gap - baseGaps[key]) <= 6,
        `handle gap ${key} shifted at zoom=${targetZoom} (${snap.tier}): work=${baseGaps[key].toFixed(1)} vs ${gap.toFixed(1)}`);
    }
  }

  // Collapsed parent -> child bounding-box gap matches COLLAPSED_LAYOUT_HEIGHT gap (96px);
  // in glyph tier, handles hug the centered seals so handleGap > boxGap.
  const colGap = handleGapWorld(snap, 'qa-collapsed', 'qa-after-collapsed');
  const colBoxGap = snap.nodes['qa-after-collapsed'].y - (snap.nodes['qa-collapsed'].y + snap.nodes['qa-collapsed'].domH);
  assert(colBoxGap >= 80 && colBoxGap <= 115, `collapsed child boxGap=${colBoxGap.toFixed(1)} unexpected at zoom=${targetZoom}`);
  if (snap.tier === 'glyph') {
    assert(colGap > colBoxGap, `glyph collapsed child handleGap=${colGap.toFixed(1)} should exceed boxGap=${colBoxGap.toFixed(1)}`);
  } else {
    assert(colGap >= 80 && colGap <= 115, `collapsed child gap=${colGap.toFixed(1)} unexpected at zoom=${targetZoom}`);
  }

  // Awaiting input blocks stay in work form (not map/glyph) and keep their child bounding-box gap
  assert(!snap.nodes['ask-node'].hasGlyph && !snap.nodes['ask-node'].hasMap, `ask-node folded at zoom=${targetZoom}`);
  assert(!snap.nodes['human-node'].hasGlyph && !snap.nodes['human-node'].hasMap, `human-node folded at zoom=${targetZoom}`);
  const askGap = handleGapWorld(snap, 'ask-node', 'ask-child');
  const askBoxGap = snap.nodes['ask-child'].y - (snap.nodes['ask-node'].y + snap.nodes['ask-node'].domH);
  const baseAskBoxGap = workRight.nodes['ask-child'].y - (workRight.nodes['ask-node'].y + workRight.nodes['ask-node'].domH);
  assert(Math.abs(askBoxGap - baseAskBoxGap) <= 3,
    `ask->ask-child boxGap drifted at zoom=${targetZoom}: ${baseAskBoxGap.toFixed(1)} vs ${askBoxGap.toFixed(1)}`);
  if (snap.tier === 'glyph') {
    assert(askGap > askBoxGap, `glyph ask->ask-child handleGap=${askGap.toFixed(1)} should exceed boxGap=${askBoxGap.toFixed(1)}`);
  } else {
    assert(Math.abs(askGap - baseGaps['ask->ask-child']) <= 3,
      `ask->ask-child gap drifted at zoom=${targetZoom}: ${baseGaps['ask->ask-child'].toFixed(1)} vs ${askGap.toFixed(1)}`);
  }
}

// Verify selecting/deselecting a node while zoomed out does NOT jump lockedHeight
await setZoomAndCenter(0.65, 900, 650);
await page.evaluate(() => window.__store.getState().setSelectedNodeId('qa-long'));
await page.waitForTimeout(200);
const selMap = await measureDOM(['qa-long']);
assert(Math.abs(selMap.nodes['qa-long'].domH - baseHeights['qa-long']) <= 3,
  `selecting qa-long in map tier changed height to ${selMap.nodes['qa-long'].domH}`);
await page.evaluate(() => window.__store.getState().setSelectedNodeId(null));

// Verify offscreen culling (onlyRenderVisibleElements) in map tier does not corrupt lockedHeight on return
await setZoomAndCenter(0.65, 9000, 9000);
const culledCount = await page.locator('.react-flow__node[data-id="qa-long"]').count();
assert(culledCount === 0, 'expected qa-long to be culled when panned far offscreen');
await setZoomAndCenter(0.65, 900, 650);
const remountedMap = await measureDOM(['qa-long']);
assert(Math.abs(remountedMap.nodes['qa-long'].domH - baseHeights['qa-long']) <= 3,
  `remounted qa-long in map tier drifted to ${remountedMap.nodes['qa-long'].domH}`);

// Return to work (1.0) and verify heights & gaps still match baseline
await setZoomAndCenter(1.0, 560, 820);
const workAfterZoom = await measureDOM(['qa-long', 'qa-summary', 'qa-child']);
for (const id of ['qa-long', 'qa-summary', 'qa-child']) {
  assert(Math.abs(workAfterZoom.nodes[id].domH - baseHeights[id]) <= 3,
    `${id} height changed after zoom roundtrip: ${baseHeights[id]} -> ${workAfterZoom.nodes[id].domH}`);
}
assert(Math.abs(handleGapWorld(workAfterZoom, 'qa-long', 'qa-summary') - baseGaps['qa-long->qa-summary']) <= 3,
  'qa-long->qa-summary gap changed after zoom roundtrip');

// 3. Test toggleCollapse expand/collapse round-trip stability on qa-summary
const beforeCollapseChildY = workAfterZoom.nodes['qa-child'].y;
await page.evaluate(() => window.__store.getState().toggleCollapse('qa-summary'));
await page.waitForTimeout(300);
const whileCollapsed = await measureDOM(['qa-long', 'qa-summary', 'qa-child']);
assert(whileCollapsed.nodes['qa-child'].y < beforeCollapseChildY, 'qa-child did not shift up on collapse');
assertNoOverlaps(whileCollapsed, ['qa-long', 'qa-summary', 'qa-child']);

await page.evaluate(() => window.__store.getState().toggleCollapse('qa-summary'));
await page.waitForTimeout(300);
const afterExpand = await measureDOM(['qa-long', 'qa-summary', 'qa-child']);
assert(Math.abs(afterExpand.nodes['qa-child'].y - beforeCollapseChildY) <= 3,
  `qa-child y did not round-trip after collapse/expand: ${beforeCollapseChildY} vs ${afterExpand.nodes['qa-child'].y}`);
assertNoOverlaps(afterExpand, ['qa-long', 'qa-summary', 'qa-child']);

// 4. Test typing multi-line text in awaiting human-node & inline question edit cap (180px)
await setZoomAndCenter(1.0, 1650, 350);
const multiLines = Array.from({ length: 15 }, (_, i) => `Line ${i + 1}: multi-line question text`).join('\n');
const humanTa = page.locator('.react-flow__node[data-id="human-node"] textarea');
await humanTa.fill(multiLines);
await page.waitForTimeout(200);
const taMetrics = await page.evaluate(() => {
  const ta = document.querySelector('.react-flow__node[data-id="human-node"] textarea');
  return { clientH: ta.clientHeight, scrollH: ta.scrollHeight, offsetH: ta.offsetHeight };
});
assert(taMetrics.offsetH <= 182, `human-node textarea exceeded 180px cap: ${taMetrics.offsetH}`);
assert(taMetrics.scrollH > taMetrics.clientH, `human-node textarea did not scroll internally: ${JSON.stringify(taMetrics)}`);
const afterTyping = await measureDOM(['human-node', 'prompt-child']);
assertNoOverlaps(afterTyping, ['human-node', 'prompt-child']);

// Also test inline question edit on qa-long stays <= 180px
await setZoomAndCenter(1.0, 350, 350);
await page.locator('.react-flow__node[data-id="qa-long"] .question-md').dblclick();
await page.waitForTimeout(200);
const editTa = page.locator('.react-flow__node[data-id="qa-long"] textarea').first();
await editTa.fill(multiLines);
await page.waitForTimeout(200);
const editTaMetrics = await page.evaluate(() => {
  const ta = document.querySelector('.react-flow__node[data-id="qa-long"] textarea');
  return { offsetH: ta.offsetHeight, scrollH: ta.scrollHeight, clientH: ta.clientHeight };
});
assert(editTaMetrics.offsetH <= 182, `qa-long edit textarea exceeded 180px cap: ${editTaMetrics.offsetH}`);
await page.locator('.react-flow__node[data-id="qa-long"] [data-edit-cancel]').click();
await page.waitForTimeout(200);

// 5. Test answering ask-node (isAwaitingAsk -> full QA) reconciles ask-child below without overlap
await setZoomAndCenter(1.0, 1500, 450);
const askBefore = await measureDOM(['ask-node', 'ask-child']);
await page.evaluate(({ q, r }) => {
  window.__store.setState((s) => ({
    nodes: s.nodes.map((n) => n.id === 'ask-node' ? {
      ...n,
      data: { ...n.data, question: q, response: r, responses: [r], responseIndex: 0, isLoading: false },
    } : n),
  }));
}, { q: longQ, r: longR });
await page.waitForTimeout(500);
const askAfter = await measureDOM(['ask-node', 'ask-child']);
assertNoOverlaps(askAfter, ['ask-node', 'ask-child']);
assert(askAfter.nodes['ask-child'].x === askBefore.nodes['ask-child'].x, 'ask-child x alignment broke after reconciliation');
assert(askAfter.nodes['ask-child'].y >= askAfter.nodes['ask-node'].y + askAfter.nodes['ask-node'].domH + 80,
  `ask-child did not reconcile clear below grown ask-node: childY=${askAfter.nodes['ask-child'].y}, parentBottom=${askAfter.nodes['ask-node'].y + askAfter.nodes['ask-node'].domH}`);

// 6. Test wheel zoom transition doesn't break height or trigger errors
await page.mouse.move(800, 600);
await page.mouse.wheel(0, 600);
await page.waitForTimeout(400);

// 7. Hysteresis culling + remount sync (z=0.85 map band and z=0.35 glyph band, expanded & collapsed)
await setZoomAndCenter(0.65, 600, 650);
await setZoomAndCenter(0.65, 9000, 9000);
assert(await page.locator('.react-flow__node[data-id="qa-long"]').count() === 0, 'qa-long not culled at 0.65');
assert(await page.locator('.react-flow__node[data-id="qa-collapsed"]').count() === 0, 'qa-collapsed not culled at 0.65');
await setZoomAndCenter(0.85, 9000, 9000);
await setZoomAndCenter(0.85, 600, 650);
const remountHystMap = await measureDOM(['qa-long', 'qa-collapsed']);
assert(remountHystMap.tier === 'map', `expected map tier at hysteresis z=0.85, got ${remountHystMap.tier}`);
assert(remountHystMap.nodes['qa-long'].hasMap && !remountHystMap.nodes['qa-long'].hasWorkHeader,
  `remounted qa-long at z=0.85 rendered wrong tier: ${JSON.stringify(remountHystMap.nodes['qa-long'])}`);
assert(Math.abs(remountHystMap.nodes['qa-long'].domH - baseHeights['qa-long']) <= 3,
  `remounted qa-long at z=0.85 drifted: ${remountHystMap.nodes['qa-long'].domH}`);
assert(remountHystMap.nodes['qa-collapsed'].hasMap && !remountHystMap.nodes['qa-collapsed'].hasWorkHeader,
  `remounted qa-collapsed at z=0.85 rendered wrong tier: ${JSON.stringify(remountHystMap.nodes['qa-collapsed'])}`);
assert(Math.abs(remountHystMap.nodes['qa-collapsed'].domH - 240) <= 3,
  `remounted qa-collapsed at z=0.85 shrank to ${remountHystMap.nodes['qa-collapsed'].domH}`);

await setZoomAndCenter(0.25, 9000, 9000);
assert(await page.locator('.react-flow__node[data-id="qa-long"]').count() === 0, 'qa-long not culled at 0.25');
assert(await page.locator('.react-flow__node[data-id="qa-collapsed"]').count() === 0, 'qa-collapsed not culled at 0.25');
await setZoomAndCenter(0.35, 9000, 9000);
await setZoomAndCenter(0.35, 600, 650);
const remountHystGlyph = await measureDOM(['qa-long', 'qa-collapsed']);
assert(remountHystGlyph.tier === 'glyph', `expected glyph tier at hysteresis z=0.35, got ${remountHystGlyph.tier}`);
assert(remountHystGlyph.nodes['qa-long'].hasGlyph && !remountHystGlyph.nodes['qa-long'].hasMap,
  `remounted qa-long at z=0.35 rendered wrong tier: ${JSON.stringify(remountHystGlyph.nodes['qa-long'])}`);
assert(Math.abs(remountHystGlyph.nodes['qa-long'].domH - baseHeights['qa-long']) <= 3,
  `remounted qa-long at z=0.35 drifted: ${remountHystGlyph.nodes['qa-long'].domH}`);
assert(remountHystGlyph.nodes['qa-collapsed'].hasGlyph && !remountHystGlyph.nodes['qa-collapsed'].hasMap,
  `remounted qa-collapsed at z=0.35 rendered wrong tier: ${JSON.stringify(remountHystGlyph.nodes['qa-collapsed'])}`);
assert(Math.abs(remountHystGlyph.nodes['qa-collapsed'].domH - 240) <= 3,
  `remounted qa-collapsed at z=0.35 shrank to ${remountHystGlyph.nodes['qa-collapsed'].domH}`);

// 8. Multi-line typing (.fill AND line-by-line Enter) in ask-node and human-node at zoom=0.65 (map tier)
await setZoomAndCenter(1.0, 1500, 350);
await page.evaluate(() => {
  window.__store.setState((s) => ({
    nodes: s.nodes.map((n) => {
      if (n.id === 'ask-node' || n.id === 'human-node') {
        const rest = { ...n };
        delete rest.measured;
        return { ...rest, data: { ...n.data, question: '', response: '', responses: [], responseIndex: -1, isLoading: false } };
      }
      return n;
    }),
  }));
  window.__store.getState().relayout();
});
await page.waitForTimeout(350);
await setZoomAndCenter(0.65, 1500, 350);
const beforeTypeMap = await measureDOM(['ask-node', 'ask-child', 'human-node', 'prompt-child']);
assert(beforeTypeMap.nodes['ask-child'].y <= 320, `expected ask-child seated near 306, got ${beforeTypeMap.nodes['ask-child'].y}`);
assert(beforeTypeMap.nodes['prompt-child'].y <= 370, `expected prompt-child seated near 356, got ${beforeTypeMap.nodes['prompt-child'].y}`);

const askTaMap = page.locator('.react-flow__node[data-id="ask-node"] textarea');
await askTaMap.click();
await askTaMap.fill('');
for (let i = 1; i <= 12; i++) {
  await page.keyboard.type(`Ask line ${i}`);
  if (i < 12) await page.keyboard.press('Shift+Enter');
}
await page.waitForTimeout(300);
assertNoOverlaps(await measureDOM(['ask-node', 'ask-child']), ['ask-node', 'ask-child']);
await askTaMap.fill(multiLines);
await page.waitForTimeout(300);
assertNoOverlaps(await measureDOM(['ask-node', 'ask-child']), ['ask-node', 'ask-child']);

const humanTaMap = page.locator('.react-flow__node[data-id="human-node"] textarea');
await humanTaMap.click();
await humanTaMap.fill('');
for (let i = 1; i <= 12; i++) {
  await page.keyboard.type(`Human line ${i}`);
  if (i < 12) await page.keyboard.press('Shift+Enter');
}
await page.waitForTimeout(300);
assertNoOverlaps(await measureDOM(['human-node', 'prompt-child']), ['human-node', 'prompt-child']);
await humanTaMap.fill(multiLines);
await page.waitForTimeout(300);
assertNoOverlaps(await measureDOM(['human-node', 'prompt-child']), ['human-node', 'prompt-child']);
// Clear drafts entered during typing test before reset tests
await askTaMap.fill('');
await humanTaMap.fill('');

// 9. Answering ask-node (simulating streaming -> writeFinal) in map (0.65) and glyph (0.25) + return to work (1.0)
for (const z of [0.65, 0.25]) {
  await setZoomAndCenter(1.0, 1208, 350);
  await page.evaluate(() => {
    window.__store.setState((s) => ({
      nodes: s.nodes.map((n) => {
        if (n.id !== 'ask-node') return n;
        const rest = { ...n };
        delete rest.measured;
        return { ...rest, data: { ...n.data, question: '', response: '', responses: [], responseIndex: -1, isLoading: false } };
      }),
    }));
    window.__store.getState().relayout();
  });
  await page.waitForTimeout(350);
  await setZoomAndCenter(z, 1208, 350);
  const askBeforeZoomAns = await measureDOM(['ask-node', 'ask-child']);
  assert(askBeforeZoomAns.nodes['ask-child'].y <= 320,
    `expected ask-child seated near 306 before zoom=${z} answer, got ${askBeforeZoomAns.nodes['ask-child'].y}`);

  await page.evaluate(({ q }) => {
    window.__store.setState((s) => ({
      nodes: s.nodes.map((n) => n.id === 'ask-node'
        ? { ...n, data: { ...n.data, question: q, response: 'Streaming chunk 1...', responses: [], responseIndex: -1, isLoading: true } }
        : n),
    }));
  }, { q: longQ });
  await page.waitForTimeout(300);
  assertNoOverlaps(await measureDOM(['ask-node', 'ask-child']), ['ask-node', 'ask-child']);

  await page.evaluate(({ q, r }) => {
    window.__store.setState((s) => ({
      nodes: s.nodes.map((n) => n.id === 'ask-node'
        ? { ...n, data: { ...n.data, question: q, response: r, responses: [r], responseIndex: 0, isLoading: false } }
        : n),
    }));
  }, { q: longQ, r: longR });
  await page.waitForTimeout(450);
  const zoomedAns = await measureDOM(['ask-node', 'ask-child']);
  assertNoOverlaps(zoomedAns, ['ask-node', 'ask-child']);
  assert(zoomedAns.nodes['ask-child'].y > askBeforeZoomAns.nodes['ask-child'].y + 200,
    `ask-child did not shift at zoom=${z}: ${askBeforeZoomAns.nodes['ask-child'].y} -> ${zoomedAns.nodes['ask-child'].y}`);

  await setZoomAndCenter(1.0, 1208, 450);
  const workAns = await measureDOM(['ask-node', 'ask-child']);
  assertNoOverlaps(workAns, ['ask-node', 'ask-child']);
}

// 10. Undo / Redo after reconcileChildCollisions + ReasoningDisclosure toggle without spurious undo entry
await setZoomAndCenter(1.0, 1208, 350);
await page.evaluate(() => {
  const st = window.__store.getState();
  st.setNodes(st.nodes.map((n) => {
    if (n.id !== 'ask-node') return n;
    const rest = { ...n };
    delete rest.measured;
    return { ...rest, data: { ...n.data, question: '', response: '', responses: [], responseIndex: -1, isLoading: false } };
  }));
  st.relayout();
});
await page.waitForTimeout(350);
const askBeforeUndo = await measureDOM(['ask-node', 'ask-child']);
assert(askBeforeUndo.nodes['ask-child'].y <= 320,
  `expected ask-child seated near 306 before undo test, got ${askBeforeUndo.nodes['ask-child'].y}`);
await page.evaluate(({ q, r }) => {
  const st = window.__store.getState();
  st.pushHistory();
  st.setNodes(st.nodes.map((n) => n.id === 'ask-node'
    ? { ...n, data: { ...n.data, question: q, response: r, responses: [r], responseIndex: 0, isLoading: false } }
    : n));
  st.pushHistory();
}, { q: longQ, r: longR });
await page.waitForTimeout(450);
const askAfterReconcile = await measureDOM(['ask-node', 'ask-child']);
assertNoOverlaps(askAfterReconcile, ['ask-node', 'ask-child']);
assert(askAfterReconcile.nodes['ask-child'].y > askBeforeUndo.nodes['ask-child'].y + 200,
  `expected ask-child to shift down after answering, got ${askBeforeUndo.nodes['ask-child'].y} -> ${askAfterReconcile.nodes['ask-child'].y}`);

await page.evaluate(() => window.__store.getState().undo());
await page.waitForTimeout(350);
const askAfterUndo = await measureDOM(['ask-node', 'ask-child']);
assertNoOverlaps(askAfterUndo, ['ask-node', 'ask-child']);
assert(Math.abs(askAfterUndo.nodes['ask-child'].y - askBeforeUndo.nodes['ask-child'].y) <= 3,
  `undo did not restore ask-child y: expected ${askBeforeUndo.nodes['ask-child'].y}, got ${askAfterUndo.nodes['ask-child'].y}`);

await page.evaluate(() => window.__store.getState().redo());
await page.waitForTimeout(350);
const askAfterRedo = await measureDOM(['ask-node', 'ask-child']);
assertNoOverlaps(askAfterRedo, ['ask-node', 'ask-child']);
assert(Math.abs(askAfterRedo.nodes['ask-child'].y - askAfterReconcile.nodes['ask-child'].y) <= 3,
  `redo did not restore ask-child y: expected ${askAfterReconcile.nodes['ask-child'].y}, got ${askAfterRedo.nodes['ask-child'].y}`);

// ReasoningDisclosure toggle must reconcile child AND not add a spurious undo entry
await page.evaluate(({ r }) => {
  const st = window.__store.getState();
  const mk = (id, q, resp, reasonings) => ({
    id, type: 'thought', position: { x: 2416, y: 0 }, dragHandle: '.drag-handle',
    data: {
      question: q, response: resp, responses: [resp], responseIndex: 0,
      ...(reasonings ? { reasonings } : {}),
      isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
      tokenCount: 100, highlights: [], highlightMode: 'tag', attachments: [],
      excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot: !reasonings ? false : true, isBranch: false,
    },
  });
  const extraNodes = [
    mk('qa-reason', 'Reasoning parent', 'Short answer.', [r]),
    mk('qa-reason-child', 'Reasoning child', 'Child answer.', undefined),
  ];
  const extraEdges = [
    { id: 'e-reason', source: 'qa-reason', target: 'qa-reason-child', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
  ];
  const nodes = [...st.nodes, ...extraNodes];
  const edges = [...st.edges, ...extraEdges];
  st.setNodes(nodes);
  st.setEdges(edges);
  st.relayout();
}, { r: longR });
await page.waitForTimeout(350);
await page.evaluate(() => {
  const st = window.__store.getState();
  window.__store.setState({ history: [{ nodes: st.nodes, edges: st.edges }], historyIndex: 0 });
});
await setZoomAndCenter(1.0, 2416, 300);
const undoDisabledBefore = await page.locator('[data-top-toolbar] button').nth(-2).isDisabled();
assert(undoDisabledBefore === true, 'expected undo button disabled on clean snapshot before ReasoningDisclosure toggle');
await page.locator('.react-flow__node[data-id="qa-reason"] [data-reasoning-toggle]').click();
await page.waitForTimeout(350);
assert(await page.locator('.react-flow__node[data-id="qa-reason"] [data-reasoning-body]').isVisible(), 'reasoning body did not open');
assertNoOverlaps(await measureDOM(['qa-reason', 'qa-reason-child']), ['qa-reason', 'qa-reason-child']);
const undoDisabledAfter = await page.locator('[data-top-toolbar] button').nth(-2).isDisabled();
const historyLenAfter = await page.evaluate(() => window.__store.getState().history.length);
assert(undoDisabledAfter === true && historyLenAfter === 1,
  `ReasoningDisclosure toggle created spurious undo entry: disabled=${undoDisabledAfter}, historyLen=${historyLenAfter}`);

// 11. Paradigm human -> prompt-1 -> prompt-2 progression while zoomed out at 0.65
await page.evaluate(() => {
  const st = window.__store.getState();
  const mkP = (id, stepKind, isRoot = false) => ({
    id, type: 'thought', position: { x: 3020, y: 0 }, dragHandle: '.drag-handle',
    data: {
      question: stepKind === 'human' ? '' : `Prompt ${id}`, stepKind,
      response: '', responses: [], responseIndex: -1,
      isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
      tokenCount: 0, highlights: [], highlightMode: 'tag', attachments: [],
      excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot, isBranch: false,
    },
  });
  const completedPrior = st.nodes.map((n) => {
    if (n.id === 'human-node') return { ...n, data: { ...n.data, question: 'Prior human input' } };
    if (n.id === 'prompt-child') return { ...n, data: { ...n.data, response: 'Prior prompt output', responses: ['Prior prompt output'], responseIndex: 0 } };
    return n;
  });
  st.setNodes([
    ...completedPrior,
    mkP('p-human', 'human', true),
    mkP('p-prompt1', 'prompt'),
    mkP('p-prompt2', 'prompt'),
  ]);
  st.setEdges([
    ...st.edges,
    { id: 'ep1', source: 'p-human', target: 'p-prompt1', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
    { id: 'ep2', source: 'p-prompt1', target: 'p-prompt2', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
  ]);
  st.relayout();
});
await page.waitForTimeout(400);
await setZoomAndCenter(0.65, 3020, 500);

await page.evaluate(({ q }) => {
  window.__store.setState((s) => ({
    nodes: s.nodes.map((n) => {
      if (n.id === 'p-human') return { ...n, data: { ...n.data, question: q } };
      if (n.id === 'p-prompt1') return { ...n, data: { ...n.data, isLoading: true } };
      return n;
    }),
  }));
}, { q: longQ });
await page.waitForTimeout(350);
assertNoOverlaps(await measureDOM(['p-human', 'p-prompt1', 'p-prompt2']), ['p-human', 'p-prompt1', 'p-prompt2']);

// prompt-1 completes while prompt-2 is running (runLocked stays true)
await page.evaluate(({ r }) => {
  window.__store.setState((s) => ({
    nodes: s.nodes.map((n) => {
      if (n.id === 'p-prompt1') return { ...n, data: { ...n.data, response: r, responses: [r], responseIndex: 0, isLoading: false } };
      if (n.id === 'p-prompt2') return { ...n, data: { ...n.data, isLoading: true } };
      return n;
    }),
  }));
}, { r: longR });
await page.waitForTimeout(450);
const paraMidRun = await measureDOM(['p-human', 'p-prompt1', 'p-prompt2']);
assertNoOverlaps(paraMidRun, ['p-human', 'p-prompt1', 'p-prompt2']);
assert(!paraMidRun.nodes['p-prompt1'].hasMap, 'expected p-prompt1 to stay unfolded while runLocked is true');

// prompt-2 completes, flipping runLocked true -> false while still at zoom=0.65
await page.evaluate(({ r }) => {
  window.__store.setState((s) => ({
    nodes: s.nodes.map((n) => (n.id === 'p-prompt2'
      ? { ...n, data: { ...n.data, response: r, responses: [r], responseIndex: 0, isLoading: false } }
      : n)),
  }));
}, { r: longR });
await page.waitForTimeout(450);
const paraUnlocked = await measureDOM(['p-human', 'p-prompt1', 'p-prompt2']);
assertNoOverlaps(paraUnlocked, ['p-human', 'p-prompt1', 'p-prompt2']);
assert(paraUnlocked.nodes['p-prompt1'].hasMap && paraUnlocked.nodes['p-prompt2'].hasMap,
  `expected paradigm nodes to fold to map after runLocked->false: ${JSON.stringify(paraUnlocked.nodes)}`);

await setZoomAndCenter(1.0, 3020, 700);
assertNoOverlaps(await measureDOM(['p-human', 'p-prompt1', 'p-prompt2']), ['p-human', 'p-prompt1', 'p-prompt2']);

// 12. (a) Edit child (S0 -> S1) -> open ReasoningDisclosure on parent -> undo() & symmetric redo()
await setZoomAndCenter(1.0, 3624, 300);
await page.evaluate(({ r }) => {
  const st = window.__store.getState();
  const mkR = (id, q, resp, reasonings, isRoot = false) => ({
    id, type: 'thought', position: { x: 3624, y: 0 }, dragHandle: '.drag-handle',
    data: {
      question: q, response: resp, responses: [resp], responseIndex: 0,
      ...(reasonings ? { reasonings } : {}),
      isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
      tokenCount: 100, highlights: [], highlightMode: 'tag', attachments: [],
      excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot, isBranch: false,
    },
  });
  st.setNodes([
    ...st.nodes,
    mkR('rd-u-parent', 'Reasoning parent', 'Short answer.', [r], true),
    mkR('rd-u-child', 'Reasoning child', 'S0 child answer.', undefined, false),
  ]);
  st.setEdges([
    ...st.edges,
    { id: 'e-rd-u', source: 'rd-u-parent', target: 'rd-u-child', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
  ]);
  st.relayout();
}, { r: longR });
await page.waitForTimeout(350);
await page.evaluate(() => {
  const st = window.__store.getState();
  window.__store.setState({ history: [{ nodes: st.nodes, edges: st.edges }], historyIndex: 0 });
  st.editResponse('rd-u-child', 'S1 edited child answer');
});
await page.waitForTimeout(300);
// Close the earlier qa-reason disclosure? Not needed; open rd-u-parent's ReasoningDisclosure while at S1
await page.locator('.react-flow__node[data-id="rd-u-parent"] [data-reasoning-toggle]').click();
await page.waitForTimeout(350);
assert(await page.locator('.react-flow__node[data-id="rd-u-parent"] [data-reasoning-body]').isVisible(),
  'rd-u-parent reasoning body did not open');
assertNoOverlaps(await measureDOM(['rd-u-parent', 'rd-u-child']), ['rd-u-parent', 'rd-u-child']);
await page.evaluate(() => window.__store.getState().undo());
await page.waitForTimeout(350);
const rdAfterUndo = await measureDOM(['rd-u-parent', 'rd-u-child']);
assertNoOverlaps(rdAfterUndo, ['rd-u-parent', 'rd-u-child']);
assert(rdAfterUndo.nodes['rd-u-child'].measuredH !== null, 'rd-u-child missing after undo');
const canUndoAfterRd = await page.locator('[data-top-toolbar] button').nth(-2).isDisabled();
assert(canUndoAfterRd === true, 'expected undo button disabled (canUndo === false) after reverting to S0');
// Symmetric redo(): close disclosure, redo S0 -> S1, open disclosure? Or test opening at S0 then redo()
await page.locator('.react-flow__node[data-id="rd-u-parent"] [data-reasoning-toggle]').click();
await page.waitForTimeout(200);
await page.locator('.react-flow__node[data-id="rd-u-parent"] [data-reasoning-toggle]').click();
await page.waitForTimeout(300);
await page.evaluate(() => window.__store.getState().redo());
await page.waitForTimeout(350);
assertNoOverlaps(await measureDOM(['rd-u-parent', 'rd-u-child']), ['rd-u-parent', 'rd-u-child']);
const canRedoAfterRd = await page.locator('[data-top-toolbar] button').nth(-1).isDisabled();
assert(canRedoAfterRd === true, 'expected redo button disabled (canRedo === false) after redo to S1');

// 13. (b) Edit child (S0 -> S1) -> type 5 Shift+Enter lines in parent inline follow-up -> undo()
await setZoomAndCenter(1.0, 4228, 300);
await page.evaluate(() => {
  const st = window.__store.getState();
  const mk = (id, q, resp, isRoot = false) => ({
    id, type: 'thought', position: { x: 4228, y: 0 }, dragHandle: '.drag-handle',
    data: {
      question: q, response: resp, responses: [resp], responseIndex: 0,
      isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
      tokenCount: 80, highlights: [], highlightMode: 'tag', attachments: [],
      excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot, isBranch: false,
    },
  });
  st.setNodes([
    ...st.nodes,
    mk('il-parent', 'Inline follow-up parent', 'Short response.', true),
    mk('il-child', 'Inline follow-up child', 'S0 child.', false),
  ]);
  st.setEdges([
    ...st.edges,
    { id: 'e-il', source: 'il-parent', target: 'il-child', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
  ]);
  st.relayout();
});
await page.waitForTimeout(350);
await page.evaluate(() => {
  const st = window.__store.getState();
  window.__store.setState({ history: [{ nodes: st.nodes, edges: st.edges }], historyIndex: 0 });
  st.editResponse('il-child', 'S1 child edited');
});
await page.waitForTimeout(250);
const ilTa = page.locator('.react-flow__node[data-id="il-parent"] textarea').last();
await ilTa.click();
for (let i = 1; i <= 5; i++) {
  await page.keyboard.type(`Follow-up line ${i}`);
  if (i < 5) await page.keyboard.press('Shift+Enter');
}
await page.waitForTimeout(350);
assertNoOverlaps(await measureDOM(['il-parent', 'il-child']), ['il-parent', 'il-child']);
await page.evaluate(() => window.__store.getState().undo());
await page.waitForTimeout(350);
assertNoOverlaps(await measureDOM(['il-parent', 'il-child']), ['il-parent', 'il-child']);

// 14. (c) Focus Panel panelOpen: true -> false (alignSelection +40px child) + S0 -> S1 -> close panel -> undo()
await setZoomAndCenter(1.0, 4832, 300);
await page.evaluate(() => {
  const st = window.__store.getState();
  const mk = (id, q, resp, isRoot = false) => ({
    id, type: 'thought', position: { x: 4832, y: 0 }, dragHandle: '.drag-handle',
    data: {
      question: q, response: resp, responses: [resp], responseIndex: 0,
      isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
      tokenCount: 80, highlights: [], highlightMode: 'tag', attachments: [],
      excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot, isBranch: false,
    },
  });
  st.setNodes([
    ...st.nodes,
    mk('fp-parent', 'Focus panel parent', 'Short answer for focus panel test.', true),
    mk('fp-child', 'Focus panel child', 'S0 child.', false),
  ]);
  st.setEdges([
    ...st.edges,
    { id: 'e-fp', source: 'fp-parent', target: 'fp-child', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
  ]);
  st.relayout();
});
await page.waitForTimeout(350);
// Double-click fp-parent header to open Focus Panel (panelOwnsComposer becomes true -> inline composer hides)
await page.locator('.react-flow__node[data-id="fp-parent"] .drag-handle').dblclick();
await page.waitForTimeout(350);
assert(await page.locator('[data-focus-panel]').isVisible(), 'Focus Panel did not open');
await page.evaluate(() => {
  const st = window.__store.getState();
  st.alignSelection(['fp-parent', 'fp-child']);
  const aligned = window.__store.getState();
  window.__store.setState({ history: [{ nodes: aligned.nodes, edges: aligned.edges }], historyIndex: 0 });
  aligned.editResponse('fp-child', 'S1 child edited while panel open');
});
await page.waitForTimeout(300);
// Close Focus Panel via its X button (panelOpen: true -> false grows fp-parent ~77px)
await page.locator('[data-focus-panel] button:has(svg.lucide-x)').click();
await page.waitForTimeout(350);
assert(!(await page.locator('[data-focus-panel]').isVisible()), 'Focus Panel did not close');
assertNoOverlaps(await measureDOM(['fp-parent', 'fp-child']), ['fp-parent', 'fp-child']);
await page.evaluate(() => window.__store.getState().undo());
await page.waitForTimeout(350);
assertNoOverlaps(await measureDOM(['fp-parent', 'fp-child']), ['fp-parent', 'fp-child']);
assert(await page.locator('[data-top-toolbar] button').nth(-2).isDisabled() === true,
  'expected undo button disabled (canUndo === false) after Focus Panel close + undo');

// 15. (d) Zoomed-out & offscreen undo() long -> short (S0 ~260px -> S1 ~700px -> zoom 0.65 / pan offscreen -> undo -> pan back)
await setZoomAndCenter(1.0, 5436, 350);
await page.evaluate(() => {
  const st = window.__store.getState();
  const mk = (id, q, resp, isRoot = false) => ({
    id, type: 'thought', position: { x: 5436, y: 0 }, dragHandle: '.drag-handle',
    data: {
      question: q, response: resp, responses: [resp], responseIndex: 0,
      isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
      tokenCount: 80, highlights: [], highlightMode: 'tag', attachments: [],
      excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot, isBranch: false,
    },
  });
  st.setNodes([
    ...st.nodes,
    mk('zs-parent', 'Short Q', 'Short A.', true),
    mk('zs-child', 'Child Q', 'Child A.', false),
  ]);
  st.setEdges([
    ...st.edges,
    { id: 'e-zs', source: 'zs-parent', target: 'zs-child', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
  ]);
  st.relayout();
});
await page.waitForTimeout(400);
const zsS0Work = await measureDOM(['zs-parent', 'zs-child']);
const zsShortH = zsS0Work.nodes['zs-parent'].domH;
assert(zsShortH <= 320, `expected short S0 height <= 320, got ${zsShortH}`);

// Grow S0 -> S1 (long response ~700px)
await page.evaluate(({ r }) => {
  const st = window.__store.getState();
  window.__store.setState({ history: [{ nodes: st.nodes, edges: st.edges }], historyIndex: 0 });
  st.editResponse('zs-parent', r);
}, { r: longR });
await page.waitForTimeout(450);
const zsS1Work = await measureDOM(['zs-parent', 'zs-child']);
assert(zsS1Work.nodes['zs-parent'].domH >= 580, `expected long S1 height >= 580, got ${zsS1Work.nodes['zs-parent'].domH}`);
assertNoOverlaps(zsS1Work, ['zs-parent', 'zs-child']);

// Sub-case 1: Zoom out to 0.65 (map) and undo()
await setZoomAndCenter(0.65, 5436, 400);
await page.evaluate(() => window.__store.getState().undo());
await page.waitForTimeout(400);
const zsAfterZoomUndo = await measureDOM(['zs-parent', 'zs-child']);
assertNoOverlaps(zsAfterZoomUndo, ['zs-parent', 'zs-child']);
assert(Math.abs(zsAfterZoomUndo.nodes['zs-parent'].domH - zsShortH) <= 25,
  `zoomed-out undo locked zs-parent at ${zsAfterZoomUndo.nodes['zs-parent'].domH} instead of reverting near ${zsShortH}`);

// Sub-case 2: Redo to S1 (long), pan far offscreen at 0.65, undo() while culled, then pan back in map (0.65)
await page.evaluate(() => window.__store.getState().redo());
await page.waitForTimeout(400);
await setZoomAndCenter(0.65, 19000, 19000);
assert(await page.locator('.react-flow__node[data-id="zs-parent"]').count() === 0, 'zs-parent not culled offscreen');
await page.evaluate(() => window.__store.getState().undo());
await page.waitForTimeout(300);
await setZoomAndCenter(0.65, 5436, 400);
const zsAfterOffscreenUndo = await measureDOM(['zs-parent', 'zs-child']);
assertNoOverlaps(zsAfterOffscreenUndo, ['zs-parent', 'zs-child']);
assert(Math.abs(zsAfterOffscreenUndo.nodes['zs-parent'].domH - zsShortH) <= 25,
  `offscreen undo locked zs-parent at ${zsAfterOffscreenUndo.nodes['zs-parent'].domH} instead of reverting near ${zsShortH}`);

// 16. (e) pendingApprovals (onApproval -> ApprovalCard unfold -> answer -> re-fold -> writeFinal) in map (0.65) and glyph (0.25), plus collapsed loading node 240px stability
for (const z of [0.65, 0.25]) {
  const colX = z === 0.65 ? 6040 : 7248;
  const apId = `ap-node-${z}`;
  const apChildId = `ap-child-${z}`;
  const apColId = `ap-col-${z}`;
  const apColChildId = `ap-col-child-${z}`;
  await setZoomAndCenter(1.0, colX + 200, 350);
  await page.evaluate(({ x, id, cid, colId, colCid }) => {
    const st = window.__store.getState();
    const mk = (nid, xPos, over = {}) => ({
      id: nid, type: 'thought', position: { x: xPos, y: 0 }, dragHandle: '.drag-handle',
      data: {
        question: 'Run verification script', response: '', responses: [], responseIndex: -1,
        isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: true,
        tokenCount: 0, highlights: [], highlightMode: 'tag', attachments: [],
        excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot: false, isBranch: false,
        ...over,
      },
    });
    st.setNodes([
      ...st.nodes,
      mk(id, x, { isRoot: true }),
      mk(cid, x, { question: 'Downstream node', response: 'Child', responses: ['Child'], responseIndex: 0, isLoading: false }),
      mk(colId, x + 604, { isRoot: true, isCollapsed: true }),
      mk(colCid, x + 604, { question: 'Collapsed downstream', response: 'Child', responses: ['Child'], responseIndex: 0, isLoading: false }),
    ]);
    st.setEdges([
      ...st.edges,
      { id: `e-${id}`, source: id, target: cid, sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
      { id: `e-${colId}`, source: colId, target: colCid, sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
    ]);
    st.relayout();
  }, { x: colX, id: apId, cid: apChildId, colId: apColId, colCid: apColChildId });
  await page.waitForTimeout(350);
  await setZoomAndCenter(z, colX + 300, 350);

  // Inject onApproval (unanswered confirm card)
  await page.evaluate(({ id, colId }) => {
    const req = {
      id: `req-${id}`,
      name: 'bash',
      toolName: 'bash',
      kind: 'confirm',
      query: 'npm run build && npm run lint && npm run test:layout',
      reason: 'Verify build and layout invariants across workspace',
    };
    window.__store.setState((s) => ({
      nodes: s.nodes.map((n) => (n.id === id || n.id === colId
        ? { ...n, data: { ...n.data, pendingApprovals: [{ ...req, id: `req-${n.id}` }] } }
        : n)),
    }));
  }, { id: apId, colId: apColId });
  await page.waitForTimeout(400);

  const apOpenSnap = await measureDOM([apId, apChildId, apColId, apColChildId]);
  assert(!apOpenSnap.nodes[apId].hasMap && !apOpenSnap.nodes[apId].hasGlyph,
    `expected ${apId} to unfold for ApprovalCard at zoom=${z}`);
  assertNoOverlaps(apOpenSnap, [apId, apChildId]);
  assert(Math.abs(apOpenSnap.nodes[apColId].domH - 240) <= 3,
    `collapsed loading node ${apColId} with pendingApprovals drifted to ${apOpenSnap.nodes[apColId].domH} at zoom=${z}`);
  assertNoOverlaps(apOpenSnap, [apColId, apColChildId]);

  const openApprovalH = apOpenSnap.nodes[apId].domH;
  // Answer approval via UI button (re-folds apId back into map/glyph)
  await page.locator(`.react-flow__node[data-id="${apId}"] [data-approval-allow]`).click();
  await page.waitForTimeout(400);

  const apAnsweredSnap = await measureDOM([apId, apChildId]);
  const expectedFolded = z <= 0.32 ? apAnsweredSnap.nodes[apId].hasGlyph : apAnsweredSnap.nodes[apId].hasMap;
  assert(expectedFolded, `expected ${apId} to re-fold after answering approval at zoom=${z}`);
  assert(apAnsweredSnap.nodes[apId].domH >= openApprovalH - 3,
    `re-folded ${apId} shrank from ${openApprovalH} to ${apAnsweredSnap.nodes[apId].domH}`);
  assertNoOverlaps(apAnsweredSnap, [apId, apChildId]);

  // onApprovalDecided + writeFinal
  await page.evaluate(({ id, r }) => {
    window.__store.setState((s) => ({
      nodes: s.nodes.map((n) => (n.id === id
        ? { ...n, data: { ...n.data, pendingApprovals: undefined, response: r, responses: [r], responseIndex: 0, isLoading: false } }
        : n)),
    }));
  }, { id: apId, r: longR });
  await page.waitForTimeout(450);
  assertNoOverlaps(await measureDOM([apId, apChildId]), [apId, apChildId]);

  await setZoomAndCenter(1.0, colX + 200, 450);
  assertNoOverlaps(await measureDOM([apId, apChildId]), [apId, apChildId]);
}

// 17. T2-R2-04: Streaming growth pushes child down -> showSummaryCard shrink pulls child back up cleanly (work + map->work return)
for (const mode of ['work', 'map-return']) {
  const colX = mode === 'work' ? 8456 : 9060;
  const n1Id = `sv-n1-${mode}`;
  const n2Id = `sv-n2-${mode}`;
  await setZoomAndCenter(1.0, colX + 200, 400);
  await page.evaluate(({ x, id1, id2 }) => {
    const st = window.__store.getState();
    const mk = (id, over = {}) => ({
      id, type: 'thought', position: { x, y: 0 }, dragHandle: '.drag-handle',
      data: {
        question: 'Explain hydration metrics across orientations', response: '', responses: [], responseIndex: -1,
        isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: true,
        tokenCount: 0, highlights: [], highlightMode: 'tag', attachments: [],
        excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot: false, isBranch: false,
        ...over,
      },
    });
    st.setNodes([
      ...st.nodes,
      mk(id1, { isRoot: true }),
      mk(id2, { question: 'Follow-up', response: 'Child response.', responses: ['Child response.'], responseIndex: 0, isLoading: false }),
    ]);
    st.setEdges([
      ...st.edges,
      { id: `e-${id1}`, source: id1, target: id2, sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
    ]);
    st.relayout();
  }, { x: colX, id1: n1Id, id2: n2Id });
  await page.waitForTimeout(350);

  if (mode === 'map-return') {
    await setZoomAndCenter(0.65, colX + 200, 450);
  }

  // Streaming / final tall response grows n1 (~640px+) and pushes n2 down
  await page.evaluate(({ id1, r }) => {
    window.__store.setState((s) => ({
      nodes: s.nodes.map((n) => (n.id === id1
        ? { ...n, data: { ...n.data, response: r, responses: [r], responseIndex: 0, isLoading: false } }
        : n)),
    }));
  }, { id1: n1Id, r: longR });
  await page.waitForTimeout(450);
  const svGrown = await measureDOM([n1Id, n2Id]);
  assertNoOverlaps(svGrown, [n1Id, n2Id]);
  assert(svGrown.nodes[n1Id].domH >= 580, `expected grown ${n1Id} >= 580, got ${svGrown.nodes[n1Id].domH}`);
  assert(svGrown.nodes[n2Id].y >= svGrown.nodes[n1Id].y + svGrown.nodes[n1Id].domH + 80,
    `expected ${n2Id} pushed below grown ${n1Id}`);

  // Populate summaries -> showSummaryCard shrinks n1 to ~320px
  await page.evaluate(({ id1, sum }) => {
    window.__store.setState((s) => ({
      nodes: s.nodes.map((n) => (n.id === id1
        ? { ...n, data: { ...n.data, summaries: [sum] } }
        : n)),
    }));
  }, { id1: n1Id, sum: summaryText });
  await page.waitForTimeout(400);

  if (mode === 'map-return') {
    await setZoomAndCenter(1.0, colX + 200, 400);
    await page.waitForTimeout(200);
  }

  const svShrunk = await measureDOM([n1Id, n2Id]);
  assertNoOverlaps(svShrunk, [n1Id, n2Id]);
  const shrunkGap = svShrunk.nodes[n2Id].y - (svShrunk.nodes[n1Id].y + svShrunk.nodes[n1Id].domH);
  assert(shrunkGap >= 80 && shrunkGap <= 180,
    `T2-R2-04 (${mode}) shrink void detected: ${n1Id}.domH=${svShrunk.nodes[n1Id].domH.toFixed(1)}, ${n2Id}.y=${svShrunk.nodes[n2Id].y.toFixed(1)}, gap=${shrunkGap.toFixed(1)}`);
}

// 18. Offscreen undo() regressions:
//   (a) panelOpen: true -> false in work (1.0)
await setZoomAndCenter(1.0, 9664, 300);
await page.evaluate(() => {
  const st = window.__store.getState();
  const mk = (id, q, resp, isRoot = false) => ({
    id, type: 'thought', position: { x: 9664, y: 0 }, dragHandle: '.drag-handle',
    data: {
      question: q, response: resp, responses: [resp], responseIndex: 0,
      isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
      tokenCount: 80, highlights: [], highlightMode: 'tag', attachments: [],
      excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot, isBranch: false,
    },
  });
  st.setNodes([
    ...st.nodes,
    mk('op-p', 'Offscreen panel parent', 'Short panel answer.', true),
    mk('op-c', 'Offscreen panel child', 'S0 child.', false),
  ]);
  st.setEdges([
    ...st.edges,
    { id: 'e-op', source: 'op-p', target: 'op-c', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
  ]);
  st.relayout();
});
await page.waitForTimeout(350);
await page.locator('.react-flow__node[data-id="op-p"] .drag-handle').dblclick();
await page.waitForTimeout(350);
assert(await page.locator('[data-focus-panel]').isVisible(), 'Focus Panel did not open for op-p');
await page.evaluate(() => {
  const st = window.__store.getState();
  st.alignSelection(['op-p', 'op-c']);
  const aligned = window.__store.getState();
  window.__store.setState({ history: [{ nodes: aligned.nodes, edges: aligned.edges }], historyIndex: 0 });
  aligned.editResponse('op-c', 'S1 child while panel open');
});
await page.waitForTimeout(300);
await page.locator('[data-focus-panel] button:has(svg.lucide-x)').click();
await page.waitForTimeout(350);
assert(!(await page.locator('[data-focus-panel]').isVisible()), 'Focus Panel did not close for op-p');
assertNoOverlaps(await measureDOM(['op-p', 'op-c']), ['op-p', 'op-c']);

await setZoomAndCenter(1.0, 19000, 19000);
assert(await page.locator('.react-flow__node[data-id="op-p"]').count() === 0, 'op-p not culled offscreen');
await page.evaluate(() => window.__store.getState().undo());
await page.waitForTimeout(350);
await setZoomAndCenter(1.0, 9664, 300);
assertNoOverlaps(await measureDOM(['op-p', 'op-c']), ['op-p', 'op-c']);
assert(await page.locator('[data-top-toolbar] button').nth(-2).isDisabled() === true,
  'expected undo button disabled (canUndo === false) after offscreen panelOpen undo');

//   (b) 5-line inline follow-up draft offscreen undo() in map (0.65)
await setZoomAndCenter(1.0, 10268, 300);
await page.evaluate(() => {
  const st = window.__store.getState();
  const mk = (id, q, resp, isRoot = false) => ({
    id, type: 'thought', position: { x: 10268, y: 0 }, dragHandle: '.drag-handle',
    data: {
      question: q, response: resp, responses: [resp], responseIndex: 0,
      isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
      tokenCount: 80, highlights: [], highlightMode: 'tag', attachments: [],
      excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot, isBranch: false,
    },
  });
  st.setNodes([
    ...st.nodes,
    mk('ild-p', 'Offscreen inline draft parent', 'Short response.', true),
    mk('ild-c', 'Offscreen inline draft child', 'S0 child.', false),
  ]);
  st.setEdges([
    ...st.edges,
    { id: 'e-ild', source: 'ild-p', target: 'ild-c', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
  ]);
  st.relayout();
});
await page.waitForTimeout(350);
await page.evaluate(() => {
  const st = window.__store.getState();
  window.__store.setState({ history: [{ nodes: st.nodes, edges: st.edges }], historyIndex: 0 });
  st.editResponse('ild-c', 'S1 child edited');
});
await page.waitForTimeout(250);
const ildTa = page.locator('.react-flow__node[data-id="ild-p"] textarea').last();
await ildTa.click();
for (let i = 1; i <= 5; i++) {
  await page.keyboard.type(`Draft line ${i}`);
  if (i < 5) await page.keyboard.press('Shift+Enter');
}
await page.waitForTimeout(350);
assertNoOverlaps(await measureDOM(['ild-p', 'ild-c']), ['ild-p', 'ild-c']);
await setZoomAndCenter(0.65, 19000, 19000);
assert(await page.locator('.react-flow__node[data-id="ild-p"]').count() === 0, 'ild-p not culled offscreen at 0.65');
await page.evaluate(() => window.__store.getState().undo());
await page.waitForTimeout(350);
await setZoomAndCenter(0.65, 10268, 300);
assertNoOverlaps(await measureDOM(['ild-p', 'ild-c']), ['ild-p', 'ild-c']);
await setZoomAndCenter(1.0, 10268, 300);
assertNoOverlaps(await measureDOM(['ild-p', 'ild-c']), ['ild-p', 'ild-c']);

//   (c) Contrast offscreen undo(): ask-node answered -> undo() back to empty isAwaitingAsk while offscreen
await setZoomAndCenter(1.0, 10872, 300);
await page.evaluate(() => {
  const st = window.__store.getState();
  const mk = (id, over = {}) => ({
    id, type: 'thought', position: { x: 10872, y: 0 }, dragHandle: '.drag-handle',
    data: {
      question: '', response: '', responses: [], responseIndex: -1,
      isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
      tokenCount: 0, highlights: [], highlightMode: 'tag', attachments: [],
      excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot: false, isBranch: false,
      ...over,
    },
  });
  st.setNodes([
    ...st.nodes,
    mk('oa-ask', { isRoot: true }),
    mk('oa-child', { question: 'Child below awaiting', response: 'Child response.', responses: ['Child response.'], responseIndex: 0 }),
  ]);
  st.setEdges([
    ...st.edges,
    { id: 'e-oa', source: 'oa-ask', target: 'oa-child', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
  ]);
  st.relayout();
});
await page.waitForTimeout(350);
const oaBefore = await measureDOM(['oa-ask', 'oa-child']);
assert(oaBefore.nodes['oa-child'].y <= 320, `expected oa-child near 306, got ${oaBefore.nodes['oa-child'].y}`);
await page.evaluate(({ q, r }) => {
  const st = window.__store.getState();
  window.__store.setState({ history: [{ nodes: st.nodes, edges: st.edges }], historyIndex: 0 });
  st.setNodes(st.nodes.map((n) => (n.id === 'oa-ask'
    ? { ...n, data: { ...n.data, question: q, response: r, responses: [r], responseIndex: 0, isLoading: false } }
    : n)));
  st.pushHistory();
}, { q: longQ, r: longR });
await page.waitForTimeout(450);
await setZoomAndCenter(1.0, 19000, 19000);
assert(await page.locator('.react-flow__node[data-id="oa-ask"]').count() === 0, 'oa-ask not culled offscreen');
await page.evaluate(() => window.__store.getState().undo());
await page.waitForTimeout(350);
await setZoomAndCenter(1.0, 10872, 300);
const oaAfterUndo = await measureDOM(['oa-ask', 'oa-child']);
assertNoOverlaps(oaAfterUndo, ['oa-ask', 'oa-child']);
assert(oaAfterUndo.nodes['oa-child'].y <= 320,
  `oa-child pushed erroneously on offscreen undo of answered ask-node: y=${oaAfterUndo.nodes['oa-child'].y}`);

// 19. Transitive diamond (td-n1 -> td-c1 -> td-merge + td-side -> td-merge) grow -> showSummaryCard shrink
await setZoomAndCenter(1.0, 11780, 800);
await page.evaluate(({ r }) => {
  const st = window.__store.getState();
  const mk = (id, x, y, over = {}) => ({
    id, type: 'thought', position: { x, y }, dragHandle: '.drag-handle',
    data: {
      question: `Q ${id}`, response: 'Short answer.', responses: ['Short answer.'], responseIndex: 0,
      isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
      tokenCount: 100, highlights: [], highlightMode: 'tag', attachments: [],
      excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot: false, isBranch: false,
      ...over,
    },
  });
  st.setNodes([
    ...st.nodes,
    mk('td-n1', 11476, 0, { isRoot: true, response: '', responses: [], responseIndex: -1, isLoading: true }),
    mk('td-c1', 11476, 356, {}),
    mk('td-merge', 11476, 960, {}),
    mk('td-side', 12080, 150, { isRoot: true, response: r, responses: [r] }),
  ]);
  st.setEdges([
    ...st.edges,
    { id: 'e-td1', source: 'td-n1', target: 'td-c1', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
    { id: 'e-td2', source: 'td-c1', target: 'td-merge', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
    { id: 'e-td3', source: 'td-side', target: 'td-merge', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
  ]);
}, { r: longR });
await page.waitForTimeout(450);
await setZoomAndCenter(0.9, 11780, 900);
const tdInit = await measureDOM(['td-n1', 'td-c1', 'td-merge', 'td-side']);
assert(!tdInit.nodes['td-merge'].missing && !tdInit.nodes['td-side'].missing, 'td-merge or td-side missing at init');
const tdSideBottom = tdInit.nodes['td-side'].y + tdInit.nodes['td-side'].domH;
assert(tdInit.nodes['td-merge'].y >= tdSideBottom + 90,
  `expected initial td-merge below td-side+96, got mergeY=${tdInit.nodes['td-merge'].y} vs sideBottom=${tdSideBottom}`);

// Grow td-n1 to ~643px -> pushes td-c1 and td-merge down
await page.evaluate(({ r }) => {
  window.__store.setState((s) => ({
    nodes: s.nodes.map((n) => (n.id === 'td-n1'
      ? { ...n, data: { ...n.data, response: r, responses: [r], responseIndex: 0, isLoading: false } }
      : n)),
  }));
}, { r: longR });
await page.waitForTimeout(450);
await setZoomAndCenter(0.9, 11780, 900);
const tdGrown = await measureDOM(['td-n1', 'td-c1', 'td-merge', 'td-side']);
if (tdGrown.nodes['td-merge'].missing) {
  const diag = await page.evaluate(() => ({
    ys: window.__store.getState().nodes.filter((n) => n.id.startsWith('td-')).map((n) => [n.id, n.position.y, n.measured?.height]),
    vp: window.__rf.getViewport(),
    rfRect: document.querySelector('.react-flow')?.getBoundingClientRect(),
  }));
  throw new Error(`td-merge culled after growth: ${JSON.stringify(diag)}`);
}
assertNoOverlaps(tdGrown, ['td-n1', 'td-c1', 'td-merge', 'td-side']);
assert(tdGrown.nodes['td-merge'].y > tdInit.nodes['td-merge'].y + 100,
  `expected td-merge pushed down on td-n1 growth: ${tdInit.nodes['td-merge'].y} -> ${tdGrown.nodes['td-merge'].y}`);

// Populate summaries on td-n1 -> showSummaryCard shrinks td-n1; td-merge must NOT rise above tdSideBottom + 96
await page.evaluate(({ sum }) => {
  window.__store.setState((s) => ({
    nodes: s.nodes.map((n) => (n.id === 'td-n1'
      ? { ...n, data: { ...n.data, summaries: [sum] } }
      : n)),
  }));
}, { sum: summaryText });
await page.waitForTimeout(450);
await setZoomAndCenter(0.9, 11780, 900);
const tdShrunk = await measureDOM(['td-n1', 'td-c1', 'td-merge', 'td-side']);
assertNoOverlaps(tdShrunk, ['td-n1', 'td-c1', 'td-merge', 'td-side']);
assert(tdShrunk.nodes['td-c1'].y < tdGrown.nodes['td-c1'].y - 100,
  `expected td-c1 pulled back up on shrink: ${tdGrown.nodes['td-c1'].y} -> ${tdShrunk.nodes['td-c1'].y}`);
assert(tdShrunk.nodes['td-merge'].y >= tdSideBottom + 94,
  `transitive diamond arrow inversion: td-merge.y=${tdShrunk.nodes['td-merge'].y.toFixed(1)} < sideBottom+96=${(tdSideBottom + 96).toFixed(1)}`);

// 20. Shrink after offscreen undo() with zero-delta remount (unmountedOnUndoRef must not hijack work-tier shrink)
await setZoomAndCenter(1.0, 12944, 350);
await page.evaluate(({ r }) => {
  const st = window.__store.getState();
  const mk = (id, x, y, over = {}) => ({
    id, type: 'thought', position: { x, y }, dragHandle: '.drag-handle',
    data: {
      question: `Q ${id}`, response: 'S0 child.', responses: ['S0 child.'], responseIndex: 0,
      isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
      tokenCount: 100, highlights: [], highlightMode: 'tag', attachments: [],
      excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot: false, isBranch: false,
      ...over,
    },
  });
  st.setNodes([
    ...st.nodes,
    mk('sh-p', 12684, 0, { isRoot: true, response: r, responses: [r] }),
    mk('sh-c', 12684, 1000, {}),
  ]);
  st.setEdges([
    ...st.edges,
    { id: 'e-sh', source: 'sh-p', target: 'sh-c', sourceHandle: 'continue', targetHandle: 'top', type: 'smoothstep' },
  ]);
}, { r: longR });
await page.waitForTimeout(550);
await setZoomAndCenter(1.0, 12944, 350);

// Open Focus Panel on sh-p -> sh-p shrinks (~566px), set sh-c at y=643 as S0, edit sh-c (S1), close panel
await page.locator('.react-flow__node[data-id="sh-p"] .drag-handle').dblclick();
await page.waitForTimeout(350);
assert(await page.locator('[data-focus-panel]').isVisible(), 'Focus Panel did not open for sh-p');
await page.evaluate(() => {
  const st = window.__store.getState();
  const positioned = st.nodes.map((n) => (n.id === 'sh-c' ? { ...n, position: { ...n.position, y: 643 } } : n));
  st.setNodes(positioned);
  const s0 = window.__store.getState();
  window.__store.setState({ history: [{ nodes: s0.nodes, edges: s0.edges }], historyIndex: 0 });
  s0.editResponse('sh-c', 'S1 child edited while panel open');
});
await page.waitForTimeout(300);
await page.locator('[data-focus-panel] button:has(svg.lucide-x)').click();
await page.waitForTimeout(400);
assert(!(await page.locator('[data-focus-panel]').isVisible()), 'Focus Panel did not close for sh-p');
const shClosedSnap = await measureDOM(['sh-p', 'sh-c']);
assertNoOverlaps(shClosedSnap, ['sh-p', 'sh-c']);
assert(shClosedSnap.nodes['sh-p'].domH >= 600, `expected closed sh-p domH >= 600, got ${shClosedSnap.nodes['sh-p'].domH}`);
assert(shClosedSnap.nodes['sh-c'].y >= 720, `expected sh-c pushed to >= 720 after panel close, got ${shClosedSnap.nodes['sh-c'].y}`);

// Pan offscreen -> undo() S1 -> S0 -> pan back (domH === culledH, so RF emits no dimensions event)
await setZoomAndCenter(1.0, 19000, 19000);
assert(await page.locator('.react-flow__node[data-id="sh-p"]').count() === 0, 'sh-p not culled offscreen');
await page.evaluate(() => window.__store.getState().undo());
await page.waitForTimeout(350);
await setZoomAndCenter(1.0, 12944, 350);
const shRemountSnap = await measureDOM(['sh-p', 'sh-c']);
assertNoOverlaps(shRemountSnap, ['sh-p', 'sh-c']);
assert(shRemountSnap.nodes['sh-c'].y >= 720, `expected sh-c reconciled at >= 720 on remount, got ${shRemountSnap.nodes['sh-c'].y}`);

// Populate summary -> showSummaryCard shrinks sh-p to ~320px; sh-c must pull back to y=643 (<= 645)
await page.evaluate(({ sum }) => {
  window.__store.setState((s) => ({
    nodes: s.nodes.map((n) => (n.id === 'sh-p'
      ? { ...n, data: { ...n.data, summaries: [sum] } }
      : n)),
  }));
}, { sum: summaryText });
await page.waitForTimeout(450);
const shAfterSummary = await measureDOM(['sh-p', 'sh-c']);
assertNoOverlaps(shAfterSummary, ['sh-p', 'sh-c']);
assert(shAfterSummary.nodes['sh-p'].domH <= 360,
  `expected sh-p summary card domH <= 360, got ${shAfterSummary.nodes['sh-p'].domH}`);
assert(shAfterSummary.nodes['sh-c'].y <= 645 && shAfterSummary.nodes['sh-c'].y < shRemountSnap.nodes['sh-c'].y - 80,
  `stale unmountedOnUndoRef hijacked shrink after offscreen undo: sh-c stayed at ${shAfterSummary.nodes['sh-c'].y} (was ${shRemountSnap.nodes['sh-c'].y})`);

console.log('errors:', errors.length ? errors.join('\n') : '(none)');
await browser.close();
assert(errors.length === 0, `browser errors encountered:\n${errors.join('\n')}`);
console.log('ZOOM LAYOUT PASS');
