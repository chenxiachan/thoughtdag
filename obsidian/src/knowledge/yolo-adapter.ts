import type {
  RawSearchCandidate,
  YoloKnowledgeBaseInfo,
  YoloPluginLike,
  YoloRagAccess,
  YoloRagChunkHit,
  YoloRagScope,
} from './types';

export interface YoloDetectionResult {
  present: boolean;
  version?: string;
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

function extractRawList(raw: unknown): YoloRagChunkHit[] {
  if (Array.isArray(raw)) return raw as YoloRagChunkHit[];
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.results)) return obj.results as YoloRagChunkHit[];
    if (Array.isArray(obj.chunks)) return obj.chunks as YoloRagChunkHit[];
    if (Array.isArray(obj.items)) return obj.items as YoloRagChunkHit[];
  }
  return [];
}

function normalizeHits(raw: unknown, limit: number): RawSearchCandidate[] {
  const list = extractRawList(raw);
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
    const snippetRaw =
      typeof item.snippet === 'string'
        ? item.snippet
        : typeof item.content === 'string'
          ? item.content
          : typeof item.text === 'string'
            ? item.text
            : '';
    const snippet = snippetRaw.replace(/\s+/g, ' ').trim().slice(0, 220);

    const start =
      Array.isArray(item.lineRange) && typeof item.lineRange[0] === 'number'
        ? item.lineRange[0]
        : typeof item.startLine === 'number'
          ? item.startLine
          : 1;
    const end =
      Array.isArray(item.lineRange) && typeof item.lineRange[1] === 'number'
        ? item.lineRange[1]
        : typeof item.endLine === 'number'
          ? item.endLine
          : start;

    const prev = byPath.get(relPath);
    if (!prev || rawScore > prev.score) {
      byPath.set(relPath, {
        path: relPath,
        score: Number(rawScore.toFixed(6)),
        snippet,
        lineRange: [Math.max(1, start), Math.max(Math.max(1, start), end)],
        backend: 'yolo',
      });
    }
  }

  return [...byPath.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

/**
 * Thin read-only duck-typed adapter over an optional peer semantic search plugin.
 * Never opens peer IndexedDB databases or reads peer credentials.
 */
export class YoloPluginAdapter {
  private getPlugin: () => YoloPluginLike | null;
  private detectTimeoutMs: number;
  private queryTimeoutMs: number;
  private lastDegradedReason: string | null = null;

  constructor(
    getPlugin: () => YoloPluginLike | null,
    opts?: { detectTimeoutMs?: number; queryTimeoutMs?: number },
  ) {
    this.getPlugin = getPlugin;
    this.detectTimeoutMs = opts?.detectTimeoutMs ?? 2000;
    this.queryTimeoutMs = opts?.queryTimeoutMs ?? 8000;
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

  async detect(): Promise<YoloDetectionResult> {
    try {
      const resolved = this.resolveAccess();
      if (!resolved) return { present: false };
      const rawKbs = await withTimeout(
        Promise.resolve(resolved.access.listKnowledgeBases()),
        this.detectTimeoutMs,
        'YOLO knowledge base detection',
      );
      const kbList = Array.isArray(rawKbs)
        ? rawKbs.filter((k): k is YoloKnowledgeBaseInfo => Boolean(k && typeof k.id === 'string' && typeof k.name === 'string'))
        : [];
      return {
        present: true,
        version: typeof resolved.plugin.manifest?.version === 'string' ? resolved.plugin.manifest.version : undefined,
        kbList,
      };
    } catch (err) {
      this.lastDegradedReason = err instanceof Error ? err.message : String(err);
      return { present: false };
    }
  }

  private async pickEngine(access: YoloRagAccess, kbId?: string) {
    let targetKb = kbId?.trim();
    if (!targetKb) {
      const kbs = await withTimeout(
        Promise.resolve(access.listKnowledgeBases()),
        this.detectTimeoutMs,
        'YOLO listKnowledgeBases',
      );
      if (Array.isArray(kbs) && kbs.length > 0 && typeof kbs[0]?.id === 'string') {
        targetKb = kbs[0].id;
      }
    }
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
    scope?: YoloRagScope;
    minSimilarity?: number;
  }): Promise<YoloQueryOutcome> {
    try {
      const resolved = this.resolveAccess();
      if (!resolved) {
        const reason = 'YOLO RAG access unavailable';
        this.lastDegradedReason = reason;
        return { ok: false, degraded: true, reason, hits: [] };
      }
      const engine = await this.pickEngine(resolved.access, opts.kbId);
      if (!engine || typeof engine.processQuery !== 'function') {
        const reason = 'YOLO engine signature mismatch (missing processQuery)';
        this.lastDegradedReason = reason;
        return { ok: false, degraded: true, reason, hits: [] };
      }
      const raw = await withTimeout(
        Promise.resolve(
          engine.processQuery({
            query: opts.query,
            scope: opts.scope,
            minSimilarity: opts.minSimilarity ?? 0.2,
            limit: opts.limit,
          }),
        ),
        this.queryTimeoutMs,
        'YOLO processQuery',
      );
      this.lastDegradedReason = null;
      return { ok: true, degraded: false, reason: null, hits: normalizeHits(raw, opts.limit) };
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
    minSimilarity?: number;
  }): Promise<YoloQueryOutcome> {
    try {
      const resolved = this.resolveAccess();
      if (!resolved) {
        const reason = 'YOLO RAG access unavailable';
        this.lastDegradedReason = reason;
        return { ok: false, degraded: true, reason, hits: [] };
      }
      const engine = await this.pickEngine(resolved.access, opts.kbId);
      if (!engine || typeof engine.findSimilarChunks !== 'function') {
        const reason = 'YOLO engine missing findSimilarChunks';
        this.lastDegradedReason = reason;
        return { ok: false, degraded: true, reason, hits: [] };
      }
      const raw = await withTimeout(
        Promise.resolve(
          engine.findSimilarChunks({
            path: opts.path,
            limit: opts.limit,
            minSimilarity: opts.minSimilarity ?? 0.25,
          }),
        ),
        this.queryTimeoutMs,
        'YOLO findSimilarChunks',
      );
      this.lastDegradedReason = null;
      return {
        ok: true,
        degraded: false,
        reason: null,
        hits: normalizeHits(raw, opts.limit).filter((h) => h.path !== opts.path),
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.lastDegradedReason = reason;
      return { ok: false, degraded: true, reason, hits: [] };
    }
  }
}
