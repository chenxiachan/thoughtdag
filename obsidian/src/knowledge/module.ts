import { existsSync } from 'node:fs';
import path from 'node:path';
import { stripFrontmatter, BuiltInLexicalAdapter } from './lexical-adapter';
import {
  LocalModelRegistry,
  type DiscoveredLocalModel,
  type LocalModelRegistryOptions,
  type LocalModelsSnapshot,
} from './local-models';
import {
  ModelDownloader,
  type DownloadModelRequest,
  type ManagedDownloadedModel,
  type ModelDownloadProgress,
  type ModelDownloaderOptions,
} from './model-downloader';
import {
  OnnxRuntimeManager,
  type OnnxRuntimeManagerOptions,
  type OnnxRuntimeStatus,
  type RuntimeManifestInput,
  type WebGpuCapability,
} from './onnx-runtime-manager';
import {
  OnnxEmbeddingAdapter,
  type OnnxAdapterDiagnostics,
  type OnnxWorkerSessionFactory,
} from './onnx-worker-adapter';
import {
  assertMarkdownPath,
  assertNoExplicitNonMdExtension,
  assertWithinVaultRoot,
  normalizeVaultFolderPath,
  normalizeVaultRelPath,
  sanitizeNoteFileName,
} from './path-guard';
import { PdfTextExtractor, type PdfTextExtractorOptions } from './pdf-extractor';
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
  type EmbeddingConfig,
  type KnowledgeBaseConfig,
  type KnowledgeBaseRuntimeInfo,
  type KnowledgeBaseSourceMode,
  type KnowledgeBaseStatusBadge,
  type KnowledgeSettings,
  type LocalModelsSettings,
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
  type VaultPolicyConfig,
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

function folderPrefixMatches(a: string, b: string): boolean {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  return la === lb || la.startsWith(`${lb}/`) || lb.startsWith(`${la}/`);
}

function intersectFolderLists(globalList: string[], kbList: string[]): string[] {
  if (globalList.length === 0) return [...kbList];
  if (kbList.length === 0) return [...globalList];
  const out: string[] = [];
  for (const k of kbList) {
    for (const g of globalList) {
      if (folderPrefixMatches(k, g)) {
        out.push(k.length >= g.length ? k : g);
      }
    }
  }
  return out.length > 0 ? [...new Set(out)] : ['__thoughtdag_empty_scope__'];
}

function sanitizeInputFolders(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const norm = normalizeVaultFolderPath(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function slugifyKbId(name: string, existingIds: Set<string>): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'kb';
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const cand = `${base}-${i}`;
    if (!existingIds.has(cand)) return cand;
  }
  return `kb-${Date.now()}`;
}

export interface LocalModelSelectResult {
  ok: true;
  kind: 'onnx-reusable' | 'service-reusable';
  model: DiscoveredLocalModel;
  serviceOnline?: boolean;
  appliedEmbedding?: EmbeddingConfig;
  localOnnxModelPath?: string;
  onnxFile?: string;
  dimension?: number | null;
  quantization?: string;
  pooling?: string;
  runtimeReadyForWave3?: boolean;
  runtimeReady?: boolean;
  runtimeSource?: OnnxRuntimeStatus['source'];
  activeEngineId?: string;
  guidance: string;
  snapshot: LocalModelsSnapshot;
}

/**
 * Deep module encapsulating vault knowledge indexing, Multi-KB policy boundaries,
 * fail-closed filtering, multi-adapter RRF retrieval, graph-neighbor resolution,
 * debounced auto-updates, PDF extraction, local model discovery, and safe note write-back.
 */
export class VaultKnowledgeModule {
  private host: VaultHostPort;
  private settings: KnowledgeSettings;
  private pdfExtractor: PdfTextExtractor;
  private onnxRuntime: OnnxRuntimeManager;
  private modelDownloader: ModelDownloader;
  private localModels: LocalModelRegistry;
  private lexical: BuiltInLexicalAdapter;
  private vector: BuiltInVectorAdapter;
  private yolo: YoloPluginAdapter;
  private activeOnnxEngine: OnnxEmbeddingAdapter | null = null;
  private activeOnnxEngineKey = '';
  private onnxSessionFactory?: OnnxWorkerSessionFactory;
  private onnxIdleTimeoutMs?: number;
  private probeWebGpuFn?: () => Promise<WebGpuCapability>;
  private onSettingsChanged?: (next: KnowledgeSettings) => void | Promise<void>;
  private lastYoloDetection: YoloDetectionResult = { present: false };
  private lastActiveBackend: ActiveBackend = 'builtin-bm25';
  private lastDegradedReason: string | null = null;
  private initialized = false;
  private lexicalInitialized = false;
  private indexingRunning = false;
  private activeIndexAbort: AbortController | null = null;
  private pendingAutoOps = new Map<string, 'upsert' | 'delete'>();
  private autoUpdateTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    host: VaultHostPort,
    initialSettings?: Partial<KnowledgeSettings> | null,
    opts?: {
      onSettingsChanged?: (next: KnowledgeSettings) => void | Promise<void>;
      vectorRetryBaseDelayMs?: number;
      localModelsOpts?: LocalModelRegistryOptions;
      pdfExtractorOpts?: PdfTextExtractorOptions;
      pluginRuntimeDir?: string | null;
      onnxRuntimeOpts?: OnnxRuntimeManagerOptions;
      modelDownloaderOpts?: ModelDownloaderOptions;
      onnxSessionFactory?: OnnxWorkerSessionFactory;
      onnxIdleTimeoutMs?: number;
      probeWebGpu?: () => Promise<WebGpuCapability>;
    },
  ) {
    this.host = host;
    this.settings = mergeKnowledgeSettings(initialSettings ?? DEFAULT_KNOWLEDGE_SETTINGS);
    this.onSettingsChanged = opts?.onSettingsChanged;
    this.onnxSessionFactory = opts?.onnxSessionFactory;
    this.onnxIdleTimeoutMs = opts?.onnxIdleTimeoutMs;
    this.probeWebGpuFn = opts?.probeWebGpu;

    const cacheDir = host.getPluginCacheDir();
    const runtimeDir =
      opts?.pluginRuntimeDir !== undefined
        ? opts.pluginRuntimeDir
        : (host.getPluginRuntimeDir?.() ?? (cacheDir ? path.join(path.dirname(cacheDir), 'runtime') : null));

    this.pdfExtractor = new PdfTextExtractor({
      cacheDir,
      ...opts?.pdfExtractorOpts,
    });
    this.onnxRuntime = new OnnxRuntimeManager({
      pluginRuntimeDir: runtimeDir,
      vaultBasePath: host.getVaultBasePath(),
      yoloRuntimeDirOverride: opts?.localModelsOpts?.pathOverrides?.yoloRuntimeDir ?? null,
      ...(opts?.probeWebGpu ? { probeWebGpu: opts.probeWebGpu } : {}),
      ...opts?.onnxRuntimeOpts,
    });
    this.modelDownloader = new ModelDownloader({
      pluginRuntimeDir: runtimeDir,
      getSharedModelDirs: () => this.settings.localModels.sharedModelDirs,
      getPreferredSharedDownloadDir: () => this.settings.localModels.preferredSharedDownloadDir,
      ...opts?.modelDownloaderOpts,
    });
    this.localModels = new LocalModelRegistry({
      vaultBasePath: host.getVaultBasePath(),
      initialPreferences: this.settings.localModels,
      isManagedDir: (d) => this.modelDownloader.isManagedDirectory(d),
      ...opts?.localModelsOpts,
      pathOverrides: {
        ...(opts?.localModelsOpts?.pathOverrides ?? {}),
        thoughtdagModelsDir:
          opts?.localModelsOpts?.pathOverrides?.thoughtdagModelsDir ??
          this.modelDownloader.getManagedModelsDir() ??
          undefined,
      },
    });
    this.lexical = new BuiltInLexicalAdapter(host, {
      isPdfEnabled: () => this.settings.retrieval.indexPdf,
      pdfExtractor: this.pdfExtractor,
      getPolicy: () => this.settings.policy,
    });
    this.vector = new BuiltInVectorAdapter(
      host,
      () => this.settings.embedding,
      () => this.settings.policy,
      {
        retryBaseDelayMs: opts?.vectorRetryBaseDelayMs,
        isPdfEnabled: () => this.settings.retrieval.indexPdf,
        pdfExtractor: this.pdfExtractor,
        getEngine: () => this.getActiveOnnxEngine(),
      },
    );
    this.yolo = new YoloPluginAdapter(() => this.host.getYoloPlugin(), {
      getQueryTimeoutMs: () => this.settings.retrieval.yoloQueryTimeoutMs,
    });
  }

  private resetOnnxEngine(): void {
    if (this.activeOnnxEngine) {
      void this.activeOnnxEngine.dispose().catch(() => {});
      this.activeOnnxEngine = null;
      this.activeOnnxEngineKey = '';
    }
  }

  private getActiveOnnxEngine(): OnnxEmbeddingAdapter | null {
    const lm = this.settings.localModels;
    const modelDir = lm.localOnnxModelPath?.trim();
    const onnxFile = lm.localOnnxFile?.trim();
    if (!modelDir || !onnxFile) return null;

    const desiredKey = `${lm.selectedModelId}::${modelDir}::${onnxFile}::${lm.device}::${lm.localOnnxPooling}`;
    if (this.activeOnnxEngine && this.activeOnnxEngineKey === desiredKey) {
      return this.activeOnnxEngine;
    }

    this.resetOnnxEngine();

    const tokenizerFile = path.join(modelDir, 'tokenizer.json');
    const configCandidate = path.join(modelDir, 'config.json');
    this.activeOnnxEngine = new OnnxEmbeddingAdapter({
      target: {
        modelId: lm.selectedModelId || path.basename(modelDir),
        localDir: modelDir,
        onnxFile,
        tokenizerFile,
        configFile: existsSync(configCandidate) ? configCandidate : null,
        dimension: lm.localOnnxDimension,
        quantization: lm.localOnnxQuantization || 'unknown',
        pooling: lm.localOnnxPooling,
      },
      device: lm.device,
      runtimeManager: this.onnxRuntime,
      idleTimeoutMs: this.onnxIdleTimeoutMs,
      probeWebGpu: this.probeWebGpuFn,
      sessionFactory: this.onnxSessionFactory,
    });
    this.activeOnnxEngineKey = desiredKey;
    return this.activeOnnxEngine;
  }

  private isVectorEmbeddingActive(): boolean {
    return (
      Boolean(this.getActiveOnnxEngine()) ||
      (this.settings.embedding.enabled &&
        Boolean(this.settings.embedding.baseURL) &&
        Boolean(this.settings.embedding.model))
    );
  }

  private async emitSettingsChanged(): Promise<void> {
    if (this.onSettingsChanged) {
      await this.onSettingsChanged(this.settings);
    }
  }

  getSettings(): KnowledgeSettings {
    return this.settings;
  }

  updateSettings(patch: Partial<KnowledgeSettings>): KnowledgeSettings {
    let nextKbs = patch.knowledgeBases ?? this.settings.knowledgeBases;
    let nextTier = patch.tierPreset ?? this.settings.tierPreset;

    if (patch.tierPreset && !patch.knowledgeBases && !patch.activeKbId) {
      nextKbs = nextKbs.map((kb) =>
        kb.id === this.settings.activeKbId ? { ...kb, tierPreset: patch.tierPreset! } : kb,
      );
    } else if (patch.activeKbId && !patch.tierPreset) {
      const target = nextKbs.find((kb) => kb.id === patch.activeKbId);
      if (target) nextTier = target.tierPreset;
    }

    this.settings = mergeKnowledgeSettings({
      ...this.settings,
      ...patch,
      tierPreset: nextTier,
      knowledgeBases: nextKbs,
      embedding: {
        ...this.settings.embedding,
        ...(patch.embedding ?? {}),
      },
      localModels: {
        ...this.settings.localModels,
        ...(patch.localModels ?? {}),
      },
      retrieval: {
        ...this.settings.retrieval,
        ...(patch.retrieval ?? {}),
      },
      policy: {
        ...this.settings.policy,
        ...(patch.policy ?? {}),
      },
    });
    this.localModels.updatePreferences(this.settings.localModels);
    if (patch.localModels) {
      this.getActiveOnnxEngine();
    }
    return this.settings;
  }

  dispose(): void {
    if (this.autoUpdateTimer) {
      clearTimeout(this.autoUpdateTimer);
      this.autoUpdateTimer = null;
    }
    this.activeIndexAbort?.abort();
    this.activeIndexAbort = null;
    this.onnxRuntime.cancelInstall();
    this.modelDownloader.cancelDownload();
    this.resetOnnxEngine();
    this.lexical.dispose();
    void this.pdfExtractor.dispose();
  }

  getOnnxDiagnostics(): OnnxAdapterDiagnostics | null {
    return this.getActiveOnnxEngine()?.getDiagnostics() ?? null;
  }

  async getOnnxRuntimeStatus(): Promise<OnnxRuntimeStatus> {
    return this.onnxRuntime.getStatus();
  }

  async installOnnxRuntime(opts?: {
    baseUrl?: string;
    manifest?: RuntimeManifestInput;
    force?: boolean;
    signal?: AbortSignal;
    onProgress?: Parameters<OnnxRuntimeManager['install']>[0] extends infer O
      ? O extends { onProgress?: infer P }
        ? P
        : never
      : never;
  }): Promise<OnnxRuntimeStatus> {
    const status = await this.onnxRuntime.install(opts);
    await this.localModels.scanAll({ probeServices: false });
    return status;
  }

  cancelOnnxRuntimeInstall(): { cancelled: boolean } {
    return this.onnxRuntime.cancelInstall();
  }

  async uninstallOnnxRuntime(): Promise<{ uninstalled: true; status: OnnxRuntimeStatus }> {
    const res = await this.onnxRuntime.uninstall();
    await this.localModels.scanAll({ probeServices: false });
    return res;
  }

  getModelDownloadStatus(): ModelDownloadProgress | null {
    return this.modelDownloader.getProgressSnapshot();
  }

  listManagedDownloadedModels(): ManagedDownloadedModel[] {
    return this.modelDownloader.listManagedModels();
  }

  async downloadCuratedModel(
    opts: Omit<DownloadModelRequest, 'device' | 'downloadSource' | 'customDownloadUrl' | 'targetMode' | 'sharedRootDir'> & {
      device?: KnowledgeSettings['localModels']['device'];
      downloadSource?: KnowledgeSettings['localModels']['downloadSource'];
      customDownloadUrl?: string;
      targetMode?: KnowledgeSettings['localModels']['downloadTarget'];
      sharedRootDir?: string;
      setAsCurrent?: boolean;
    },
  ): Promise<{
    ok: true;
    downloaded: ManagedDownloadedModel;
    selected?: LocalModelSelectResult;
    snapshot: LocalModelsSnapshot;
  }> {
    const lm = this.settings.localModels;
    const downloaded = await this.modelDownloader.download({
      catalogId: opts.catalogId,
      device: opts.device ?? lm.device,
      downloadSource: opts.downloadSource ?? lm.downloadSource,
      customDownloadUrl: opts.customDownloadUrl ?? lm.customDownloadUrl,
      targetMode: opts.targetMode ?? lm.downloadTarget,
      sharedRootDir: opts.sharedRootDir ?? lm.preferredSharedDownloadDir,
      expectedSha256: opts.expectedSha256,
      signal: opts.signal,
      onProgress: opts.onProgress,
    });

    const snapshot = await this.localModels.scanAll({ probeServices: false });
    let selected: LocalModelSelectResult | undefined;
    if (opts.setAsCurrent) {
      const match = snapshot.reusable.find((m) => m.localDir === downloaded.localDir);
      if (match) {
        selected = await this.selectLocalModel(match.id);
      }
    }
    return {
      ok: true,
      downloaded,
      ...(selected ? { selected } : {}),
      snapshot: this.localModels.getSnapshot(),
    };
  }

  cancelModelDownload(catalogId?: string): { cancelled: boolean; catalogId?: string } {
    return this.modelDownloader.cancelDownload(catalogId);
  }

  async deleteDownloadedModel(req: {
    modelId?: string;
    localDir?: string;
    catalogId?: string;
  }): Promise<{ ok: true; deleted: true; localDir: string; catalogId: string; snapshot: LocalModelsSnapshot }> {
    const res = this.modelDownloader.deleteDownloadedModel(req);
    const activeDir = this.settings.localModels.localOnnxModelPath.trim();
    const cmpDeleted = path.resolve(res.localDir).toLowerCase();
    const cmpActive = activeDir ? path.resolve(activeDir).toLowerCase() : '';
    if (cmpActive && cmpActive === cmpDeleted) {
      this.resetOnnxEngine();
      this.settings = mergeKnowledgeSettings({
        ...this.settings,
        localModels: {
          ...this.settings.localModels,
          selectedModelId: '',
          localOnnxModelPath: '',
          localOnnxFile: '',
          localOnnxDimension: null,
          localOnnxQuantization: '',
        },
      });
      this.localModels.updatePreferences(this.settings.localModels);
      await this.emitSettingsChanged();
    }
    const snapshot = await this.localModels.scanAll({ probeServices: false });
    return { ...res, snapshot };
  }

  async getLocalModels(opts?: { rescan?: boolean; probeServices?: boolean }): Promise<LocalModelsSnapshot> {
    const snap = this.localModels.getSnapshot();
    if (opts?.rescan || !snap.scannedAt) {
      return this.localModels.scanAll({ probeServices: opts?.probeServices });
    }
    return snap;
  }

  async scanLocalModels(opts?: { sharedModelDirs?: string[]; probeServices?: boolean }): Promise<LocalModelsSnapshot> {
    if (opts?.sharedModelDirs !== undefined) {
      const nextDirs = this.localModels.setSharedModelDirs(opts.sharedModelDirs);
      this.settings = mergeKnowledgeSettings({
        ...this.settings,
        localModels: {
          ...this.settings.localModels,
          sharedModelDirs: nextDirs,
        },
      });
      await this.emitSettingsChanged();
    }
    return this.localModels.scanAll({ probeServices: opts?.probeServices });
  }

  async updateLocalModelPreferences(patch: Partial<LocalModelsSettings>): Promise<LocalModelsSnapshot> {
    this.settings = mergeKnowledgeSettings({
      ...this.settings,
      localModels: {
        ...this.settings.localModels,
        ...patch,
      },
    });
    this.localModels.updatePreferences(this.settings.localModels);
    this.getActiveOnnxEngine();
    await this.emitSettingsChanged();
    return this.localModels.getSnapshot();
  }

  async selectLocalModel(modelId: string): Promise<LocalModelSelectResult> {
    let target;
    try {
      target = await this.localModels.resolveRunnableTarget(modelId);
    } catch (err) {
      throw new VaultSecurityError(400, err instanceof Error ? err.message : String(err));
    }
    if (!target) {
      throw new VaultSecurityError(404, `Local model not found: ${modelId}`);
    }

    if (target.kind === 'service-reusable') {
      this.resetOnnxEngine();
      this.settings = mergeKnowledgeSettings({
        ...this.settings,
        embedding: {
          ...this.settings.embedding,
          enabled: true,
          baseURL: target.baseUrl,
          model: target.modelName,
          apiKey: '',
        },
        localModels: {
          ...this.settings.localModels,
          selectedModelId: target.model.id,
          localOnnxModelPath: '',
          localOnnxFile: '',
          localOnnxDimension: target.model.dimension,
          localOnnxQuantization: target.model.quantization,
        },
      });
      this.localModels.updatePreferences(this.settings.localModels);
      await this.emitSettingsChanged();
      return {
        ok: true,
        kind: 'service-reusable',
        model: target.model,
        serviceOnline: target.serviceOnline,
        appliedEmbedding: { ...this.settings.embedding },
        guidance: target.guidance,
        snapshot: this.localModels.getSnapshot(),
      };
    }

    this.settings = mergeKnowledgeSettings({
      ...this.settings,
      localModels: {
        ...this.settings.localModels,
        selectedModelId: target.model.id,
        localOnnxModelPath: target.localDir,
        localOnnxFile: target.onnxFile,
        localOnnxDimension: target.dimension,
        localOnnxQuantization: target.quantization,
        localOnnxPooling: target.pooling,
      },
    });
    this.localModels.updatePreferences(this.settings.localModels);
    const engine = this.getActiveOnnxEngine();
    const runtimeStatus = await this.onnxRuntime.getStatus({ probeGpu: false });
    await this.emitSettingsChanged();
    return {
      ok: true,
      kind: 'onnx-reusable',
      model: target.model,
      localOnnxModelPath: target.localDir,
      onnxFile: target.onnxFile,
      dimension: target.dimension,
      quantization: target.quantization,
      pooling: target.pooling,
      runtimeReadyForWave3: true,
      runtimeReady: runtimeStatus.ready,
      runtimeSource: runtimeStatus.source,
      activeEngineId: engine?.id,
      guidance: runtimeStatus.ready
        ? `Local ONNX model loaded in-place (${runtimeStatus.source === 'yolo-reused' ? 'reusing YOLO runtime' : 'ThoughtDAG managed runtime'}).`
        : 'Local ONNX model registered. Install ONNX runtime or reuse YOLO runtime before indexing.',
      snapshot: this.localModels.getSnapshot(),
    };
  }

  private resolveKb(kbId?: string): KnowledgeBaseConfig {
    const requested = kbId?.trim();
    if (requested) {
      const found = this.settings.knowledgeBases.find((kb) => kb.id === requested);
      if (found) return found;
    }
    return (
      this.settings.knowledgeBases.find((kb) => kb.id === this.settings.activeKbId) ??
      this.settings.knowledgeBases[0] ??
      DEFAULT_KNOWLEDGE_SETTINGS.knowledgeBases[0]
    );
  }

  private effectivePolicyForKb(kb: KnowledgeBaseConfig): VaultPolicyConfig {
    const base = this.settings.policy;
    const includeFolders = intersectFolderLists(base.includeFolders, kb.includeFolders);
    const excludeFolders = [...new Set([...base.excludeFolders, ...kb.excludeFolders])];
    const writeWhitelistFolders =
      kb.writeWhitelistFolders && kb.writeWhitelistFolders.length > 0
        ? intersectFolderLists(base.writeWhitelistFolders, kb.writeWhitelistFolders)
        : [...base.writeWhitelistFolders];
    return {
      ...base,
      includeFolders,
      excludeFolders,
      writeWhitelistFolders,
    };
  }

  private shouldUseYoloForKb(kb: KnowledgeBaseConfig): boolean {
    if (!this.settings.yoloEnabled || this.settings.backendPreference === 'builtin') {
      return false;
    }
    return kb.sourceMode === 'yolo-mirror' || kb.id === 'default';
  }

  private targetYoloKbIdsForKb(kb: KnowledgeBaseConfig): string[] | undefined {
    if (kb.yoloKbIds && kb.yoloKbIds.length > 0) return kb.yoloKbIds;
    if (kb.yoloKbId?.trim()) return [kb.yoloKbId.trim()];
    if (this.settings.yoloKbId?.trim()) return [this.settings.yoloKbId.trim()];
    return undefined;
  }

  async initialize(): Promise<void> {
    if (!this.initialized) {
      this.indexingRunning = true;
      const ac = new AbortController();
      this.activeIndexAbort = ac;
      try {
        if (!this.lexicalInitialized) {
          await this.lexical.sync(false);
          this.lexicalInitialized = true;
        }
        if (this.isVectorEmbeddingActive()) {
          await this.vector
            .sync(false, {
              signal: ac.signal,
              concurrency: this.settings.retrieval.embeddingConcurrency,
            })
            .catch(() => {
              /* optional embedding sync errors stay non-fatal */
            });
        }
        this.initialized = true;
        this.pendingAutoOps.clear();
      } finally {
        if (this.activeIndexAbort === ac) this.activeIndexAbort = null;
        this.indexingRunning = false;
      }
    }
    await this.refreshYoloDetection();
  }

  async refreshYoloDetection(): Promise<YoloDetectionResult> {
    this.lastYoloDetection = await this.yolo.detect();
    return this.lastYoloDetection;
  }

  private isIndexablePath(relPath: string): boolean {
    const lower = relPath.toLowerCase();
    return lower.endsWith('.md') || (lower.endsWith('.pdf') && this.settings.retrieval.indexPdf);
  }

  private assertReadableVaultPath(rawPath: string): string {
    const norm = assertWithinVaultRoot(this.host.getVaultBasePath(), rawPath);
    const lower = norm.toLowerCase();
    if (lower.endsWith('.md')) return norm;
    if (lower.endsWith('.pdf')) {
      if (!this.settings.retrieval.indexPdf) {
        throw new VaultSecurityError(403, `PDF indexing is disabled: ${norm}`);
      }
      return norm;
    }
    throw new VaultSecurityError(403, `Only Markdown (.md) or enabled PDF (.pdf) files are allowed: ${norm}`);
  }

  async onFileCreatedOrModified(relPath: string): Promise<void> {
    try {
      const normalized = normalizeVaultRelPath(relPath);
      if (!this.isIndexablePath(normalized)) return;
      if (normalized.toLowerCase().endsWith('.pdf')) {
        this.pdfExtractor.invalidate(normalized);
      }
      await this.lexical.upsertPath(normalized);
      if (this.isVectorEmbeddingActive()) {
        void this.vector.upsertPath(normalized).catch(() => {});
      }
      this.pendingAutoOps.delete(normalized);
    } catch {
      /* restricted paths ignored */
    }
  }

  onFileDeleted(relPath: string): void {
    try {
      const normalized = normalizeVaultRelPath(relPath);
      if (normalized.toLowerCase().endsWith('.pdf')) {
        this.pdfExtractor.invalidate(normalized);
      }
      this.lexical.removePath(normalized);
      if (this.isVectorEmbeddingActive()) {
        void this.vector.removePath(normalized).catch(() => {});
      }
      this.pendingAutoOps.delete(normalized);
    } catch {
      /* restricted paths ignored */
    }
  }

  async onFileRenamed(oldPath: string, newPath: string): Promise<void> {
    this.onFileDeleted(oldPath);
    await this.onFileCreatedOrModified(newPath);
  }

  enqueueAutoUpdate(event: { type: 'upsert' | 'delete' | 'rename'; path: string; oldPath?: string }): void {
    try {
      if (event.type === 'rename' && event.oldPath) {
        const oldNorm = normalizeVaultRelPath(event.oldPath);
        if (this.isIndexablePath(oldNorm)) {
          this.pendingAutoOps.set(oldNorm, 'delete');
        }
      }
      const norm = normalizeVaultRelPath(event.path);
      if (this.isIndexablePath(norm)) {
        this.pendingAutoOps.set(norm, event.type === 'delete' ? 'delete' : 'upsert');
      }
    } catch {
      return;
    }

    if (!this.settings.retrieval.autoUpdateEnabled) {
      return;
    }
    this.scheduleAutoUpdateFlush();
  }

  private scheduleAutoUpdateFlush(): void {
    if (this.autoUpdateTimer) clearTimeout(this.autoUpdateTimer);
    const delay = this.settings.retrieval.autoUpdateDebounceMs;
    this.autoUpdateTimer = setTimeout(() => {
      this.autoUpdateTimer = null;
      void this.flushPendingAutoUpdates();
    }, delay);
  }

  private async flushPendingAutoUpdates(): Promise<void> {
    if (!this.settings.retrieval.autoUpdateEnabled) return;
    if (this.pendingAutoOps.size === 0) return;
    if (this.indexingRunning) {
      this.scheduleAutoUpdateFlush();
      return;
    }

    const batch = [...this.pendingAutoOps.entries()];
    this.pendingAutoOps.clear();
    this.indexingRunning = true;
    try {
      for (const [relPath, op] of batch) {
        if (op === 'delete') {
          this.lexical.removePath(relPath);
          if (this.isVectorEmbeddingActive()) {
            await this.vector.removePath(relPath).catch(() => {});
          }
        } else {
          await this.lexical.upsertPath(relPath);
          if (this.isVectorEmbeddingActive()) {
            await this.vector.upsertPath(relPath).catch(() => {});
          }
        }
      }
    } finally {
      this.indexingRunning = false;
      if (this.pendingAutoOps.size > 0 && this.settings.retrieval.autoUpdateEnabled) {
        this.scheduleAutoUpdateFlush();
      }
    }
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
    await this.emitSettingsChanged();
    return {
      loaded: true,
      path: file.path,
      ruleCount: Object.keys(parsed.directoryDefaults).length,
    };
  }

  private async ensureLexicalReady(): Promise<void> {
    if (!this.lexicalInitialized) {
      await this.lexical.sync(false);
      this.lexicalInitialized = true;
    }
  }

  private async classifyWithRawFallback(
    meta: VaultFileMeta,
    rawContent?: string | null,
    policyOverride?: VaultPolicyConfig,
  ) {
    const pol = policyOverride ?? this.settings.policy;
    let text = rawContent;
    const needFm = !meta.frontmatter || Object.keys(meta.frontmatter).length === 0;
    const needTags =
      meta.tags.length === 0 &&
      (pol.excludeTags.length > 0 || pol.includeTags.length > 0);
    if (text === undefined && (needFm || needTags)) {
      text = await this.host.readNote(meta.path);
    }
    return classifyNoteWithContent({ path: meta.path, frontmatter: meta.frontmatter, tags: meta.tags }, text, pol);
  }

  private resolvePlannedBackend(kb?: KnowledgeBaseConfig): ActiveBackend {
    const targetKb = kb ?? this.resolveKb();
    const yoloReady =
      this.shouldUseYoloForKb(targetKb) &&
      this.lastYoloDetection.present &&
      !this.lastDegradedReason;
    if (yoloReady) return 'yolo-hybrid';
    if (this.isVectorEmbeddingActive() && !this.lastDegradedReason) return 'builtin-hybrid';
    return 'builtin-bm25';
  }

  private buildKbRuntimeInfo(
    kb: KnowledgeBaseConfig,
    isActive: boolean,
    lexLastUpdatedAt: string | null,
  ): KnowledgeBaseRuntimeInfo {
    const effPolicy = this.effectivePolicyForKb(kb);
    const lexScoped = this.lexical.getScopedStats((p) => !isPathIgnoredByPolicy(p, effPolicy));
    let indexedDocs = lexScoped.docCount;
    const lexicalChunks = lexScoped.chunkCount;

    let vectorChunks = 0;
    let estimatedMb = 0;
    let pendingChanges = 0;
    for (const p of this.pendingAutoOps.keys()) {
      if (!isPathIgnoredByPolicy(p, effPolicy)) pendingChanges++;
    }

    const yoloMode = this.shouldUseYoloForKb(kb) && this.lastYoloDetection.present;
    if (yoloMode && kb.sourceMode === 'yolo-mirror') {
      const targetIds = this.targetYoloKbIdsForKb(kb);
      const yoloKbs = this.lastYoloDetection.kbList ?? [];
      const matched = targetIds && targetIds.length > 0
        ? yoloKbs.filter((yk) => targetIds.includes(yk.id))
        : yoloKbs.slice(0, 1);
      if (matched.some((m) => m.stats)) {
        let yoloDocs = 0;
        let yoloPending = 0;
        for (const m of matched) {
          if (!m.stats) continue;
          yoloDocs += m.stats.indexedDocs;
          vectorChunks += m.stats.vectorChunks;
          estimatedMb += m.stats.estimatedMb;
          yoloPending += m.stats.pendingChanges;
        }
        if (yoloDocs > 0) indexedDocs = yoloDocs;
        pendingChanges += yoloPending;
        estimatedMb = Number(estimatedMb.toFixed(2));
      } else {
        const vecStats = this.vector.getStats((p) => !isPathIgnoredByPolicy(p, effPolicy));
        vectorChunks = vecStats.chunkCount;
        estimatedMb = vecStats.chunkCount > 0 ? vecStats.estimatedMb : lexScoped.estimatedMb;
      }
    } else {
      const vecStats = this.vector.getStats((p) => !isPathIgnoredByPolicy(p, effPolicy));
      vectorChunks = vecStats.chunkCount;
      estimatedMb = vecStats.chunkCount > 0 ? vecStats.estimatedMb : lexScoped.estimatedMb;
    }

    let status: KnowledgeBaseStatusBadge = 'ready';
    let degradedReason: string | null | undefined;
    if (this.indexingRunning && isActive) {
      status = 'indexing';
    } else if (this.lastDegradedReason && (kb.sourceMode === 'yolo-mirror' || isActive)) {
      status = 'degraded';
      degradedReason = this.lastDegradedReason;
    } else if (pendingChanges > 0) {
      status = 'stale';
    }

    return {
      config: { ...kb },
      active: isActive,
      status,
      indexedDocs,
      vectorChunks,
      lexicalChunks,
      estimatedMb,
      pendingChanges,
      lastUpdatedAt: lexLastUpdatedAt,
      ...(degradedReason ? { degradedReason } : {}),
    };
  }

  async listKnowledgeBases(): Promise<KnowledgeBaseRuntimeInfo[]> {
    await this.ensureLexicalReady();
    await this.refreshYoloDetection();
    const lexStats = this.lexical.getStats();
    return this.settings.knowledgeBases.map((kb) =>
      this.buildKbRuntimeInfo(kb, kb.id === this.settings.activeKbId, lexStats.lastUpdatedAt),
    );
  }

  async createKnowledgeBase(input: {
    id?: string;
    name: string;
    includeFolders?: string[];
    excludeFolders?: string[];
    tierPreset?: TierPreset;
    sourceMode?: KnowledgeBaseSourceMode;
    yoloKbId?: string;
    yoloKbIds?: string[];
    writeWhitelistFolders?: string[];
    description?: string;
  }): Promise<KnowledgeBaseRuntimeInfo> {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) {
      throw new VaultSecurityError(400, 'Knowledge base name must not be empty');
    }
    const existingIds = new Set(this.settings.knowledgeBases.map((k) => k.id));
    const requestedId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : '';
    const id = requestedId && !existingIds.has(requestedId) ? requestedId : slugifyKbId(name, existingIds);

    const tierPreset: TierPreset =
      input.tierPreset === 'l1-only' || input.tierPreset === 'l1-l2' || input.tierPreset === 'all' || input.tierPreset === 'custom'
        ? input.tierPreset
        : 'l1-only';
    const sourceMode: KnowledgeBaseSourceMode = input.sourceMode === 'yolo-mirror' ? 'yolo-mirror' : 'builtin';

    const nextKb: KnowledgeBaseConfig = {
      id,
      name: name.slice(0, 80),
      includeFolders: sanitizeInputFolders(input.includeFolders),
      excludeFolders: sanitizeInputFolders(input.excludeFolders),
      tierPreset,
      sourceMode,
      ...(typeof input.yoloKbId === 'string' && input.yoloKbId.trim() ? { yoloKbId: input.yoloKbId.trim() } : {}),
      ...(Array.isArray(input.yoloKbIds) && input.yoloKbIds.length > 0
        ? { yoloKbIds: input.yoloKbIds.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()) }
        : {}),
      ...(Array.isArray(input.writeWhitelistFolders)
        ? { writeWhitelistFolders: sanitizeInputFolders(input.writeWhitelistFolders) }
        : {}),
      ...(typeof input.description === 'string' && input.description.trim()
        ? { description: input.description.trim() }
        : {}),
    };

    this.updateSettings({
      knowledgeBases: [...this.settings.knowledgeBases, nextKb],
    });
    await this.emitSettingsChanged();
    const list = await this.listKnowledgeBases();
    return list.find((k) => k.config.id === nextKb.id)!;
  }

  async updateKnowledgeBase(
    id: string,
    patch: Partial<Omit<KnowledgeBaseConfig, 'id'>>,
  ): Promise<KnowledgeBaseRuntimeInfo> {
    const idx = this.settings.knowledgeBases.findIndex((k) => k.id === id);
    if (idx < 0) {
      throw new VaultSecurityError(404, `Knowledge base not found: ${id}`);
    }
    const prev = this.settings.knowledgeBases[idx];
    const nextName =
      typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim().slice(0, 80) : prev.name;
    const updated: KnowledgeBaseConfig = {
      ...prev,
      name: nextName,
      includeFolders:
        patch.includeFolders !== undefined ? sanitizeInputFolders(patch.includeFolders) : prev.includeFolders,
      excludeFolders:
        patch.excludeFolders !== undefined ? sanitizeInputFolders(patch.excludeFolders) : prev.excludeFolders,
      tierPreset:
        patch.tierPreset === 'l1-only' ||
        patch.tierPreset === 'l1-l2' ||
        patch.tierPreset === 'all' ||
        patch.tierPreset === 'custom'
          ? patch.tierPreset
          : prev.tierPreset,
      sourceMode:
        patch.sourceMode === 'yolo-mirror' || patch.sourceMode === 'builtin'
          ? patch.sourceMode
          : prev.sourceMode,
      ...(patch.yoloKbId !== undefined
        ? patch.yoloKbId.trim()
          ? { yoloKbId: patch.yoloKbId.trim() }
          : { yoloKbId: undefined }
        : {}),
      ...(patch.yoloKbIds !== undefined
        ? {
            yoloKbIds: patch.yoloKbIds.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()),
          }
        : {}),
      ...(patch.writeWhitelistFolders !== undefined
        ? { writeWhitelistFolders: sanitizeInputFolders(patch.writeWhitelistFolders) }
        : {}),
    };

    const nextKbs = [...this.settings.knowledgeBases];
    nextKbs[idx] = updated;
    this.updateSettings({
      knowledgeBases: nextKbs,
      ...(id === this.settings.activeKbId ? { tierPreset: updated.tierPreset } : {}),
    });
    await this.emitSettingsChanged();
    const list = await this.listKnowledgeBases();
    return list.find((k) => k.config.id === id)!;
  }

  async deleteKnowledgeBase(id: string): Promise<{ deleted: true; activeKbId: string }> {
    if (this.settings.knowledgeBases.length <= 1) {
      throw new VaultSecurityError(400, 'Cannot delete the last remaining knowledge base');
    }
    const idx = this.settings.knowledgeBases.findIndex((k) => k.id === id);
    if (idx < 0) {
      throw new VaultSecurityError(404, `Knowledge base not found: ${id}`);
    }
    const nextKbs = this.settings.knowledgeBases.filter((k) => k.id !== id);
    const nextActive =
      this.settings.activeKbId === id ? nextKbs[0] : this.resolveKb(this.settings.activeKbId);
    this.updateSettings({
      knowledgeBases: nextKbs,
      activeKbId: nextActive.id,
      tierPreset: nextActive.tierPreset,
    });
    await this.emitSettingsChanged();
    return { deleted: true, activeKbId: nextActive.id };
  }

  async setActiveKnowledgeBase(id: string): Promise<VaultStatusPayload> {
    const target = this.settings.knowledgeBases.find((k) => k.id === id);
    if (!target) {
      throw new VaultSecurityError(404, `Knowledge base not found: ${id}`);
    }
    this.updateSettings({
      activeKbId: target.id,
      tierPreset: target.tierPreset,
    });
    await this.emitSettingsChanged();
    return this.getStatus();
  }

  cancelIndex(): { cancelled: boolean } {
    if (!this.activeIndexAbort) return { cancelled: false };
    this.activeIndexAbort.abort();
    return { cancelled: true };
  }

  async clearIndex(): Promise<VaultStatusPayload> {
    this.cancelIndex();
    this.lexical.clear();
    this.pdfExtractor.clearCache();
    await this.vector.clear();
    this.lexicalInitialized = true;
    this.initialized = true;
    this.pendingAutoOps.clear();
    this.lastDegradedReason = null;
    return this.getStatus();
  }

  private async checkPolicyFileDetected(): Promise<boolean> {
    if (await this.host.fileExists('vault-policy.json')) return true;
    const fallback = await this.host.readVaultPolicyFile().catch(() => null);
    return Boolean(fallback);
  }

  async getStatus(): Promise<VaultStatusPayload> {
    await this.ensureLexicalReady();
    const prevPresent = this.lastYoloDetection.present;
    await this.refreshYoloDetection();
    const activeKb = this.resolveKb();
    if (prevPresent && !this.lastYoloDetection.present && this.shouldUseYoloForKb(activeKb)) {
      this.lastDegradedReason = 'YOLO plugin unloaded; using built-in retrieval';
    } else if (!prevPresent && this.lastYoloDetection.present) {
      this.lastDegradedReason = null;
    }

    const lexStats = this.lexical.getStats();
    this.lastActiveBackend = this.resolvePlannedBackend(activeKb);
    const kbs = this.settings.knowledgeBases.map((kb) =>
      this.buildKbRuntimeInfo(kb, kb.id === activeKb.id, lexStats.lastUpdatedAt),
    );
    const policyFileDetected = await this.checkPolicyFileDetected();

    let activeModelLabel = 'Built-in BM25 (CJK)';
    let activeModelDimension: number | null = null;
    let activeModelSource: 'yolo' | 'builtin-vector' | 'builtin-bm25' = 'builtin-bm25';
    if (this.lastActiveBackend === 'yolo-hybrid' && this.lastYoloDetection.present) {
      activeModelSource = 'yolo';
      activeModelDimension = this.lastYoloDetection.embeddingDimension ?? null;
      const modelTitle =
        this.lastYoloDetection.embeddingModelName ||
        this.lastYoloDetection.embeddingModelId ||
        'YOLO Semantic';
      activeModelLabel = activeModelDimension
        ? `YOLO · ${modelTitle} (${activeModelDimension}d)`
        : `YOLO · ${modelTitle}`;
    } else if (this.getActiveOnnxEngine()) {
      activeModelSource = 'builtin-vector';
      const onnxEngine = this.getActiveOnnxEngine()!;
      const diag = onnxEngine.getDiagnostics();
      const dim = this.vector.getDimension() || diag.dimension || 0;
      activeModelDimension = dim > 0 ? dim : null;
      const devLabel = diag.effectiveExecutionProvider
        ? diag.effectiveExecutionProvider.toUpperCase()
        : this.settings.localModels.device.toUpperCase();
      const parts = this.settings.localModels.selectedModelId.split('::');
      const shortName = parts[1] || this.settings.localModels.selectedModelId || path.basename(diag.localDir);
      activeModelLabel = activeModelDimension
        ? `ONNX · ${shortName} (${activeModelDimension}d, ${devLabel})`
        : `ONNX · ${shortName} (${devLabel})`;
    } else if (this.settings.embedding.enabled) {
      activeModelSource = 'builtin-vector';
      const dim = this.vector.getDimension();
      activeModelDimension = dim > 0 ? dim : null;
      activeModelLabel = activeModelDimension
        ? `${this.settings.embedding.model} (${activeModelDimension}d)`
        : this.settings.embedding.model;
    }

    const totalPending = Math.max(
      this.pendingAutoOps.size,
      kbs.find((k) => k.active)?.pendingChanges ?? 0,
    );

    return {
      vaultName: this.host.getVaultName(),
      mounted: this.settings.mounted,
      activeBackend: this.lastActiveBackend,
      tierPreset: this.settings.tierPreset,
      backendPreference: this.settings.backendPreference,
      activeKbId: activeKb.id,
      knowledgeBases: kbs,
      activeModelLabel,
      activeModelDimension,
      activeModelSource,
      autoUpdateEnabled: this.settings.retrieval.autoUpdateEnabled,
      indexing: this.indexingRunning,
      pendingChanges: totalPending,
      lastUpdatedAt: lexStats.lastUpdatedAt,
      indexedCount: lexStats.indexedCount,
      vectorIndexedCount: this.vector.getChunkCount(),
      cacheBytes: lexStats.cacheBytes,
      policyLoaded: this.settings.policyLoaded,
      policyFileDetected,
      policySourcePath: this.settings.policySourcePath,
      yoloDetected: this.lastYoloDetection,
      yoloEnabled: this.settings.yoloEnabled,
      yoloKbId: this.settings.yoloKbId,
      degradedReason: this.lastDegradedReason,
      defaultWriteFolder: this.settings.defaultWriteFolder,
      folders: this.host.listFolders(),
      retrieval: { ...this.settings.retrieval },
      chunkSize: this.settings.embedding.chunkSize,
      chunkOverlap: this.settings.embedding.chunkOverlap,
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

    const kb = this.resolveKb(req.kbId);
    const effectivePolicy = this.effectivePolicyForKb(kb);
    const tierPreset: TierPreset = req.tierPreset ?? kb.tierPreset ?? this.settings.tierPreset;
    const limit = Math.max(1, Math.min(50, req.limit ?? this.settings.retrieval.topK ?? 10));
    const minSim =
      typeof req.minSimilarity === 'number' && Number.isFinite(req.minSimilarity)
        ? Math.max(0, Math.min(1, req.minSimilarity))
        : this.settings.retrieval.minSimilarity;
    const query = (req.query ?? '').trim();
    const mode = req.mode ?? 'hybrid';

    // Empty query (quick `[[` browse): list top recent notes passing PolicyFilter & path guard
    if (!query) {
      const pdfMetas =
        this.settings.retrieval.indexPdf && this.host.listPdfMeta ? this.host.listPdfMeta() : [];
      const metas = [...this.host.listMarkdownMeta(), ...pdfMetas].sort((a, b) => b.mtime - a.mtime);
      const hits: SearchHit[] = [];
      for (const meta of metas) {
        let normPath: string;
        try {
          normPath = assertWithinVaultRoot(this.host.getVaultBasePath(), meta.path);
        } catch {
          continue;
        }
        const isPdf = normPath.toLowerCase().endsWith('.pdf');
        if (!normPath.toLowerCase().endsWith('.md') && !(isPdf && this.settings.retrieval.indexPdf)) continue;
        if (isPdf) {
          const cls = classifyNoteWithContent({ path: normPath, frontmatter: meta.frontmatter, tags: meta.tags }, undefined, effectivePolicy);
          if (!isAllowedByTierPreset(cls, tierPreset)) continue;
          if (!matchesRequestFilters(normPath, cls.tags, req)) continue;
          const cached = this.pdfExtractor.readCached({ path: normPath, mtime: meta.mtime, size: meta.size });
          const snippet = cached?.pages[0]?.text.replace(/\s+/g, ' ').trim().slice(0, 180) || `PDF (${Math.max(1, Math.round(meta.size / 1024))} KB)`;
          hits.push({
            path: normPath,
            title: meta.basename,
            lineRange: [1, 1],
            page: 1,
            snippet,
            score: 1,
            sourceTier: cls.sourceTier,
            authorship: cls.authorship,
            mtime: meta.mtime,
            backend: 'bm25',
            tags: cls.tags,
          });
        } else {
          const content = await this.host.readNote(normPath);
          const cls = await this.classifyWithRawFallback({ ...meta, path: normPath }, content, effectivePolicy);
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
        }
        if (hits.length >= limit) break;
      }
      return { results: hits, activeBackend: this.resolvePlannedBackend(kb), degradedReason: this.lastDegradedReason };
    }

    const scope = buildScopeForPreset(effectivePolicy, tierPreset, req.folders, req.excludePaths);
    const overFetch = Math.max(limit * 4, 24);
    const rrfLists: Array<{ backend: 'bm25' | 'vector' | 'yolo'; items: RawSearchCandidate[] }> = [];

    if (mode !== 'semantic') {
      const bm25Hits = await this.lexical.search({ query, limit: overFetch });
      if (bm25Hits.length > 0) rrfLists.push({ backend: 'bm25', items: bm25Hits });
    }

    const wantYolo = mode !== 'lexical' && this.shouldUseYoloForKb(kb);
    let yoloWorked = false;
    let vectorWorked = false;
    let degradedReason: string | null = null;

    if (wantYolo) {
      await this.refreshYoloDetection();
      if (this.lastYoloDetection.present) {
        const kbIds = this.targetYoloKbIdsForKb(kb);
        const yoloOutcome = await this.yolo.search({
          query,
          limit: overFetch,
          kbIds,
          scope,
          minSimilarity: minSim,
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
      } else if (this.settings.backendPreference === 'yolo' || kb.sourceMode === 'yolo-mirror') {
        degradedReason = 'YOLO plugin not detected; using built-in retrieval';
        this.lastDegradedReason = degradedReason;
      }
    }

    if (
      mode !== 'lexical' &&
      this.isVectorEmbeddingActive() &&
      (!yoloWorked || this.settings.backendPreference === 'builtin' || kb.sourceMode === 'builtin')
    ) {
      try {
        const vecHits = await this.vector.search({ query, limit: overFetch, minSimilarity: minSim });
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
      const isPdf = normPath.toLowerCase().endsWith('.pdf');
      if (isPdf) {
        if (!this.settings.retrieval.indexPdf) continue;
        const meta = this.host.getPdfMeta?.(normPath) ?? null;
        if (!meta) continue;
        const cls = classifyNoteWithContent({ path: normPath, frontmatter: meta.frontmatter, tags: meta.tags }, undefined, effectivePolicy);
        if (!isAllowedByTierPreset(cls, tierPreset)) continue;
        if (!matchesRequestFilters(meta.path, cls.tags, req)) continue;
        results.push({
          path: meta.path,
          title: meta.basename,
          lineRange: item.lineRange,
          page: typeof item.page === 'number' && item.page >= 1 ? item.page : 1,
          snippet: item.snippet,
          score: item.score,
          sourceTier: cls.sourceTier,
          authorship: cls.authorship,
          mtime: meta.mtime,
          backend: item.backend,
          tags: cls.tags,
        });
      } else {
        const meta = this.host.getMarkdownMeta(normPath);
        if (!meta) continue;
        const cls = await this.classifyWithRawFallback(meta, undefined, effectivePolicy);
        if (!isAllowedByTierPreset(cls, tierPreset)) continue;
        if (!matchesRequestFilters(meta.path, cls.tags, req)) continue;

        results.push({
          path: meta.path,
          title: meta.basename,
          lineRange: item.lineRange,
          ...(typeof item.page === 'number' ? { page: item.page } : {}),
          snippet: item.snippet,
          score: item.score,
          sourceTier: cls.sourceTier,
          authorship: cls.authorship,
          mtime: meta.mtime,
          backend: item.backend,
          tags: cls.tags,
        });
      }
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
    const kb = this.resolveKb(req.kbId);
    const effectivePolicy = this.effectivePolicyForKb(kb);
    const srcPath = this.assertReadableVaultPath(req.path);
    if (isPathIgnoredByPolicy(srcPath, effectivePolicy)) {
      throw new VaultSecurityError(403, `Note is excluded by vault policy: ${srcPath}`);
    }
    const srcMeta = srcPath.toLowerCase().endsWith('.pdf')
      ? (this.host.getPdfMeta?.(srcPath) ?? null)
      : this.host.getMarkdownMeta(srcPath);
    if (!srcMeta) {
      throw new VaultSecurityError(404, `Note not found: ${srcPath}`);
    }

    const tierPreset: TierPreset = req.tierPreset ?? kb.tierPreset ?? this.settings.tierPreset;
    const limit = Math.max(1, Math.min(30, req.limit ?? Math.min(30, this.settings.retrieval.topK || 8)));
    const minSim =
      typeof req.minSimilarity === 'number' && Number.isFinite(req.minSimilarity)
        ? Math.max(0, Math.min(1, req.minSimilarity))
        : this.settings.retrieval.minSimilarity;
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
    let activeBackend: ActiveBackend = this.resolvePlannedBackend(kb);

    if (includeSemantic) {
      degradedReason = null;
      activeBackend = 'builtin-bm25';
      let simDone = false;
      if (this.shouldUseYoloForKb(kb)) {
        await this.refreshYoloDetection();
        if (this.lastYoloDetection.present) {
          const yoloSim = await this.yolo.findSimilar({
            path: srcPath,
            limit: limit * 3,
            kbIds: this.targetYoloKbIdsForKb(kb),
            minSimilarity: minSim,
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

      if (!simDone && this.isVectorEmbeddingActive()) {
        try {
          const vecSim = await this.vector.findSimilar({ path: srcPath, limit: limit * 3, minSimilarity: minSim });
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
      const isPdf = normPath.toLowerCase().endsWith('.pdf');
      if (!normPath.toLowerCase().endsWith('.md') && !(isPdf && this.settings.retrieval.indexPdf)) continue;
      if (isPdf) {
        const meta = this.host.getPdfMeta?.(normPath) ?? null;
        if (!meta) continue;
        const cls = classifyNoteWithContent({ path: normPath, frontmatter: meta.frontmatter, tags: meta.tags }, undefined, effectivePolicy);
        if (!isAllowedByTierPreset(cls, tierPreset)) continue;
        const relation = relationMap.get(normPath) ?? 'semantic';
        const sem = semanticCandidates.get(normPath);
        const cachedPdf = this.pdfExtractor.readCached({ path: normPath, mtime: meta.mtime, size: meta.size });
        const snippet = sem?.snippet || cachedPdf?.pages[0]?.text.replace(/\s+/g, ' ').trim().slice(0, 180) || meta.basename;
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
          page: typeof sem?.page === 'number' ? sem.page : 1,
        });
        continue;
      }
      const meta = this.host.getMarkdownMeta(normPath);
      if (!meta) continue;
      const rawContent = await this.host.readNote(normPath);
      if (rawContent === null) continue;
      const cls = await this.classifyWithRawFallback(meta, rawContent, effectivePolicy);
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
        ...(typeof sem?.page === 'number' ? { page: sem.page } : {}),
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

  async getNote(rawPath: string, opts?: { page?: number }): Promise<VaultNotePayload> {
    const normPath = this.assertReadableVaultPath(rawPath);
    if (isPathIgnoredByPolicy(normPath, this.settings.policy)) {
      throw new VaultSecurityError(403, `Note is excluded by vault policy: ${normPath}`);
    }

    if (normPath.toLowerCase().endsWith('.pdf')) {
      const meta = this.host.getPdfMeta?.(normPath) ?? null;
      const statInfo = await this.host.getMtime(normPath);
      if (!meta && !statInfo.exists) {
        throw new VaultSecurityError(404, `PDF not found: ${normPath}`);
      }
      const effectiveMeta: VaultFileMeta = meta ?? {
        path: normPath,
        basename: normPath.split('/').pop()?.replace(/\.pdf$/i, '') ?? normPath,
        mtime: statInfo.mtime,
        size: 0,
        aliases: [],
        tags: [],
        headings: [],
        frontmatter: {},
      };
      const cls = classifyNoteWithContent(
        { path: normPath, frontmatter: effectiveMeta.frontmatter, tags: effectiveMeta.tags },
        undefined,
        this.settings.policy,
      );
      if (cls.ignored || cls.sourceTier === 'ignore') {
        throw new VaultSecurityError(403, `PDF is excluded by vault policy: ${normPath}`);
      }
      if (!this.host.readBinary) {
        throw new VaultSecurityError(501, 'Vault host does not support PDF binary reads');
      }
      const extracted = await this.pdfExtractor.extract({
        path: normPath,
        mtime: effectiveMeta.mtime || statInfo.mtime,
        size: effectiveMeta.size,
        readBytes: () => this.host.readBinary!(normPath),
      });
      if (!extracted.ok) {
        throw new VaultSecurityError(422, extracted.skippedReason || `Failed to extract PDF: ${normPath}`);
      }
      const totalPages = Math.max(1, extracted.totalPages || extracted.pages.length);
      const requestedPage =
        typeof opts?.page === 'number' && Number.isFinite(opts.page) && opts.page >= 1
          ? Math.min(totalPages, Math.floor(opts.page))
          : undefined;
      const rawMarkdown = requestedPage
        ? (() => {
            const p = extracted.pages.find((x) => x.page === requestedPage);
            const body = p?.text?.trim() ?? '';
            return `> PDF · Page ${requestedPage} / ${totalPages}\n\n${body}`;
          })()
        : extracted.pages
            .filter((p) => p.text.trim().length > 0)
            .map((p) => `## Page ${p.page}\n\n${p.text.trim()}`)
            .join('\n\n');
      const { text: cleanMarkdown, truncated } = truncateUtf8Safe(rawMarkdown.trim(), MAX_NOTE_BYTES);
      return {
        path: normPath,
        title: effectiveMeta.basename,
        content: rawMarkdown,
        cleanMarkdown,
        mtime: effectiveMeta.mtime || statInfo.mtime,
        sourceTier: cls.sourceTier,
        authorship: cls.authorship,
        profileEligible: cls.profileEligible,
        fileType: 'pdf',
        ...(requestedPage ? { page: requestedPage } : {}),
        totalPages,
        truncated,
        tags: cls.tags,
      };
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
      profileEligible: cls.profileEligible,
      fileType: 'md',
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

  async openNote(rawPath: string, line?: number, page?: number): Promise<{ ok: true; path: string }> {
    const norm = this.assertReadableVaultPath(rawPath);
    if (isPathIgnoredByPolicy(norm, this.settings.policy)) {
      throw new VaultSecurityError(403, `Note is excluded by vault policy: ${norm}`);
    }
    const exists = await this.host.fileExists(norm);
    if (!exists) {
      throw new VaultSecurityError(404, `Note not found: ${norm}`);
    }
    const isPdf = norm.toLowerCase().endsWith('.pdf');
    const meta = isPdf ? (this.host.getPdfMeta?.(norm) ?? null) : this.host.getMarkdownMeta(norm);
    const content = isPdf ? null : await this.host.readNote(norm);
    const effectiveMeta: VaultFileMeta = meta ?? {
      path: norm,
      basename: norm.split('/').pop()?.replace(/\.(md|pdf)$/i, '') ?? norm,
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
    const safePage = typeof page === 'number' && Number.isFinite(page) && page >= 1 ? Math.floor(page) : undefined;
    await this.host.openNote(norm, safeLine, safePage);
    return { ok: true, path: norm };
  }

  private assertWriteFolderAllowed(folderRel: string, policy: VaultPolicyConfig): void {
    const whitelist = policy.writeWhitelistFolders;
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

    const activePolicy = this.effectivePolicyForKb(this.resolveKb());
    const basePath = this.host.getVaultBasePath();
    const now = new Date();
    const refs = buildReferencesSection(req.sourcePaths);

    if (req.mode === 'create-new') {
      assertNoExplicitNonMdExtension(req.fileName ?? '');
      const folderNorm = normalizeVaultFolderPath(req.folder ?? this.settings.defaultWriteFolder);
      if (folderNorm) {
        assertWithinVaultRoot(basePath, folderNorm);
      }
      this.assertWriteFolderAllowed(folderNorm, activePolicy);

      const safeFile = sanitizeNoteFileName(req.fileName ?? 'thoughtdag-note');
      const targetRel = folderNorm ? `${folderNorm}/${safeFile}` : safeFile;
      assertMarkdownPath(assertWithinVaultRoot(basePath, targetRel));

      if (isPathIgnoredByPolicy(targetRel, activePolicy, { ignoreIncludeRules: true })) {
        throw new VaultSecurityError(403, `Target path is excluded by vault policy: ${targetRel}`);
      }
      const writeCls = classifyNote(
        { path: targetRel, frontmatter: {}, tags: extractTagsFromContent(rawBody) },
        { ...activePolicy, includeFolders: [], includeTags: [] },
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
    this.assertWriteFolderAllowed(parentFolder, activePolicy);

    if (isPathIgnoredByPolicy(targetRel, activePolicy)) {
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
    const existingCls = await this.classifyWithRawFallback(existingMeta, existingContent, activePolicy);
    if (existingCls.ignored || existingCls.sourceTier === 'ignore') {
      throw new VaultSecurityError(403, `Target note is excluded by vault policy: ${targetRel}`);
    }
    if (activePolicy.excludeTags.length > 0) {
      const appendTags = extractTagsFromContent(rawBody);
      const excludedSet = new Set(activePolicy.excludeTags.map((tg) => tg.trim().replace(/^#/, '').toLowerCase()));
      if (appendTags.some((tg) => excludedSet.has(tg))) {
        throw new VaultSecurityError(403, 'Appended content contains excluded tag');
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

  async reindex(opts?: {
    full?: boolean;
    importPolicy?: boolean;
    action?: 'sync' | 'rebuild' | 'clear' | 'cancel';
  }): Promise<VaultStatusPayload> {
    if (opts?.action === 'cancel') {
      this.cancelIndex();
      return this.getStatus();
    }
    if (opts?.action === 'clear') {
      return this.clearIndex();
    }

    const full = Boolean(opts?.full) || opts?.action === 'rebuild';
    this.lastDegradedReason = null;
    this.yolo.clearDegradedReason();
    if (opts?.importPolicy) {
      await this.importVaultPolicy();
    }

    this.cancelIndex();
    const ac = new AbortController();
    this.activeIndexAbort = ac;
    this.indexingRunning = true;

    try {
      await this.lexical.sync(full);
      this.lexicalInitialized = true;
      this.initialized = true;
      this.pendingAutoOps.clear();
      if (this.isVectorEmbeddingActive()) {
        try {
          await this.vector.sync(full, {
            signal: ac.signal,
            concurrency: this.settings.retrieval.embeddingConcurrency,
          });
        } catch (err) {
          this.lastDegradedReason = `Embedding sync unavailable: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
    } finally {
      if (this.activeIndexAbort === ac) this.activeIndexAbort = null;
      this.indexingRunning = false;
    }

    return this.getStatus();
  }
}
