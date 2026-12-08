import { arxivSearch, semanticScholarSearch } from './academic-adapters';
import { AgentReachAdapter } from './agent-reach-adapter';
import {
  DEFAULT_SEARCH_SETTINGS,
  WEB_SEARCH_ENGINE_IDS,
  WEB_SEARCH_ENGINE_META,
  maskApiKey,
  mergeSearchSettings,
  redactSecrets,
  type AcademicSearchRequest,
  type AcademicSearchResponse,
  type AgentReachChannelsPayload,
  type AgentReachRequest,
  type AgentReachResponse,
  type PublicSearchConfigPayload,
  type SearchResultItem,
  type SearchSettings,
  type WebSearchAttempt,
  type WebSearchEngineId,
  type WebSearchRequest,
  type WebSearchResponse,
} from './types';
import { WEB_SEARCH_ADAPTERS, type SearchHttpFetch } from './web-adapters';

export interface SearchRouterCapabilities {
  webSearch: boolean;
  scholarSearch: boolean;
  agentReach: boolean;
  primaryEngine: string;
  preferNativeModelSearch: boolean;
}

export class WebSearchRouter {
  private settings: SearchSettings;
  private agentReach: AgentReachAdapter;
  private endpointOverrides: Partial<Record<WebSearchEngineId | 'arxiv' | 'semantic_scholar', string>>;
  private fetchFn?: SearchHttpFetch;

  constructor(
    initialSettings?: Partial<SearchSettings> | null,
    opts?: {
      agentReachAdapter?: AgentReachAdapter;
      endpointOverrides?: Partial<Record<WebSearchEngineId | 'arxiv' | 'semantic_scholar', string>>;
      fetchFn?: SearchHttpFetch;
    },
  ) {
    this.settings = mergeSearchSettings(initialSettings ?? DEFAULT_SEARCH_SETTINGS);
    this.endpointOverrides = opts?.endpointOverrides ?? {};
    this.fetchFn = opts?.fetchFn;
    this.agentReach =
      opts?.agentReachAdapter ??
      new AgentReachAdapter({
        getTimeoutMs: () => this.settings.agentReach.timeoutMs,
        getCustomPath: () => this.settings.agentReach.customPath,
      });
  }

  getSettings(): SearchSettings {
    return this.settings;
  }

  updateSettings(patch: Partial<SearchSettings>): SearchSettings {
    this.settings = mergeSearchSettings({
      ...this.settings,
      ...patch,
      academic: {
        ...this.settings.academic,
        ...(patch.academic ?? {}),
      },
      agentReach: {
        ...this.settings.agentReach,
        ...(patch.agentReach ?? {}),
      },
    });
    return this.settings;
  }

  private allSecrets(): string[] {
    return this.settings.engines.map((e) => e.apiKey).filter(Boolean);
  }

  getCapabilities(): SearchRouterCapabilities {
    const configuredEngines = this.settings.engines
      .filter((e) => e.enabled && Boolean(e.apiKey.trim()))
      .sort((a, b) => a.priority - b.priority);
    const agentReachFallback = this.settings.agentReach.enabled && this.settings.agentReach.useAsWebFallback;
    const webSearch = configuredEngines.length > 0 || agentReachFallback;
    const scholarSearch = this.settings.academic.arxivEnabled || this.settings.academic.semanticScholarEnabled;
    const primaryEngine =
      configuredEngines[0]?.id ?? (agentReachFallback ? 'agent-reach' : 'none');

    return {
      webSearch,
      scholarSearch,
      agentReach: this.settings.agentReach.enabled,
      primaryEngine,
      preferNativeModelSearch: this.settings.preferNativeModelSearch,
    };
  }

  async getPublicConfig(): Promise<PublicSearchConfigPayload> {
    const channelsPayload = this.settings.agentReach.enabled
      ? await this.agentReach.listChannels(false)
      : { installed: false, channels: [] };

    const metaById = new Map(WEB_SEARCH_ENGINE_META.map((m) => [m.id, m]));
    const engines = [...this.settings.engines]
      .sort((a, b) => a.priority - b.priority)
      .map((cfg) => {
        const meta = metaById.get(cfg.id)!;
        return {
          id: cfg.id,
          name: meta.name,
          nameZh: meta.nameZh,
          descEn: meta.descEn,
          descZh: meta.descZh,
          docsUrl: meta.docsUrl,
          enabled: cfg.enabled,
          priority: cfg.priority,
          configured: Boolean(cfg.apiKey.trim()),
          keyHint: maskApiKey(cfg.apiKey),
        };
      });

    return {
      preferNativeModelSearch: this.settings.preferNativeModelSearch,
      engines,
      academic: { ...this.settings.academic },
      agentReach: {
        enabled: this.settings.agentReach.enabled,
        useAsWebFallback: this.settings.agentReach.useAsWebFallback,
        installed: channelsPayload.installed,
        ...(channelsPayload.version ? { version: channelsPayload.version } : {}),
        timeoutMs: this.settings.agentReach.timeoutMs,
        availableChannels: channelsPayload.channels.filter((c) => c.available).map((c) => c.name),
      },
    };
  }

  async searchWeb(req: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResponse> {
    const query = (req.query ?? '').trim();
    if (!query) {
      return { ok: false, query: '', engine: null, items: [], attempts: [], error: 'Search query must not be empty' };
    }
    const limit = Math.max(1, Math.min(20, Math.round(req.limit ?? 6)));
    const secrets = this.allSecrets();
    const attempts: WebSearchAttempt[] = [];

    const orderedCandidates: Array<WebSearchEngineId | 'agent-reach'> = [];
    if (req.engine && req.engine !== 'auto') {
      orderedCandidates.push(req.engine);
    } else {
      const enabledConfigured = [...this.settings.engines]
        .filter((e) => e.enabled && Boolean(e.apiKey.trim()))
        .sort((a, b) => a.priority - b.priority);
      for (const e of enabledConfigured) orderedCandidates.push(e.id);
      if (this.settings.agentReach.enabled && this.settings.agentReach.useAsWebFallback) {
        orderedCandidates.push('agent-reach');
      }
    }

    if (orderedCandidates.length === 0) {
      return {
        ok: false,
        query,
        engine: null,
        items: [],
        attempts: [],
        error: 'No web search engine is enabled or configured.',
      };
    }

    for (const candidate of orderedCandidates) {
      if (signal?.aborted) break;
      if (candidate === 'agent-reach') {
        const res = await this.agentReach.execute(
          { channel: 'web', action: 'search', query, limit },
          signal,
        );
        if (res.ok && res.items.length > 0) {
          attempts.push({ engine: 'agent-reach', ok: true, count: res.items.length });
          return { ok: true, query, engine: 'agent-reach', items: res.items, attempts };
        }
        attempts.push({
          engine: 'agent-reach',
          ok: false,
          error: redactSecrets(res.error || 'No results', secrets),
        });
        continue;
      }

      if (!WEB_SEARCH_ENGINE_IDS.has(candidate)) {
        attempts.push({ engine: String(candidate), ok: false, error: `Unknown engine: ${candidate}` });
        continue;
      }

      const cfg = this.settings.engines.find((e) => e.id === candidate);
      const adapter = WEB_SEARCH_ADAPTERS[candidate];
      try {
        const items = await adapter.search({
          query,
          limit,
          apiKey: cfg?.apiKey ?? '',
          signal,
          endpointOverride: this.endpointOverrides[candidate],
          fetchFn: this.fetchFn,
        });
        if (items.length > 0) {
          attempts.push({ engine: candidate, ok: true, count: items.length });
          return { ok: true, query, engine: candidate, items, attempts };
        }
        attempts.push({ engine: candidate, ok: false, error: 'No results returned' });
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
        attempts.push({ engine: candidate, ok: false, error: msg.slice(0, 240) });
      }
    }

    return {
      ok: false,
      query,
      engine: null,
      items: [],
      attempts,
      error: attempts.map((a) => `${a.engine}: ${a.error ?? 'failed'}`).join(' | ') || 'Web search failed',
    };
  }

  async searchAcademic(req: AcademicSearchRequest, signal?: AbortSignal): Promise<AcademicSearchResponse> {
    const query = (req.query ?? '').trim();
    if (!query) {
      return { ok: false, query: '', items: [], errors: [{ engine: 'arxiv', error: 'Query must not be empty' }] };
    }
    const limit = Math.max(1, Math.min(15, Math.round(req.limit ?? 5)));
    const source = req.source ?? 'both';
    const items: SearchResultItem[] = [];
    const errors: Array<{ engine: 'arxiv' | 'semantic_scholar'; error: string }> = [];

    const tasks: Array<Promise<void>> = [];
    if ((source === 'arxiv' || source === 'both') && this.settings.academic.arxivEnabled) {
      tasks.push(
        arxivSearch(query, limit, signal, this.fetchFn, this.endpointOverrides.arxiv)
          .then((res) => {
            items.push(...res);
          })
          .catch((err) => {
            errors.push({ engine: 'arxiv', error: err instanceof Error ? err.message : String(err) });
          }),
      );
    }
    if ((source === 'semantic_scholar' || source === 'both') && this.settings.academic.semanticScholarEnabled) {
      tasks.push(
        semanticScholarSearch(query, limit, signal, this.fetchFn, this.endpointOverrides.semantic_scholar)
          .then((res) => {
            items.push(...res);
          })
          .catch((err) => {
            errors.push({ engine: 'semantic_scholar', error: err instanceof Error ? err.message : String(err) });
          }),
      );
    }

    await Promise.all(tasks);
    return {
      ok: items.length > 0 || errors.length === 0,
      query,
      items,
      errors,
    };
  }

  async listAgentReachChannels(forceRefresh = false): Promise<AgentReachChannelsPayload> {
    if (!this.settings.agentReach.enabled) {
      return { installed: false, channels: [], error: 'Agent Reach is disabled in settings' };
    }
    return this.agentReach.listChannels(forceRefresh);
  }

  async searchAgentReach(req: AgentReachRequest, signal?: AbortSignal): Promise<AgentReachResponse> {
    if (!this.settings.agentReach.enabled) {
      return {
        ok: false,
        channel: req.channel ?? 'auto',
        action: req.action ?? '',
        items: [],
        errorCode: 'EXEC_FAILED',
        error: 'Agent Reach is disabled in settings',
      };
    }
    return this.agentReach.execute(req, signal);
  }

  async testEngine(
    engineId: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; engine: string; count: number; durationMs: number; error?: string }> {
    if (typeof engineId !== 'string' || !WEB_SEARCH_ENGINE_IDS.has(engineId as WebSearchEngineId)) {
      throw new Error(`Invalid search engine: ${String(engineId ?? '')}`);
    }
    const id = engineId as WebSearchEngineId;
    const cfg = this.settings.engines.find((e) => e.id === id);
    const secrets = this.allSecrets();
    const start = Date.now();
    try {
      const items = await WEB_SEARCH_ADAPTERS[id].search({
        query: 'ThoughtDAG',
        limit: 1,
        apiKey: cfg?.apiKey ?? '',
        signal,
        endpointOverride: this.endpointOverrides[id],
        fetchFn: this.fetchFn,
      });
      return {
        ok: true,
        engine: id,
        count: items.length,
        durationMs: Date.now() - start,
      };
    } catch (err) {
      return {
        ok: false,
        engine: id,
        count: 0,
        durationMs: Date.now() - start,
        error: redactSecrets(err instanceof Error ? err.message : String(err), secrets),
      };
    }
  }
}
