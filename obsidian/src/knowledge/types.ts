import { HttpError } from '../providers';

export type SourceTier = 'L1' | 'L2' | 'L3' | 'unverified' | 'ignore';
export type TierPreset = 'l1-only' | 'l1-l2' | 'all' | 'custom';
export type BackendPreference = 'auto' | 'builtin' | 'yolo';
export type ActiveBackend = 'builtin-bm25' | 'builtin-hybrid' | 'yolo-hybrid';
export type SearchMode = 'lexical' | 'hybrid' | 'semantic';
export type NeighborRelation = 'outlink' | 'backlink' | 'both' | 'semantic';
export type KnowledgeBaseSourceMode = 'builtin' | 'yolo-mirror';
export type KnowledgeBaseStatusBadge = 'ready' | 'indexing' | 'stale' | 'degraded';
export type LocalModelDevice = 'cpu' | 'gpu';
export type LocalModelDownloadSource = 'huggingface' | 'hf-mirror' | 'custom';
export type LocalModelPooling = 'mean' | 'cls' | 'last-token';
export type LocalModelCategory = 'onnx-reusable' | 'service-reusable' | 'incompatible-format';
export type LocalModelSource =
  | 'yolo'
  | 'thoughtdag'
  | 'huggingface'
  | 'modelscope'
  | 'ollama'
  | 'lmstudio'
  | 'openwhispr'
  | 'fastembed'
  | 'nmem-rs'
  | 'shared-root';

export type LocalModelDownloadTarget = 'managed' | 'shared-root';

export interface EmbeddingEnginePort {
  readonly id: string;
  embed(texts: string[], opts?: { signal?: AbortSignal }): Promise<Float32Array[]>;
  getDimension(): number | null;
  dispose?(): Promise<void> | void;
}

export interface LocalModelsSettings {
  sharedModelDirs: string[];
  downloadSource: LocalModelDownloadSource;
  customDownloadUrl: string;
  downloadTarget: LocalModelDownloadTarget;
  preferredSharedDownloadDir: string;
  device: LocalModelDevice;
  selectedModelId: string;
  localOnnxModelPath: string;
  localOnnxFile: string;
  localOnnxDimension: number | null;
  localOnnxQuantization: string;
  localOnnxPooling: LocalModelPooling;
}

export interface DirectoryPolicyRule {
  sourceTier: SourceTier;
  authorship?: string;
  profileEligible?: boolean;
}

export interface FrontmatterTierRule {
  key: string;
  equals?: string;
  tier: SourceTier;
  authorship?: string;
  profileEligible?: boolean;
}

export interface VaultPolicyConfig {
  directoryDefaults: Record<string, DirectoryPolicyRule>;
  ignorePaths: string[];
  requiredYamlKeys: string[];
  failClosed: boolean;
  includeFolders: string[];
  excludeFolders: string[];
  includeTags: string[];
  excludeTags: string[];
  frontmatterTierRules: FrontmatterTierRule[];
  writeWhitelistFolders: string[];
}

export interface EmbeddingConfig {
  enabled: boolean;
  baseURL: string;
  apiKey: string;
  model: string;
  chunkSize: number;
  chunkOverlap: number;
}

export interface RetrievalOptions {
  minSimilarity: number;
  topK: number;
  embeddingConcurrency: number;
  autoUpdateEnabled: boolean;
  autoUpdateDebounceMs: number;
  indexPdf: boolean;
  yoloQueryTimeoutMs: number;
}

export interface KnowledgeBaseConfig {
  id: string;
  name: string;
  includeFolders: string[];
  excludeFolders: string[];
  tierPreset: TierPreset;
  sourceMode: KnowledgeBaseSourceMode;
  yoloKbId?: string;
  yoloKbIds?: string[];
  writeWhitelistFolders?: string[];
  description?: string;
}

export interface KnowledgeBaseRuntimeInfo {
  config: KnowledgeBaseConfig;
  active: boolean;
  status: KnowledgeBaseStatusBadge;
  indexedDocs: number;
  vectorChunks: number;
  lexicalChunks?: number;
  estimatedMb: number;
  pendingChanges: number;
  lastUpdatedAt: string | null;
  degradedReason?: string | null;
}

export interface KnowledgeBasePresetTemplate {
  templateId: string;
  nameEn: string;
  nameZh: string;
  descEn: string;
  descZh: string;
  tierPreset: TierPreset;
  sourceMode: KnowledgeBaseSourceMode;
  includeFolders: string[];
  excludeFolders: string[];
}

export const KB_PRESET_TEMPLATES: readonly KnowledgeBasePresetTemplate[] = [
  {
    templateId: 'default-all',
    nameEn: 'Default Full Vault',
    nameZh: '默认全量',
    descEn: 'All non-ignored folders across L1-L3 tiers',
    descZh: '覆盖全部未忽略目录（L1-L3 全库检索）',
    tierPreset: 'all',
    sourceMode: 'builtin',
    includeFolders: [],
    excludeFolders: [],
  },
  {
    templateId: 'l1-original',
    nameEn: 'Original Notes (L1)',
    nameZh: '仅原创 L1',
    descEn: 'Strict L1 original authorship only',
    descZh: '严格仅收录与检索 L1 原创笔记，防外部污染',
    tierPreset: 'l1-only',
    sourceMode: 'builtin',
    includeFolders: [],
    excludeFolders: [],
  },
  {
    templateId: 'l1-l2',
    nameEn: 'Original + Annotated (L1+L2)',
    nameZh: '原创 + 批注 (L1+L2)',
    descEn: 'User original notes plus annotated takeaways',
    descZh: '包含原创笔记与个人批注，排除外部剪藏',
    tierPreset: 'l1-l2',
    sourceMode: 'builtin',
    includeFolders: [],
    excludeFolders: [],
  },
  {
    templateId: 'l3-reading',
    nameEn: 'Reading & External Refs (L3)',
    nameZh: '阅读与外部参考 (L3)',
    descEn: 'Dedicated external reading & clipping repository (read-only L3)',
    descZh: '外部阅读与剪藏库（强制 L3 只读参考，不可洗白写回）',
    tierPreset: 'all',
    sourceMode: 'builtin',
    includeFolders: ['30_Resources', 'Clippings'],
    excludeFolders: [],
  },
] as const;

export interface KnowledgeSettings {
  mounted: boolean;
  backendPreference: BackendPreference;
  tierPreset: TierPreset;
  defaultWriteFolder: string;
  yoloEnabled: boolean;
  yoloKbId: string;
  activeKbId: string;
  knowledgeBases: KnowledgeBaseConfig[];
  embedding: EmbeddingConfig;
  localModels: LocalModelsSettings;
  retrieval: RetrievalOptions;
  policy: VaultPolicyConfig;
  policyLoaded: boolean;
  policySourcePath: string | null;
}

export const DEFAULT_LOCAL_MODELS_SETTINGS: LocalModelsSettings = {
  sharedModelDirs: [],
  downloadSource: 'huggingface',
  customDownloadUrl: '',
  downloadTarget: 'managed',
  preferredSharedDownloadDir: '',
  device: 'cpu',
  selectedModelId: '',
  localOnnxModelPath: '',
  localOnnxFile: '',
  localOnnxDimension: null,
  localOnnxQuantization: '',
  localOnnxPooling: 'mean',
};

export const DEFAULT_SYSTEM_IGNORE_PATHS = [
  '.obsidian',
  '.trash',
  '.smart-env',
  'node_modules',
] as const;

export const DEFAULT_RETRIEVAL_OPTIONS: RetrievalOptions = {
  minSimilarity: 0,
  topK: 10,
  embeddingConcurrency: 10,
  autoUpdateEnabled: true,
  autoUpdateDebounceMs: 4000,
  indexPdf: false,
  yoloQueryTimeoutMs: 30_000,
};

export const DEFAULT_POLICY_CONFIG: VaultPolicyConfig = {
  directoryDefaults: {},
  ignorePaths: [...DEFAULT_SYSTEM_IGNORE_PATHS],
  requiredYamlKeys: ['source_tier', 'authorship', 'profile_eligible'],
  failClosed: true,
  includeFolders: [],
  excludeFolders: [],
  includeTags: [],
  excludeTags: [],
  frontmatterTierRules: [],
  writeWhitelistFolders: [],
};

export const DEFAULT_KNOWLEDGE_SETTINGS: KnowledgeSettings = {
  mounted: true,
  backendPreference: 'auto',
  tierPreset: 'l1-only',
  defaultWriteFolder: '01_Inbox',
  yoloEnabled: true,
  yoloKbId: '',
  activeKbId: 'default',
  knowledgeBases: [
    {
      id: 'default',
      name: 'Default Knowledge Base',
      includeFolders: [],
      excludeFolders: [],
      tierPreset: 'l1-only',
      sourceMode: 'builtin',
    },
  ],
  embedding: {
    enabled: false,
    baseURL: 'http://127.0.0.1:11434/v1',
    apiKey: '',
    model: 'nomic-embed-text',
    chunkSize: 1000,
    chunkOverlap: 200,
  },
  localModels: {
    ...DEFAULT_LOCAL_MODELS_SETTINGS,
    sharedModelDirs: [],
  },
  retrieval: { ...DEFAULT_RETRIEVAL_OPTIONS },
  policy: {
    ...DEFAULT_POLICY_CONFIG,
    ignorePaths: [...DEFAULT_POLICY_CONFIG.ignorePaths],
    requiredYamlKeys: [...DEFAULT_POLICY_CONFIG.requiredYamlKeys],
  },
  policyLoaded: false,
  policySourcePath: null,
};

function sanitizeFolderList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function normalizeTierPreset(raw: unknown, fallback: TierPreset): TierPreset {
  return raw === 'l1-only' || raw === 'l1-l2' || raw === 'all' || raw === 'custom' ? raw : fallback;
}

function normalizeKbConfig(raw: unknown, fallbackTier: TierPreset, idx: number): KnowledgeBaseConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const idRaw = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `kb-${idx + 1}`;
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 80) : idRaw;
  const sourceMode: KnowledgeBaseSourceMode = obj.sourceMode === 'yolo-mirror' ? 'yolo-mirror' : 'builtin';
  const yoloKbId = typeof obj.yoloKbId === 'string' && obj.yoloKbId.trim() ? obj.yoloKbId.trim() : undefined;
  const yoloKbIds = Array.isArray(obj.yoloKbIds)
    ? obj.yoloKbIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
    : undefined;
  const writeWhitelistFolders = Array.isArray(obj.writeWhitelistFolders)
    ? sanitizeFolderList(obj.writeWhitelistFolders)
    : undefined;
  return {
    id: idRaw,
    name,
    includeFolders: sanitizeFolderList(obj.includeFolders),
    excludeFolders: sanitizeFolderList(obj.excludeFolders),
    tierPreset: normalizeTierPreset(obj.tierPreset, fallbackTier),
    sourceMode,
    ...(yoloKbId ? { yoloKbId } : {}),
    ...(yoloKbIds && yoloKbIds.length > 0 ? { yoloKbIds } : {}),
    ...(writeWhitelistFolders ? { writeWhitelistFolders } : {}),
    ...(typeof obj.description === 'string' && obj.description.trim() ? { description: obj.description.trim() } : {}),
  };
}

function sanitizeDirList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function normalizePooling(raw: unknown, fallback: LocalModelPooling = 'mean'): LocalModelPooling {
  return raw === 'cls' || raw === 'last-token' || raw === 'mean' ? raw : fallback;
}

export function mergeKnowledgeSettings(raw?: Partial<KnowledgeSettings> | null): KnowledgeSettings {
  const r = raw ?? {};
  const emb = (r.embedding ?? {}) as Partial<EmbeddingConfig>;
  const lm = (r.localModels ?? {}) as Partial<LocalModelsSettings>;
  const pol = (r.policy ?? {}) as Partial<VaultPolicyConfig>;
  const ret = (r.retrieval ?? {}) as Partial<RetrievalOptions>;
  const ignoreSet = new Set<string>([
    ...DEFAULT_SYSTEM_IGNORE_PATHS,
    ...(Array.isArray(pol.ignorePaths) ? pol.ignorePaths.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []),
  ]);

  const legacyTier = normalizeTierPreset(r.tierPreset, DEFAULT_KNOWLEDGE_SETTINGS.tierPreset);
  const legacyYoloKbId = typeof r.yoloKbId === 'string' ? r.yoloKbId : '';
  const policyInclude = sanitizeFolderList(pol.includeFolders);
  const policyExclude = sanitizeFolderList(pol.excludeFolders);
  const policyWriteWhitelist = sanitizeFolderList(pol.writeWhitelistFolders);

  let knowledgeBases: KnowledgeBaseConfig[] = [];
  if (Array.isArray(r.knowledgeBases) && r.knowledgeBases.length > 0) {
    const seenIds = new Set<string>();
    for (let i = 0; i < r.knowledgeBases.length; i++) {
      const normalized = normalizeKbConfig(r.knowledgeBases[i], legacyTier, i);
      if (normalized && !seenIds.has(normalized.id)) {
        seenIds.add(normalized.id);
        knowledgeBases.push(normalized);
      }
    }
  }
  if (knowledgeBases.length === 0) {
    knowledgeBases = [
      {
        id: 'default',
        name: 'Default Knowledge Base',
        includeFolders: [...policyInclude],
        excludeFolders: [...policyExclude],
        tierPreset: legacyTier,
        sourceMode: 'builtin',
        ...(legacyYoloKbId ? { yoloKbId: legacyYoloKbId } : {}),
        ...(policyWriteWhitelist.length > 0 ? { writeWhitelistFolders: [...policyWriteWhitelist] } : {}),
      },
    ];
  }

  const requestedActiveId = typeof r.activeKbId === 'string' && r.activeKbId.trim() ? r.activeKbId.trim() : '';
  const activeKb = knowledgeBases.find((kb) => kb.id === requestedActiveId) ?? knowledgeBases[0];

  const minSimilarity =
    typeof ret.minSimilarity === 'number' && Number.isFinite(ret.minSimilarity)
      ? Math.max(0, Math.min(1, Number(ret.minSimilarity.toFixed(3))))
      : DEFAULT_RETRIEVAL_OPTIONS.minSimilarity;
  const topK =
    typeof ret.topK === 'number' && Number.isFinite(ret.topK)
      ? Math.max(1, Math.min(50, Math.round(ret.topK)))
      : DEFAULT_RETRIEVAL_OPTIONS.topK;
  const embeddingConcurrency =
    typeof ret.embeddingConcurrency === 'number' && Number.isFinite(ret.embeddingConcurrency)
      ? Math.max(1, Math.min(24, Math.round(ret.embeddingConcurrency)))
      : DEFAULT_RETRIEVAL_OPTIONS.embeddingConcurrency;
  const autoUpdateEnabled =
    typeof ret.autoUpdateEnabled === 'boolean' ? ret.autoUpdateEnabled : DEFAULT_RETRIEVAL_OPTIONS.autoUpdateEnabled;
  const autoUpdateDebounceMs =
    typeof ret.autoUpdateDebounceMs === 'number' && Number.isFinite(ret.autoUpdateDebounceMs)
      ? Math.max(20, Math.min(30_000, Math.round(ret.autoUpdateDebounceMs)))
      : DEFAULT_RETRIEVAL_OPTIONS.autoUpdateDebounceMs;
  const indexPdf = typeof ret.indexPdf === 'boolean' ? ret.indexPdf : DEFAULT_RETRIEVAL_OPTIONS.indexPdf;
  const yoloQueryTimeoutMs =
    typeof ret.yoloQueryTimeoutMs === 'number' && Number.isFinite(ret.yoloQueryTimeoutMs)
      ? Math.max(500, Math.min(120_000, Math.round(ret.yoloQueryTimeoutMs)))
      : DEFAULT_RETRIEVAL_OPTIONS.yoloQueryTimeoutMs;

  return {
    mounted: typeof r.mounted === 'boolean' ? r.mounted : DEFAULT_KNOWLEDGE_SETTINGS.mounted,
    backendPreference:
      r.backendPreference === 'builtin' || r.backendPreference === 'yolo' || r.backendPreference === 'auto'
        ? r.backendPreference
        : DEFAULT_KNOWLEDGE_SETTINGS.backendPreference,
    tierPreset: legacyTier,
    defaultWriteFolder:
      typeof r.defaultWriteFolder === 'string' && r.defaultWriteFolder.trim()
        ? r.defaultWriteFolder.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
        : DEFAULT_KNOWLEDGE_SETTINGS.defaultWriteFolder,
    yoloEnabled: typeof r.yoloEnabled === 'boolean' ? r.yoloEnabled : DEFAULT_KNOWLEDGE_SETTINGS.yoloEnabled,
    yoloKbId: legacyYoloKbId,
    activeKbId: activeKb.id,
    knowledgeBases,
    embedding: {
      enabled: typeof emb.enabled === 'boolean' ? emb.enabled : DEFAULT_KNOWLEDGE_SETTINGS.embedding.enabled,
      baseURL: typeof emb.baseURL === 'string' && emb.baseURL.trim() ? emb.baseURL.trim() : DEFAULT_KNOWLEDGE_SETTINGS.embedding.baseURL,
      apiKey: typeof emb.apiKey === 'string' ? emb.apiKey : '',
      model: typeof emb.model === 'string' && emb.model.trim() ? emb.model.trim() : DEFAULT_KNOWLEDGE_SETTINGS.embedding.model,
      chunkSize: typeof emb.chunkSize === 'number' && emb.chunkSize >= 200 ? Math.min(4000, Math.round(emb.chunkSize)) : 1000,
      chunkOverlap: typeof emb.chunkOverlap === 'number' && emb.chunkOverlap >= 0 ? Math.min(1000, Math.round(emb.chunkOverlap)) : 200,
    },
    localModels: {
      sharedModelDirs: sanitizeDirList(lm.sharedModelDirs),
      downloadSource:
        lm.downloadSource === 'hf-mirror' || lm.downloadSource === 'custom' || lm.downloadSource === 'huggingface'
          ? lm.downloadSource
          : DEFAULT_LOCAL_MODELS_SETTINGS.downloadSource,
      customDownloadUrl: typeof lm.customDownloadUrl === 'string' ? lm.customDownloadUrl.trim() : '',
      downloadTarget:
        lm.downloadTarget === 'shared-root' ? 'shared-root' : DEFAULT_LOCAL_MODELS_SETTINGS.downloadTarget,
      preferredSharedDownloadDir:
        typeof lm.preferredSharedDownloadDir === 'string' ? lm.preferredSharedDownloadDir.trim() : '',
      device: lm.device === 'gpu' ? 'gpu' : 'cpu',
      selectedModelId: typeof lm.selectedModelId === 'string' ? lm.selectedModelId.trim() : '',
      localOnnxModelPath: typeof lm.localOnnxModelPath === 'string' ? lm.localOnnxModelPath.trim() : '',
      localOnnxFile: typeof lm.localOnnxFile === 'string' ? lm.localOnnxFile.trim() : '',
      localOnnxDimension:
        typeof lm.localOnnxDimension === 'number' && Number.isFinite(lm.localOnnxDimension) && lm.localOnnxDimension > 0
          ? Math.round(lm.localOnnxDimension)
          : null,
      localOnnxQuantization: typeof lm.localOnnxQuantization === 'string' ? lm.localOnnxQuantization.trim() : '',
      localOnnxPooling: normalizePooling(lm.localOnnxPooling),
    },
    retrieval: {
      minSimilarity,
      topK,
      embeddingConcurrency,
      autoUpdateEnabled,
      autoUpdateDebounceMs,
      indexPdf,
      yoloQueryTimeoutMs,
    },
    policy: {
      directoryDefaults:
        pol.directoryDefaults && typeof pol.directoryDefaults === 'object' && !Array.isArray(pol.directoryDefaults)
          ? { ...pol.directoryDefaults }
          : {},
      ignorePaths: [...ignoreSet],
      requiredYamlKeys: Array.isArray(pol.requiredYamlKeys)
        ? pol.requiredYamlKeys.filter((x): x is string => typeof x === 'string')
        : [...DEFAULT_POLICY_CONFIG.requiredYamlKeys],
      failClosed: typeof pol.failClosed === 'boolean' ? pol.failClosed : true,
      includeFolders: policyInclude,
      excludeFolders: policyExclude,
      includeTags: Array.isArray(pol.includeTags) ? pol.includeTags.filter((x): x is string => typeof x === 'string') : [],
      excludeTags: Array.isArray(pol.excludeTags) ? pol.excludeTags.filter((x): x is string => typeof x === 'string') : [],
      frontmatterTierRules: Array.isArray(pol.frontmatterTierRules) ? [...pol.frontmatterTierRules] : [],
      writeWhitelistFolders: policyWriteWhitelist,
    },
    policyLoaded: Boolean(r.policyLoaded),
    policySourcePath: typeof r.policySourcePath === 'string' ? r.policySourcePath : null,
  };
}

export interface VaultFileMeta {
  path: string;
  basename: string;
  mtime: number;
  size: number;
  aliases: string[];
  tags: string[];
  headings: string[];
  frontmatter: Record<string, unknown>;
}

export interface VaultNoteRecord extends VaultFileMeta {
  content: string;
}

export interface YoloKnowledgeBaseStats {
  indexedDocs: number;
  vectorChunks: number;
  estimatedMb: number;
  vectorBytes: number;
  pendingChanges: number;
  dimension?: number;
  modelId?: string;
}

export interface YoloKnowledgeBaseInfo {
  id: string;
  name: string;
  model?: string;
  includeFolders?: string[];
  excludeFolders?: string[];
  stats?: YoloKnowledgeBaseStats;
}

export interface YoloRagScope {
  files: string[];
  folders: string[];
  exclude?: string[];
}

export interface YoloRagChunkHit {
  path?: string;
  file?: { path?: string };
  content?: string;
  text?: string;
  snippet?: string;
  score?: number;
  similarity?: number;
  startLine?: number;
  endLine?: number;
  lineRange?: [number, number];
  page?: number;
  metadata?: {
    startLine?: number;
    endLine?: number;
    page?: number;
  };
}

export interface YoloRagEngine {
  processQuery: (opts: {
    query: string;
    scope?: YoloRagScope;
    minSimilarity?: number;
    limit?: number;
  }) => Promise<unknown>;
  findSimilarChunks?: (opts: {
    path: string;
    limit?: number;
    minSimilarity?: number;
  }) => Promise<unknown>;
}

export interface YoloRagAccess {
  listKnowledgeBases: () => Promise<YoloKnowledgeBaseInfo[]> | YoloKnowledgeBaseInfo[];
  getRagEngine: (kbId?: string) => Promise<YoloRagEngine> | YoloRagEngine;
}

export interface YoloVectorManagerLike {
  getIndexedFileCount?: (modelId?: string) => Promise<number> | number;
  getEmbeddingStats?: () =>
    | Promise<Array<{ model?: string; rowCount?: number; vectorBytes?: number }>>
    | Array<{ model?: string; rowCount?: number; vectorBytes?: number }>;
  countPendingChanges?: (
    modelId?: string,
    opts?: unknown,
  ) => Promise<{ changed?: number; total?: number }> | { changed?: number; total?: number };
}

export interface YoloDbManagerLike {
  getVectorManager?: (kbId?: string) => Promise<YoloVectorManagerLike | null | undefined> | YoloVectorManagerLike | null | undefined;
}

export interface YoloPluginLike {
  manifest?: { version?: string; name?: string };
  settings?: {
    embeddingModelId?: string;
    embeddingModels?: Array<{
      id?: string;
      model?: string;
      name?: string;
      dimension?: number;
      nativeDimension?: number;
      providerId?: string;
    }>;
    knowledgeBases?: Array<{
      id: string;
      name: string;
      include?: string[];
      exclude?: string[];
    }>;
  };
  getRagAccess?: () => YoloRagAccess | null | undefined;
  getDbManager?: () => YoloDbManagerLike | null | undefined;
}

export interface VaultHostPort {
  getVaultId(): string;
  getVaultName(): string;
  getVaultBasePath(): string | null;
  getPluginCacheDir(): string | null;
  getPluginRuntimeDir?(): string | null;
  listMarkdownMeta(): VaultFileMeta[];
  getMarkdownMeta(relPath: string): VaultFileMeta | null;
  listPdfMeta?(): VaultFileMeta[];
  getPdfMeta?(relPath: string): VaultFileMeta | null;
  readNote(relPath: string): Promise<string | null>;
  readBinary?(relPath: string): Promise<Uint8Array | null>;
  fileExists(relPath: string): Promise<boolean>;
  getMtime(relPath: string): Promise<{ exists: boolean; mtime: number }>;
  listFolders(): string[];
  getResolvedLinks(): Record<string, Record<string, number>>;
  openNote(relPath: string, line?: number, page?: number): Promise<void>;
  createFile(relPath: string, content: string): Promise<{ mtime: number }>;
  appendFile(relPath: string, suffix: string): Promise<{ mtime: number }>;
  readVaultPolicyFile(): Promise<{ path: string; raw: string } | null>;
  getYoloPlugin(): YoloPluginLike | null;
}

export interface NoteClassification {
  sourceTier: SourceTier;
  authorship: string;
  profileEligible: boolean;
  ignored: boolean;
  tags: string[];
}

export interface RawSearchCandidate {
  path: string;
  score: number;
  snippet: string;
  lineRange: [number, number];
  page?: number;
  backend: 'bm25' | 'vector' | 'yolo';
}

export interface SearchHit {
  path: string;
  title: string;
  lineRange: [number, number];
  page?: number;
  snippet: string;
  score: number;
  sourceTier: SourceTier;
  authorship: string;
  mtime: number;
  backend: 'bm25' | 'vector' | 'yolo' | 'hybrid';
  tags: string[];
}

export interface NeighborHit {
  path: string;
  title: string;
  relation: NeighborRelation;
  sourceTier: SourceTier;
  authorship: string;
  snippet: string;
  score: number;
  mtime: number;
  lineRange: [number, number];
  page?: number;
}

export interface SearchRequest {
  query: string;
  mode?: SearchMode;
  tierPreset?: TierPreset;
  kbId?: string;
  minSimilarity?: number;
  folders?: string[];
  tags?: string[];
  excludePaths?: string[];
  limit?: number;
}

export interface NeighborsRequest {
  path: string;
  includeOutlinks?: boolean;
  includeBacklinks?: boolean;
  includeSemantic?: boolean;
  tierPreset?: TierPreset;
  kbId?: string;
  minSimilarity?: number;
  limit?: number;
}

export interface SaveNoteRequest {
  folder: string;
  fileName: string;
  content: string;
  sourcePaths?: string[];
  mode: 'create-new' | 'append-existing';
  targetPath?: string;
}

export interface SaveNoteResult {
  ok: true;
  path: string;
  mtime: number;
  mode: 'create-new' | 'append-existing';
  createdContent?: string;
}

export interface VaultNotePayload {
  path: string;
  title: string;
  content: string;
  cleanMarkdown: string;
  mtime: number;
  sourceTier: SourceTier;
  authorship: string;
  profileEligible?: boolean;
  fileType?: 'md' | 'pdf';
  page?: number;
  totalPages?: number;
  truncated: boolean;
  tags: string[];
}

export interface VaultStatusPayload {
  vaultName: string;
  mounted: boolean;
  activeBackend: ActiveBackend;
  tierPreset: TierPreset;
  backendPreference: BackendPreference;
  activeKbId: string;
  knowledgeBases: KnowledgeBaseRuntimeInfo[];
  activeModelLabel: string;
  activeModelDimension: number | null;
  activeModelSource: 'yolo' | 'builtin-vector' | 'builtin-bm25';
  autoUpdateEnabled: boolean;
  indexing: boolean;
  pendingChanges: number;
  lastUpdatedAt: string | null;
  indexedCount: number;
  vectorIndexedCount: number;
  cacheBytes: number;
  policyLoaded: boolean;
  policyFileDetected: boolean;
  policySourcePath: string | null;
  yoloDetected: {
    present: boolean;
    version?: string;
    embeddingModelId?: string;
    embeddingModelName?: string;
    embeddingDimension?: number;
    kbList?: YoloKnowledgeBaseInfo[];
  };
  yoloEnabled: boolean;
  yoloKbId: string;
  degradedReason: string | null;
  defaultWriteFolder: string;
  folders: string[];
  retrieval: RetrievalOptions;
  chunkSize: number;
  chunkOverlap: number;
}

export interface RetrievalAdapter {
  readonly id: 'bm25' | 'vector' | 'yolo';
  search(opts: {
    query: string;
    limit: number;
    scope?: YoloRagScope;
    minSimilarity?: number;
  }): Promise<RawSearchCandidate[]>;
  findSimilar?(opts: {
    path: string;
    limit: number;
    scope?: YoloRagScope;
    minSimilarity?: number;
  }): Promise<RawSearchCandidate[]>;
}

export class VaultSecurityError extends HttpError {
  constructor(status: number, message: string) {
    super(status, message);
  }
}
