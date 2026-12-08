import { create } from 'zustand';
import { IN_OBSIDIAN } from './embedded';
import { buildContentNode } from './content';
import { postToObsidianHost } from './obsidian-bridge';
import { buildExternalSearchCardContent, computeEvidenceCardPosition } from './vault-helpers';
import { useStore } from '../store';

export type WebSearchEngineId = 'tavily' | 'exa' | 'metaso' | 'firecrawl' | 'brave' | 'serper';
export type AcademicEngineId = 'arxiv' | 'semantic_scholar';
export type AnySearchEngineId = WebSearchEngineId | AcademicEngineId | 'agent-reach';

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
  engine: AnySearchEngineId;
  source: string;
  publishedAt?: string;
  authors?: string;
  sourceTier: 'L3';
  authorship: 'external_reference';
  profileEligible: false;
}

export interface WebSearchAttempt {
  engine: string;
  ok: boolean;
  count?: number;
  error?: string;
}

export interface WebSearchResponse {
  ok: boolean;
  query: string;
  engine: string | null;
  items: SearchResultItem[];
  attempts: WebSearchAttempt[];
  error?: string;
}

export interface AcademicSearchResponse {
  ok: boolean;
  query: string;
  items: SearchResultItem[];
  errors: Array<{ engine: AcademicEngineId; error: string }>;
}

export interface PublicWebEngineSummary {
  id: WebSearchEngineId;
  name: string;
  nameZh: string;
  descEn: string;
  descZh: string;
  docsUrl: string;
  enabled: boolean;
  priority: number;
  configured: boolean;
  keyHint: string;
}

export interface PublicSearchConfig {
  preferNativeModelSearch: boolean;
  engines: PublicWebEngineSummary[];
  academic: {
    arxivEnabled: boolean;
    semanticScholarEnabled: boolean;
  };
  agentReach: {
    enabled: boolean;
    useAsWebFallback: boolean;
    installed: boolean;
    version?: string;
    timeoutMs: number;
    availableChannels: string[];
  };
}

export interface AgentReachChannelInfo {
  name: string;
  description: string;
  level: string;
  status: string;
  available: boolean;
  actions: string[];
  requiresLogin: boolean;
  hint?: string;
}

export interface AgentReachChannelsPayload {
  installed: boolean;
  version?: string;
  executablePath?: string | null;
  channels: AgentReachChannelInfo[];
  error?: string;
}

export interface AgentReachResponse {
  ok: boolean;
  channel: string;
  action: string;
  items: SearchResultItem[];
  errorCode?: string;
  error?: string;
  guidance?: string;
}

async function searchGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, { method: 'GET', signal });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as { error?: string };
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

async function searchPost<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as { error?: string };
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export function fetchSearchConfig(signal?: AbortSignal): Promise<PublicSearchConfig> {
  return searchGet<PublicSearchConfig>('/api/search/config', signal);
}

export function runWebSearch(
  req: { query: string; engine?: WebSearchEngineId | 'agent-reach' | 'auto'; limit?: number },
  signal?: AbortSignal,
): Promise<WebSearchResponse> {
  return searchPost<WebSearchResponse>('/api/search/web', req, signal);
}

export function runAcademicSearch(
  req: { query: string; source?: 'arxiv' | 'semantic_scholar' | 'both'; limit?: number },
  signal?: AbortSignal,
): Promise<AcademicSearchResponse> {
  return searchPost<AcademicSearchResponse>('/api/search/academic', req, signal);
}

export function fetchAgentReachChannels(
  refresh = false,
  signal?: AbortSignal,
): Promise<AgentReachChannelsPayload> {
  return searchGet<AgentReachChannelsPayload>(
    `/api/search/agent-reach/channels${refresh ? '?refresh=1' : ''}`,
    signal,
  );
}

export function runAgentReach(
  req: { channel?: string; action: string; query?: string; url?: string; limit?: number },
  signal?: AbortSignal,
): Promise<AgentReachResponse> {
  return searchPost<AgentReachResponse>('/api/search/agent-reach', req, signal);
}

export function openObsidianPluginSettings(): void {
  postToObsidianHost({ type: 'thoughtdag:open-settings' });
}

/**
 * Place selected external web/academic/platform search results onto the canvas.
 * Every placed card is immutably locked to L3 external_reference (cannot be laundered into L1).
 */
export function placeExternalSearchCardsOnCanvas(
  items: SearchResultItem[],
  anchorNodeId?: string,
  wireToAnchor = true,
): string[] {
  if (items.length === 0) return [];
  const state = useStore.getState();
  const anchor = anchorNodeId ? state.nodes.find((n) => n.id === anchorNodeId) : undefined;
  const basePos = anchor?.position ?? { x: 180, y: 140 };
  const placedIds: string[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const urlKey = item.url.trim();
    const existing = urlKey
      ? useStore
          .getState()
          .nodes.find((n) => n.data.stepKind === 'note' && n.data.vaultSource?.externalUrl === urlKey)
      : undefined;

    let cardId: string;
    if (existing) {
      cardId = existing.id;
    } else {
      const { markdown, vaultSource } = buildExternalSearchCardContent(item);
      const pos = computeEvidenceCardPosition(basePos, useStore.getState().nodes, i);
      const node = buildContentNode('note', pos, { question: markdown });
      node.data.vaultSource = vaultSource;

      const cur = useStore.getState();
      cur.pushHistory();
      cur.setNodes([...cur.nodes, node]);
      cur.pushHistory();
      cardId = node.id;
    }
    placedIds.push(cardId);

    if (wireToAnchor && anchor && !['note', 'file', 'link', 'frame'].includes(anchor.data.stepKind ?? '')) {
      const alreadyWired = useStore
        .getState()
        .edges.some((e) => e.source === cardId && e.target === anchor.id && !e.data?.vaultRelation);
      if (!alreadyWired && cardId !== anchor.id) {
        useStore.getState().addCrossLink(cardId, anchor.id);
      }
    }
  }

  return placedIds;
}

interface SearchUiState {
  drawerOpen: boolean;
  drawerTab: 'web' | 'platform';
  anchorNodeId?: string;
  config: PublicSearchConfig | null;
  channelsPayload: AgentReachChannelsPayload | null;
  loadingConfig: boolean;
  loadingChannels: boolean;
  openDrawer: (opts?: { tab?: 'web' | 'platform'; anchorNodeId?: string }) => void;
  closeDrawer: () => void;
  setDrawerTab: (tab: 'web' | 'platform') => void;
  refreshConfig: () => Promise<PublicSearchConfig | null>;
  refreshChannels: (forceRefresh?: boolean) => Promise<AgentReachChannelsPayload | null>;
}

export const useSearchStore = create<SearchUiState>((set) => ({
  drawerOpen: false,
  drawerTab: 'web',
  anchorNodeId: undefined,
  config: null,
  channelsPayload: null,
  loadingConfig: false,
  loadingChannels: false,

  openDrawer: (opts) =>
    set((s) => ({
      drawerOpen: true,
      drawerTab: opts?.tab ?? s.drawerTab,
      anchorNodeId: opts?.anchorNodeId,
    })),

  closeDrawer: () => set({ drawerOpen: false }),

  setDrawerTab: (tab) => set({ drawerTab: tab }),

  refreshConfig: async () => {
    if (!IN_OBSIDIAN) return null;
    set({ loadingConfig: true });
    try {
      const config = await fetchSearchConfig();
      set({ config, loadingConfig: false });
      return config;
    } catch {
      set({ loadingConfig: false });
      return null;
    }
  },

  refreshChannels: async (forceRefresh = false) => {
    if (!IN_OBSIDIAN) return null;
    set({ loadingChannels: true });
    try {
      const channelsPayload = await fetchAgentReachChannels(forceRefresh);
      set({ channelsPayload, loadingChannels: false });
      return channelsPayload;
    } catch {
      set({ loadingChannels: false });
      return null;
    }
  },
}));
