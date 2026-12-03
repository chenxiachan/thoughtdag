import type { ThoughtNode, ThoughtEdge, ThoughtData } from '../types';
import { getDescendantIds } from './graph';
import { COLLAPSED_LAYOUT_HEIGHT, LAYOUT_COL_WIDTH, LAYOUT_H_GAP, LAYOUT_V_GAP, NODE_CSS_WIDTH, QUESTION_MAX_HEIGHT } from './constants';
import { activeSummary, awaitingInput } from '../utils';

// Module-level shared semantic zoom tier (synced from ZoomTierTag via
// useSyncExternalStore so viewport-culled ThoughtNodes remounted inside
// hysteresis bands always read the active tier synchronously without touching React
// context or importing React here).
export type SharedZoomTier = 'work' | 'map' | 'glyph';
let sharedZoomTier: SharedZoomTier = 'work';
const zoomTierListeners = new Set<() => void>();

export function getSharedZoomTier(): SharedZoomTier {
  return sharedZoomTier;
}

export function setSharedZoomTier(tier: SharedZoomTier): void {
  if (sharedZoomTier === tier) return;
  sharedZoomTier = tier;
  for (const listener of zoomTierListeners) listener();
}

export function subscribeSharedZoomTier(listener: () => void): () => void {
  zoomTierListeners.add(listener);
  return () => { zoomTierListeners.delete(listener); };
}

// Module-level work-tier height caches (survives viewport culling / zoom changes
// without writing transient UI state into Zustand / IndexedDB).
// Multi-slot LRU per nodeId keeps recent workHeightSignatures (e.g. S0 before
// editing to S1) so zoomed-out undo() restores S0's exact cached work height.
const WORK_HEIGHT_CACHE_SLOTS = 8;
const workHeightCache = new Map<string, Map<string, number>>();
const expandedHeightCache = new Map<string, { sig: string; height: number }>();

/**
 * Structural content signature for a ThoughtNode's work-tier height.
 * Deliberately excludes selection, panelOwnsComposer, isCollapsed, and edit
 * flags so clicking/deselecting or collapsing does not invalidate the cached
 * expanded work-tier height.
 */
export function workHeightSignature(d: ThoughtData): string {
  const q = d.question || '';
  const r = d.response || '';
  const qBreaks = (q.match(/\n/g)?.length ?? 0);
  const rBreaks = (r.match(/\n/g)?.length ?? 0);
  const showSummary = !!activeSummary(d) && r.length > 400 && !d.isLoading && !d.isEditingResponse ? 1 : 0;
  const hasReasoning = d.reasonings?.[d.responseIndex] ? 1 : 0;
  return [
    q.length,
    qBreaks,
    r.length,
    rBreaks,
    d.responseIndex,
    showSummary,
    d.stepKind ?? '',
    d.isLoading ? 1 : 0,
    d.generationFailed ? 1 : 0,
    d.highlights?.length ?? 0,
    d.references?.length ?? 0,
    d.branchContext ? 1 : 0,
    d.attachments?.length ?? 0,
    d.pendingApprovals?.length ?? 0,
    d.agentTrace?.length ?? 0,
    hasReasoning,
    d.condensedFrom?.length ? 1 : 0,
  ].join(':');
}

export function setCachedWorkHeight(id: string, height: number, sig: string, preserveMax = false): void {
  if (!(height > 0) || !Number.isFinite(height)) return;
  let slots = workHeightCache.get(id);
  if (!slots) {
    slots = new Map<string, number>();
    workHeightCache.set(id, slots);
  }
  const prev = slots.get(sig);
  const nextH = preserveMax && prev !== undefined ? Math.max(prev, height) : height;
  if (slots.has(sig)) slots.delete(sig);
  slots.set(sig, nextH);
  while (slots.size > WORK_HEIGHT_CACHE_SLOTS) {
    const oldest = slots.keys().next().value;
    if (oldest === undefined) break;
    slots.delete(oldest);
  }
}

export function getCachedWorkHeight(id: string, sig: string): number | undefined {
  return workHeightCache.get(id)?.get(sig);
}

export function saveExpandedHeight(id: string, sig: string, height: number): void {
  if (!(height > 0) || !Number.isFinite(height)) return;
  expandedHeightCache.set(id, { sig, height });
}

export function consumeExpandedHeight(id: string, sig: string): number | undefined {
  const entry = expandedHeightCache.get(id);
  if (!entry || entry.sig !== sig) return undefined;
  expandedHeightCache.delete(id);
  return entry.height;
}

export function deleteCachedWorkHeights(ids: Iterable<string>): void {
  for (const id of ids) {
    workHeightCache.delete(id);
    expandedHeightCache.delete(id);
  }
}

/** Shared zoom-folding predicate for ThoughtNode and App dimension guards. */
export function isZoomedOutThought(
  data: Pick<ThoughtData, 'stepKind' | 'question' | 'response' | 'isLoading' | 'generationFailed' | 'pendingApprovals' | 'isCollapsed'>,
  zoomTier: 'work' | 'map' | 'glyph',
  runLocked = false,
): boolean {
  if (zoomTier === 'work') return false;
  if (data.isCollapsed) return true;
  if (awaitingInput(data) !== null) return false;
  const hasOpenQuestion = !!data.isLoading && (data.pendingApprovals ?? []).some((p) => !p.answered);
  if (hasOpenQuestion) return false;
  const isParadigmNode = data.stepKind === 'human' || data.stepKind === 'prompt';
  if (isParadigmNode && runLocked) return false;
  return true;
}

// Estimated rendered height of a node — fallback when React Flow hasn't
// measured the DOM yet (fresh nodes) and for collapse shifting. Every
// variable region of the card is height-capped in CSS (question scrolls at
// 180px, the answer at 400px), so the estimate caps each part the same way
// — an uncapped formula here would keep spreading nodes for content the
// card no longer grows for.
export function estimateNodeHeight(node: ThoughtNode): number {
  const d = node.data;
  if (d.isCollapsed) return COLLAPSED_LAYOUT_HEIGHT;

  const branchH = d.branchContext ? 54 : 0;
  const highlightsH = (d.highlights?.length ?? 0) * 26;
  const insightH = (d.attachments?.length ?? 0) > 0 ? 30 : 0;
  const awaiting = awaitingInput(d);

  if (awaiting) {
    const base = awaiting === 'human' ? 260 : 210;
    return base + branchH + highlightsH;
  }

  const q = d.question || '';
  const qLines = (q.match(/\n/g)?.length ?? 0) + 1;
  // Calibrated against measured DOM heights: CJK markdown renders ~1px per
  // char before the 180px/400px CSS caps, while explicit line breaks expand
  // short multiline content faster than raw char count.
  const questionH = Math.min(QUESTION_MAX_HEIGHT, Math.max(36 + q.length / 1.2, qLines * 22 + 12));

  if (d.stepKind === 'human') {
    const estimated = 155 + questionH + highlightsH + branchH + insightH;
    return Math.max(220, Math.min(520, estimated));
  }

  const r = d.response || '';
  const summary = activeSummary(d);
  const showSummary = !!summary && r.length > 400 && !d.isLoading && !d.isEditingResponse;

  let responseH = 0;
  let chromeH = 215;
  if (d.isLoading) {
    chromeH = 125;
    if (d.pendingApprovals?.length) {
      responseH = Math.min(400, d.pendingApprovals.length * 160);
    } else if (d.agentTrace?.length && (!r || d.restreaming)) {
      responseH = Math.min(260, d.agentTrace.length * 42 + (d.reasoning ? 102 : 0));
    } else if (r && !d.restreaming) {
      responseH = Math.min(180, 40 + r.length / 1.2) + (d.reasoning ? 102 : 0);
    } else if (d.reasoning) {
      responseH = Math.min(140, 40 + d.reasoning.length / 1.5);
    } else {
      responseH = 28;
    }
  } else if (showSummary) {
    responseH = Math.min(140, 48 + (summary?.length ?? 0) / 1.1);
  } else {
    const rLines = (r.match(/\n/g)?.length ?? 0) + 1;
    responseH = r ? Math.min(400, Math.max(r.length / 1.05, rLines * 24)) : 0;
  }

  const refsH = (d.references?.length ?? 0) > 0 && !d.isLoading && !d.isEditingResponse ? 28 : 0;
  const reasoningH = !showSummary && !d.isLoading && !d.isEditingResponse && d.reasonings?.[d.responseIndex] ? 26 : 0;
  const failedH = d.generationFailed && !d.isLoading ? 48 : 0;

  const estimated = chromeH + questionH + responseH + highlightsH + insightH + branchH + refsH + reasoningH + failedH;
  return Math.max(260, Math.min(1020, estimated));
}

// Height used for layout: collapsed nodes always use COLLAPSED_LAYOUT_HEIGHT so
// stale pre-collapse measurements never leak into layout or toggleCollapse;
// expanded nodes use the largest of cached work height, measured height, and
// estimateNodeHeight.
export function nodeHeight(node: ThoughtNode): number {
  if (node.data.isCollapsed) return COLLAPSED_LAYOUT_HEIGHT;
  const cached = getCachedWorkHeight(node.id, workHeightSignature(node.data));
  return Math.max(cached ?? node.measured?.height ?? 0, estimateNodeHeight(node));
}

/**
 * When a non-collapsed ThoughtNode grows in work tier (e.g. an awaiting input
 * block receives an answer or an expanded card exceeds its estimate), push down
 * colliding direct structural children (< 12px clearance) and their structural
 * descendants, preserving vertical chain alignment.
 */
export function reconcileChildCollisions(
  nodes: ThoughtNode[],
  edges: ThoughtEdge[],
  grownNodeId: string,
  newHeight: number,
): ThoughtNode[] {
  const parent = nodes.find((n) => n.id === grownNodeId);
  if (!parent || parent.data.isCollapsed) return nodes;
  if (['note', 'file', 'link', 'frame'].includes(parent.data.stepKind ?? '')) return nodes;

  const contentIds = new Set(
    nodes.filter((n) => ['note', 'file', 'link', 'frame'].includes(n.data.stepKind ?? '')).map((n) => n.id),
  );
  const structuralEdges = edges.filter(
    (e) => !e.data?.isCrossLink && !contentIds.has(e.source) && !contentIds.has(e.target),
  );
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const directChildren = structuralEdges
    .filter((e) => e.source === grownNodeId && !e.data?.isBranchFromSelection)
    .map((e) => byId.get(e.target))
    .filter((c): c is ThoughtNode => !!c && !contentIds.has(c.id));

  if (directChildren.length === 0) return nodes;

  const parentBottom = parent.position.y + newHeight;
  const targetY = parentBottom + LAYOUT_V_GAP;
  const shifts = new Map<string, number>();

  for (const child of directChildren) {
    const horizOverlap =
      child.position.x < parent.position.x + NODE_CSS_WIDTH &&
      child.position.x + NODE_CSS_WIDTH > parent.position.x;
    if (!horizOverlap) continue;
    if (child.position.y >= parent.position.y && child.position.y < parentBottom + 12) {
      const delta = targetY - child.position.y;
      if (delta <= 0) continue;
      shifts.set(child.id, Math.max(shifts.get(child.id) ?? 0, delta));
      for (const dId of new Set(getDescendantIds(child.id, structuralEdges))) {
        shifts.set(dId, Math.max(shifts.get(dId) ?? 0, delta));
      }
    }
  }

  if (shifts.size === 0) return nodes;

  return nodes.map((n) => {
    const delta = shifts.get(n.id);
    return delta ? { ...n, position: { ...n.position, y: n.position.y + delta } } : n;
  });
}

/**
 * When a non-collapsed ThoughtNode shrinks (e.g. showSummaryCard replaces a
 * tall streamed response after reconcileChildCollisions pushed children down),
 * pull previously pushed direct structural children (and their structural
 * descendants) back up toward their pre-push y, capped below the parent's new
 * bottom + LAYOUT_V_GAP (and any other continued parents) and never above prePushY.
 */
export function restoreReconciledChildren(
  nodes: ThoughtNode[],
  edges: ThoughtEdge[],
  shrunkNodeId: string,
  newHeight: number,
  pushedPreY: ReadonlyMap<string, number>,
): { nodes: ThoughtNode[]; remainingPreY: Map<string, number> } {
  const remainingPreY = new Map(pushedPreY);
  const parent = nodes.find((n) => n.id === shrunkNodeId);
  if (!parent || parent.data.isCollapsed || pushedPreY.size === 0) {
    return { nodes, remainingPreY };
  }
  if (['note', 'file', 'link', 'frame'].includes(parent.data.stepKind ?? '')) {
    return { nodes, remainingPreY };
  }

  const contentIds = new Set(
    nodes.filter((n) => ['note', 'file', 'link', 'frame'].includes(n.data.stepKind ?? '')).map((n) => n.id),
  );
  const structuralEdges = edges.filter(
    (e) => !e.data?.isCrossLink && !contentIds.has(e.source) && !contentIds.has(e.target),
  );
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const directChildren = structuralEdges
    .filter((e) => e.source === shrunkNodeId && !e.data?.isBranchFromSelection)
    .map((e) => byId.get(e.target))
    .filter((c): c is ThoughtNode => !!c && !contentIds.has(c.id));

  if (directChildren.length === 0) {
    remainingPreY.clear();
    return { nodes, remainingPreY };
  }

  const minChildY = parent.position.y + newHeight + LAYOUT_V_GAP;
  const directDesired = new Map<string, number>();

  for (const child of directChildren) {
    const prePushY = remainingPreY.get(child.id);
    if (prePushY === undefined) continue;

    const horizOverlap =
      child.position.x < parent.position.x + NODE_CSS_WIDTH &&
      child.position.x + NODE_CSS_WIDTH > parent.position.x;
    if (!horizOverlap) {
      remainingPreY.delete(child.id);
      continue;
    }

    const targetY = Math.max(prePushY, minChildY);
    const delta = child.position.y > targetY + 0.5 ? targetY - child.position.y : 0;
    directDesired.set(child.id, delta);
  }

  if (directDesired.size === 0) {
    return { nodes, remainingPreY };
  }

  // Collect affected subgraph (direct pushed children + all structural descendants) safely
  const adj = new Map<string, string[]>();
  for (const e of structuralEdges) {
    let list = adj.get(e.source);
    if (!list) {
      list = [];
      adj.set(e.source, list);
    }
    list.push(e.target);
  }

  const subgraphIds = new Set<string>(directDesired.keys());
  const bfsQueue = [...subgraphIds];
  while (bfsQueue.length > 0) {
    const u = bfsQueue.shift()!;
    for (const v of adj.get(u) ?? []) {
      if (v !== shrunkNodeId && !subgraphIds.has(v)) {
        subgraphIds.add(v);
        bfsQueue.push(v);
      }
    }
  }

  // Topological sort across subgraphIds (with cycle-safe fallback)
  const inDegree = new Map<string, number>();
  const subParents = new Map<string, string[]>();
  const subAdj = new Map<string, string[]>();
  for (const id of subgraphIds) {
    inDegree.set(id, 0);
    subParents.set(id, []);
    subAdj.set(id, []);
  }
  for (const e of structuralEdges) {
    if (subgraphIds.has(e.source) && subgraphIds.has(e.target)) {
      subAdj.get(e.source)!.push(e.target);
      subParents.get(e.target)!.push(e.source);
      inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1);
    }
  }

  const topoQueue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) topoQueue.push(id);
  }
  const topoOrder: string[] = [];
  while (topoQueue.length > 0) {
    const u = topoQueue.shift()!;
    topoOrder.push(u);
    for (const v of subAdj.get(u) ?? []) {
      const nextDeg = (inDegree.get(v) ?? 0) - 1;
      inDegree.set(v, nextDeg);
      if (nextDeg === 0) topoQueue.push(v);
    }
  }
  if (topoOrder.length < subgraphIds.size) {
    const seen = new Set(topoOrder);
    for (const id of subgraphIds) {
      if (!seen.has(id)) topoOrder.push(id);
    }
  }

  // Propagate upward shifts in topological order, clamping every node against external parents' floors
  const finalDelta = new Map<string, number>();
  let hasShift = false;
  for (const id of topoOrder) {
    const node = byId.get(id);
    if (!node) {
      finalDelta.set(id, 0);
      continue;
    }

    let desired = -Infinity;
    const direct = directDesired.get(id);
    if (direct !== undefined) {
      desired = Math.max(desired, direct);
    }
    for (const pId of subParents.get(id) ?? []) {
      const pDelta = finalDelta.get(pId);
      if (pDelta !== undefined) {
        desired = Math.max(desired, pDelta);
      }
    }

    let otherParentsFloor = -Infinity;
    for (const e of structuralEdges) {
      if (e.target !== id || e.source === shrunkNodeId || subgraphIds.has(e.source)) continue;
      const other = byId.get(e.source);
      if (!other) continue;
      const floor = e.data?.isBranchFromSelection
        ? other.position.y
        : other.position.y + nodeHeight(other) + LAYOUT_V_GAP;
      otherParentsFloor = Math.max(otherParentsFloor, floor);
    }

    const rawDelta = desired === -Infinity ? 0 : Math.min(0, Math.max(desired, otherParentsFloor - node.position.y));
    const appliedDelta = rawDelta < -0.5 ? rawDelta : 0;
    finalDelta.set(id, appliedDelta);
    if (appliedDelta !== 0) hasShift = true;

    const prePushY = remainingPreY.get(id);
    if (prePushY !== undefined && direct !== undefined && node.position.y + appliedDelta <= prePushY + 0.5) {
      remainingPreY.delete(id);
    }
  }

  if (!hasShift) return { nodes, remainingPreY };

  const updated = nodes.map((n) => {
    const delta = finalDelta.get(n.id);
    return delta ? { ...n, position: { ...n.position, y: n.position.y + delta } } : n;
  });
  return { nodes: updated, remainingPreY };
}

/**
 * Column-Tree layout with collision resolution.
 *
 * Pass 1 — Column assignment:
 *   - Each continuation chain (first non-branch child) inherits the parent's column.
 *   - Additional children (explore / duplicate / distill / regenerate siblings)
 *     are assigned to the next available column to the right.
 *   - Multiple roots each get their own column group.
 *
 * Pass 2 — Vertical positioning:
 *   - Within a column, nodes are placed top-to-bottom in chain order.
 *   - A branch child's y aligns with (or slightly below) its parent's y.
 *
 * Pass 3 — Collision detection & nudge:
 *   - Sort all nodes by y, then by column.
 *   - Any overlap (bbox intersection + padding) pushes the lower node down.
 *   - Iterates until stable (max 5 passes).
 */
/** Legacy mirrors (imported before importer notes became annotations)
 *  wired notes INTO the chain — prev→note→turn — which severs the chain
 *  for layout and no relayout can fix it. Heal the wiring: incoming
 *  edges of a provenance-stamped note re-aim at the turn it annotates,
 *  the note keeps only its outgoing annotation edge. Idempotent; user
 *  notes (no provenance) are untouched. */
export function healLegacyNoteEdges(nodes: ThoughtNode[], edges: ThoughtEdge[]): ThoughtEdge[] {
  const legacy = nodes.filter((n) => n.data.stepKind === 'note' && n.data.importSource
    && edges.some((e) => e.target === n.id));
  if (legacy.length === 0) return edges;
  let out = [...edges];
  for (const note of legacy) {
    const incoming = out.filter((e) => e.target === note.id);
    const onward = out.find((e) => e.source === note.id);
    out = out.filter((e) => e.target !== note.id);
    if (!onward) continue;
    for (const inc of incoming) {
      if (!out.some((e) => e.source === inc.source && e.target === onward.target)) {
        out.push({ ...inc, target: onward.target });
      }
    }
  }
  return out;
}

export function autoLayout(allNodes: ThoughtNode[], allEdges: ThoughtEdge[]): ThoughtNode[] {
  if (allNodes.length === 0) return allNodes;
  // Content nodes (notes / files) are user-arranged material: layout never
  // moves them and their edges don't shape the column tree. A node whose
  // only parent is a content node simply roots its own chain.
  const contentIds = new Set(
    allNodes.filter((n) => ['note', 'file', 'link', 'frame'].includes(n.data.stepKind ?? '')).map((n) => n.id)
  );
  const nodes = allNodes.filter((n) => !contentIds.has(n.id));
  const edges = allEdges.filter((e) => !contentIds.has(e.source) && !contentIds.has(e.target));

  const NODE_WIDTH = LAYOUT_COL_WIDTH;
  const H_GAP = LAYOUT_H_GAP;
  const V_GAP = LAYOUT_V_GAP;
  const V_PAD = 24; // extra vertical padding for collision

  // --- Structural edges (no cross-links) ---
  // Structural edges drive the column tree. Cross-links normally don't —
  // BUT if a node's ONLY incoming edge is a cross-link (user deleted the
  // original edge and re-wired by dragging), that link IS its parent chain:
  // adopt it so the node still stacks below its arrow-parent instead of
  // being treated as a detached root. Watch edges are never adopted.
  const structuralEdges = edges.filter((e) => !e.data?.isCrossLink);
  const hasStructuralParent = new Set(structuralEdges.map((e) => e.target));
  for (const e of edges) {
    if (e.data?.isCrossLink && !e.data?.isWatch && !hasStructuralParent.has(e.target)) {
      structuralEdges.push(e);
      hasStructuralParent.add(e.target);
    }
  }
  const targetIds = new Set(structuralEdges.map((e) => e.target));
  const roots = nodes.filter((n) => !targetIds.has(n.id));

  const structuralParents = new Map<string, string[]>();
  for (const e of structuralEdges) {
    const list = structuralParents.get(e.target) || [];
    list.push(e.source);
    structuralParents.set(e.target, list);
  }

  // ── Material anchors ──
  // Layout never moves content nodes, but chains GROWN FROM them must obey
  // the arrow grammar: the child starts BELOW its material, roughly under
  // it — not at the canvas top as a free root. (Fixes questions asked from
  // the reader appearing above their file node.)
  const materialAnchors = new Map<string, { x: number; y: number }>();
  const perMaterialCount = new Map<string, number>();
  for (const root of roots) {
    const mats = allEdges
      .filter((e) => e.target === root.id && !e.data?.isCrossLink && contentIds.has(e.source))
      .map((e) => allNodes.find((n) => n.id === e.source))
      .filter((m): m is ThoughtNode => !!m);
    if (mats.length === 0) continue;
    // The chain starts below the LOWEST material, or it collides with the one
    // that hangs furthest down; it takes that same card's x, so the chain
    // hangs from one document and reads as a line rather than floating at the
    // centroid of a row of papers (tried once, #20).
    const lowest = mats.reduce((a, b) =>
      a.position.y + nodeHeight(a) > b.position.y + nodeHeight(b) ? a : b);
    const k = perMaterialCount.get(lowest.id) ?? 0;
    perMaterialCount.set(lowest.id, k + 1);
    materialAnchors.set(root.id, {
      x: lowest.position.x - 60 + k * (LAYOUT_COL_WIDTH + LAYOUT_H_GAP),
      y: lowest.position.y + nodeHeight(lowest) + LAYOUT_V_GAP,
    });
  }

  const childrenMap = new Map<string, string[]>();
  for (const edge of structuralEdges) {
    const list = childrenMap.get(edge.source) || [];
    list.push(edge.target);
    childrenMap.set(edge.source, list);
  }

  // Being explored out is a property of the EDGE, not of the node: a node can
  // be explored out of one parent and continue plainly from another, and to
  // that second parent it is an ordinary continuation.
  const edgeKey = (parent: string, child: string) => `${parent}\u0000${child}`;
  const exploreEdges = new Set(
    edges
      .filter((e) => e.data?.isBranchFromSelection)
      .map((e) => edgeKey(e.source, e.target))
  );

  // Classify children into 3 types:
  // 1. Continuation — first non-explore child, inherits parent column
  // 2. Regenerate siblings — other non-explore children, columns adjacent to parent
  // 3. Explore branches — explored out of THIS parent, columns further out
  function classifyChildren(parentId: string, claimant: Map<string, string>): {
    continuation: string | null;
    regenerates: string[];
    explores: string[];
  } {
    // A merge is laid out by one parent only; the others still draw their
    // arrow to it, they just no longer decide where it sits.
    const children = (childrenMap.get(parentId) || []).filter(
      (c) => (claimant.get(c) ?? parentId) === parentId
    );
    const nonExplore = children.filter((c) => !exploreEdges.has(edgeKey(parentId, c)));
    const explores = children.filter((c) => exploreEdges.has(edgeKey(parentId, c)));
    return {
      continuation: nonExplore[0] ?? null,
      regenerates: nonExplore.slice(1),
      explores,
    };
  }

  // --- Pass 1: Assign columns ---
  // Anchored chains live in VIRTUAL columns pinned to their material's x —
  // the grid formula never sees them, collision grouping still does.
  const VIRT_BASE = 100000;

  function assignAllColumns(claimant: Map<string, string>) {
    const nodeColumn = new Map<string, number>();
    let nextColumn = 0;
    let nextVirt = VIRT_BASE;
    const colXOverride = new Map<number, number>();
    const colX = (col: number) => colXOverride.get(col) ?? col * (NODE_WIDTH + H_GAP);

    function assignColumns(nodeId: string, col: number) {
      if (nodeColumn.has(nodeId)) return;
      nodeColumn.set(nodeId, col);

      const { continuation, regenerates, explores } = classifyChildren(nodeId, claimant);

      if (continuation) assignColumns(continuation, col);

      // Regenerate siblings: columns immediately adjacent (col+1, col+2, ...).
      // On an ANCHORED chain (virtual column) the sibling must take a fresh
      // virtual column pinned beside the chain — arithmetic on a virtual
      // column id would land in the grid formula at x ≈ 62 million, and
      // feeding it into nextColumn would catapult every later root after it.
      for (let i = 0; i < regenerates.length; i++) {
        let regenCol: number;
        if (col >= VIRT_BASE) {
          regenCol = nextVirt++;
          colXOverride.set(regenCol, colX(col) + (i + 1) * (NODE_WIDTH + H_GAP));
        } else {
          regenCol = col + 1 + i;
          nextColumn = Math.max(nextColumn, regenCol + 1);
        }
        assignColumns(regenerates[i], regenCol);
      }

      // Explore branches: after all regenerate columns (anchored chains keep
      // them beside the chain too, past the sibling columns)
      let exploreOffset = 0;
      for (const ec of explores) {
        let exploreCol: number;
        if (col >= VIRT_BASE) {
          exploreCol = nextVirt++;
          colXOverride.set(exploreCol, colX(col) + (regenerates.length + 1 + exploreOffset) * (NODE_WIDTH + H_GAP));
          exploreOffset++;
        } else {
          exploreCol = nextColumn;
          nextColumn++;
        }
        assignColumns(ec, exploreCol);
      }
    }

    for (const root of roots) {
      const anchor = materialAnchors.get(root.id);
      if (anchor) {
        const virtCol = nextVirt++;
        colXOverride.set(virtCol, anchor.x);
        assignColumns(root.id, virtCol);
      } else {
        const rootCol = nextColumn;
        nextColumn++;
        assignColumns(root.id, rootCol);
      }
    }

    // A claimant sitting on a chain the walk never reaches would strand the
    // merge with no column at all. Fall back to the median parent that DID get
    // one, and repeat: placing one merge can unlock another below it.
    for (let guard = 0; guard < nodes.length; guard++) {
      let progressed = false;
      for (const node of nodes) {
        if (nodeColumn.has(node.id)) continue;
        const cols = (structuralParents.get(node.id) || [])
          .map((p) => nodeColumn.get(p))
          .filter((c): c is number => c !== undefined)
          .sort((a, b) => a - b);
        if (!cols.length) continue;
        assignColumns(node.id, cols[Math.floor((cols.length - 1) / 2)]);
        progressed = true;
      }
      if (!progressed) break;
    }

    return { nodeColumn, colX };
  }

  // ── Which parent owns a merge ──
  // A conversation has a main line. A node with several parents sits under
  // the parent it was CONTINUED from — the source of the first structural
  // edge that reached it, which is the order a person wires things: the
  // follow-up is asked from one node, the other sources are connected after.
  // Centring the node among its parents (tried once, #20) reads well as a
  // picture and badly as a conversation: the main line vanishes into the
  // middle. Edge order is stable under any permutation of the node array, so
  // the same graph lays out the same way however it arrives. Only a parent the
  // node continues from may own it; one that explored it out stands beside it.
  const claimant = new Map<string, string>();
  for (const [child, ps] of structuralParents) {
    if (ps.length < 2) continue;
    const continued = ps.filter((p) => !exploreEdges.has(edgeKey(p, child)));
    const pool = continued.length ? continued : ps;
    claimant.set(child, pool[0]);
  }
  const { nodeColumn, colX } = assignAllColumns(claimant);

  // --- Pass 2: Vertical positioning ---
  const nodeHeightMap = new Map<string, number>();
  for (const node of nodes) {
    nodeHeightMap.set(node.id, nodeHeight(node));
  }

  const positioned = new Map<string, { x: number; y: number }>();

  // BFS in topological order to assign y
  const visited = new Set<string>();
  const queue: string[] = [...roots.map((r) => r.id)];

  // Roots start at y=0; material-anchored roots start under their material
  for (const rootId of queue) {
    const col = nodeColumn.get(rootId) ?? 0;
    const anchor = materialAnchors.get(rootId);
    positioned.set(rootId, { x: colX(col), y: anchor?.y ?? 0 });
    visited.add(rootId);
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    const parentPos = positioned.get(current)!;
    const parentHeight = nodeHeightMap.get(current) || 220;

    const { continuation, regenerates, explores } = classifyChildren(current, claimant);

    if (continuation && !visited.has(continuation)) {
      visited.add(continuation);
      const col = nodeColumn.get(continuation) ?? 0;
      positioned.set(continuation, {
        x: colX(col),
        y: parentPos.y + parentHeight + V_GAP,
      });
      queue.push(continuation);
    }

    // Regenerate siblings: same y as continuation (they're alternative answers)
    const continuationY = parentPos.y + parentHeight + V_GAP;
    for (const rc of regenerates) {
      if (visited.has(rc)) continue;
      visited.add(rc);
      const col = nodeColumn.get(rc) ?? 0;
      positioned.set(rc, {
        x: colX(col),
        y: continuationY,
      });
      queue.push(rc);
    }

    // Explore branches: start at parent's y (slight offset for visible edge)
    for (const ec of explores) {
      if (visited.has(ec)) continue;
      visited.add(ec);
      const col = nodeColumn.get(ec) ?? 0;
      positioned.set(ec, {
        x: colX(col),
        y: parentPos.y + parentHeight * 0.25,
      });
      queue.push(ec);
    }
  }

  // Same story for y: a merge reached only through its claimant may still be
  // unplaced. Sit it below the lowest parent that was placed, so the arrow
  // keeps pointing downward instead of the node collapsing to the origin.
  for (let guard = 0; guard < nodes.length; guard++) {
    let progressed = false;
    for (const node of nodes) {
      if (positioned.has(node.id)) continue;
      const ps = (structuralParents.get(node.id) || []).filter((p) => positioned.has(p));
      if (!ps.length) continue;
      const bottom = Math.max(
        ...ps.map((p) => positioned.get(p)!.y + (nodeHeightMap.get(p) || 220))
      );
      positioned.set(node.id, { x: colX(nodeColumn.get(node.id) ?? 0), y: bottom + V_GAP });
      progressed = true;
    }
    if (!progressed) break;
  }

  // Handle any orphan nodes (shouldn't happen, but safety)
  for (const node of nodes) {
    if (!positioned.has(node.id)) {
      positioned.set(node.id, { x: 0, y: 0 });
    }
  }

  // ── A merge clears every parent it reads ──
  // Pass 2 hands a node its y from the single parent that walked to it, so a
  // synthesis could sit level with — or above — the other sources feeding it
  // and the arrow pointed back up the canvas. Whichever parent is chosen, the
  // node belongs below the LOWEST one. Only merges need this (a single-parent
  // chain is already correct by construction), and explore branches are
  // exempt: they are meant to sit alongside their parent, not beneath it.
  for (let pass = 0; pass < 5; pass++) {
    let moved = false;
    for (const node of nodes) {
      const pos = positioned.get(node.id);
      if (!pos) continue;
      const all = (structuralParents.get(node.id) || []).filter((p) => positioned.has(p));
      if (all.length < 2) continue;
      // Two rules, one for each kind of arrow into this node. A parent it
      // CONTINUES from must be cleared entirely. A parent that EXPLORED it out
      // is meant to stand beside it — no clearance owed, but the child must
      // still never float above that parent's top edge.
      const continued = all.filter((p) => !exploreEdges.has(`${p}\u0000${node.id}`));
      const explored = all.filter((p) => exploreEdges.has(`${p}\u0000${node.id}`));
      let floor = -Infinity;
      for (const p of continued) {
        floor = Math.max(floor, positioned.get(p)!.y + (nodeHeightMap.get(p) || 220) + V_GAP);
      }
      for (const p of explored) {
        floor = Math.max(floor, positioned.get(p)!.y);
      }
      if (floor > -Infinity && pos.y < floor) {
        const delta = floor - pos.y;
        pos.y = floor;
        // The whole subtree travels with it, not only the part sharing this
        // column. An explore branch is given a column of its own, so a
        // column-restricted shift left it where it was and the child came to
        // rest above the parent that spawned it. Dedupe first: a descendant
        // reachable by two paths must not be moved twice.
        for (const dId of new Set(getDescendantIds(node.id, structuralEdges))) {
          const dPos = positioned.get(dId);
          if (dPos) dPos.y += delta;
        }
        moved = true;
      }
    }
    if (!moved) break;
  }

  // --- Pass 3: Collision resolution ---
  // Group nodes by column, sort by y within each column, push down overlaps
  const columnNodes = new Map<number, string[]>();
  for (const node of nodes) {
    const col = nodeColumn.get(node.id) ?? 0;
    const list = columnNodes.get(col) || [];
    list.push(node.id);
    columnNodes.set(col, list);
  }

  for (let pass = 0; pass < 5; pass++) {
    let moved = false;

    for (const [, colNodeIds] of columnNodes) {
      // Sort by current y
      colNodeIds.sort((a, b) => (positioned.get(a)!.y) - (positioned.get(b)!.y));

      for (let i = 1; i < colNodeIds.length; i++) {
        const prevId = colNodeIds[i - 1];
        const currId = colNodeIds[i];
        const prevPos = positioned.get(prevId)!;
        const currPos = positioned.get(currId)!;
        const prevHeight = nodeHeightMap.get(prevId) || 220;

        const minY = prevPos.y + prevHeight + V_PAD;
        if (currPos.y < minY) {
          const delta = minY - currPos.y;
          currPos.y = minY;
          moved = true;

          // Push all descendants down too. Not only the ones sharing this
          // column: an explore branch is given a column of its own, and
          // leaving it behind stranded a child above the parent it came from.
          // Dedupe — a descendant reachable by two paths moves once.
          for (const dId of new Set(getDescendantIds(currId, structuralEdges))) {
            const dPos = positioned.get(dId);
            if (dPos) dPos.y += delta;
          }
        }
      }
    }

    if (!moved) break;
  }

  // --- Pass 4: Serpentine fold ---
  // A pure PATH component (every node ≤1 structural child — the shape of
  // an imported session chain) taller than FOLD_HEIGHT wraps into
  // newspaper columns: within a column order and vertical alignment hold
  // (the layout law, extended, not broken — folding a line is not
  // shuffling its words), columns advance in reading order, and
  // zoom-to-fit sees a page instead of a hair. Folding only happens when
  // nothing else occupies the space to the right — a canvas with branches
  // or side material keeps its tall single line rather than colliding.
  // Fold points PREFER chapter boundaries: past 60% of the column budget,
  // a turn annotated by an importer note (compaction) starts a new column,
  // so chapters and columns tend to coincide.
  const FOLD_HEIGHT = 8000;
  const FOLD_COL_GAP = 180; // folded columns breathe wider than branch columns
  // importer-owned notes (provenance-stamped) annotate turns via an edge;
  // those targets are the preferred fold points
  const importerNotes = allNodes.filter((n) => n.data.stepKind === 'note' && n.data.importSource);
  const noteTargets = new Set(
    allEdges.filter((e) => importerNotes.some((n) => n.id === e.source)).map((e) => e.target)
  );
  for (const root of roots) {
    const chain: string[] = [];
    let cur: string | undefined = root.id;
    let pure = true;
    while (cur) {
      chain.push(cur);
      const kids: string[] = childrenMap.get(cur) || [];
      if (kids.length > 1) { pure = false; break; }
      cur = kids[0];
    }
    if (!pure || chain.length < 8) continue;
    const chainSet = new Set(chain);
    const first = positioned.get(chain[0])!;
    const lastId = chain[chain.length - 1];
    const totalH = positioned.get(lastId)!.y + (nodeHeightMap.get(lastId) || 220) - first.y;
    if (totalH <= FOLD_HEIGHT) continue;
    const rightOccupied = nodes.some((n) => !chainSet.has(n.id) && positioned.get(n.id)!.x > first.x + NODE_WIDTH / 2);
    if (rightOccupied) continue;
    let foldCol = 0;
    let y = first.y;
    for (const id of chain) {
      const h = nodeHeightMap.get(id) || 220;
      const used = y - first.y;
      const mustFold = used + h > FOLD_HEIGHT;
      const chapterFold = noteTargets.has(id) && used > FOLD_HEIGHT * 0.6;
      if ((mustFold || chapterFold) && y !== first.y) { foldCol++; y = first.y; }
      const p = positioned.get(id)!;
      p.x = first.x + foldCol * (NODE_WIDTH + FOLD_COL_GAP);
      p.y = y;
      y += h + V_GAP;
    }
  }

  // --- Pass 5: Importer-note placement ---
  // The layout law, refined: USER content (notes, files, frames the user
  // arranged) is never moved — but importer-OWNED notes (provenance-
  // stamped) are the mirror's own annotations, and the mirror may re-seat
  // them on every relayout. Preference order: the gutter left of the turn
  // they annotate → directly above it (a chapter heading when the turn
  // opens a folded column) → stacked above the column top.
  const solidRects = nodes.map((n) => {
    const p = positioned.get(n.id)!;
    return { x: p.x, y: p.y, w: NODE_WIDTH, h: nodeHeightMap.get(n.id) || 220 };
  });
  const NOTE_W = 460;
  const NOTE_H = 130;
  const collides = (x: number, y: number) =>
    solidRects.some((r) => x < r.x + r.w && x + NOTE_W > r.x && y < r.y + r.h && y + NOTE_H > r.y);
  const colTopStacks = new Map<number, number>();
  for (const note of importerNotes) {
    const targetId = allEdges.find((e) => e.source === note.id)?.target;
    const tp = targetId ? positioned.get(targetId) : undefined;
    if (!tp) continue;
    let x = tp.x - 520;
    let y = tp.y;
    if (collides(x, y)) { x = tp.x; y = tp.y - NOTE_H - 40; }
    if (collides(x, y)) {
      const colKey = Math.round(tp.x);
      const colMinY = Math.min(...nodes.filter((n) => Math.round(positioned.get(n.id)!.x) === colKey).map((n) => positioned.get(n.id)!.y));
      const k = colTopStacks.get(colKey) ?? 0;
      colTopStacks.set(colKey, k + 1);
      x = tp.x;
      y = colMinY - NOTE_H - 40 - k * (NOTE_H + 30);
    }
    positioned.set(note.id, { x, y });
  }

  // Frames are not part of the column tree, and layout never touches them:
  // a frame is a region the user drew, and it stays exactly where it was
  // drawn whatever layout does to the nodes. (0.4.15 to 0.5.16 re-wrapped a
  // frame around the members it held before layout; two frames whose
  // members share one conversation tree come out of the column pass
  // interleaved, the re-wrapped frame then spans the other's nodes, and the
  // centre rule hands those nodes over on the next pass, #64.) Nodes that
  // layout moves out of a frame are the user's to re-frame, by dragging the
  // frame.
  return allNodes.map((node) => {
    const pos = positioned.get(node.id);
    return pos ? { ...node, position: pos } : node;
  });
}

/**
 * Seat freshly added nodes and leave every other node where it is. Asking a
 * follow-up, exploring, merging or regenerating used to re-run autoLayout
 * over the whole canvas, which put back every card the user had dragged
 * (the questions hanging from a document jumped under the lowest document).
 * Only the one-click relayout rearranges the canvas now.
 *
 * A new node takes the offset the column tree would give it, measured from
 * where its parent sits NOW: below it for a continuation (below the lowest
 * parent it continues from, for a merge), one column right for a second
 * child, beside it for a branch explored out, under its lowest material for
 * a chain grown from documents, right of the canvas for a new root. If that
 * spot is taken it moves right a column at a time. `newIds` are seated in
 * order, so a batch (fan-out) fills the columns one after another.
 */
export function placeNewNodes(allNodes: ThoughtNode[], allEdges: ThoughtEdge[], newIds: string[]): ThoughtNode[] {
  const pending = new Set(newIds);
  const placed = new Map<string, { x: number; y: number }>();
  const byId = new Map(allNodes.map((n) => [n.id, n]));
  const isContent = (n: ThoughtNode) => ['note', 'file', 'link', 'frame'].includes(n.data.stepKind ?? '');
  const pos = (n: ThoughtNode) => placed.get(n.id) ?? n.position;
  // A parent this very action folded still carries its expanded measurement.
  const footprint = (n: ThoughtNode) => (n.data.isCollapsed ? estimateNodeHeight(n) : nodeHeight(n));
  const STEP = LAYOUT_COL_WIDTH + LAYOUT_H_GAP;
  const PAD = 24;
  const isExplore = (e: ThoughtEdge) => !!e.data?.isBranchFromSelection;

  // Same parent rule as autoLayout: structural edges, or the one reference
  // a re-wired node hangs from; watch edges never place anything.
  const parentEdges = (id: string) => {
    const solid = allEdges.filter((e) => e.target === id && !e.data?.isCrossLink);
    return solid.length ? solid : allEdges.filter((e) => e.target === id && e.data?.isCrossLink && !e.data?.isWatch).slice(0, 1);
  };
  const claimantOf = (id: string) => {
    const ps = parentEdges(id).filter((e) => byId.has(e.source) && !isContent(byId.get(e.source)!));
    return (ps.find((e) => !isExplore(e)) ?? ps[0])?.source;
  };

  for (const id of newIds) {
    const node = byId.get(id);
    if (!node) continue;
    pending.delete(id);
    const others = allNodes.filter((n) => n.id !== id && !pending.has(n.id) && n.data.stepKind !== 'frame');
    const ins = parentEdges(id).filter((e) => byId.has(e.source));
    const thoughtIns = ins.filter((e) => !isContent(byId.get(e.source)!));
    const materials = ins.map((e) => byId.get(e.source)!).filter(isContent);
    let at: { x: number; y: number };
    if (thoughtIns.length) {
      const owner = byId.get(claimantOf(id)!)!;
      const op = pos(owner);
      const below = op.y + footprint(owner) + LAYOUT_V_GAP;
      const ownerEdge = thoughtIns.find((e) => e.source === owner.id)!;
      if (isExplore(ownerEdge)) {
        at = { x: op.x + STEP, y: op.y + footprint(owner) * 0.25 };
      } else {
        const hasContinuation = allEdges.some((e) => e.source === owner.id && e.target !== id && !isExplore(e)
          && !e.data?.isCrossLink && !pending.has(e.target) && claimantOf(e.target) === owner.id);
        if (hasContinuation) {
          at = { x: op.x + STEP, y: below };
        } else {
          // a merge clears every parent it continues from and never rises
          // above one that explored it out
          let y = below;
          for (const e of thoughtIns) {
            const p = byId.get(e.source)!;
            y = Math.max(y, isExplore(e) ? pos(p).y : pos(p).y + footprint(p) + LAYOUT_V_GAP);
          }
          at = { x: op.x, y };
        }
      }
    } else if (materials.length) {
      const lowest = materials.reduce((a, b) => (pos(a).y + footprint(a) > pos(b).y + footprint(b) ? a : b));
      at = { x: pos(lowest).x - 60, y: pos(lowest).y + footprint(lowest) + LAYOUT_V_GAP };
    } else if (others.length) {
      at = {
        x: Math.max(...others.map((n) => pos(n).x + (n.measured?.width ?? n.width ?? LAYOUT_COL_WIDTH))) + LAYOUT_H_GAP,
        y: Math.min(...others.map((n) => pos(n).y)),
      };
    } else {
      at = { x: 0, y: 0 };
    }

    // An answer still to come grows the card by up to its 400px cap.
    const h = footprint(node) + (node.data.response ? 0 : 400);
    const clash = (x: number, y: number) => others.some((o) => {
      const p = pos(o);
      const w = o.measured?.width ?? o.width ?? LAYOUT_COL_WIDTH;
      return x < p.x + w + PAD && x + LAYOUT_COL_WIDTH + PAD > p.x && y < p.y + footprint(o) + PAD && y + h + PAD > p.y;
    });
    for (let guard = 0; guard < 200 && clash(at.x, at.y); guard++) at = { x: at.x + STEP, y: at.y };
    placed.set(id, at);
  }

  return allNodes.map((n) => {
    const p = placed.get(n.id);
    return p ? { ...n, position: p } : n;
  });
}
