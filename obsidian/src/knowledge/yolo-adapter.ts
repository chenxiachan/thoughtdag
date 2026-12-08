import type {
  RawSearchCandidate,
  YoloKnowledgeBaseInfo,
  YoloKnowledgeBaseStats,
  YoloPluginLike,
  YoloRagAccess,
  YoloRagChunkHit,
  YoloRagScope,
} from './types';

export const DEFAULT_YOLO_QUERY_TIMEOUT_MS = 30_000;

export interface YoloDetectionResult {
  present: boolean;
  version?: string;
  embeddingModelId?: string;
  embeddingModelName?: string;
  embeddingDimension?: number;
  kbList?: YoloKnowledgeBaseInfo[];
}

export interface YoloQueryOutcome {
  ok: boolean;
  degraded: boolean;
  reason: string | null;
  hits: RawSearchCandidate[];
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function sanitizeYoloScope(scope?: Partial<YoloRagScope> | null): YoloRagScope {
  return {
    files: Array.isArray(scope?.files) ? scope.files.filter((x): x is string => typeof x === 'string') : [],
    folders: Array.isArray(scope?.folders) ? scope.folders.filter((x): x is string => typeof x === 'string') : [],
    exclude: Array.isArray(scope?.exclude) ? scope.exclude.filter((x): x is string => typeof x === 'string') : [],
  };
}

function extractRawList(raw: unknown): YoloRagChunkHit[] | null {
  if (Array.isArray(raw)) return raw as YoloRagChunkHit[];
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.rows)) return obj.rows as YoloRagChunkHit[];
    if (Array.isArray(obj.results)) return obj.results as YoloRagChunkHit[];
    if (Array.isArray(obj.chunks)) return obj.chunks as YoloRagChunkHit[];
    if (Array.isArray(obj.items)) return obj.items as YoloRagChunkHit[];
  }
  return null;
}

function normalizeHits(list: YoloRagChunkHit[], limit: number, minSimilarity = 0): RawSearchCandidate[] {
  const byPath = new Map<string, RawSearchCandidate>();

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const pathVal =
      typeof item.path === 'string'
        ? item.path
        : typeof item.file?.path === 'string'
          ? item.file.path
          : '';
    const relPath = pathVal.trim().replace(/\\/g, '/');
    if (!relPath) continue;

    const rawScore =
      typeof item.similarity === 'number'
        ? item.similarity
        : typeof item.score === 'number'
          ? item.score
          : 0.5;
    if (minSimilarity > 0 && rawScore < minSimilarity) continue;

    const snippetRaw =
      typeof item.snippet === 'string'
        ? item.snippet
        : typeof item.content === 'string'
          ? item.content
          : typeof item.text === 'string'
            ? item.text
            : '';
    const snippet = snippetRaw.replace(/\s+/g, ' ').trim().slice(0, 220);

    const startRaw =
      typeof item.metadata?.startLine === 'number'
        ? item.metadata.startLine
        : Array.isArray(item.lineRange) && typeof item.lineRange[0] === 'number'
          ? item.lineRange[0]
          : typeof item.startLine === 'number'
            ? item.startLine
            : 1;
    const endRaw =
      typeof item.metadata?.endLine === 'number'
        ? item.metadata.endLine
        : Array.isArray(item.lineRange) && typeof item.lineRange[1] === 'number'
          ? item.lineRange[1]
          : typeof item.endLine === 'number'
            ? item.endLine
            : startRaw;
    const start = Math.max(1, Math.floor(startRaw));
    const end = Math.max(start, Math.floor(endRaw));

    const pageRaw =
      typeof item.metadata?.page === 'number'
        ? item.metadata.page
        : typeof item.page === 'number'
          ? item.page
          : undefined;
    const page = typeof pageRaw === 'number' && Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.floor(pageRaw) : undefined;

    const prev = byPath.get(relPath);
    if (!prev || rawScore > prev.score) {
      byPath.set(relPath, {
        path: relPath,
        score: Number(rawScore.toFixed(6)),
        snippet,
        lineRange: [start, end],
        ...(page !== undefined ? { page } : {}),
        backend: 'yolo',
      });
    }
  }

  return [...byPath.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

/**
 * Thin read-only duck-typed adapter over an optional peer semantic search plugin.
 * Never opens peer IndexedDB databases directly or reads peer credentials.
 */
export class YoloPluginAdapter {
  private getPlugin: () => YoloPluginLike | null;
  private detectTimeoutMs: number;
  private queryTimeoutMs: number;
  private getQueryTimeoutMs?: () => number;
  private lastDegradedReason: string | null = null;

  constructor(
    getPlugin: () => YoloPluginLike | null,
    opts?: { detectTimeoutMs?: number; queryTimeoutMs?: number; getQueryTimeoutMs?: () => number },
  ) {
    this.getPlugin = getPlugin;
    this.detectTimeoutMs = opts?.detectTimeoutMs ?? 2000;
    this.queryTimeoutMs = opts?.queryTimeoutMs ?? DEFAULT_YOLO_QUERY_TIMEOUT_MS;
    this.getQueryTimeoutMs = opts?.getQueryTimeoutMs;
  }

  private effectiveQueryTimeoutMs(): number {
    const dynamic = this.getQueryTimeoutMs?.();
    if (typeof dynamic === 'number' && Number.isFinite(dynamic) && dynamic >= 50) {
      return Math.round(dynamic);
    }
    return this.queryTimeoutMs;
  }

  getLastDegradedReason(): string | null {
    return this.lastDegradedReason;
  }

  clearDegradedReason(): void {
    this.lastDegradedReason = null;
  }

  private resolveAccess(): { plugin: YoloPluginLike; access: YoloRagAccess } | null {
    const plugin = this.getPlugin();
    if (!plugin || typeof plugin.getRagAccess !== 'function') return null;
    const access = plugin.getRagAccess();
    if (!access || typeof access.listKnowledgeBases !== 'function' || typeof access.getRagEngine !== 'function') {
      return null;
    }
    return { plugin, access };
  }

  private async readKbStats(
    plugin: YoloPluginLike,
    kbId: string,
    embeddingModelId?: string,
    knownDimension?: number,
  ): Promise<YoloKnowledgeBaseStats | undefined> {
    try {
      const dbManager = typeof plugin.getDbManager === 'function' ? plugin.getDbManager() : null;
      if (!dbManager || typeof dbManager.getVectorManager !== 'function') return undefined;
      const vm = await withTimeout(
        Promise.resolve(dbManager.getVectorManager(kbId)),
        this.detectTimeoutMs,
        'YOLO getVectorManager',
      );
      if (!vm) return undefined;

      const [indexedRaw, statsRaw, pendingRaw] = await Promise.all([
        typeof vm.getIndexedFileCount === 'function'
          ? withTimeout(Promise.resolve(vm.getIndexedFileCount(embeddingModelId)), this.detectTimeoutMs, 'YOLO getIndexedFileCount').catch(() => 0)
          : Promise.resolve(0),
        typeof vm.getEmbeddingStats === 'function'
          ? withTimeout(Promise.resolve(vm.getEmbeddingStats()), this.detectTimeoutMs, 'YOLO getEmbeddingStats').catch(() => [])
          : Promise.resolve([]),
        typeof vm.countPendingChanges === 'function'
          ? withTimeout(Promise.resolve(vm.countPendingChanges(embeddingModelId)), this.detectTimeoutMs, 'YOLO countPendingChanges').catch(() => ({ changed: 0 }))
          : Promise.resolve({ changed: 0 }),
      ]);

      const statsArr = Array.isArray(statsRaw) ? statsRaw : [];
      const matched = embeddingModelId
        ? statsArr.filter((s) => !s?.model || s.model === embeddingModelId)
        : statsArr;
      const rowsPool = matched.length > 0 ? matched : statsArr;

      let vectorChunks = 0;
      let vectorBytes = 0;
      for (const row of rowsPool) {
        if (typeof row?.rowCount === 'number' && Number.isFinite(row.rowCount)) vectorChunks += row.rowCount;
        if (typeof row?.vectorBytes === 'number' && Number.isFinite(row.vectorBytes)) vectorBytes += row.vectorBytes;
      }

      const dimension =
        typeof knownDimension === 'number' && knownDimension > 0
          ? knownDimension
          : vectorChunks > 0 && vectorBytes > 0
            ? Math.max(1, Math.round(vectorBytes / (vectorChunks * 4)))
            : 1024;
      const estimatedMb = Number(((vectorChunks * (dimension + 4)) / 1e6).toFixed(2));
      const indexedDocs = typeof indexedRaw === 'number' && Number.isFinite(indexedRaw) ? indexedRaw : 0;
      const pendingChanges = typeof pendingRaw?.changed === 'number' && Number.isFinite(pendingRaw.changed) ? pendingRaw.changed : 0;

      return {
        indexedDocs,
        vectorChunks,
        estimatedMb,
        vectorBytes,
        pendingChanges,
        dimension,
        ...(embeddingModelId ? { modelId: embeddingModelId } : {}),
      };
    } catch {
      return undefined;
    }
  }

  async detect(): Promise<YoloDetectionResult> {
    try {
      const resolved = this.resolveAccess();
      if (!resolved) return { present: false };
      const rawKbs = await withTimeout(
        Promise.resolve(resolved.access.listKnowledgeBases()),
        this.detectTimeoutMs,
        'YOLO knowledge base detection',
      );
      const pluginSettings = resolved.plugin.settings;
      const embeddingModelId =
        typeof pluginSettings?.embeddingModelId === 'string' && pluginSettings.embeddingModelId.trim()
          ? pluginSettings.embeddingModelId.trim()
          : undefined;
      const modelEntry = embeddingModelId && Array.isArray(pluginSettings?.embeddingModels)
        ? pluginSettings.embeddingModels.find((m) => m?.id === embeddingModelId || m?.model === embeddingModelId)
        : undefined;
      const embeddingModelName =
        typeof modelEntry?.name === 'string' && modelEntry.name.trim() ? modelEntry.name.trim() : undefined;
      const embeddingDimension =
        typeof modelEntry?.dimension === 'number' && modelEntry.dimension > 0
          ? modelEntry.dimension
          : typeof modelEntry?.nativeDimension === 'number' && modelEntry.nativeDimension > 0
            ? modelEntry.nativeDimension
            : undefined;

      const settingsKbsById = new Map(
        (Array.isArray(pluginSettings?.knowledgeBases) ? pluginSettings.knowledgeBases : []).map((k) => [k.id, k]),
      );

      const validKbs = Array.isArray(rawKbs)
        ? rawKbs.filter((k): k is YoloKnowledgeBaseInfo => Boolean(k && typeof k.id === 'string' && typeof k.name === 'string'))
        : [];

      const kbList = await Promise.all(
        validKbs.map(async (kb) => {
          const settingsEntry = settingsKbsById.get(kb.id);
          const includeFolders = Array.isArray(kb.includeFolders)
            ? kb.includeFolders
            : Array.isArray(settingsEntry?.include)
              ? settingsEntry.include.filter((x): x is string => typeof x === 'string')
              : undefined;
          const excludeFolders = Array.isArray(kb.excludeFolders)
            ? kb.excludeFolders
            : Array.isArray(settingsEntry?.exclude)
              ? settingsEntry.exclude.filter((x): x is string => typeof x === 'string')
              : undefined;
          const stats = await this.readKbStats(resolved.plugin, kb.id, kb.model ?? embeddingModelId, embeddingDimension);
          return {
            ...kb,
            model: kb.model ?? embeddingModelId,
            ...(includeFolders ? { includeFolders } : {}),
            ...(excludeFolders ? { excludeFolders } : {}),
            ...(stats ? { stats } : {}),
          };
        }),
      );

      return {
        present: true,
        version: typeof resolved.plugin.manifest?.version === 'string' ? resolved.plugin.manifest.version : undefined,
        ...(embeddingModelId ? { embeddingModelId } : {}),
        ...(embeddingModelName ? { embeddingModelName } : {}),
        ...(embeddingDimension ? { embeddingDimension } : {}),
        kbList,
      };
    } catch (err) {
      this.lastDegradedReason = err instanceof Error ? err.message : String(err);
      return { present: false };
    }
  }

  private async resolveTargetKbIds(
    access: YoloRagAccess,
    kbId?: string,
    kbIds?: string[],
  ): Promise<string[]> {
    const requested = (kbIds ?? []).map((s) => s.trim()).filter(Boolean);
    if (requested.length > 0) return [...new Set(requested)];
    if (kbId?.trim()) return [kbId.trim()];
    const kbs = await withTimeout(
      Promise.resolve(access.listKnowledgeBases()),
      this.detectTimeoutMs,
      'YOLO listKnowledgeBases',
    );
    if (Array.isArray(kbs) && kbs.length > 0 && typeof kbs[0]?.id === 'string') {
      return [kbs[0].id];
    }
    return [];
  }

  private async pickEngine(access: YoloRagAccess, targetKb?: string) {
    return withTimeout(
      Promise.resolve(access.getRagEngine(targetKb)),
      this.detectTimeoutMs,
      'YOLO getRagEngine',
    );
  }

  async search(opts: {
    query: string;
    limit: number;
    kbId?: string;
    kbIds?: string[];
    scope?: Partial<YoloRagScope>;
    minSimilarity?: number;
  }): Promise<YoloQueryOutcome> {
    try {
      const resolved = this.resolveAccess();
      if (!resolved) {
        const reason = 'YOLO RAG access unavailable';
        this.lastDegradedReason = reason;
        return { ok: false, degraded: true, reason, hits: [] };
      }

      const targetIds = await this.resolveTargetKbIds(resolved.access, opts.kbId, opts.kbIds);
      const targets: Array<string | undefined> = targetIds.length > 0 ? targetIds : [undefined];
      const safeScope = sanitizeYoloScope(opts.scope);
      const minSim = typeof opts.minSimilarity === 'number' && Number.isFinite(opts.minSimilarity)
        ? Math.max(0, Math.min(1, opts.minSimilarity))
        : 0;
      const timeoutMs = this.effectiveQueryTimeoutMs();

      const outcomes = await Promise.all(
        targets.map(async (targetKb): Promise<YoloQueryOutcome> => {
          try {
            const engine = await this.pickEngine(resolved.access, targetKb);
            if (!engine || typeof engine.processQuery !== 'function') {
              return { ok: false, degraded: true, reason: 'YOLO engine signature mismatch (missing processQuery)', hits: [] };
            }
            const raw = await withTimeout(
              Promise.resolve(
                engine.processQuery({
                  query: opts.query,
                  scope: safeScope,
                  minSimilarity: minSim,
                  limit: opts.limit,
                }),
              ),
              timeoutMs,
              'YOLO processQuery',
            );
            const rawList = extractRawList(raw);
            if (rawList === null) {
              return { ok: false, degraded: true, reason: 'YOLO processQuery returned null or unrecognized payload', hits: [] };
            }
            return { ok: true, degraded: false, reason: null, hits: normalizeHits(rawList, opts.limit, minSim) };
          } catch (err) {
            return { ok: false, degraded: true, reason: err instanceof Error ? err.message : String(err), hits: [] };
          }
        }),
      );

      const okOutcomes = outcomes.filter((o) => o.ok);
      if (okOutcomes.length === 0) {
        const reason = outcomes.find((o) => o.reason)?.reason ?? 'YOLO retrieval unavailable';
        this.lastDegradedReason = reason;
        return { ok: false, degraded: true, reason, hits: [] };
      }

      const mergedByPath = new Map<string, RawSearchCandidate>();
      for (const out of okOutcomes) {
        for (const hit of out.hits) {
          const prev = mergedByPath.get(hit.path);
          if (!prev || hit.score > prev.score) {
            mergedByPath.set(hit.path, hit);
          }
        }
      }
      const mergedHits = [...mergedByPath.values()].sort((a, b) => b.score - a.score).slice(0, opts.limit);
      this.lastDegradedReason = null;
      return { ok: true, degraded: false, reason: null, hits: mergedHits };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.lastDegradedReason = reason;
      return { ok: false, degraded: true, reason, hits: [] };
    }
  }

  async findSimilar(opts: {
    path: string;
    limit: number;
    kbId?: string;
    kbIds?: string[];
    minSimilarity?: number;
  }): Promise<YoloQueryOutcome> {
    try {
      const resolved = this.resolveAccess();
      if (!resolved) {
        const reason = 'YOLO RAG access unavailable';
        this.lastDegradedReason = reason;
        return { ok: false, degraded: true, reason, hits: [] };
      }
      const targetIds = await this.resolveTargetKbIds(resolved.access, opts.kbId, opts.kbIds);
      const targets: Array<string | undefined> = targetIds.length > 0 ? targetIds : [undefined];
      const minSim = typeof opts.minSimilarity === 'number' && Number.isFinite(opts.minSimilarity)
        ? Math.max(0, Math.min(1, opts.minSimilarity))
        : 0;
      const timeoutMs = this.effectiveQueryTimeoutMs();

      const outcomes = await Promise.all(
        targets.map(async (targetKb): Promise<YoloQueryOutcome> => {
          try {
            const engine = await this.pickEngine(resolved.access, targetKb);
            if (!engine || typeof engine.findSimilarChunks !== 'function') {
              return { ok: false, degraded: true, reason: 'YOLO engine missing findSimilarChunks', hits: [] };
            }
            const raw = await withTimeout(
              Promise.resolve(
                engine.findSimilarChunks({
                  path: opts.path,
                  limit: opts.limit,
                  minSimilarity: minSim,
                }),
              ),
              timeoutMs,
              'YOLO findSimilarChunks',
            );
            const rawList = extractRawList(raw);
            if (rawList === null) {
              return { ok: false, degraded: true, reason: 'YOLO findSimilarChunks returned null or unrecognized payload', hits: [] };
            }
            return {
              ok: true,
              degraded: false,
              reason: null,
              hits: normalizeHits(rawList, opts.limit, minSim).filter((h) => h.path !== opts.path),
            };
          } catch (err) {
            return { ok: false, degraded: true, reason: err instanceof Error ? err.message : String(err), hits: [] };
          }
        }),
      );

      const okOutcomes = outcomes.filter((o) => o.ok);
      if (okOutcomes.length === 0) {
        const reason = outcomes.find((o) => o.reason)?.reason ?? 'YOLO findSimilarChunks unavailable';
        this.lastDegradedReason = reason;
        return { ok: false, degraded: true, reason, hits: [] };
      }

      const mergedByPath = new Map<string, RawSearchCandidate>();
      for (const out of okOutcomes) {
        for (const hit of out.hits) {
          const prev = mergedByPath.get(hit.path);
          if (!prev || hit.score > prev.score) {
            mergedByPath.set(hit.path, hit);
          }
        }
      }
      this.lastDegradedReason = null;
      return {
        ok: true,
        degraded: false,
        reason: null,
        hits: [...mergedByPath.values()].sort((a, b) => b.score - a.score).slice(0, opts.limit),
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.lastDegradedReason = reason;
      return { ok: false, degraded: true, reason, hits: [] };
    }
  }
}
