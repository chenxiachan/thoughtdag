import { stripFrontmatter } from './lexical-adapter';
import { BuiltInLexicalAdapter } from './lexical-adapter';
import {
  assertMarkdownPath,
  assertNoExplicitNonMdExtension,
  assertWithinVaultRoot,
  normalizeVaultFolderPath,
  normalizeVaultRelPath,
  sanitizeNoteFileName,
} from './path-guard';
import {
  buildScopeForPreset,
  classifyNote,
  classifyNoteWithContent,
  extractTagsFromContent,
  isAllowedByTierPreset,
  isPathIgnoredByPolicy,
  matchesRequestFilters,
  parseVaultPolicyJson,
} from './policy-filter';
import { fuseRrf } from './rrf';
import {
  DEFAULT_KNOWLEDGE_SETTINGS,
  VaultSecurityError,
  mergeKnowledgeSettings,
  type ActiveBackend,
  type KnowledgeSettings,
  type NeighborHit,
  type NeighborRelation,
  type NeighborsRequest,
  type RawSearchCandidate,
  type SaveNoteRequest,
  type SaveNoteResult,
  type SearchHit,
  type SearchRequest,
  type TierPreset,
  type VaultFileMeta,
  type VaultHostPort,
  type VaultNotePayload,
  type VaultStatusPayload,
} from './types';
import { BuiltInVectorAdapter } from './vector-adapter';
import { YoloPluginAdapter, type YoloDetectionResult } from './yolo-adapter';

const MAX_NOTE_BYTES = 200 * 1024;

function truncateUtf8Safe(input: string, maxBytes: number): { text: string; truncated: boolean } {
  const encoder = new TextEncoder();
  const encoded = encoder.encode(input);
  if (encoded.byteLength <= maxBytes) {
    return { text: input, truncated: false };
  }
  let cut = maxBytes;
  while (cut > 0 && (encoded[cut] & 0xc0) === 0x80) cut--;
  const decoded = new TextDecoder('utf-8', { fatal: false })
    .decode(encoded.subarray(0, cut))
    .replace(/[\uD800-\uDBFF]$/, '')
    .trimEnd();
  return { text: decoded, truncated: true };
}

function buildReferencesSection(sourcePaths: string[] | undefined): string {
  if (!Array.isArray(sourcePaths) || sourcePaths.length === 0) return '';
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const raw of sourcePaths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    let normalized: string;
    try {
      normalized = normalizeVaultRelPath(raw);
    } catch {
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const withoutExt = normalized.replace(/\.md$/i, '');
    const base = withoutExt.split('/').pop() ?? withoutExt;
    const link = withoutExt.includes('/') ? `[[${withoutExt}|${base}]]` : `[[${base}]]`;
    lines.push(`- ${link}`);
  }
  if (lines.length === 0) return '';
  return `\n\n## References\n\n${lines.join('\n')}`;
}

function formatDateYmd(d: Date): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function formatStampHm(d: Date): string {
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${formatDateYmd(d)} ${hh}:${mi}`;
}

/**
 * Deep module encapsulating vault knowledge indexing, fail-closed policy filtering,
 * multi-adapter RRF retrieval, graph-neighbor resolution, and safe note write-back.
 */
export class VaultKnowledgeModule {
  private host: VaultHostPort;
  private settings: KnowledgeSettings;
  private lexical: BuiltInLexicalAdapter;
  private vector: BuiltInVectorAdapter;
  private yolo: YoloPluginAdapter;
  private lastYoloDetection: YoloDetectionResult = { present: false };
  private lastActiveBackend: ActiveBackend = 'builtin-bm25';
  private lastDegradedReason: string | null = null;
  private initialized = false;

  constructor(host: VaultHostPort, initialSettings?: Partial<KnowledgeSettings> | null) {
    this.host = host;
    this.settings = mergeKnowledgeSettings(initialSettings ?? DEFAULT_KNOWLEDGE_SETTINGS);
    this.lexical = new BuiltInLexicalAdapter(host);
    this.vector = new BuiltInVectorAdapter(host, () => this.settings.embedding, () => this.settings.policy);
    this.yolo = new YoloPluginAdapter(() => this.host.getYoloPlugin());
  }

  getSettings(): KnowledgeSettings {
    return this.settings;
  }

  updateSettings(patch: Partial<KnowledgeSettings>): KnowledgeSettings {
    this.settings = mergeKnowledgeSettings({
      ...this.settings,
      ...patch,
      embedding: {
        ...this.settings.embedding,
        ...(patch.embedding ?? {}),
      },
      policy: {
        ...this.settings.policy,
        ...(patch.policy ?? {}),
      },
    });
    return this.settings;
  }

  dispose(): void {
    this.lexical.dispose();
  }

  async initialize(): Promise<void> {
    if (!this.initialized) {
      await this.lexical.sync(false);
      if (this.settings.embedding.enabled) {
        await this.vector.sync(false).catch(() => {
          /* optional embedding sync errors stay non-fatal */
        });
      }
      this.initialized = true;
    }
    await this.refreshYoloDetection();
  }

  async refreshYoloDetection(): Promise<YoloDetectionResult> {
    this.lastYoloDetection = await this.yolo.detect();
    return this.lastYoloDetection;
  }

  async onFileCreatedOrModified(relPath: string): Promise<void> {
    try {
      const normalized = normalizeVaultRelPath(relPath);
      if (!normalized.toLowerCase().endsWith('.md')) return;
      await this.lexical.upsertPath(normalized);
      if (this.settings.embedding.enabled) {
        void this.vector.upsertPath(normalized).catch(() => {});
      }
    } catch {
      /* restricted paths ignored */
    }
  }

  onFileDeleted(relPath: string): void {
    try {
      const normalized = normalizeVaultRelPath(relPath);
      this.lexical.removePath(normalized);
      if (this.settings.embedding.enabled) {
        void this.vector.removePath(normalized).catch(() => {});
      }
    } catch {
      /* restricted paths ignored */
    }
  }

  async onFileRenamed(oldPath: string, newPath: string): Promise<void> {
    this.onFileDeleted(oldPath);
    await this.onFileCreatedOrModified(newPath);
  }

  async importVaultPolicy(): Promise<{ loaded: boolean; path: string | null; ruleCount: number }> {
    const file = await this.host.readVaultPolicyFile();
    if (!file) {
      return { loaded: false, path: null, ruleCount: 0 };
    }
    const parsed = parseVaultPolicyJson(file.raw);
    this.settings = mergeKnowledgeSettings({
      ...this.settings,
      policy: parsed,
      policyLoaded: true,
      policySourcePath: file.path,
    });
    return {
      loaded: true,
      path: file.path,
      ruleCount: Object.keys(parsed.directoryDefaults).length,
    };
  }

  private async ensureLexicalReady(): Promise<void> {
    if (!this.initialized) {
      await this.lexical.sync(false);
      this.initialized = true;
    }
  }

  private async classifyWithRawFallback(meta: VaultFileMeta, rawContent?: string | null) {
    let text = rawContent;
    const needFm = !meta.frontmatter || Object.keys(meta.frontmatter).length === 0;
    const needTags =
      meta.tags.length === 0 &&
      (this.settings.policy.excludeTags.length > 0 || this.settings.policy.includeTags.length > 0);
    if (text === undefined && (needFm || needTags)) {
      text = await this.host.readNote(meta.path);
    }
    return classifyNoteWithContent({ path: meta.path, frontmatter: meta.frontmatter, tags: meta.tags }, text, this.settings.policy);
  }

  private resolvePlannedBackend(): ActiveBackend {
    const yoloReady =
      this.settings.yoloEnabled &&
      this.settings.backendPreference !== 'builtin' &&
      this.lastYoloDetection.present &&
      !this.lastDegradedReason;
    if (yoloReady) return 'yolo-hybrid';
    if (this.settings.embedding.enabled && !this.lastDegradedReason) return 'builtin-hybrid';
    return 'builtin-bm25';
  }

  async getStatus(): Promise<VaultStatusPayload> {
    await this.ensureLexicalReady();
    const prevPresent = this.lastYoloDetection.present;
    await this.refreshYoloDetection();
    if (prevPresent && !this.lastYoloDetection.present && this.settings.yoloEnabled && this.settings.backendPreference !== 'builtin') {
      this.lastDegradedReason = 'YOLO plugin unloaded; using built-in retrieval';
    } else if (!prevPresent && this.lastYoloDetection.present) {
      this.lastDegradedReason = null;
    }
    const lexStats = this.lexical.getStats();
    this.lastActiveBackend = this.resolvePlannedBackend();

    return {
      vaultName: this.host.getVaultName(),
      mounted: this.settings.mounted,
      activeBackend: this.lastActiveBackend,
      tierPreset: this.settings.tierPreset,
      backendPreference: this.settings.backendPreference,
      indexedCount: lexStats.indexedCount,
      vectorIndexedCount: this.vector.getChunkCount(),
      cacheBytes: lexStats.cacheBytes,
      policyLoaded: this.settings.policyLoaded,
      policySourcePath: this.settings.policySourcePath,
      yoloDetected: this.lastYoloDetection,
      yoloEnabled: this.settings.yoloEnabled,
      yoloKbId: this.settings.yoloKbId,
      degradedReason: this.lastDegradedReason,
      defaultWriteFolder: this.settings.defaultWriteFolder,
      folders: this.host.listFolders(),
    };
  }

  async search(req: SearchRequest): Promise<{
    results: SearchHit[];
    activeBackend: ActiveBackend;
    degradedReason: string | null;
  }> {
    await this.ensureLexicalReady();
    if (!this.settings.mounted) {
      return {
        results: [],
        activeBackend: this.lastActiveBackend,
        degradedReason: 'Vault knowledge base is currently unmounted',
      };
    }

    const tierPreset: TierPreset = req.tierPreset ?? this.settings.tierPreset;
    const limit = Math.max(1, Math.min(50, req.limit ?? 12));
    const query = (req.query ?? '').trim();
    const mode = req.mode ?? 'hybrid';

    // Empty query (quick `[[` browse): list top recent notes passing PolicyFilter & path guard
    if (!query) {
      const metas = [...this.host.listMarkdownMeta()].sort((a, b) => b.mtime - a.mtime);
      const hits: SearchHit[] = [];
      for (const meta of metas) {
        let normPath: string;
        try {
          normPath = assertWithinVaultRoot(this.host.getVaultBasePath(), meta.path);
        } catch {
          continue;
        }
        if (!normPath.toLowerCase().endsWith('.md')) continue;
        const content = await this.host.readNote(normPath);
        const cls = await this.classifyWithRawFallback({ ...meta, path: normPath }, content);
        if (!isAllowedByTierPreset(cls, tierPreset)) continue;
        if (!matchesRequestFilters(normPath, cls.tags, req)) continue;
        const body = content ? stripFrontmatter(content).body.replace(/\s+/g, ' ').trim() : '';
        hits.push({
          path: normPath,
          title: meta.basename,
          lineRange: [1, 1],
          snippet: body.slice(0, 180),
          score: 1,
          sourceTier: cls.sourceTier,
          authorship: cls.authorship,
          mtime: meta.mtime,
          backend: 'bm25',
          tags: cls.tags,
        });
        if (hits.length >= limit) break;
      }
      return { results: hits, activeBackend: this.resolvePlannedBackend(), degradedReason: this.lastDegradedReason };
    }

    const scope = buildScopeForPreset(this.settings.policy, tierPreset, req.folders, req.excludePaths);
    const overFetch = Math.max(limit * 4, 24);
    const rrfLists: Array<{ backend: 'bm25' | 'vector' | 'yolo'; items: RawSearchCandidate[] }> = [];

    if (mode !== 'semantic') {
      const bm25Hits = await this.lexical.search({ query, limit: overFetch });
      if (bm25Hits.length > 0) rrfLists.push({ backend: 'bm25', items: bm25Hits });
    }

    const wantYolo =
      mode !== 'lexical' &&
      this.settings.yoloEnabled &&
      this.settings.backendPreference !== 'builtin';
    let yoloWorked = false;
    let vectorWorked = false;
    let degradedReason: string | null = null;

    if (wantYolo) {
      await this.refreshYoloDetection();
      if (this.lastYoloDetection.present) {
        const yoloOutcome = await this.yolo.search({
          query,
          limit: overFetch,
          kbId: this.settings.yoloKbId || undefined,
          scope,
        });
        if (yoloOutcome.ok) {
          yoloWorked = true;
          this.lastDegradedReason = null;
          if (yoloOutcome.hits.length > 0) {
            rrfLists.push({ backend: 'yolo', items: yoloOutcome.hits });
          }
        } else {
          degradedReason = yoloOutcome.reason ?? 'YOLO retrieval unavailable';
          this.lastDegradedReason = degradedReason;
        }
      } else if (this.settings.backendPreference === 'yolo') {
        degradedReason = 'YOLO plugin not detected; using built-in retrieval';
        this.lastDegradedReason = degradedReason;
      }
    }

    if (mode !== 'lexical' && this.settings.embedding.enabled && (!yoloWorked || this.settings.backendPreference === 'builtin')) {
      try {
        const vecHits = await this.vector.search({ query, limit: overFetch });
        vectorWorked = true;
        if (vecHits.length > 0) rrfLists.push({ backend: 'vector', items: vecHits });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        degradedReason = degradedReason ?? msg;
        this.lastDegradedReason = degradedReason;
      }
    }

    if (mode === 'semantic' && !yoloWorked && !vectorWorked) {
      const bm25Fallback = await this.lexical.search({ query, limit: overFetch });
      if (bm25Fallback.length > 0) rrfLists.push({ backend: 'bm25', items: bm25Fallback });
    }

    const fused = fuseRrf(rrfLists, 60);
    const activeBackend: ActiveBackend = yoloWorked
      ? 'yolo-hybrid'
      : vectorWorked
        ? 'builtin-hybrid'
        : 'builtin-bm25';
    this.lastActiveBackend = activeBackend;

    const results: SearchHit[] = [];
    for (const item of fused) {
      let normPath: string;
      try {
        normPath = assertWithinVaultRoot(this.host.getVaultBasePath(), item.path);
      } catch {
        continue;
      }
      const meta = this.host.getMarkdownMeta(normPath);
      if (!meta) continue;
      const cls = await this.classifyWithRawFallback(meta);
      if (!isAllowedByTierPreset(cls, tierPreset)) continue;
      if (!matchesRequestFilters(meta.path, cls.tags, req)) continue;

      results.push({
        path: meta.path,
        title: meta.basename,
        lineRange: item.lineRange,
        snippet: item.snippet,
        score: item.score,
        sourceTier: cls.sourceTier,
        authorship: cls.authorship,
        mtime: meta.mtime,
        backend: item.backend,
        tags: cls.tags,
      });
      if (results.length >= limit) break;
    }

    return { results, activeBackend, degradedReason };
  }

  async neighbors(req: NeighborsRequest): Promise<{
    path: string;
    neighbors: NeighborHit[];
    activeBackend: ActiveBackend;
    degradedReason: string | null;
  }> {
    await this.ensureLexicalReady();
    const srcPath = assertMarkdownPath(assertWithinVaultRoot(this.host.getVaultBasePath(), req.path));
    if (isPathIgnoredByPolicy(srcPath, this.settings.policy)) {
      throw new VaultSecurityError(403, `Note is excluded by vault policy: ${srcPath}`);
    }
    const srcMeta = this.host.getMarkdownMeta(srcPath);
    if (!srcMeta) {
      throw new VaultSecurityError(404, `Note not found: ${srcPath}`);
    }

    const tierPreset: TierPreset = req.tierPreset ?? this.settings.tierPreset;
    const limit = Math.max(1, Math.min(30, req.limit ?? 8));
    const includeOutlinks = req.includeOutlinks !== false;
    const includeBacklinks = req.includeBacklinks !== false;
    const includeSemantic = req.includeSemantic !== false;

    const relationMap = new Map<string, NeighborRelation>();
    const resolvedLinks = this.host.getResolvedLinks();

    if (includeOutlinks) {
      const outs = resolvedLinks[srcPath] ?? {};
      for (const target of Object.keys(outs)) {
        if (target === srcPath) continue;
        relationMap.set(target, 'outlink');
      }
    }

    if (includeBacklinks) {
      for (const [callerPath, targets] of Object.entries(resolvedLinks)) {
        if (callerPath === srcPath) continue;
        if (!targets || !(srcPath in targets)) continue;
        const prev = relationMap.get(callerPath);
        relationMap.set(callerPath, prev === 'outlink' ? 'both' : 'backlink');
      }
    }

    const semanticCandidates = new Map<string, RawSearchCandidate>();
    let degradedReason: string | null = this.lastDegradedReason;
    let activeBackend: ActiveBackend = this.resolvePlannedBackend();

    if (includeSemantic) {
      degradedReason = null;
      activeBackend = 'builtin-bm25';
      let simDone = false;
      if (this.settings.yoloEnabled && this.settings.backendPreference !== 'builtin') {
        await this.refreshYoloDetection();
        if (this.lastYoloDetection.present) {
          const yoloSim = await this.yolo.findSimilar({
            path: srcPath,
            limit: limit * 3,
            kbId: this.settings.yoloKbId || undefined,
          });
          if (yoloSim.ok) {
            simDone = true;
            activeBackend = 'yolo-hybrid';
            this.lastDegradedReason = null;
            for (const h of yoloSim.hits) semanticCandidates.set(h.path, h);
          } else {
            degradedReason = yoloSim.reason;
            this.lastDegradedReason = degradedReason;
          }
        }
      }

      if (!simDone && this.settings.embedding.enabled) {
        try {
          const vecSim = await this.vector.findSimilar({ path: srcPath, limit: limit * 3 });
          if (vecSim.length > 0) {
            simDone = true;
            activeBackend = 'builtin-hybrid';
            for (const h of vecSim) semanticCandidates.set(h.path, h);
          }
        } catch (err) {
          degradedReason = degradedReason ?? (err instanceof Error ? err.message : String(err));
          this.lastDegradedReason = degradedReason;
        }
      }

      if (!simDone) {
        const lexSim = await this.lexical.findSimilar({ path: srcPath, limit: limit * 3 });
        for (const h of lexSim) semanticCandidates.set(h.path, h);
      }
      this.lastActiveBackend = activeBackend;
    }

    const candidatePaths = new Set<string>([...relationMap.keys(), ...semanticCandidates.keys()]);
    candidatePaths.delete(srcPath);

    const neighbors: NeighborHit[] = [];
    for (const rawPath of candidatePaths) {
      let normPath: string;
      try {
        normPath = assertWithinVaultRoot(this.host.getVaultBasePath(), rawPath);
      } catch {
        continue;
      }
      if (!normPath.toLowerCase().endsWith('.md')) continue;
      const meta = this.host.getMarkdownMeta(normPath);
      if (!meta) continue;
      const rawContent = await this.host.readNote(normPath);
      if (rawContent === null) continue;
      const cls = await this.classifyWithRawFallback(meta, rawContent);
      if (!isAllowedByTierPreset(cls, tierPreset)) continue;

      const relation = relationMap.get(normPath) ?? 'semantic';
      const sem = semanticCandidates.get(normPath);
      const cleanBody = stripFrontmatter(rawContent).body.replace(/\s+/g, ' ').trim();
      const snippet = sem?.snippet || cleanBody.slice(0, 180);
      const relationBonus =
        relation === 'both' ? 3 : relation === 'outlink' || relation === 'backlink' ? 2 : 0;

      neighbors.push({
        path: meta.path,
        title: meta.basename,
        relation,
        sourceTier: cls.sourceTier,
        authorship: cls.authorship,
        snippet,
        score: Number(((sem?.score ?? 0.5) + relationBonus).toFixed(6)),
        mtime: meta.mtime,
        lineRange: sem?.lineRange ?? [1, 1],
      });
    }

    neighbors.sort((a, b) => b.score - a.score || b.mtime - a.mtime);
    return {
      path: srcPath,
      neighbors: neighbors.slice(0, limit),
      activeBackend,
      degradedReason,
    };
  }

  async getNote(rawPath: string): Promise<VaultNotePayload> {
    const normPath = assertMarkdownPath(assertWithinVaultRoot(this.host.getVaultBasePath(), rawPath));
    if (isPathIgnoredByPolicy(normPath, this.settings.policy)) {
      throw new VaultSecurityError(403, `Note is excluded by vault policy: ${normPath}`);
    }
    const meta = this.host.getMarkdownMeta(normPath);
    const content = await this.host.readNote(normPath);
    if (content === null) {
      throw new VaultSecurityError(404, `Note not found: ${normPath}`);
    }
    const statInfo = await this.host.getMtime(normPath);
    const effectiveMeta: VaultFileMeta = meta ?? {
      path: normPath,
      basename: normPath.split('/').pop()?.replace(/\.md$/i, '') ?? normPath,
      mtime: statInfo.mtime,
      size: Buffer.byteLength(content, 'utf8'),
      aliases: [],
      tags: [],
      headings: [],
      frontmatter: {},
    };
    const cls = await this.classifyWithRawFallback(effectiveMeta, content);
    if (cls.ignored || cls.sourceTier === 'ignore') {
      throw new VaultSecurityError(403, `Note is excluded by vault policy: ${normPath}`);
    }
    const { body } = stripFrontmatter(content);
    const { text: cleanMarkdown, truncated } = truncateUtf8Safe(body.trim(), MAX_NOTE_BYTES);

    return {
      path: normPath,
      title: effectiveMeta.basename,
      content,
      cleanMarkdown,
      mtime: effectiveMeta.mtime || statInfo.mtime,
      sourceTier: cls.sourceTier,
      authorship: cls.authorship,
      truncated,
      tags: cls.tags,
    };
  }

  async mtimeCheck(paths: string[]): Promise<Record<string, { exists: boolean; mtime: number }>> {
    const out = Object.create(null) as Record<string, { exists: boolean; mtime: number }>;
    if (!Array.isArray(paths)) {
      throw new VaultSecurityError(400, 'paths must be an array');
    }
    for (const raw of paths.slice(0, 200)) {
      if (typeof raw !== 'string') continue;
      const norm = assertWithinVaultRoot(this.host.getVaultBasePath(), raw);
      out[norm] = await this.host.getMtime(norm);
    }
    return out;
  }

  async openNote(rawPath: string, line?: number): Promise<{ ok: true; path: string }> {
    const norm = assertMarkdownPath(assertWithinVaultRoot(this.host.getVaultBasePath(), rawPath));
    if (isPathIgnoredByPolicy(norm, this.settings.policy)) {
      throw new VaultSecurityError(403, `Note is excluded by vault policy: ${norm}`);
    }
    const exists = await this.host.fileExists(norm);
    if (!exists) {
      throw new VaultSecurityError(404, `Note not found: ${norm}`);
    }
    const meta = this.host.getMarkdownMeta(norm);
    const content = await this.host.readNote(norm);
    const effectiveMeta: VaultFileMeta = meta ?? {
      path: norm,
      basename: norm.split('/').pop()?.replace(/\.md$/i, '') ?? norm,
      mtime: 0,
      size: 0,
      aliases: [],
      tags: [],
      headings: [],
      frontmatter: {},
    };
    const cls = await this.classifyWithRawFallback(effectiveMeta, content);
    if (cls.ignored || cls.sourceTier === 'ignore') {
      throw new VaultSecurityError(403, `Note is excluded by vault policy: ${norm}`);
    }
    const safeLine = typeof line === 'number' && Number.isFinite(line) && line >= 1 ? Math.floor(line) : undefined;
    await this.host.openNote(norm, safeLine);
    return { ok: true, path: norm };
  }

  private assertWriteFolderAllowed(folderRel: string): void {
    const whitelist = this.settings.policy.writeWhitelistFolders;
    if (!whitelist || whitelist.length === 0) return;
    const normalizedFolder = folderRel.toLowerCase();
    const ok = whitelist.some((allowed) => {
      const a = normalizeVaultFolderPath(allowed).toLowerCase();
      return normalizedFolder === a || normalizedFolder.startsWith(`${a}/`);
    });
    if (!ok) {
      throw new VaultSecurityError(403, `Target folder "${folderRel || '/'}" is outside the write whitelist`);
    }
  }

  async saveNote(req: SaveNoteRequest): Promise<SaveNoteResult> {
    if (req.mode !== 'create-new' && req.mode !== 'append-existing') {
      throw new VaultSecurityError(400, 'mode must be create-new or append-existing');
    }
    const rawBody = typeof req.content === 'string' ? req.content.trim() : '';
    if (!rawBody) {
      throw new VaultSecurityError(400, 'Note content must not be empty');
    }

    const basePath = this.host.getVaultBasePath();
    const now = new Date();
    const refs = buildReferencesSection(req.sourcePaths);

    if (req.mode === 'create-new') {
      assertNoExplicitNonMdExtension(req.fileName ?? '');
      const folderNorm = normalizeVaultFolderPath(req.folder ?? this.settings.defaultWriteFolder);
      if (folderNorm) {
        assertWithinVaultRoot(basePath, folderNorm);
      }
      this.assertWriteFolderAllowed(folderNorm);

      const safeFile = sanitizeNoteFileName(req.fileName ?? 'thoughtdag-note');
      const targetRel = folderNorm ? `${folderNorm}/${safeFile}` : safeFile;
      assertMarkdownPath(assertWithinVaultRoot(basePath, targetRel));

      if (isPathIgnoredByPolicy(targetRel, this.settings.policy, { ignoreIncludeRules: true })) {
        throw new VaultSecurityError(403, `Target path is excluded by vault policy: ${targetRel}`);
      }
      const writeCls = classifyNote(
        { path: targetRel, frontmatter: {}, tags: extractTagsFromContent(rawBody) },
        { ...this.settings.policy, includeFolders: [], includeTags: [] },
      );
      if (writeCls.ignored || writeCls.sourceTier === 'ignore') {
        throw new VaultSecurityError(403, `Target note is excluded by vault policy: ${targetRel}`);
      }

      if (await this.host.fileExists(targetRel)) {
        throw new VaultSecurityError(409, `File already exists: ${targetRel}`);
      }

      const bodyWithoutFm = stripFrontmatter(rawBody).body.trim();
      const frontmatter = [
        '---',
        'source_tier: L1',
        'authorship: user_original',
        'profile_eligible: true',
        `created: ${formatDateYmd(now)}`,
        'origin: thoughtdag-canvas',
        '---',
      ].join('\n');
      const finalContent = `${frontmatter}\n\n${bodyWithoutFm}${refs}\n`;

      const { mtime } = await this.host.createFile(targetRel, finalContent);
      await this.onFileCreatedOrModified(targetRel);
      return {
        ok: true,
        path: targetRel,
        mtime,
        mode: 'create-new',
        createdContent: finalContent,
      };
    }

    // append-existing: append-only timestamped block; never alters existing body
    const hasExplicitTarget = typeof req.targetPath === 'string' && req.targetPath.trim().length > 0;
    if (!hasExplicitTarget) {
      assertNoExplicitNonMdExtension(req.fileName ?? '');
    }
    const rawTarget = hasExplicitTarget
      ? req.targetPath!.trim()
      : (() => {
          const folderNorm = normalizeVaultFolderPath(req.folder ?? '');
          const safeFile = sanitizeNoteFileName(req.fileName ?? 'thoughtdag-note');
          return folderNorm ? `${folderNorm}/${safeFile}` : safeFile;
        })();
    const targetRel = assertMarkdownPath(assertWithinVaultRoot(basePath, rawTarget));
    const parentFolder = targetRel.includes('/') ? targetRel.slice(0, targetRel.lastIndexOf('/')) : '';
    this.assertWriteFolderAllowed(parentFolder);

    if (isPathIgnoredByPolicy(targetRel, this.settings.policy)) {
      throw new VaultSecurityError(403, `Target path is excluded by vault policy: ${targetRel}`);
    }

    if (!(await this.host.fileExists(targetRel))) {
      throw new VaultSecurityError(404, `Target note not found: ${targetRel}`);
    }

    const existingMeta = this.host.getMarkdownMeta(targetRel) ?? {
      path: targetRel,
      basename: targetRel.split('/').pop()?.replace(/\.md$/i, '') ?? targetRel,
      mtime: 0,
      size: 0,
      aliases: [],
      tags: [],
      headings: [],
      frontmatter: {},
    };
    const existingContent = await this.host.readNote(targetRel);
    const existingCls = await this.classifyWithRawFallback(existingMeta, existingContent);
    if (existingCls.ignored || existingCls.sourceTier === 'ignore') {
      throw new VaultSecurityError(403, `Target note is excluded by vault policy: ${targetRel}`);
    }
    if (this.settings.policy.excludeTags.length > 0) {
      const appendTags = extractTagsFromContent(rawBody);
      const excludedSet = new Set(this.settings.policy.excludeTags.map((tg) => tg.trim().replace(/^#/, '').toLowerCase()));
      if (appendTags.some((tg) => excludedSet.has(tg))) {
        throw new VaultSecurityError(403, `Appended content contains excluded tag`);
      }
    }

    const bodyWithoutFm = stripFrontmatter(rawBody).body.trim();
    const suffix = `\n\n---\n\n## ThoughtDAG Note (${formatStampHm(now)})\n\n${bodyWithoutFm}${refs}\n`;
    const { mtime } = await this.host.appendFile(targetRel, suffix);
    await this.onFileCreatedOrModified(targetRel);

    return {
      ok: true,
      path: targetRel,
      mtime,
      mode: 'append-existing',
    };
  }

  async reindex(opts?: { full?: boolean; importPolicy?: boolean }): Promise<VaultStatusPayload> {
    this.lastDegradedReason = null;
    this.yolo.clearDegradedReason();
    if (opts?.importPolicy) {
      await this.importVaultPolicy();
    }
    await this.lexical.sync(Boolean(opts?.full));
    this.initialized = true;
    if (this.settings.embedding.enabled) {
      try {
        await this.vector.sync(Boolean(opts?.full));
      } catch (err) {
        this.lastDegradedReason = `Embedding sync unavailable: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    return this.getStatus();
  }
}
