export type WebSearchEngineId = 'tavily' | 'exa' | 'metaso' | 'firecrawl' | 'brave' | 'serper';
export type AcademicEngineId = 'arxiv' | 'semantic_scholar';
export type AnySearchEngineId = WebSearchEngineId | AcademicEngineId | 'agent-reach';

export interface WebSearchEngineMeta {
  id: WebSearchEngineId;
  name: string;
  nameZh: string;
  descEn: string;
  descZh: string;
  docsUrl: string;
  defaultPriority: number;
}

export const WEB_SEARCH_ENGINE_META: readonly WebSearchEngineMeta[] = [
  {
    id: 'tavily',
    name: 'Tavily',
    nameZh: 'Tavily',
    descEn: 'AI-native search engine optimized for LLM retrieval and clean snippets',
    descZh: '面向 AI 检索优化的网页搜索引擎，提供干净摘要',
    docsUrl: 'https://app.tavily.com/home',
    defaultPriority: 0,
  },
  {
    id: 'exa',
    name: 'Exa',
    nameZh: 'Exa',
    descEn: 'Neural semantic search for technical articles, blogs, and research',
    descZh: '语义网页与技术文献检索',
    docsUrl: 'https://dashboard.exa.ai/api-keys',
    defaultPriority: 1,
  },
  {
    id: 'metaso',
    name: 'Metaso',
    nameZh: '秘塔搜索 (Metaso)',
    descEn: 'High-accuracy Chinese and academic web search API',
    descZh: '面向中文资料与行业信息的高质量搜索 API',
    docsUrl: 'https://metaso.cn/search-api/api-keys',
    defaultPriority: 2,
  },
  {
    id: 'firecrawl',
    name: 'Firecrawl',
    nameZh: 'Firecrawl',
    descEn: 'Web search with clean content extraction',
    descZh: '网页搜索与结构化正文抓取',
    docsUrl: 'https://www.firecrawl.dev/app/api-keys',
    defaultPriority: 3,
  },
  {
    id: 'brave',
    name: 'Brave Search',
    nameZh: 'Brave Search',
    descEn: 'Independent privacy-first web search index API',
    descZh: '独立索引的高并发网页搜索 API',
    docsUrl: 'https://api-dashboard.search.brave.com/app/keys',
    defaultPriority: 4,
  },
  {
    id: 'serper',
    name: 'Serper',
    nameZh: 'Serper',
    descEn: 'Fast Google SERP JSON search API',
    descZh: '高速 Google 搜索结果 JSON API',
    docsUrl: 'https://serper.dev/api-key',
    defaultPriority: 5,
  },
] as const;

export const WEB_SEARCH_ENGINE_IDS = new Set<WebSearchEngineId>(
  WEB_SEARCH_ENGINE_META.map((m) => m.id),
);

export interface SearchEngineConfig {
  id: WebSearchEngineId;
  enabled: boolean;
  priority: number;
  apiKey: string;
}

export interface AcademicSearchSettings {
  arxivEnabled: boolean;
  semanticScholarEnabled: boolean;
}

export interface AgentReachSettings {
  enabled: boolean;
  useAsWebFallback: boolean;
  customPath: string;
  timeoutMs: number;
}

export interface SearchSettings {
  preferNativeModelSearch: boolean;
  engines: SearchEngineConfig[];
  academic: AcademicSearchSettings;
  agentReach: AgentReachSettings;
}

export const DEFAULT_SEARCH_SETTINGS: SearchSettings = {
  preferNativeModelSearch: true,
  engines: WEB_SEARCH_ENGINE_META.map((m, idx) => ({
    id: m.id,
    enabled: idx < 4,
    priority: m.defaultPriority,
    apiKey: '',
  })),
  academic: {
    arxivEnabled: true,
    semanticScholarEnabled: true,
  },
  agentReach: {
    enabled: true,
    useAsWebFallback: true,
    customPath: '',
    timeoutMs: 25_000,
  },
};

export function mergeSearchSettings(raw?: Partial<SearchSettings> | null): SearchSettings {
  const r = raw ?? {};
  const byId = new Map<WebSearchEngineId, Partial<SearchEngineConfig>>();
  if (Array.isArray(r.engines)) {
    for (const item of r.engines) {
      if (item && typeof item === 'object' && WEB_SEARCH_ENGINE_IDS.has(item.id)) {
        byId.set(item.id, item);
      }
    }
  }

  const engines: SearchEngineConfig[] = WEB_SEARCH_ENGINE_META.map((meta, idx) => {
    const prev = byId.get(meta.id);
    return {
      id: meta.id,
      enabled: typeof prev?.enabled === 'boolean' ? prev.enabled : idx < 4,
      priority:
        typeof prev?.priority === 'number' && Number.isFinite(prev.priority)
          ? Math.max(0, Math.round(prev.priority))
          : meta.defaultPriority,
      apiKey: typeof prev?.apiKey === 'string' ? prev.apiKey.trim() : '',
    };
  }).sort((a, b) => a.priority - b.priority);

  const acad = (r.academic ?? {}) as Partial<AcademicSearchSettings>;
  const ar = (r.agentReach ?? {}) as Partial<AgentReachSettings>;

  return {
    preferNativeModelSearch:
      typeof r.preferNativeModelSearch === 'boolean'
        ? r.preferNativeModelSearch
        : DEFAULT_SEARCH_SETTINGS.preferNativeModelSearch,
    engines,
    academic: {
      arxivEnabled:
        typeof acad.arxivEnabled === 'boolean' ? acad.arxivEnabled : DEFAULT_SEARCH_SETTINGS.academic.arxivEnabled,
      semanticScholarEnabled:
        typeof acad.semanticScholarEnabled === 'boolean'
          ? acad.semanticScholarEnabled
          : DEFAULT_SEARCH_SETTINGS.academic.semanticScholarEnabled,
    },
    agentReach: {
      enabled: typeof ar.enabled === 'boolean' ? ar.enabled : DEFAULT_SEARCH_SETTINGS.agentReach.enabled,
      useAsWebFallback:
        typeof ar.useAsWebFallback === 'boolean'
          ? ar.useAsWebFallback
          : DEFAULT_SEARCH_SETTINGS.agentReach.useAsWebFallback,
      customPath: typeof ar.customPath === 'string' ? ar.customPath.trim() : '',
      timeoutMs:
        typeof ar.timeoutMs === 'number' && Number.isFinite(ar.timeoutMs)
          ? Math.max(3000, Math.min(60_000, Math.round(ar.timeoutMs)))
          : DEFAULT_SEARCH_SETTINGS.agentReach.timeoutMs,
    },
  };
}

/**
 * Mask an API key for read-only display in UI/status payloads. Never returns plaintext.
 */
export function maskApiKey(rawKey: string): string {
  const k = (rawKey ?? '').trim();
  if (!k) return '';
  if (k.length >= 8) return `••••${k.slice(-4)}`;
  return '••••';
}

export function redactSecrets(message: string, secrets: string[]): string {
  let out = message;
  for (const raw of secrets) {
    const s = (raw ?? '').trim();
    if (!s || s.length < 4) continue;
    out = out.split(s).join('[redacted]');
  }
  return out;
}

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

export interface WebSearchRequest {
  query: string;
  engine?: WebSearchEngineId | 'agent-reach' | 'auto';
  limit?: number;
}

export interface WebSearchResponse {
  ok: boolean;
  query: string;
  engine: string | null;
  items: SearchResultItem[];
  attempts: WebSearchAttempt[];
  error?: string;
}

export interface AcademicSearchRequest {
  query: string;
  source?: 'arxiv' | 'semantic_scholar' | 'both';
  limit?: number;
}

export interface AcademicSearchResponse {
  ok: boolean;
  query: string;
  items: SearchResultItem[];
  errors: Array<{ engine: AcademicEngineId; error: string }>;
}

export interface AgentReachChannelInfo {
  name: string;
  description: string;
  level: 'default' | 'optional' | 'experimental' | string;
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

export interface AgentReachRequest {
  channel?: string;
  action: string;
  query?: string;
  url?: string;
  limit?: number;
}

export type AgentReachErrorCode =
  | 'NOT_INSTALLED'
  | 'INVALID_COMMAND'
  | 'NEED_LOGIN'
  | 'PLATFORM_BLOCKED'
  | 'RATE_LIMITED'
  | 'BUSY'
  | 'NOT_ADDED'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'EXEC_FAILED';

export interface AgentReachResponse {
  ok: boolean;
  channel: string;
  action: string;
  items: SearchResultItem[];
  errorCode?: AgentReachErrorCode;
  error?: string;
  guidance?: string;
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

export interface PublicSearchConfigPayload {
  preferNativeModelSearch: boolean;
  engines: PublicWebEngineSummary[];
  academic: AcademicSearchSettings;
  agentReach: {
    enabled: boolean;
    useAsWebFallback: boolean;
    installed: boolean;
    version?: string;
    timeoutMs: number;
    availableChannels: string[];
  };
}
