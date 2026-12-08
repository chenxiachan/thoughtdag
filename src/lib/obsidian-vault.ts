import { create } from 'zustand';
import type { ThoughtEdge, ThoughtNode } from '../types';
import { IN_OBSIDIAN } from './embedded';
import { buildContentNode } from './content';
import { formatObsidianNote, postToObsidianHost } from './obsidian-bridge';
import { isVaultRelationEdge, walkUpAncestors } from './graph';
import { computeEvidenceCardPosition, findNonOverlappingPos } from './vault-helpers';
import { COLORS } from './constants';
import { countTokens } from '../utils';
import { toast } from './ui-store';
import { useStore } from '../store';
import { t, fmt } from '../i18n';

export type VaultSourceTier = 'L1' | 'L2' | 'L3' | 'unverified' | 'ignore';
export type VaultTierPreset = 'l1-only' | 'l1-l2' | 'all' | 'custom';
export type VaultBackendPref = 'auto' | 'builtin' | 'yolo';
export type VaultActiveBackend = 'builtin-bm25' | 'builtin-hybrid' | 'yolo-hybrid';
export type VaultNeighborRelation = 'outlink' | 'backlink' | 'both' | 'semantic';

export type VaultKnowledgeBaseSourceMode = 'builtin' | 'yolo-mirror';
export type VaultKnowledgeBaseStatus = 'ready' | 'indexing' | 'stale' | 'degraded';

export interface VaultKnowledgeBaseConfig {
  id: string;
  name: string;
  includeFolders: string[];
  excludeFolders: string[];
  tierPreset: VaultTierPreset;
  sourceMode: VaultKnowledgeBaseSourceMode;
  yoloKbId?: string;
  yoloKbIds?: string[];
  writeWhitelistFolders?: string[];
  description?: string;
}

export interface VaultKnowledgeBaseInfo {
  config: VaultKnowledgeBaseConfig;
  active: boolean;
  status: VaultKnowledgeBaseStatus;
  indexedDocs: number;
  vectorChunks: number;
  estimatedMb: number;
  pendingChanges: number;
  lastUpdatedAt: string | null;
  degradedReason?: string | null;
}

export interface VaultRetrievalOptions {
  minSimilarity: number;
  topK: number;
  embeddingConcurrency: number;
  autoUpdateEnabled: boolean;
  autoUpdateDebounceMs?: number;
  indexPdf: boolean;
  yoloQueryTimeoutMs: number;
}

export interface VaultStatus {
  vaultName: string;
  mounted: boolean;
  activeBackend: VaultActiveBackend;
  tierPreset: VaultTierPreset;
  backendPreference: VaultBackendPref;
  activeKbId?: string;
  knowledgeBases?: VaultKnowledgeBaseInfo[];
  activeModelLabel?: string;
  activeModelDimension?: number | null;
  activeModelSource?: 'yolo' | 'builtin-vector' | 'builtin-bm25';
  autoUpdateEnabled?: boolean;
  indexing?: boolean;
  pendingChanges?: number;
  lastUpdatedAt?: string | null;
  indexedCount: number;
  vectorIndexedCount: number;
  cacheBytes: number;
  policyLoaded: boolean;
  policyFileDetected?: boolean;
  policySourcePath: string | null;
  yoloDetected: {
    present: boolean;
    version?: string;
    embeddingModelId?: string;
    embeddingModelName?: string;
    embeddingDimension?: number;
    kbList?: Array<{ id: string; name: string; model?: string }>;
  };
  yoloEnabled: boolean;
  yoloKbId: string;
  degradedReason: string | null;
  defaultWriteFolder: string;
  folders: string[];
  retrieval?: VaultRetrievalOptions;
}

export interface VaultSearchHit {
  path: string;
  title: string;
  lineRange: [number, number];
  page?: number;
  snippet: string;
  score: number;
  sourceTier: VaultSourceTier;
  authorship: string;
  mtime: number;
  backend: 'bm25' | 'vector' | 'yolo' | 'hybrid';
  tags: string[];
}

export interface VaultNeighborHit {
  path: string;
  title: string;
  relation: VaultNeighborRelation;
  sourceTier: VaultSourceTier;
  authorship: string;
  snippet: string;
  score: number;
  mtime: number;
  lineRange: [number, number];
  page?: number;
}

export interface VaultNoteResponse {
  path: string;
  title: string;
  content: string;
  cleanMarkdown: string;
  mtime: number;
  sourceTier: VaultSourceTier;
  authorship: string;
  profileEligible?: boolean;
  fileType?: 'md' | 'pdf';
  page?: number;
  totalPages?: number;
  truncated: boolean;
  tags: string[];
}

export interface SaveVaultNotePayload {
  folder: string;
  fileName: string;
  content: string;
  sourcePaths: string[];
  mode: 'create-new' | 'append-existing';
  targetPath?: string;
}

export type SaveVaultNoteOutcome =
  | { ok: true; path: string; mtime: number; mode: 'create-new' | 'append-existing' }
  | { ok: false; status: number; error: string };

async function vaultGet<T>(path: string): Promise<T> {
  const res = await fetch(path, { method: 'GET' });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as { error?: string };
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

async function vaultPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as { error?: string };
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export function fetchVaultStatus(): Promise<VaultStatus> {
  return vaultGet<VaultStatus>('/api/vault/status');
}

function syncRuntimeBackendState(activeBackend: VaultActiveBackend, degradedReason: string | null): void {
  const cur = useVaultStore.getState().status;
  if (!cur) return;
  if (cur.activeBackend === activeBackend && cur.degradedReason === degradedReason) return;
  useVaultStore.setState((s) =>
    s.status ? { status: { ...s.status, activeBackend, degradedReason } } : s,
  );
}

export async function searchVaultNotes(req: {
  query: string;
  mode?: 'lexical' | 'hybrid' | 'semantic';
  tierPreset?: VaultTierPreset;
  kbId?: string;
  minSimilarity?: number;
  folders?: string[];
  tags?: string[];
  excludePaths?: string[];
  limit?: number;
}): Promise<{ results: VaultSearchHit[]; activeBackend: VaultActiveBackend; degradedReason: string | null }> {
  const res = await vaultPost<{ results: VaultSearchHit[]; activeBackend: VaultActiveBackend; degradedReason: string | null }>(
    '/api/vault/search',
    req,
  );
  syncRuntimeBackendState(res.activeBackend, res.degradedReason);
  return res;
}

export async function fetchVaultNeighbors(req: {
  path: string;
  includeOutlinks?: boolean;
  includeBacklinks?: boolean;
  includeSemantic?: boolean;
  tierPreset?: VaultTierPreset;
  kbId?: string;
  minSimilarity?: number;
  limit?: number;
}): Promise<{ path: string; neighbors: VaultNeighborHit[]; activeBackend: VaultActiveBackend; degradedReason: string | null }> {
  const res = await vaultPost<{ path: string; neighbors: VaultNeighborHit[]; activeBackend: VaultActiveBackend; degradedReason: string | null }>(
    '/api/vault/neighbors',
    req,
  );
  syncRuntimeBackendState(res.activeBackend, res.degradedReason);
  return res;
}

export function fetchVaultNote(notePath: string, page?: number): Promise<VaultNoteResponse> {
  const qs = new URLSearchParams({ path: notePath });
  if (typeof page === 'number' && Number.isFinite(page) && page >= 1) {
    qs.set('page', String(Math.floor(page)));
  }
  return vaultGet<VaultNoteResponse>(`/api/vault/note?${qs.toString()}`);
}

export function checkVaultMtimes(paths: string[]): Promise<Record<string, { exists: boolean; mtime: number }>> {
  return vaultPost('/api/vault/mtime-check', { paths });
}

export function openVaultNote(notePath: string, line?: number, page?: number): Promise<{ ok: true; path: string }> {
  return vaultPost('/api/vault/open', {
    path: notePath,
    ...(typeof line === 'number' ? { line } : {}),
    ...(typeof page === 'number' ? { page } : {}),
  });
}

export async function saveVaultNote(payload: SaveVaultNotePayload): Promise<SaveVaultNoteOutcome> {
  const res = await fetch('/api/vault/save-note', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    path?: string;
    mtime?: number;
    mode?: 'create-new' | 'append-existing';
    error?: string;
  };
  if (!res.ok) {
    return { ok: false, status: res.status, error: data.error || `HTTP ${res.status}` };
  }
  return {
    ok: true,
    path: String(data.path ?? ''),
    mtime: Number(data.mtime ?? Date.now()),
    mode: data.mode ?? payload.mode,
  };
}

export function reindexVault(opts: {
  full?: boolean;
  importPolicy?: boolean;
  action?: 'sync' | 'rebuild' | 'clear' | 'cancel';
}): Promise<VaultStatus> {
  return vaultPost<VaultStatus>('/api/vault/reindex', opts);
}

export function activateKnowledgeBase(kbId: string): Promise<VaultStatus> {
  return vaultPost<VaultStatus>('/api/vault/kbs/activate', { id: kbId });
}

export function importVaultPolicyNow(): Promise<VaultStatus> {
  return vaultPost<VaultStatus>('/api/vault/reindex', { importPolicy: true });
}

export function postVaultPrefsToHost(prefs: {
  tierPreset?: VaultTierPreset;
  backendPreference?: VaultBackendPref;
  activeKbId?: string;
}): void {
  postToObsidianHost({ type: 'thoughtdag:vault-prefs', ...prefs });
}

interface VaultUiState {
  status: VaultStatus | null;
  loading: boolean;
  tierPreset: VaultTierPreset;
  backendPreference: VaultBackendPref;
  activeKbId: string;
  autoRetrieveBeforeAsk: boolean;
  staleByPath: Record<string, { exists: boolean; mtime: number }>;
  quickSearchOpen: boolean;
  expandTargetNodeId: string | null;
  saveBackNodeIds: string[] | null;
  evidenceTarget: { anchorNodeId?: string; initialQuery?: string } | null;
  locateNode: ((nodeId: string) => void) | null;
  setLocateNode: (fn: ((nodeId: string) => void) | null) => void;
  setQuickSearchOpen: (open: boolean) => void;
  setExpandTargetNodeId: (nodeId: string | null) => void;
  setSaveBackNodeIds: (nodeIds: string[] | null) => void;
  setEvidenceTarget: (target: { anchorNodeId?: string; initialQuery?: string } | null) => void;
  setAutoRetrieveBeforeAsk: (on: boolean) => void;
  refreshStatus: () => Promise<VaultStatus | null>;
  setTierPreset: (preset: VaultTierPreset) => void;
  setBackendPreference: (pref: VaultBackendPref) => void;
  setActiveKb: (kbId: string) => Promise<void>;
  importPolicy: () => Promise<void>;
  checkCanvasMtimes: () => Promise<void>;
  triggerReindex: (full?: boolean) => Promise<void>;
}

const AUTO_RETRIEVE_KEY = 'thoughtdag.vaultAutoRetrieve';

export const useVaultStore = create<VaultUiState>((set, get) => ({
  status: null,
  loading: false,
  tierPreset: 'l1-only',
  backendPreference: 'auto',
  activeKbId: 'default',
  autoRetrieveBeforeAsk: (() => {
    try {
      return localStorage.getItem(AUTO_RETRIEVE_KEY) === 'on';
    } catch {
      return false;
    }
  })(),
  staleByPath: {},
  quickSearchOpen: false,
  expandTargetNodeId: null,
  saveBackNodeIds: null,
  evidenceTarget: null,
  locateNode: null,

  setLocateNode: (fn) => set({ locateNode: fn }),
  setQuickSearchOpen: (open) => set({ quickSearchOpen: open }),
  setExpandTargetNodeId: (nodeId) => set({ expandTargetNodeId: nodeId }),
  setSaveBackNodeIds: (nodeIds) => set({ saveBackNodeIds: nodeIds }),
  setEvidenceTarget: (target) => set({ evidenceTarget: target }),

  setAutoRetrieveBeforeAsk: (on) => {
    try {
      localStorage.setItem(AUTO_RETRIEVE_KEY, on ? 'on' : 'off');
    } catch {
      /* ignore */
    }
    set({ autoRetrieveBeforeAsk: on });
  },

  refreshStatus: async () => {
    if (!IN_OBSIDIAN) return null;
    set({ loading: true });
    try {
      const status = await fetchVaultStatus();
      set({
        status,
        loading: false,
        tierPreset: status.tierPreset,
        backendPreference: status.backendPreference,
        activeKbId: status.activeKbId ?? 'default',
      });
      return status;
    } catch {
      set({ loading: false });
      return null;
    }
  },

  setTierPreset: (preset) => {
    set((s) => ({
      tierPreset: preset,
      status: s.status ? { ...s.status, tierPreset: preset } : s.status,
    }));
    postVaultPrefsToHost({ tierPreset: preset });
  },

  setBackendPreference: (pref) => {
    set((s) => ({
      backendPreference: pref,
      status: s.status ? { ...s.status, backendPreference: pref } : s.status,
    }));
    postVaultPrefsToHost({ backendPreference: pref });
  },

  setActiveKb: async (kbId) => {
    if (!IN_OBSIDIAN || !kbId) return;
    set({ loading: true });
    try {
      const status = await activateKnowledgeBase(kbId);
      set({
        status,
        loading: false,
        activeKbId: status.activeKbId ?? kbId,
        tierPreset: status.tierPreset,
        backendPreference: status.backendPreference,
      });
      postVaultPrefsToHost({ activeKbId: kbId });
    } catch (err) {
      set({ loading: false });
      toast('error', err instanceof Error ? err.message : String(err));
    }
  },

  importPolicy: async () => {
    if (!IN_OBSIDIAN) return;
    set({ loading: true });
    try {
      const status = await importVaultPolicyNow();
      set({
        status,
        loading: false,
        activeKbId: status.activeKbId ?? get().activeKbId,
        tierPreset: status.tierPreset,
        backendPreference: status.backendPreference,
      });
      toast('success', t(status.policyLoaded ? 'vault.policyImportSuccess' : 'vault.policyImportMissing'));
    } catch (err) {
      set({ loading: false });
      toast('error', err instanceof Error ? err.message : String(err));
    }
  },

  checkCanvasMtimes: async () => {
    if (!IN_OBSIDIAN) return;
    const nodes = useStore.getState().nodes;
    const paths = Array.from(
      new Set(
        nodes
          .map((n) => n.data.vaultSource?.path)
          .filter((p): p is string => typeof p === 'string' && p.length > 0),
      ),
    );
    if (paths.length === 0) {
      if (Object.keys(get().staleByPath).length > 0) set({ staleByPath: {} });
      return;
    }
    try {
      const mtimes = await checkVaultMtimes(paths);
      const nextStale: Record<string, { exists: boolean; mtime: number }> = {};
      for (const n of nodes) {
        const vs = n.data.vaultSource;
        if (!vs?.path) continue;
        const live = mtimes[vs.path];
        if (!live) continue;
        if (!live.exists || live.mtime > vs.mtime) {
          nextStale[vs.path] = live;
        }
      }
      set({ staleByPath: nextStale });
    } catch {
      /* transient poll errors stay silent */
    }
  },

  triggerReindex: async (full = false) => {
    if (!IN_OBSIDIAN) return;
    set({ loading: true });
    try {
      const status = await reindexVault({ full });
      set({
        status,
        loading: false,
        tierPreset: status.tierPreset,
        backendPreference: status.backendPreference,
        activeKbId: status.activeKbId ?? get().activeKbId,
      });
      toast('success', fmt(t('vault.syncDone'), { n: status.indexedCount }));
    } catch (err) {
      set({ loading: false });
      toast('error', err instanceof Error ? err.message : String(err));
    }
  },
}));

export function tierBadgeClasses(tier: VaultSourceTier): { badgeCls: string; labelKey: Parameters<typeof t>[0] } {
  switch (tier) {
    case 'L1':
      return { badgeCls: 'bg-green-500/15 text-green-700 border-green-500/30', labelKey: 'vault.tier.L1' };
    case 'L2':
      return { badgeCls: 'bg-blue-500/15 text-blue-700 border-blue-500/30', labelKey: 'vault.tier.L2' };
    case 'L3':
      return { badgeCls: 'bg-amber-500/15 text-amber-700 border-amber-500/30', labelKey: 'vault.tier.L3' };
    case 'unverified':
      return { badgeCls: 'bg-wash text-ink-muted border-line', labelKey: 'vault.tier.unverified' };
    case 'ignore':
      return { badgeCls: 'bg-red-500/10 text-red-600 border-red-500/20', labelKey: 'vault.tier.ignore' };
  }
}

export function findCanvasNodeByVaultPath(notePath: string, page?: number): ThoughtNode | undefined {
  return useStore.getState().nodes.find((n) => {
    if (n.data.stepKind !== 'note' || n.data.vaultSource?.path !== notePath) return false;
    if (typeof page === 'number') return n.data.vaultSource?.page === page;
    return true;
  });
}

/**
 * Create a vault-backed material card or reuse an existing card with the same path (and page for PDFs).
 */
export function upsertVaultNoteCard(
  note: {
    path: string;
    title: string;
    cleanMarkdown: string;
    mtime: number;
    startLine?: number;
    endLine?: number;
    page?: number;
    sourceTier: VaultSourceTier;
    authorship?: string;
    profileEligible?: boolean;
  },
  pos: { x: number; y: number },
  opts?: { reuseExisting?: boolean },
): { nodeId: string; reused: boolean } {
  if (opts?.reuseExisting !== false) {
    const existing = findCanvasNodeByVaultPath(note.path, note.page);
    if (existing) {
      return { nodeId: existing.id, reused: true };
    }
  }

  const isPdf = note.path.toLowerCase().endsWith('.pdf');
  const { markdown } = formatObsidianNote(note.title, note.path, note.cleanMarkdown);
  const baseNode = buildContentNode('note', pos, { question: markdown });
  baseNode.data.vaultSource = {
    path: note.path,
    title: note.title,
    mtime: note.mtime,
    ...(note.startLine ? { startLine: note.startLine } : {}),
    ...(note.endLine ? { endLine: note.endLine } : {}),
    ...(typeof note.page === 'number' ? { page: note.page } : {}),
    sourceTier: isPdf ? 'L3' : note.sourceTier,
    authorship: isPdf ? 'external_reference' : note.authorship,
    ...(isPdf
      ? { profileEligible: false }
      : note.profileEligible !== undefined
        ? { profileEligible: note.profileEligible }
        : {}),
    syncedAt: new Date().toISOString(),
  };

  const st = useStore.getState();
  st.pushHistory();
  st.setNodes([...st.nodes, baseNode]);
  st.pushHistory();
  return { nodeId: baseNode.id, reused: false };
}

/**
 * Refresh an existing vault material card in-place without disturbing any edges or downstream nodes.
 */
export async function refreshVaultNoteCard(nodeId: string): Promise<boolean> {
  const st = useStore.getState();
  const target = st.nodes.find((n) => n.id === nodeId);
  const vaultPath = target?.data.vaultSource?.path;
  if (!target || !vaultPath) return false;

  const targetPage = target.data.vaultSource?.page;
  const fresh = await fetchVaultNote(vaultPath, targetPage);
  const isPdf = fresh.path.toLowerCase().endsWith('.pdf') || vaultPath.toLowerCase().endsWith('.pdf');
  const { markdown } = formatObsidianNote(fresh.title, fresh.path, fresh.cleanMarkdown);

  st.pushHistory();
  useStore.setState((s) => ({
    nodes: s.nodes.map((n) =>
      n.id === nodeId
        ? {
            ...n,
            data: {
              ...n.data,
              question: markdown,
              tokenCount: countTokens(markdown),
              vaultSource: {
                ...(n.data.vaultSource ?? { path: fresh.path, title: fresh.title, mtime: fresh.mtime, sourceTier: fresh.sourceTier, syncedAt: '' }),
                path: fresh.path,
                title: fresh.title,
                mtime: fresh.mtime,
                ...(typeof (fresh.page ?? targetPage) === 'number' ? { page: fresh.page ?? targetPage } : {}),
                sourceTier: isPdf ? 'L3' : fresh.sourceTier,
                authorship: isPdf ? 'external_reference' : fresh.authorship,
                ...(isPdf
                  ? { profileEligible: false }
                  : fresh.profileEligible !== undefined
                    ? { profileEligible: fresh.profileEligible }
                    : {}),
                syncedAt: new Date().toISOString(),
              },
            },
          }
        : n,
    ),
  }));
  st.pushHistory();
  useStore.getState().recomputeStaleness();

  useVaultStore.setState((s) => {
    const next = { ...s.staleByPath };
    delete next[vaultPath];
    return { staleByPath: next };
  });

  toast('success', fmt(t('vault.refreshDone'), { path: fresh.path }));
  return true;
}

const FAN_OFFSETS: Array<{ dx: number; dy: number }> = [
  { dx: 480, dy: -220 },
  { dx: 480, dy: 80 },
  { dx: 480, dy: 380 },
  { dx: -480, dy: -220 },
  { dx: -480, dy: 80 },
  { dx: -480, dy: 380 },
  { dx: 0, dy: 360 },
  { dx: 0, dy: -360 },
  { dx: 920, dy: -140 },
  { dx: 920, dy: 220 },
];

/**
 * Play 1 (Graph Expand): expand outlinks, backlinks, and semantic neighbors around a vault card,
 * reusing existing canvas cards for the same note path and drawing labeled relation edges.
 */
export async function expandVaultNeighborsOnCanvas(
  sourceNodeId: string,
  neighbors: VaultNeighborHit[],
): Promise<{ added: number; reused: number; edgesAdded: number }> {
  const sourceNode = useStore.getState().nodes.find((n) => n.id === sourceNodeId);
  if (!sourceNode || neighbors.length === 0) return { added: 0, reused: 0, edgesAdded: 0 };

  let added = 0;
  let reused = 0;
  let edgesAdded = 0;

  for (let i = 0; i < neighbors.length; i++) {
    const nb = neighbors[i];
    const currentNodes = useStore.getState().nodes;
    let targetNodeId: string;
    const existing = findCanvasNodeByVaultPath(nb.path, nb.page);

    if (existing) {
      targetNodeId = existing.id;
      reused++;
    } else {
      const note = await fetchVaultNote(nb.path, nb.page).catch(() => null);
      const pos = findNonOverlappingPos(
        sourceNode.position,
        currentNodes,
        [...FAN_OFFSETS.slice(i), ...FAN_OFFSETS, { dx: 480 + i * 60, dy: i * 320 }],
      );
      const res = upsertVaultNoteCard(
        {
          path: nb.path,
          title: note?.title ?? nb.title,
          cleanMarkdown: note?.cleanMarkdown ?? nb.snippet,
          mtime: note?.mtime ?? nb.mtime,
          startLine: nb.lineRange[0],
          endLine: nb.lineRange[1],
          page: note?.page ?? nb.page,
          sourceTier: note?.sourceTier ?? nb.sourceTier,
          authorship: note?.authorship ?? nb.authorship,
          profileEligible: note?.profileEligible,
        },
        pos,
        { reuseExisting: true },
      );
      targetNodeId = res.nodeId;
      if (res.reused) reused++;
      else added++;
    }

    const fromId = nb.relation === 'backlink' ? targetNodeId : sourceNodeId;
    const toId = nb.relation === 'backlink' ? sourceNodeId : targetNodeId;
    const existingEdges = useStore.getState().edges;
    const dup = existingEdges.some(
      (e) =>
        ((e.source === fromId && e.target === toId) || (nb.relation === 'both' && e.source === toId && e.target === fromId)) &&
        e.data?.vaultRelation === nb.relation,
    );

    if (!dup && fromId !== toId) {
      const color = nb.relation === 'semantic' ? COLORS.warm : COLORS.accent;
      const newEdge: ThoughtEdge = {
        id: `vault-rel-${nb.relation}-${fromId}-${toId}`,
        source: fromId,
        target: toId,
        sourceHandle: 'branch',
        targetHandle: 'vault-in',
        type: 'smoothstep',
        style: { stroke: color, strokeDasharray: nb.relation === 'semantic' ? '5 5' : '7 4', strokeWidth: 2 },
        animated: false,
        markerEnd: { type: 'arrowclosed' as const, color, width: 16, height: 16 },
        ...(nb.relation === 'both' ? { markerStart: { type: 'arrowclosed' as const, color, width: 16, height: 16 } } : {}),
        data: {
          vaultRelation: nb.relation,
          createdAt: new Date().toISOString(),
        },
      };
      useStore.getState().setEdges([...useStore.getState().edges, newEdge]);
      edgesAdded++;
    }
  }

  toast('success', fmt(t('vault.expandDone'), { added, reused, edges: edgesAdded }));
  return { added, reused, edgesAdded };
}

/**
 * Play 3 (Evidence Retrieval): place selected hits beside an anchor node (or canvas center)
 * and optionally wire them to the anchor Q&A node.
 */
export async function placeEvidenceCardsOnCanvas(
  hits: VaultSearchHit[],
  anchorNodeId?: string,
  wireToAnchor = true,
): Promise<string[]> {
  if (hits.length === 0) return [];
  const state = useStore.getState();
  const anchor = anchorNodeId ? state.nodes.find((n) => n.id === anchorNodeId) : undefined;
  const basePos = anchor?.position ?? { x: 160, y: 120 };
  const placedIds: string[] = [];

  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i];
    let cardId: string;
    const existing = findCanvasNodeByVaultPath(hit.path, hit.page);
    if (existing) {
      cardId = existing.id;
    } else {
      const note = await fetchVaultNote(hit.path, hit.page).catch(() => null);
      const pos = computeEvidenceCardPosition(basePos, useStore.getState().nodes, i);
      const res = upsertVaultNoteCard(
        {
          path: hit.path,
          title: note?.title ?? hit.title,
          cleanMarkdown: note?.cleanMarkdown ?? hit.snippet,
          mtime: note?.mtime ?? hit.mtime,
          startLine: hit.lineRange[0],
          endLine: hit.lineRange[1],
          page: note?.page ?? hit.page,
          sourceTier: note?.sourceTier ?? hit.sourceTier,
          authorship: note?.authorship ?? hit.authorship,
          profileEligible: note?.profileEligible,
        },
        pos,
        { reuseExisting: true },
      );
      cardId = res.nodeId;
    }
    placedIds.push(cardId);

    if (wireToAnchor && anchor && !['note', 'file', 'link', 'frame'].includes(anchor.data.stepKind ?? '')) {
      const alreadyWired = useStore.getState().edges.some((e) => e.source === cardId && e.target === anchor.id && !e.data?.vaultRelation);
      if (!alreadyWired && cardId !== anchor.id) {
        useStore.getState().addCrossLink(cardId, anchor.id);
      }
    }
  }

  return placedIds;
}

/**
 * Optional Play 3 auto-retrieve: fetch top matching notes under current preset, place/reuse cards,
 * and wire them visibly into the question node before building prompt context.
 */
export async function autoRetrieveVaultCardsForQuestion(
  questionNodeId: string,
  questionText: string,
): Promise<number> {
  if (!IN_OBSIDIAN || !questionText.trim()) return 0;
  try {
    const st = useVaultStore.getState();
    const limit = Math.max(1, Math.min(st.status?.retrieval?.topK ?? 3, 5));
    const res = await searchVaultNotes({
      query: questionText.trim(),
      mode: 'hybrid',
      tierPreset: st.tierPreset,
      kbId: st.activeKbId,
      limit,
    });
    if (res.results.length === 0) return 0;
    const placed = await placeEvidenceCardsOnCanvas(res.results, questionNodeId, true);
    return placed.length;
  } catch {
    return 0;
  }
}

/**
 * Collect unique upstream vault note paths feeding a set of selected/target nodes for Play 2 wikilinks.
 */
export function collectUpstreamVaultPaths(nodeIds: string[]): string[] {
  const { nodes, edges } = useStore.getState();
  const { ordered } = walkUpAncestors(
    nodeIds,
    nodes,
    edges.filter((e) => !isVaultRelationEdge(e)),
  );
  const paths = new Set<string>();
  for (const n of ordered) {
    const p = n.data.vaultSource?.path;
    if (p) paths.add(p);
  }
  return [...paths];
}
