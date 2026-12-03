#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const sourcePath = join(ROOT, 'src/lib/scroll-memory.ts');
const sourceCode = readFileSync(sourcePath, 'utf8');

const bundled = execFileSync(join(ROOT, 'node_modules/.bin/esbuild'), [
  sourcePath,
  '--bundle',
  '--format=esm',
  '--platform=node',
], { encoding: 'utf8' });

const mod = await import(`data:text/javascript;base64,${Buffer.from(bundled).toString('base64')}`);
const {
  scrollKey,
  getScrollOffset,
  setScrollOffset,
  clearScrollOffset,
  clearNodeScrollOffsets,
  clearNodesScrollOffsets,
  shiftVersionScrollOffsets,
  clearAllScrollOffsets,
} = mod;

let failures = 0;
async function test(name, fn) {
  clearAllScrollOffsets();
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures++;
    console.log(`  FAIL ${name}\n       ${err instanceof Error ? err.message : String(err)}`);
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

console.log('scroll-memory unit tests\n');

await test('scroll-memory.ts is pure TS with zero React, Zustand, IndexedDB, or Web Storage references', () => {
  const stripped = sourceCode.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert(!/\b(react|zustand|idb-keyval|localStorage|sessionStorage|indexedDB)\b/i.test(stripped),
    'scroll-memory.ts must not reference React, Zustand, IndexedDB, or Web Storage');
  assert(!/^\s*import\s/m.test(stripped), 'scroll-memory.ts must have zero external imports');
});

await test('key builders produce distinct namespaces and panelMain omits responseIndex', () => {
  assert(scrollKey.cardQuestion('n1') === 'card-q:n1', 'cardQuestion format mismatch');
  assert(scrollKey.cardResponse('n1', 0) === 'card-r:n1:0', 'cardResponse format mismatch');
  assert(scrollKey.contentBody('n1') === 'content:n1', 'contentBody format mismatch');
  assert(scrollKey.contentLink('n1') === 'content-link:n1', 'contentLink format mismatch');
  assert(scrollKey.panelMain('n1') === 'panel-main:n1', 'panelMain must not include version');
  assert(scrollKey.panelQuestion('n1') === 'panel-q:n1', 'panelQuestion format mismatch');
});

await test('setScrollOffset / getScrollOffset isolates surfaces, versions, and nodes, and deletes <= 0 or non-finite', () => {
  setScrollOffset(scrollKey.cardQuestion('n1'), 65);
  setScrollOffset(scrollKey.cardResponse('n1', 0), 290);
  setScrollOffset(scrollKey.cardResponse('n1', 1), 120);
  setScrollOffset(scrollKey.panelMain('n1'), 420);
  setScrollOffset(scrollKey.panelQuestion('n1'), 95);
  setScrollOffset(scrollKey.contentBody('n1'), 180);
  setScrollOffset(scrollKey.contentLink('n1'), 44);
  setScrollOffset(scrollKey.panelMain('n2'), 110);

  assert(getScrollOffset(scrollKey.cardQuestion('n1')) === 65, 'n1 cardQuestion lost');
  assert(getScrollOffset(scrollKey.cardResponse('n1', 0)) === 290, 'n1 cardResponse v0 lost');
  assert(getScrollOffset(scrollKey.cardResponse('n1', 1)) === 120, 'n1 cardResponse v1 lost');
  assert(getScrollOffset(scrollKey.panelMain('n1')) === 420, 'n1 panelMain lost');
  assert(getScrollOffset(scrollKey.panelQuestion('n1')) === 95, 'n1 panelQuestion lost');
  assert(getScrollOffset(scrollKey.contentBody('n1')) === 180, 'n1 contentBody lost');
  assert(getScrollOffset(scrollKey.contentLink('n1')) === 44, 'n1 contentLink lost');
  assert(getScrollOffset(scrollKey.panelMain('n2')) === 110, 'n2 panelMain lost');

  setScrollOffset(scrollKey.cardResponse('n1', 0), 0);
  assert(getScrollOffset(scrollKey.cardResponse('n1', 0)) === 0, '0 did not clear entry');

  setScrollOffset(scrollKey.panelMain('n1'), -10);
  assert(getScrollOffset(scrollKey.panelMain('n1')) === 0, 'negative value did not clear entry');

  setScrollOffset(scrollKey.panelQuestion('n1'), Number.NaN);
  assert(getScrollOffset(scrollKey.panelQuestion('n1')) === 0, 'NaN did not clear entry');

  setScrollOffset(scrollKey.contentBody('n1'), Number.POSITIVE_INFINITY);
  assert(getScrollOffset(scrollKey.contentBody('n1')) === 0, 'Infinity did not clear entry');

  clearScrollOffset(scrollKey.cardQuestion('n1'));
  assert(getScrollOffset(scrollKey.cardQuestion('n1')) === 0, 'clearScrollOffset failed');
});

await test('clearNodeScrollOffsets and clearNodesScrollOffsets remove target nodes without prefix collisions', () => {
  setScrollOffset(scrollKey.cardQuestion('n1'), 50);
  setScrollOffset(scrollKey.cardResponse('n1', 0), 200);
  setScrollOffset(scrollKey.cardResponse('n1', 2), 310);
  setScrollOffset(scrollKey.panelMain('n1'), 400);
  setScrollOffset(scrollKey.panelQuestion('n1'), 80);
  setScrollOffset(scrollKey.contentBody('n1'), 150);
  setScrollOffset(scrollKey.contentLink('n1'), 60);

  setScrollOffset(scrollKey.cardQuestion('n10'), 55);
  setScrollOffset(scrollKey.cardResponse('n10', 0), 210);
  setScrollOffset(scrollKey.panelMain('n10'), 410);
  setScrollOffset(scrollKey.panelMain('n2'), 190);

  clearNodeScrollOffsets('n1');

  assert(getScrollOffset(scrollKey.cardQuestion('n1')) === 0, 'n1 cardQuestion remained');
  assert(getScrollOffset(scrollKey.cardResponse('n1', 0)) === 0, 'n1 cardResponse v0 remained');
  assert(getScrollOffset(scrollKey.cardResponse('n1', 2)) === 0, 'n1 cardResponse v2 remained');
  assert(getScrollOffset(scrollKey.panelMain('n1')) === 0, 'n1 panelMain remained');
  assert(getScrollOffset(scrollKey.panelQuestion('n1')) === 0, 'n1 panelQuestion remained');
  assert(getScrollOffset(scrollKey.contentBody('n1')) === 0, 'n1 contentBody remained');
  assert(getScrollOffset(scrollKey.contentLink('n1')) === 0, 'n1 contentLink remained');

  assert(getScrollOffset(scrollKey.cardQuestion('n10')) === 55, 'n10 cardQuestion was wrongly cleared');
  assert(getScrollOffset(scrollKey.cardResponse('n10', 0)) === 210, 'n10 cardResponse was wrongly cleared');
  assert(getScrollOffset(scrollKey.panelMain('n10')) === 410, 'n10 panelMain was wrongly cleared');
  assert(getScrollOffset(scrollKey.panelMain('n2')) === 190, 'n2 panelMain was wrongly cleared');

  clearNodesScrollOffsets(new Set(['n10', 'n2']));
  assert(getScrollOffset(scrollKey.cardResponse('n10', 0)) === 0, 'n10 not cleared by batch');
  assert(getScrollOffset(scrollKey.panelMain('n2')) === 0, 'n2 not cleared by batch');
});

await test('shiftVersionScrollOffsets deletes removed index, shifts higher indices down, and isolates siblings', () => {
  setScrollOffset(scrollKey.cardResponse('n1', 0), 100);
  setScrollOffset(scrollKey.cardResponse('n1', 1), 200);
  setScrollOffset(scrollKey.cardResponse('n1', 2), 300);
  setScrollOffset(scrollKey.panelMain('n1'), 450);
  setScrollOffset(scrollKey.cardResponse('n2', 1), 999);

  shiftVersionScrollOffsets('n1', 1);

  assert(getScrollOffset(scrollKey.cardResponse('n1', 0)) === 100, 'v0 changed unexpectedly');
  assert(getScrollOffset(scrollKey.cardResponse('n1', 1)) === 300, 'v2 did not shift down to v1');
  assert(getScrollOffset(scrollKey.cardResponse('n1', 2)) === 0, 'old v2 key not cleared');
  assert(getScrollOffset(scrollKey.panelMain('n1')) === 450, 'panelMain should not shift on deleteVersion');
  assert(getScrollOffset(scrollKey.cardResponse('n2', 1)) === 999, 'sibling n2 version shifted unexpectedly');

  shiftVersionScrollOffsets('n1', 0);
  assert(getScrollOffset(scrollKey.cardResponse('n1', 0)) === 300, 'v1 did not shift down to v0');
  assert(getScrollOffset(scrollKey.cardResponse('n1', 1)) === 0, 'old v1 key not cleared');
});

// Store-slice integration test: bundle createLlmSlice + real scroll-memory.ts in one module graph
const llmSrc = join(ROOT, 'src/store/slices/llm.ts');
const scrollMemSrc = join(ROOT, 'src/lib/scroll-memory.ts');
const LLM_STUBS = {
  utils: `
    let seq = 0;
    export const generateId = () => 'merged-' + (++seq);
  `,
  layout: `
    export const placeNewNodes = (nodes) => nodes;
    export const deleteCachedWorkHeights = (ids) => {
      (globalThis.__deletedWorkHeights ??= []).push(...ids);
    };
  `,
  'context-builder': `
    export const buildContext = () => ({ messages: [], images: [], sources: [] });
    export const resolveExplicitRole = () => undefined;
    export const applyRoleOverride = (m) => m;
  `,
  streaming: `
    export const activeAbortControllers = new Map();
    export const autoRunCounts = new Map();
    export const runNodeGeneration = async (_set, _get, _id, opts) => {
      await opts?.onSuccess?.();
    };
    export const triggerParadigmCascade = () => {};
  `,
  'ui-store': `
    export const useUiStore = { getState: () => ({ webSearchEnabled: false, scholarSearchEnabled: false }) };
    export const toast = () => '';
    export const recallSnapshot = () => ({});
  `,
  'stale-judge': `export const shownStaleIds = () => new Set();`,
  i18n: `export const t = (k) => k; export const fmt = (s) => s;`,
  'condense-guard': `export const condenseGuard = () => false;`,
  notebook: `export const isNotebook = () => false; export const notebookContext = () => [];`,
  canonical: `
    export const unsubscribeOrphanedSessions = () => {
      globalThis.__unsubscribedCount = (globalThis.__unsubscribedCount ?? 0) + 1;
    };
  `,
};

const llmBundle = await build({
  stdin: {
    contents: `
      import { create } from 'zustand';
      import { createLlmSlice } from ${JSON.stringify(llmSrc)};
      import * as scrollMemory from ${JSON.stringify(scrollMemSrc)};
      import { activeAbortControllers } from '../streaming';
      export { scrollMemory, activeAbortControllers };
      export const makeLlmStore = (nodes, edges) => create((set, get, api) => ({
        ...createLlmSlice(set, get, api),
        nodes,
        edges,
        selectedNodeId: null,
        selectedNodeIds: [],
        pushHistory: () => {},
        logEvent: () => {},
      }));
    `,
    resolveDir: join(ROOT, 'src/store/slices'),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent',
  define: { 'import.meta.env.VITE_API_BASE': '""', 'import.meta.env.DEV': 'false' },
  plugins: [{
    name: 'llm-stubs',
    setup(b) {
      b.onResolve(
        { filter: /(utils|layout|context-builder|streaming|ui-store|stale-judge|i18n|condense-guard|notebook|atlas\/canonical)$/ },
        (a) => ({ path: a.path.split('/').pop(), namespace: 'llm-stub' }),
      );
      b.onLoad({ filter: /.*/, namespace: 'llm-stub' }, (a) => ({
        contents: LLM_STUBS[a.path],
        loader: 'js',
      }));
    },
  }],
});

const llmMod = await import(`data:text/javascript;base64,${Buffer.from(llmBundle.outputFiles[0].contents).toString('base64')}`);
const { makeLlmStore, scrollMemory: sm, activeAbortControllers } = llmMod;

const mkTestNode = (id, x = 0, y = 0) => ({
  id,
  type: 'thought',
  position: { x, y },
  data: {
    question: `Question ${id}`,
    response: `Response ${id}`,
    responses: [`Response ${id}`],
    responseIndex: 0,
    isCollapsed: false,
    isEditing: false,
    isEditingResponse: false,
    isLoading: false,
    tokenCount: 10,
    highlights: [],
    highlightMode: 'tag',
    attachments: [],
    excludedAttachmentIds: [],
    includedAttachmentIds: [],
    roleMode: 'inherit',
    isRoot: id === 'n1' || id === 'n4',
    isBranch: false,
  },
});
const mkTestEdge = (source, target) => ({
  id: `edge-${source}-${target}`,
  source,
  target,
  type: 'smoothstep',
  data: {},
});

await test('batchMergeSummarize(deleteAfter: true) clears scroll offsets, work heights, and active streams for merged nodes & descendants while preserving unrelated nodes and new merge node', async () => {
  sm.clearAllScrollOffsets();
  globalThis.__deletedWorkHeights = [];
  globalThis.__unsubscribedCount = 0;
  activeAbortControllers.clear();

  const store = makeLlmStore(
    [mkTestNode('n1', 0, 0), mkTestNode('n2', 0, 300), mkTestNode('n3', 0, 600), mkTestNode('n4', 700, 0)],
    [mkTestEdge('n1', 'n2'), mkTestEdge('n2', 'n3')],
  );

  for (const id of ['n1', 'n2', 'n3', 'n4']) {
    sm.setScrollOffset(sm.scrollKey.cardQuestion(id), 45);
    sm.setScrollOffset(sm.scrollKey.cardResponse(id, 0), 210);
    sm.setScrollOffset(sm.scrollKey.panelMain(id), 330);
    sm.setScrollOffset(sm.scrollKey.panelQuestion(id), 75);
  }
  // Seed scroll offset on the next generated merge node ID ('merged-1') as an invariant check
  sm.setScrollOffset(sm.scrollKey.panelMain('merged-1'), 125);

  const acN2 = new AbortController();
  const acN4 = new AbortController();
  activeAbortControllers.set('n2', acN2);
  activeAbortControllers.set('n4', acN4);

  await store.getState().batchMergeSummarize(['n1', 'n2'], true, 'Synthesize branch');
  await new Promise((r) => setTimeout(r, 10));

  const remainingIds = new Set(store.getState().nodes.map((n) => n.id));
  assert(!remainingIds.has('n1') && !remainingIds.has('n2') && !remainingIds.has('n3'), 'Merged nodes and descendants should be removed');
  assert(remainingIds.has('n4') && remainingIds.has('merged-1'), 'Unrelated node n4 and merge node merged-1 should remain');

  for (const removedId of ['n1', 'n2', 'n3']) {
    assert(sm.getScrollOffset(sm.scrollKey.cardQuestion(removedId)) === 0, `${removedId} cardQuestion should be cleared`);
    assert(sm.getScrollOffset(sm.scrollKey.cardResponse(removedId, 0)) === 0, `${removedId} cardResponse should be cleared`);
    assert(sm.getScrollOffset(sm.scrollKey.panelMain(removedId)) === 0, `${removedId} panelMain should be cleared`);
    assert(sm.getScrollOffset(sm.scrollKey.panelQuestion(removedId)) === 0, `${removedId} panelQuestion should be cleared`);
  }

  assert(sm.getScrollOffset(sm.scrollKey.cardQuestion('n4')) === 45, 'Unrelated n4 cardQuestion should be preserved');
  assert(sm.getScrollOffset(sm.scrollKey.cardResponse('n4', 0)) === 210, 'Unrelated n4 cardResponse should be preserved');
  assert(sm.getScrollOffset(sm.scrollKey.panelMain('n4')) === 330, 'Unrelated n4 panelMain should be preserved');
  assert(sm.getScrollOffset(sm.scrollKey.panelQuestion('n4')) === 75, 'Unrelated n4 panelQuestion should be preserved');
  assert(sm.getScrollOffset(sm.scrollKey.panelMain('merged-1')) === 125, 'New merge node scroll offset should be preserved');

  assert(acN2.signal.aborted === true, 'Active abort controller on removed node should be aborted');
  assert(!activeAbortControllers.has('n2'), 'Aborted controller should be removed from activeAbortControllers');
  assert(acN4.signal.aborted === false && activeAbortControllers.has('n4'), 'Unrelated node abort controller should remain intact');

  const deletedHeights = new Set(globalThis.__deletedWorkHeights);
  assert(deletedHeights.has('n1') && deletedHeights.has('n2') && deletedHeights.has('n3'), 'Work heights should be deleted for removed nodes');
  assert(!deletedHeights.has('n4') && !deletedHeights.has('merged-1'), 'Work heights should not be deleted for surviving nodes');
  assert(globalThis.__unsubscribedCount >= 1, 'Orphaned canonical sessions should be unsubscribed');
});

await test('batchMergeSummarize(deleteAfter: false) preserves scroll offsets for merged nodes and descendants', async () => {
  sm.clearAllScrollOffsets();
  globalThis.__deletedWorkHeights = [];
  activeAbortControllers.clear();

  const store = makeLlmStore(
    [mkTestNode('n1', 0, 0), mkTestNode('n2', 0, 300), mkTestNode('n3', 0, 600)],
    [mkTestEdge('n1', 'n2'), mkTestEdge('n2', 'n3')],
  );

  for (const id of ['n1', 'n2', 'n3']) {
    sm.setScrollOffset(sm.scrollKey.cardQuestion(id), 50);
    sm.setScrollOffset(sm.scrollKey.cardResponse(id, 0), 220);
    sm.setScrollOffset(sm.scrollKey.panelMain(id), 340);
    sm.setScrollOffset(sm.scrollKey.panelQuestion(id), 80);
  }

  await store.getState().batchMergeSummarize(['n1', 'n2'], false, 'Keep originals');

  const ids = new Set(store.getState().nodes.map((n) => n.id));
  assert(ids.has('n1') && ids.has('n2') && ids.has('n3') && ids.has('merged-2'), 'Originals, descendant, and merge node should all remain');

  for (const id of ['n1', 'n2', 'n3']) {
    assert(sm.getScrollOffset(sm.scrollKey.cardQuestion(id)) === 50, `${id} cardQuestion should remain`);
    assert(sm.getScrollOffset(sm.scrollKey.cardResponse(id, 0)) === 220, `${id} cardResponse should remain`);
    assert(sm.getScrollOffset(sm.scrollKey.panelMain(id)) === 340, `${id} panelMain should remain`);
    assert(sm.getScrollOffset(sm.scrollKey.panelQuestion(id)) === 80, `${id} panelQuestion should remain`);
  }
  assert(globalThis.__deletedWorkHeights.length === 0, 'deleteCachedWorkHeights should not run when deleteAfter is false');
});

console.log(failures ? `\n${failures} failing` : '\nall passed');
process.exit(failures ? 1 : 0);
