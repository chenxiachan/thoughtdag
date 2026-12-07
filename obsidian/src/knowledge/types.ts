import { HttpError } from '../providers';

export type SourceTier = 'L1' | 'L2' | 'L3' | 'unverified' | 'ignore';
export type TierPreset = 'l1-only' | 'l1-l2' | 'all' | 'custom';
export type BackendPreference = 'auto' | 'builtin' | 'yolo';
export type ActiveBackend = 'builtin-bm25' | 'builtin-hybrid' | 'yolo-hybrid';
export type SearchMode = 'lexical' | 'hybrid' | 'semantic';
export type NeighborRelation = 'outlink' | 'backlink' | 'both' | 'semantic';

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

export interface KnowledgeSettings {
  mounted: boolean;
  backendPreference: BackendPreference;
  tierPreset: TierPreset;
  defaultWriteFolder: string;
  yoloEnabled: boolean;
  yoloKbId: string;
  embedding: EmbeddingConfig;
  policy: VaultPolicyConfig;
  policyLoaded: boolean;
  policySourcePath: string | null;
}

export const DEFAULT_SYSTEM_IGNORE_PATHS = [
  '.obsidian',
  '.trash',
  '.smart-env',
  'node_modules',
] as const;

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
  embedding: {
    enabled: false,
    baseURL: 'http://127.0.0.1:11434/v1',
    apiKey: '',
    model: 'nomic-embed-text',
    chunkSize: 1000,
    chunkOverlap: 200,
  },
  policy: {
    ...DEFAULT_POLICY_CONFIG,
    ignorePaths: [...DEFAULT_POLICY_CONFIG.ignorePaths],
    requiredYamlKeys: [...DEFAULT_POLICY_CONFIG.requiredYamlKeys],
  },
  policyLoaded: false,
  policySourcePath: null,
};

export function mergeKnowledgeSettings(raw?: Partial<KnowledgeSettings> | null): KnowledgeSettings {
  const r = raw ?? {};
  const emb = (r.embedding ?? {}) as Partial<EmbeddingConfig>;
  const pol = (r.policy ?? {}) as Partial<VaultPolicyConfig>;
  const ignoreSet = new Set<string>([
    ...DEFAULT_SYSTEM_IGNORE_PATHS,
    ...(Array.isArray(pol.ignorePaths) ? pol.ignorePaths.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []),
  ]);

  return {
    mounted: typeof r.mounted === 'boolean' ? r.mounted : DEFAULT_KNOWLEDGE_SETTINGS.mounted,
    backendPreference:
      r.backendPreference === 'builtin' || r.backendPreference === 'yolo' || r.backendPreference === 'auto'
        ? r.backendPreference
        : DEFAULT_KNOWLEDGE_SETTINGS.backendPreference,
    tierPreset:
      r.tierPreset === 'l1-only' || r.tierPreset === 'l1-l2' || r.tierPreset === 'all' || r.tierPreset === 'custom'
        ? r.tierPreset
        : DEFAULT_KNOWLEDGE_SETTINGS.tierPreset,
    defaultWriteFolder:
      typeof r.defaultWriteFolder === 'string' && r.defaultWriteFolder.trim()
        ? r.defaultWriteFolder.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
        : DEFAULT_KNOWLEDGE_SETTINGS.defaultWriteFolder,
    yoloEnabled: typeof r.yoloEnabled === 'boolean' ? r.yoloEnabled : DEFAULT_KNOWLEDGE_SETTINGS.yoloEnabled,
    yoloKbId: typeof r.yoloKbId === 'string' ? r.yoloKbId : '',
    embedding: {
      enabled: typeof emb.enabled === 'boolean' ? emb.enabled : DEFAULT_KNOWLEDGE_SETTINGS.embedding.enabled,
      baseURL: typeof emb.baseURL === 'string' && emb.baseURL.trim() ? emb.baseURL.trim() : DEFAULT_KNOWLEDGE_SETTINGS.embedding.baseURL,
      apiKey: typeof emb.apiKey === 'string' ? emb.apiKey : '',
      model: typeof emb.model === 'string' && emb.model.trim() ? emb.model.trim() : DEFAULT_KNOWLEDGE_SETTINGS.embedding.model,
      chunkSize: typeof emb.chunkSize === 'number' && emb.chunkSize >= 200 ? Math.min(4000, Math.round(emb.chunkSize)) : 1000,
      chunkOverlap: typeof emb.chunkOverlap === 'number' && emb.chunkOverlap >= 0 ? Math.min(1000, Math.round(emb.chunkOverlap)) : 200,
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
      includeFolders: Array.isArray(pol.includeFolders) ? pol.includeFolders.filter((x): x is string => typeof x === 'string') : [],
      excludeFolders: Array.isArray(pol.excludeFolders) ? pol.excludeFolders.filter((x): x is string => typeof x === 'string') : [],
      includeTags: Array.isArray(pol.includeTags) ? pol.includeTags.filter((x): x is string => typeof x === 'string') : [],
      excludeTags: Array.isArray(pol.excludeTags) ? pol.excludeTags.filter((x): x is string => typeof x === 'string') : [],
      frontmatterTierRules: Array.isArray(pol.frontmatterTierRules) ? [...pol.frontmatterTierRules] : [],
      writeWhitelistFolders: Array.isArray(pol.writeWhitelistFolders)
        ? pol.writeWhitelistFolders.filter((x): x is string => typeof x === 'string')
        : [],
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

export interface YoloKnowledgeBaseInfo {
  id: string;
  name: string;
  model?: string;
}

export interface YoloRagScope {
  files?: string[];
  folders?: string[];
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

export interface YoloPluginLike {
  manifest?: { version?: string; name?: string };
  getRagAccess?: () => YoloRagAccess | null | undefined;
}

export interface VaultHostPort {
  getVaultId(): string;
  getVaultName(): string;
  getVaultBasePath(): string | null;
  getPluginCacheDir(): string | null;
  listMarkdownMeta(): VaultFileMeta[];
  getMarkdownMeta(relPath: string): VaultFileMeta | null;
  readNote(relPath: string): Promise<string | null>;
  fileExists(relPath: string): Promise<boolean>;
  getMtime(relPath: string): Promise<{ exists: boolean; mtime: number }>;
  listFolders(): string[];
  getResolvedLinks(): Record<string, Record<string, number>>;
  openNote(relPath: string, line?: number): Promise<void>;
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
  backend: 'bm25' | 'vector' | 'yolo';
}

export interface SearchHit {
  path: string;
  title: string;
  lineRange: [number, number];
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
}

export interface SearchRequest {
  query: string;
  mode?: SearchMode;
  tierPreset?: TierPreset;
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
  truncated: boolean;
  tags: string[];
}

export interface VaultStatusPayload {
  vaultName: string;
  mounted: boolean;
  activeBackend: ActiveBackend;
  tierPreset: TierPreset;
  backendPreference: BackendPreference;
  indexedCount: number;
  vectorIndexedCount: number;
  cacheBytes: number;
  policyLoaded: boolean;
  policySourcePath: string | null;
  yoloDetected: {
    present: boolean;
    version?: string;
    kbList?: YoloKnowledgeBaseInfo[];
  };
  yoloEnabled: boolean;
  yoloKbId: string;
  degradedReason: string | null;
  defaultWriteFolder: string;
  folders: string[];
}

export interface RetrievalAdapter {
  readonly id: 'bm25' | 'vector' | 'yolo';
  search(opts: {
    query: string;
    limit: number;
    scope?: YoloRagScope;
  }): Promise<RawSearchCandidate[]>;
  findSimilar?(opts: {
    path: string;
    limit: number;
    scope?: YoloRagScope;
  }): Promise<RawSearchCandidate[]>;
}

export class VaultSecurityError extends HttpError {
  constructor(status: number, message: string) {
    super(status, message);
  }
}
