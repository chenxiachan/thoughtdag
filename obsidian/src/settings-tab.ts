import { Notice, PluginSettingTab, Setting, type App } from 'obsidian';
import type {
  CuratedEmbeddingModel,
  DiscoveredLocalModel,
  LocalModelsSnapshot,
} from './knowledge/local-models';
import type { VaultKnowledgeModule } from './knowledge/module';
import type { ModelDownloadProgress } from './knowledge/model-downloader';
import type { OnnxRuntimeStatus } from './knowledge/onnx-runtime-manager';
import {
  KB_PRESET_TEMPLATES,
  type BackendPreference,
  type KnowledgeBaseConfig,
  type KnowledgeBaseRuntimeInfo,
  type KnowledgeBaseSourceMode,
  type KnowledgeSettings,
  type LocalModelDevice,
  type LocalModelDownloadSource,
  type LocalModelDownloadTarget,
  type LocalModelSource,
  type TierPreset,
  type VaultStatusPayload,
} from './knowledge/types';
import type { WebSearchRouter } from './search/router';
import {
  WEB_SEARCH_ENGINE_META,
  type AgentReachChannelsPayload,
  type SearchEngineConfig,
  type SearchSettings,
  type WebSearchEngineId,
} from './search/types';

export interface SettingsHostPlugin {
  settings: {
    port: number | null;
    knowledge: KnowledgeSettings;
    search: SearchSettings;
  };
  getBridgeInfo(): { port: number; url: string; origin: string; token: string } | null;
  getBridgeError(): string | null;
  getKnowledge(): VaultKnowledgeModule | null;
  getSearchRouter(): WebSearchRouter | null;
  saveSettings(): Promise<void>;
  restartBridge(): Promise<void>;
  activateView(): Promise<void>;
  openCanvasApiKeys(): Promise<void>;
  notifyViewsVaultChanged(): void;
}

type Lang = 'zh' | 'en';

function detectObsidianLang(): Lang {
  try {
    const lsLang = typeof localStorage !== 'undefined' ? localStorage.getItem('language') : null;
    if (lsLang && lsLang.toLowerCase().startsWith('zh')) return 'zh';
    if (lsLang && lsLang.toLowerCase().startsWith('en')) return 'en';
  } catch {
    /* ignore storage restrictions */
  }
  const winMoment = (globalThis as { moment?: { locale?: () => string } }).moment?.locale?.();
  if (typeof winMoment === 'string' && winMoment.toLowerCase().startsWith('zh')) return 'zh';
  const navLang = typeof navigator !== 'undefined' ? navigator.language : '';
  return navLang.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

const EN_LABELS = {
  s1Title: '1. Quick Actions & Local Bridge',
  s1Desc: 'Jump straight into the canvas or model keys, and manage the loopback bridge port.',
  quickActionsName: 'Quick launch',
  quickActionsDesc: 'Open ThoughtDAG inside Obsidian or configure model provider API keys.',
  openCanvasBtn: 'Open ThoughtDAG Canvas',
  openKeysBtn: 'Open Model & API Key Settings',
  bridgeStatusName: 'Local bridge status',
  bridgeServing: 'Serving ThoughtDAG on',
  bridgeFailed: 'Failed to bind port',
  bridgeStopped: 'Bridge not running',
  mountedName: 'Mount vault knowledge base',
  mountedDesc: 'Expose read-only search, graph expansion, and previewed write-back inside the canvas.',
  portName: 'Fixed bridge port',
  portDesc:
    'Each vault keeps its own fixed loopback port so canvases and provider keys stay isolated in IndexedDB. Export a .thoughtdag.json backup before changing it.',
  saveRestartBtn: 'Save & restart',
  portInvalidNotice: 'Enter a valid TCP port between 1024 and 65535.',
  portAlreadyNotice: 'ThoughtDAG bridge is already running on port',

  s2Title: '2. Knowledge Base Workbench',
  s2Desc:
    'Manage isolated strategy-bound knowledge bases, auto-update schedules, YOLO reuse, and advanced retrieval parameters.',
  policyWarnTitle: 'vault-policy.json detected in vault root, but not imported yet.',
  policyWarnDesc:
    'Strict fail-closed defaults are active and may hide original notes lacking complete YAML headers. Import vault-policy.json to apply folder rules.',
  overviewLoading: 'Loading knowledge base status...',
  overviewDocs: 'Indexed Docs',
  overviewModel: 'Active Model',
  overviewPending: 'Pending Changes',
  overviewLastSync: 'Last Updated',
  overviewNever: 'Not synced yet',
  autoUpdateName: 'Auto-update index on vault edits',
  autoUpdateDesc: 'Automatically enqueue batched incremental sync (4s debounce) when Markdown notes change.',
  updateNowBtn: 'Update Now',
  rebuildBtn: 'Full Rebuild',
  clearIndexBtn: 'Clear Index',
  cancelIndexBtn: 'Cancel',
  syncDoneNotice: 'Vault index updated.',
  rebuildDoneNotice: 'Vault index rebuilt.',
  clearDoneNotice: 'Built-in vault index cleared.',
  cancelDoneNotice: 'Indexing cancellation requested.',

  kbSectionTitle: 'Knowledge Bases (Multi-KB)',
  kbSectionDesc:
    'Each knowledge base binds folder scope, source mode, and L1/L2/L3 anti-pollution rules. Built-in and YOLO Mirror KBs can run side by side.',
  kbNewBtn: '+ New Knowledge Base',
  kbPresetPrefix: 'Quick template:',
  kbBadgeActive: 'Active',
  kbModeBuiltin: 'Built-in Index',
  kbModeYoloMirror: 'YOLO Mirror + Policy',
  kbScopeAll: 'All non-ignored folders',
  kbDocsLabel: 'Docs',
  kbChunksLabel: 'Vector Chunks',
  kbMbLabel: 'Est. Size',
  kbPendingLabel: 'Pending',
  kbSetActiveBtn: 'Set Active',
  kbEditBtn: 'Edit',
  kbDeleteBtn: 'Delete',
  kbActivatedNotice: 'Switched active knowledge base.',
  kbDeletedNotice: 'Knowledge base removed.',
  kbSavedNotice: 'Knowledge base saved.',
  kbStatusReady: 'ready',
  kbStatusIndexing: 'indexing',
  kbStatusStale: 'stale',
  kbStatusDegraded: 'degraded',

  kbFormCreateTitle: 'Create Knowledge Base',
  kbFormEditTitle: 'Edit Knowledge Base',
  kbFormName: 'Knowledge base name',
  kbFormNamePlaceholder: 'e.g. Research L1+L2',
  kbFormTier: 'Anti-pollution tier preset',
  kbFormMode: 'Index source mode',
  kbFormYoloKb: 'Target YOLO knowledge base',
  kbFormYoloAuto: 'Auto (all / default YOLO KBs)',
  kbFormInclude: 'Include folders (comma-separated, blank = all)',
  kbFormExclude: 'Exclude folders (comma-separated)',
  kbFormWriteWhitelist: 'Write-back whitelist folders (optional, comma-separated)',
  kbFormSave: 'Save KB',
  kbFormCancel: 'Cancel',
  kbNameRequired: 'Knowledge base name cannot be empty.',

  lexicalName: 'Built-in keyword & CJK index',
  lexicalDesc: 'BM25 + CJK bigram tokenization with title/alias/tag weighting (always enabled).',
  backendPrefName: 'Preferred retrieval engine',
  backendPrefDesc: 'Auto uses YOLO semantic search fused with BM25 when detected, and falls back to built-in engines.',
  optAuto: 'Auto (YOLO hybrid if available, else built-in)',
  optBuiltin: 'Built-in engine only',
  optYolo: 'Prefer YOLO + BM25 hybrid',
  yoloName: 'YOLO plugin semantic reuse',
  yoloChecking: 'Probing local YOLO plugin...',
  yoloDetected: 'Detected YOLO',
  yoloNotDetected: 'YOLO plugin not detected (optional). ThoughtDAG built-in retrieval remains active.',
  yoloEnableName: 'Reuse YOLO vector index',
  yoloEnableDesc: 'Read-only duck-typed reuse via getRagAccess() fused with built-in BM25 (RRF k=60). Never writes YOLO IndexedDB.',
  yoloKbName: 'Default YOLO target knowledge base',
  yoloKbDesc: 'Used when a YOLO Mirror KB or default KB has no per-KB override.',
  yoloKbAuto: 'Auto (all available)',
  embEnableName: 'Built-in vector embeddings (optional)',
  embEnableDesc: 'Index Markdown chunks via Ollama or an OpenAI-compatible /v1/embeddings endpoint.',
  embUrlName: 'Embeddings Base URL',
  embModelName: 'Embeddings Model ID',
  embKeyName: 'Embeddings API Key (optional)',

  advTitle: 'Advanced Retrieval & Indexing Settings',
  advChunkSizeName: 'Chunk size (characters)',
  advChunkSizeDesc: 'Character target per vector chunk (200-4000, default 1000).',
  advChunkRebuildWarn: 'Chunk size changed: click Full Rebuild above to re-slice existing embeddings.',
  advMinSimName: 'Minimum similarity score',
  advMinSimDesc: 'Minimum vector/YOLO similarity threshold in [0, 1] (default 0 keeps all matches).',
  advTopKName: 'Default Top-K results',
  advTopKDesc: 'Default number of evidence hits retrieved per query (1-50, default 10).',
  advConcurrencyName: 'Embedding concurrency pool',
  advConcurrencyDesc: 'Concurrent embedding API requests during sync (1-24, default 10, automatic 429 backoff).',
  advYoloTimeoutName: 'YOLO cold-start query timeout (seconds)',
  advYoloTimeoutDesc: 'Wait budget for cold embedding model warmup in YOLO (5-120s, default 30s).',
  advIndexPdfName: 'Index PDF attachments (page-level)',
  advIndexPdfDesc: 'Extract page-level text from PDFs (<= 50 MB, <= 500 pages) into L3 external reference cards with page numbers.',

  lmSectionTitle: 'Embedding Model Management (Local Zero-Duplicate Reuse)',
  lmSectionDesc: 'Auto-discover existing local embedding models across YOLO, Ollama, OpenWhispr, HuggingFace, ModelScope, LM Studio, and shared folders without duplicate downloads.',
  lmScanning: 'Scanning local model caches...',
  lmRescanBtn: 'Rescan Local Caches',
  lmPartATitle: 'A. Discovered on This Machine (Ready to Reuse — 0 Download)',
  lmPartAEmpty: 'No directly reusable ONNX or Ollama/LM Studio embedding models detected yet.',
  lmPartBTitle: 'B. Curated Model Library & Download Preferences',
  lmDeviceLabel: 'Target device',
  lmDeviceCpu: 'CPU (int8)',
  lmDeviceGpu: 'GPU (fp16 / WebGPU)',
  lmMirrorLabel: 'Download source',
  lmMirrorHf: 'HuggingFace Official (huggingface.co)',
  lmMirrorCn: 'HF Mirror (hf-mirror.com)',
  lmMirrorCustom: 'Custom Mirror URL',
  lmMirrorCustomPlaceholder: 'https://your-mirror.example.com',
  lmSharedDirsTitle: 'Shared Model Root Directories',
  lmSharedDirsDesc: 'Add local folders holding shared embedding models to scan alongside system caches.',
  lmSharedDirPlaceholder: 'Enter full folder path (e.g. D:\\AI-Models)',
  lmSharedDirAdd: 'Add Directory',
  lmSharedDirRemove: 'Remove',
  lmPartCTitle: 'C. Other Local Model Caches (Incompatible Formats)',
  lmPartCEmpty: 'No incompatible local model caches found.',
  lmSourceYolo: 'From YOLO',
  lmSourceThoughtdag: 'ThoughtDAG Managed',
  lmSourceHf: 'From HuggingFace Cache',
  lmSourceMs: 'From ModelScope',
  lmSourceOllama: 'From Ollama',
  lmSourceLmStudio: 'From LM Studio',
  lmSourceOpenWhispr: 'From OpenWhispr',
  lmSourceFastEmbed: 'From FastEmbed',
  lmSourceNmem: 'From nmem-rs',
  lmSourceShared: 'From Shared Dir',
  lmStatusOnline: 'Online',
  lmStatusOffline: 'Offline (Start service to run)',
  lmStatusOnnxReady: 'ONNX In-Place Ready (0-Byte Reuse)',
  lmBtnUseModel: 'Set as Current',
  lmBtnCurrent: 'Current',
  lmBtnReuseLocal: 'Reuse Local Copy',
  lmBadgeLocalExists: 'Already on machine (0 download)',
  lmBadgeManaged: 'Self-Managed',
  lmRuntimeTitle: 'Local ONNX Web Worker Runtime',
  lmRuntimeYoloReused: 'Reusing YOLO Runtime (0-Byte Redundancy)',
  lmRuntimeManagedReady: 'ThoughtDAG Managed Runtime Ready',
  lmRuntimeNotInstalled: 'Not installed (on-demand download; excluded from main.js)',
  lmRuntimeInstalling: 'Installing ONNX runtime...',
  lmRuntimeInstallBtn: 'Install Runtime',
  lmRuntimeCancelBtn: 'Cancel Install',
  lmRuntimeUninstallBtn: 'Uninstall Runtime',
  lmRuntimeWebGpuYes: 'WebGPU f16 Ready',
  lmRuntimeWebGpuNo: 'CPU / WASM Mode',
  lmRuntimeInstallOk: 'Local ONNX runtime installed and ready.',
  lmRuntimeUninstallOk: 'ThoughtDAG managed ONNX runtime uninstalled.',
  lmRuntimeErrNotice: 'ONNX runtime operation failed:',
  lmDownloadTargetLabel: 'Download destination',
  lmDownloadTargetManaged: 'ThoughtDAG Managed Directory',
  lmDownloadTargetShared: 'Shared Model Root Directory',
  lmDownloadSharedDirLabel: 'Target shared root',
  lmDownloadSharedNone: 'Add a shared model root directory below before selecting shared target.',
  lmBtnDownload: 'Download',
  lmBtnDownloading: 'Downloading',
  lmBtnCancelDownload: 'Cancel',
  lmBtnDeleteModel: 'Delete',
  lmDownloadDoneNotice: 'Downloaded embedding model:',
  lmDownloadCancelledNotice: 'Download cancelled and temporary files cleaned.',
  lmDownloadErrNotice: 'Model download failed:',
  lmDeleteDoneNotice: 'Removed ThoughtDAG-managed model:',
  lmDimUnknown: 'Auto dim',
  lmSizeUnknown: 'Size n/a',
  lmSelectedNotice: 'Selected local embedding model:',

  s3Title: '3. Anti-Pollution & Write-Back Rules',
  s3Desc: 'Fail-closed source-tier boundaries prevent external clippings or unverified drafts from polluting user context.',
  tierPresetName: 'Active tier preset',
  tierPresetDesc: 'Synced with the active knowledge base for canvas search, graph expand, and evidence retrieval.',
  tierL1: 'Original L1 only (strict)',
  tierL1L2: 'Original + Annotated (L1 + L2)',
  tierAll: 'Full vault incl. external refs (L1-L3, excludes ignore)',
  tierCustom: 'Custom folder / tag rules',
  importPolicyName: 'Vault policy file (vault-policy.json)',
  importPolicyLoaded: 'Policy active from',
  importPolicyNone: 'No vault-policy.json imported yet. Built-in fail-closed defaults apply.',
  importPolicyBtn: 'Import vault-policy.json',
  importPolicyOk: 'Imported vault-policy.json',
  importPolicyMissing: 'vault-policy.json not found in vault root.',
  writeFolderName: 'Default save-back directory',
  writeFolderDesc: 'Target folder when saving canvas conclusions back to Obsidian.',
  includeFoldersName: 'Global include folders (comma-separated)',
  excludeFoldersName: 'Global exclude folders (comma-separated)',
  includeTagsName: 'Include tags (comma-separated)',
  excludeTagsName: 'Exclude tags (comma-separated)',

  s4Title: '4. Web & Multi-Platform Search Center',
  s4Desc:
    'Configure web search failover queue, keyless scholarly databases, and local Agent Reach CLI channels. API keys stay strictly inside Obsidian plugin data.json.',
  preferNativeName: 'Prefer model built-in search',
  preferNativeDesc: 'Use the model provider native web search first; fall back to enabled services below when unsupported or disabled.',
  searchEnabledHeader: 'Enabled Services (Priority Order — drag or use arrows to reorder)',
  searchEnabledEmpty: 'No web search service enabled yet. Enable one below and enter its API key.',
  searchAvailHeader: 'Available Services',
  searchAvailEmpty: 'All built-in web search services are currently enabled.',
  searchApiKeyPlaceholder: 'Paste API key (stored only in plugin data.json)',
  searchShowKey: 'Show',
  searchHideKey: 'Hide',
  searchGetKey: 'Get Key',
  searchTestBtn: 'Test',
  searchTesting: 'Testing...',
  searchMoveUp: 'Up',
  searchMoveDown: 'Down',
  searchTestOk: 'Connected',
  searchTestFail: 'Failed',
  searchKeyConfigured: 'Configured',

  acadTitle: 'Academic Search (Keyless, Out of the Box)',
  arxivName: 'arXiv Preprints',
  arxivDesc: 'Public Atom API for math, CS, physics, and quantitative papers.',
  semScholarName: 'Semantic Scholar',
  semScholarDesc: 'Public citation & abstract graph API.',

  arTitle: 'Local Agent Reach Multi-Platform Connector',
  arDesc: 'Read-only subprocess execution (no shell, 25s timeout). Never handles passwords or cookies.',
  arEnableName: 'Enable local Agent Reach',
  arEnableDesc: 'Expose installed read-only platform search and URL extraction inside the canvas search drawer.',
  arFallbackName: 'Use Agent Reach as web fallback',
  arFallbackDesc: 'When configured API search keys are absent or fail, fall back to agent-reach web search if installed.',
  arCustomPathName: 'Custom agent-reach binary path (optional)',
  arCustomPathPlaceholder: 'Auto-detect from PATH or user local bin',
  arTimeoutName: 'Execution timeout (seconds)',
  arRefreshBtn: 'Refresh Detection',
  arDetecting: 'Probing local agent-reach installation...',
  arInstalled: 'Detected agent-reach',
  arNotInstalled: 'agent-reach not found on PATH or standard user bin directory.',
  arReadyChannels: 'Ready Channels',
  arOptionalChannels: 'Not Added / Login Required (run `agent-reach add/login <channel>` in terminal)',
} as const;

const ZH_LABELS: Record<keyof typeof EN_LABELS, string> = {
  s1Title: '1. 快捷入口与本地通道',
  s1Desc: '一键直达 ThoughtDAG 画布或模型 API Key 弹窗，并管理当前库的固定回环端口。',
  quickActionsName: '快捷操作',
  quickActionsDesc: '在 Obsidian 中打开画布，或直接打开模型与 API Key 配置弹窗。',
  openCanvasBtn: '打开 ThoughtDAG 画布',
  openKeysBtn: '打开模型与 API Key 设置',
  bridgeStatusName: '本地通道状态',
  bridgeServing: '正在运行于',
  bridgeFailed: '端口监听失败',
  bridgeStopped: '本地通道未运行',
  mountedName: '挂载当前 Vault 知识库',
  mountedDesc: '向画布暴露只读全文检索、图谱关联展开、证据召回与预览式安全写回能力。',
  portName: '固定本地端口',
  portDesc: '每个 Obsidian 库绑定独立的回环端口，以防多个库的 IndexedDB 混用。修改端口前请先导出 .thoughtdag.json 备份。',
  saveRestartBtn: '保存并重启通道',
  portInvalidNotice: '请输入 1024 到 65535 之间的合法 TCP 端口。',
  portAlreadyNotice: 'ThoughtDAG 通道已运行在端口',

  s2Title: '2. 知识库工作台（Multi-KB）',
  s2Desc: '管理策略化的多知识库集合、自动增量更新开关、YOLO 向量复用与高级检索参数。',
  policyWarnTitle: '检测到 Vault 根目录存在 vault-policy.json，但尚未导入。',
  policyWarnDesc: '当前启用了严格默认 fail-closed 规则，可能会隐藏缺少完整 YAML 头部的原创笔记。请点击一键导入。',
  overviewLoading: '正在加载知识库总览状态…',
  overviewDocs: '总索引文档',
  overviewModel: '当前使用模型',
  overviewPending: '待更新变更',
  overviewLastSync: '上次更新',
  overviewNever: '尚未同步',
  autoUpdateName: '自动更新（监听 Vault 文件变更）',
  autoUpdateDesc: '笔记增删改时自动合批防抖（4 秒）触发增量更新，关闭后仅手动点击生效。',
  updateNowBtn: '立即更新',
  rebuildBtn: '全量重建',
  clearIndexBtn: '清空索引',
  cancelIndexBtn: '取消',
  syncDoneNotice: '知识库增量更新完成。',
  rebuildDoneNotice: '知识库已全量重建。',
  clearDoneNotice: '内置知识库索引已清空。',
  cancelDoneNotice: '已请求取消正在执行的索引任务。',

  kbSectionTitle: '多知识库卡片区',
  kbSectionDesc: '每个知识库独立绑定目录范围、来源模式（内置 / YOLO 镜像）与 L1/L2/L3 防污染档位。',
  kbNewBtn: '+ 新建知识库',
  kbPresetPrefix: '一键预设模板：',
  kbBadgeActive: '当前活跃',
  kbModeBuiltin: '内置索引',
  kbModeYoloMirror: 'YOLO 镜像 + 防污染门禁',
  kbScopeAll: '全部未忽略目录',
  kbDocsLabel: '文档数',
  kbChunksLabel: '向量块数',
  kbMbLabel: '估算占用',
  kbPendingLabel: '待更新',
  kbSetActiveBtn: '设为当前',
  kbEditBtn: '编辑',
  kbDeleteBtn: '删除',
  kbActivatedNotice: '已切换当前活跃知识库。',
  kbDeletedNotice: '已删除该知识库。',
  kbSavedNotice: '知识库配置已保存。',
  kbStatusReady: '就绪',
  kbStatusIndexing: '索引中',
  kbStatusStale: '待更新',
  kbStatusDegraded: '已降级',

  kbFormCreateTitle: '新建知识库',
  kbFormEditTitle: '编辑知识库',
  kbFormName: '知识库名称',
  kbFormNamePlaceholder: '如：原创与批注研究库',
  kbFormTier: '防污染档位',
  kbFormMode: '索引来源模式',
  kbFormYoloKb: '镜像的 YOLO 知识库',
  kbFormYoloAuto: '自动（联合 / 默认 YOLO 库）',
  kbFormInclude: '仅包含目录（英文逗号分隔，留空为全库）',
  kbFormExclude: '额外排除目录（英文逗号分隔）',
  kbFormWriteWhitelist: '写回白名单目录（可选，逗号分隔）',
  kbFormSave: '保存知识库',
  kbFormCancel: '取消',
  kbNameRequired: '知识库名称不能为空。',

  lexicalName: '内置中文分词与关键词引擎',
  lexicalDesc: '内置 BM25 + 中文双字切分（标题/别名/标签加权），零配置始终开启。',
  backendPrefName: '首选检索引擎',
  backendPrefDesc: '「自动」模式在检测到本机 YOLO 插件时与之融合排序，否则静默回退内置引擎。',
  optAuto: '自动（有 YOLO 则混合 RRF，否则内置）',
  optBuiltin: '仅使用内置检索引擎',
  optYolo: '优先 YOLO + BM25 混合检索',
  yoloName: 'YOLO 插件向量复用（只读）',
  yoloChecking: '正在探测本机 YOLO 插件…',
  yoloDetected: '已检测到 YOLO',
  yoloNotDetected: '未检测到 YOLO 插件（可选）。ThoughtDAG 内置检索继续全功能运行。',
  yoloEnableName: '启用 YOLO 向量复用',
  yoloEnableDesc: '通过只读接口 getRagAccess() 检索后与内置 BM25 做 RRF 融合，不写入 YOLO 库。',
  yoloKbName: '默认 YOLO 目标知识库',
  yoloKbDesc: '当知识库未单独指定 YOLO ID 时使用的默认目标库。',
  yoloKbAuto: '自动（全部可用库）',
  embEnableName: '内置向量嵌入检索（可选）',
  embEnableDesc: '支持通过 Ollama 或 OpenAI 兼容 /v1/embeddings 接口构建本地向量索引。',
  embUrlName: 'Embeddings 接口地址',
  embModelName: 'Embeddings 模型 ID',
  embKeyName: 'Embeddings API Key（可选）',

  advTitle: '高级检索与索引设置（折叠面板）',
  advChunkSizeName: '切片长度 (chunkSize)',
  advChunkSizeDesc: '每个向量切片的目标字符数（200-4000，默认 1000）。',
  advChunkRebuildWarn: '切片长度已调整：请点击上方「全量重建」以重新切分已有向量块。',
  advMinSimName: '最小相似度阈值 (minSimilarity)',
  advMinSimDesc: '向量与 YOLO 语义召回的最低相似度过滤（0-1，默认 0 不过滤）。',
  advTopKName: '默认召回上限 (topK)',
  advTopKDesc: '单次检索默认返回的最大命中条数（1-50，默认 10）。',
  advConcurrencyName: 'Embedding 并发池大小',
  advConcurrencyDesc: '索引生成时的并发请求上限（1-24，默认 10，内置 429 指数退避）。',
  advYoloTimeoutName: 'YOLO 冷启动查询超时（秒）',
  advYoloTimeoutDesc: '大模型闲置后冷启动唤醒的等待预算（5-120 秒，默认 30 秒）。',
  advIndexPdfName: '索引附件中的 PDF（按页提取）',
  advIndexPdfDesc: '自动按页抽取 PDF 文本（单文件 <= 50 MB，<= 500 页），命中后在画布显示带页码 L3 外部参考证据卡。',

  lmSectionTitle: '嵌入模型管理（本机已有模型零重复复用）',
  lmSectionDesc: '只读扫描本机 YOLO、Ollama、OpenWhispr、HuggingFace、ModelScope、LM Studio 与自定义共享根目录中的嵌入模型，直接复用不重复下载。',
  lmScanning: '正在扫描本机模型缓存…',
  lmRescanBtn: '重新扫描本机模型',
  lmPartATitle: 'A. 本机已发现（直接复用，无需下载）',
  lmPartAEmpty: '暂未在本机发现可直接复用的 ONNX 或 Ollama / LM Studio 文本嵌入模型。',
  lmPartBTitle: 'B. 精选模型库 & 下载设置',
  lmDeviceLabel: '推理设备与量化精度',
  lmDeviceCpu: 'CPU (int8)',
  lmDeviceGpu: 'GPU (fp16 / WebGPU)',
  lmMirrorLabel: '模型下载源',
  lmMirrorHf: 'HuggingFace 官方 (huggingface.co)',
  lmMirrorCn: 'HF 镜像加速 (hf-mirror.com)',
  lmMirrorCustom: '自定义镜像地址',
  lmMirrorCustomPlaceholder: 'https://your-mirror.example.com',
  lmSharedDirsTitle: '共享模型根目录',
  lmSharedDirsDesc: '添加额外本地共享模型根目录，与系统缓存一同只读发现。',
  lmSharedDirPlaceholder: '输入共享根目录完整路径（如 D:\\AI-Models）',
  lmSharedDirAdd: '添加目录',
  lmSharedDirRemove: '移除',
  lmPartCTitle: 'C. 本机其他格式模型缓存（暂不直接互通）',
  lmPartCEmpty: '未发现其他格式的本地模型缓存。',
  lmSourceYolo: '来自 YOLO',
  lmSourceThoughtdag: 'ThoughtDAG 自管',
  lmSourceHf: '来自 HuggingFace 缓存',
  lmSourceMs: '来自 ModelScope',
  lmSourceOllama: '来自 Ollama',
  lmSourceLmStudio: '来自 LM Studio',
  lmSourceOpenWhispr: '来自 OpenWhispr',
  lmSourceFastEmbed: '来自 FastEmbed',
  lmSourceNmem: '来自 nmem-rs',
  lmSourceShared: '来自共享目录',
  lmStatusOnline: '服务在线',
  lmStatusOffline: '离线（启动服务后即可调用）',
  lmStatusOnnxReady: 'ONNX 原地就绪（0 字节复用）',
  lmBtnUseModel: '设为当前',
  lmBtnCurrent: '当前使用中',
  lmBtnReuseLocal: '一键复用本机副本',
  lmBadgeLocalExists: '本机已存在（0 重复下载）',
  lmBadgeManaged: '自管可删',
  lmRuntimeTitle: '本地 ONNX Web Worker 运行时',
  lmRuntimeYoloReused: '已复用 YOLO 运行时（0 冗余安装）',
  lmRuntimeManagedReady: 'ThoughtDAG 自管运行时就绪',
  lmRuntimeNotInstalled: '尚未安装（按需下载外挂目录，绝不打入 main.js）',
  lmRuntimeInstalling: '正在安装 ONNX 运行时…',
  lmRuntimeInstallBtn: '一键安装运行时',
  lmRuntimeCancelBtn: '取消安装',
  lmRuntimeUninstallBtn: '卸载自管运行时',
  lmRuntimeWebGpuYes: 'WebGPU f16 就绪',
  lmRuntimeWebGpuNo: 'CPU / WASM 模式',
  lmRuntimeInstallOk: '本地 ONNX 运行时已安装就绪。',
  lmRuntimeUninstallOk: '已卸载 ThoughtDAG 自管 ONNX 运行时。',
  lmRuntimeErrNotice: 'ONNX 运行时操作失败：',
  lmDownloadTargetLabel: '模型落盘位置',
  lmDownloadTargetManaged: 'ThoughtDAG 插件自管目录',
  lmDownloadTargetShared: '共享模型根目录（供其他工具复用）',
  lmDownloadSharedDirLabel: '选择目标共享根目录',
  lmDownloadSharedNone: '请先在下方添加共享模型根目录后再选择共享落盘。',
  lmBtnDownload: '按需下载',
  lmBtnDownloading: '下载中',
  lmBtnCancelDownload: '取消下载',
  lmBtnDeleteModel: '删除',
  lmDownloadDoneNotice: '精选模型下载完成：',
  lmDownloadCancelledNotice: '已取消下载并清理临时文件。',
  lmDownloadErrNotice: '模型下载失败：',
  lmDeleteDoneNotice: '已删除 ThoughtDAG 自管模型：',
  lmDimUnknown: '未知维度',
  lmSizeUnknown: '未知体积',
  lmSelectedNotice: '已切换本地嵌入模型：',

  s3Title: '3. 防污染边界与安全写回规则',
  s3Desc: '严格遵循 Fail-closed 原则，防止外部剪藏和未标注草稿冒充本人观点。',
  tierPresetName: '当前档位策略',
  tierPresetDesc: '与当前活跃知识库联动，控制画布搜库、展开关联与证据找回的准入范围。',
  tierL1: '仅原创 L1（最严格推荐）',
  tierL1L2: '原创 + 个人批注（L1 + L2）',
  tierAll: '全库含外部参考（L1-L3，仍排除 ignore）',
  tierCustom: '自定义目录与标签规则',
  importPolicyName: 'Vault 策略文件 (vault-policy.json)',
  importPolicyLoaded: '已生效策略路径',
  importPolicyNone: '尚未导入 vault-policy.json，当前生效内置严格默认规则。',
  importPolicyBtn: '导入 vault-policy.json',
  importPolicyOk: '已成功导入 vault-policy.json',
  importPolicyMissing: 'Vault 根目录下未找到 vault-policy.json。',
  writeFolderName: '默认写回目录',
  writeFolderDesc: '将画布结论沉淀为 L1 原创笔记时的默认存放目录。',
  includeFoldersName: '全局包含目录（逗号分隔）',
  excludeFoldersName: '全局排除目录（逗号分隔）',
  includeTagsName: '包含标签（逗号分隔）',
  excludeTagsName: '排除标签（逗号分隔）',

  s4Title: '4. 联网与多平台搜索中心',
  s4Desc: '配置网页 AI 搜索回退队列、免 Key 学术引擎与本机 Agent Reach 多平台连接。所有 API Key 仅存插件 data.json。',
  preferNativeName: '优先使用模型自带搜索',
  preferNativeDesc: '模型支持联网搜索时优先用自带搜索；不支持或关闭时按下方启用队列的优先级自动回退。',
  searchEnabledHeader: '已启用的服务（按优先级队列回退 —— 支持拖拽卡片或上下移动排序）',
  searchEnabledEmpty: '当前尚未启用任何网页搜索引擎。可从下方可用服务开启并填写 API Key。',
  searchAvailHeader: '可用服务',
  searchAvailEmpty: '全部内置网页搜索引擎均已加入上方启用队列。',
  searchApiKeyPlaceholder: '填入 API Key（仅存本机 data.json，绝不下发前端）',
  searchShowKey: '显示',
  searchHideKey: '隐藏',
  searchGetKey: '获取密钥',
  searchTestBtn: '测试',
  searchTesting: '测试中…',
  searchMoveUp: '上移',
  searchMoveDown: '下移',
  searchTestOk: '连通正常',
  searchTestFail: '连接失败',
  searchKeyConfigured: '已配置 Key',

  acadTitle: '学术检索（免 Key 开箱即用）',
  arxivName: 'arXiv 预印本检索',
  arxivDesc: '通过官方公开 Atom API 检索计算机、数学与物理论文。',
  semScholarName: 'Semantic Scholar',
  semScholarDesc: '公开学术摘要与引文元数据检索接口。',

  arTitle: '本机 Agent Reach 多平台接入',
  arDesc: '严格只读子进程执行（禁止 shell 拼接，25 秒超时）。绝不代登或读取 Cookie。',
  arEnableName: '启用本机 Agent Reach',
  arEnableDesc: '在画布搜索抽屉开放多平台只读检索与单链接/字幕抽取。',
  arFallbackName: '作为网页搜索末位兜底',
  arFallbackDesc: '当上方 API 搜索引擎未配 Key 或全部失败时，尝试使用 agent-reach web 检索。',
  arCustomPathName: '自定义 agent-reach 可执行路径（可选）',
  arCustomPathPlaceholder: '留空则自动探测 PATH 与用户本地目录',
  arTimeoutName: '单次执行超时（秒）',
  arRefreshBtn: '刷新探测',
  arDetecting: '正在探测本机 Agent Reach 可用渠道…',
  arInstalled: '已探测到 agent-reach',
  arNotInstalled: '未在 PATH 或标准用户目录下找到 agent-reach。',
  arReadyChannels: '已就绪渠道',
  arOptionalChannels: '未添加 / 需登录渠道（请在本机终端运行 `agent-reach add/login <channel>`）',
};

const LABELS: Record<Lang, Record<keyof typeof EN_LABELS, string>> = {
  en: EN_LABELS,
  zh: ZH_LABELS,
};

function splitCsv(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function closeObsidianSettingsIfOpen(app: App): void {
  const withSetting = app as unknown as { setting?: { close?: () => void } };
  withSetting.setting?.close?.();
}

function formatLastUpdated(iso: string | null, neverLabel: string): string {
  if (!iso) return neverLabel;
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function resequenceEngines(
  engines: SearchEngineConfig[],
  orderedEnabledIds: WebSearchEngineId[],
): SearchEngineConfig[] {
  const byId = new Map(engines.map((e) => [e.id, e]));
  const result: SearchEngineConfig[] = [];
  let priority = 0;

  for (const id of orderedEnabledIds) {
    const item = byId.get(id);
    if (!item) continue;
    result.push({ ...item, enabled: true, priority: priority++ });
    byId.delete(id);
  }

  for (const item of [...engines].sort((a, b) => a.priority - b.priority)) {
    if (!byId.has(item.id)) continue;
    result.push({ ...item, priority: priority++ });
  }
  return result;
}

function formatBytesHuman(bytes: number, unknownLabel: string): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return unknownLabel;
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function sourceBadgeLabel(source: LocalModelSource, L: Record<keyof typeof EN_LABELS, string>): string {
  switch (source) {
    case 'yolo':
      return L.lmSourceYolo;
    case 'thoughtdag':
      return L.lmSourceThoughtdag;
    case 'huggingface':
      return L.lmSourceHf;
    case 'modelscope':
      return L.lmSourceMs;
    case 'ollama':
      return L.lmSourceOllama;
    case 'lmstudio':
      return L.lmSourceLmStudio;
    case 'openwhispr':
      return L.lmSourceOpenWhispr;
    case 'fastembed':
      return L.lmSourceFastEmbed;
    case 'nmem-rs':
      return L.lmSourceNmem;
    case 'shared-root':
      return L.lmSourceShared;
  }
}

interface KbFormDraft {
  id: string;
  name: string;
  tierPreset: TierPreset;
  sourceMode: KnowledgeBaseSourceMode;
  yoloKbId: string;
  includeFolders: string;
  excludeFolders: string;
  writeWhitelistFolders: string;
}

export class ThoughtDAGSettingTab extends PluginSettingTab {
  private plugin: SettingsHostPlugin;
  private draftPort = '';
  private editingKbId: string | 'new' | null = null;
  private kbDraft: KbFormDraft | null = null;
  private chunkSizeChanged = false;
  private revealedKeys = new Set<string>();
  private searchTestResults: Record<string, { ok: boolean; msg: string; testing?: boolean }> = {};
  private draggingEngineId: WebSearchEngineId | null = null;
  private runtimeStatus: OnnxRuntimeStatus | null = null;
  private runtimeBusy = false;
  private activeDownloadCatalogId: string | null = null;
  private activeDownloadProgress: ModelDownloadProgress | null = null;
  private renderEpoch = 0;
  private pendingScrollRestore: {
    epoch: number;
    targets: Array<{ el: HTMLElement; scrollTop: number; scrollLeft: number }>;
    cleanup: () => void;
  } | null = null;

  constructor(app: App, plugin: SettingsHostPlugin) {
    // @ts-expect-error PluginSettingTab expects full Plugin at runtime; interface keeps test coupling slim.
    super(app, plugin);
    this.plugin = plugin;
  }

  private clearPendingScrollRestore(): void {
    this.pendingScrollRestore?.cleanup();
    this.pendingScrollRestore = null;
  }

  private captureScrollPositions(): Array<{ el: HTMLElement; scrollTop: number; scrollLeft: number }> {
    const targets: Array<{ el: HTMLElement; scrollTop: number; scrollLeft: number }> = [];
    const seen = new Set<HTMLElement>();
    let cur: HTMLElement | null = this.containerEl ?? null;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const isTabContent = Boolean(cur.classList?.contains?.('vertical-tab-content'));
      const scrollTop = typeof cur.scrollTop === 'number' ? cur.scrollTop : 0;
      const scrollLeft = typeof cur.scrollLeft === 'number' ? cur.scrollLeft : 0;
      if (cur === this.containerEl || isTabContent || scrollTop > 0 || scrollLeft > 0) {
        targets.push({ el: cur, scrollTop, scrollLeft });
      }
      cur = cur.parentElement ?? null;
    }
    return targets;
  }

  private restoreScrollPositions(targets: Array<{ el: HTMLElement; scrollTop: number; scrollLeft: number }>): void {
    for (const item of targets) {
      item.el.scrollTop = item.scrollTop;
      item.el.scrollLeft = item.scrollLeft;
    }
  }

  private beginLocalScrollPreservation(): () => void {
    const localScroll = !this.pendingScrollRestore ? this.captureScrollPositions() : null;
    if (!localScroll) return () => {};
    return () => {
      this.restoreScrollPositions(localScroll);
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          this.restoreScrollPositions(localScroll);
        });
      }
    };
  }

  private runWithLocalScrollPreserved(fn: () => void): void {
    const finishScroll = this.beginLocalScrollPreservation();
    try {
      fn();
    } finally {
      finishScroll();
    }
  }

  private reapplyPendingScroll(epoch: number, finalize = false): void {
    if (!this.pendingScrollRestore || this.pendingScrollRestore.epoch !== epoch) return;
    const targets = this.pendingScrollRestore.targets;
    this.restoreScrollPositions(targets);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (this.pendingScrollRestore?.epoch !== epoch) return;
        this.restoreScrollPositions(targets);
        if (finalize) this.clearPendingScrollRestore();
      });
    } else if (finalize) {
      this.clearPendingScrollRestore();
    }
  }

  rerenderPreservingScroll(): void {
    this.clearPendingScrollRestore();
    const targets = this.captureScrollPositions();
    const nextEpoch = this.renderEpoch + 1;
    const cancelOnUserScroll = () => {
      if (this.pendingScrollRestore?.epoch === nextEpoch) {
        this.clearPendingScrollRestore();
      }
    };
    const detachListeners: Array<() => void> = [];
    for (const item of targets) {
      if (typeof item.el.addEventListener === 'function') {
        item.el.addEventListener('wheel', cancelOnUserScroll, { once: true, passive: true });
        item.el.addEventListener('touchstart', cancelOnUserScroll, { once: true, passive: true });
        detachListeners.push(() => {
          item.el.removeEventListener('wheel', cancelOnUserScroll);
          item.el.removeEventListener('touchstart', cancelOnUserScroll);
        });
      }
    }
    this.pendingScrollRestore = {
      epoch: nextEpoch,
      targets,
      cleanup: () => {
        for (const detach of detachListeners) detach();
      },
    };

    this.display();
    this.restoreScrollPositions(targets);

    const hasAsyncHydration = Boolean(
      this.plugin.getKnowledge() ||
        (this.plugin.getSearchRouter() && this.plugin.settings.search.agentReach.enabled),
    );
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (this.pendingScrollRestore?.epoch !== nextEpoch) return;
        this.restoreScrollPositions(targets);
        if (!hasAsyncHydration) {
          this.clearPendingScrollRestore();
        }
      });
    } else if (!hasAsyncHydration) {
      this.clearPendingScrollRestore();
    }
  }

  private async persistSearch(next: SearchSettings): Promise<void> {
    this.plugin.settings.search = next;
    this.plugin.getSearchRouter()?.updateSettings(next);
    await this.plugin.saveSettings();
    this.plugin.notifyViewsVaultChanged();
  }

  display(): void {
    const epoch = ++this.renderEpoch;
    if (this.pendingScrollRestore && this.pendingScrollRestore.epoch !== epoch) {
      this.clearPendingScrollRestore();
    }
    const { containerEl } = this;
    containerEl.empty();
    const lang = detectObsidianLang();
    const L = LABELS[lang];

    this.renderBridgeSection(containerEl, L);
    const workbenchRefs = this.renderKnowledgeWorkbenchSection(containerEl, lang, L);
    this.renderPolicySection(containerEl, L);
    const searchRefs = this.renderSearchSection(containerEl, lang, L);

    const asyncTasks: Array<Promise<unknown>> = [];
    const km = this.plugin.getKnowledge();
    if (km) {
      asyncTasks.push(
        km.getStatus().then((status) => {
          if (!containerEl.isConnected) return;
          this.hydrateKnowledgeWorkbench(status, workbenchRefs, lang, L);
          this.reapplyPendingScroll(epoch);
        }),
      );
      asyncTasks.push(
        Promise.all([
          km.getLocalModels({ rescan: false }),
          km.getOnnxRuntimeStatus().catch(() => null),
        ]).then(([snap, rtStatus]) => {
          if (!containerEl.isConnected) return;
          if (rtStatus) this.runtimeStatus = rtStatus;
          this.renderLocalModelsPanel(workbenchRefs.localModelsEl, snap, lang, L);
          this.reapplyPendingScroll(epoch);
        }),
      );
    }

    const searchRouter = this.plugin.getSearchRouter();
    if (searchRouter && this.plugin.settings.search.agentReach.enabled) {
      asyncTasks.push(
        searchRouter.listAgentReachChannels(false).then((payload) => {
          if (!containerEl.isConnected) return;
          this.renderAgentReachStatus(searchRefs.agentReachStatusEl, payload, L);
          this.reapplyPendingScroll(epoch);
        }),
      );
    } else if (!this.plugin.settings.search.agentReach.enabled) {
      searchRefs.agentReachStatusEl.empty();
    }

    if (asyncTasks.length > 0) {
      void Promise.allSettled(asyncTasks).finally(() => {
        if (!containerEl.isConnected) {
          if (this.pendingScrollRestore?.epoch === epoch) this.clearPendingScrollRestore();
          return;
        }
        this.reapplyPendingScroll(epoch, true);
      });
    }
  }

  private renderBridgeSection(containerEl: HTMLElement, L: Record<keyof typeof EN_LABELS, string>): void {
    const ks = this.plugin.settings.knowledge;
    const currentPort = this.plugin.settings.port;
    this.draftPort = currentPort ? String(currentPort) : '';
    const info = this.plugin.getBridgeInfo();
    const error = this.plugin.getBridgeError();

    const s1 = containerEl.createDiv({ cls: 'thoughtdag-settings-section' });
    new Setting(s1).setName(L.s1Title).setDesc(L.s1Desc).setHeading();

    const quickSetting = new Setting(s1).setName(L.quickActionsName).setDesc(L.quickActionsDesc);
    quickSetting.addButton((btn) => {
      btn.setButtonText(L.openCanvasBtn).setCta();
      btn.buttonEl.dataset.tdagSetting = 'open-canvas';
      btn.onClick(async () => {
        closeObsidianSettingsIfOpen(this.app);
        await this.plugin.activateView();
      });
    });
    quickSetting.addButton((btn) => {
      btn.setButtonText(L.openKeysBtn);
      btn.buttonEl.dataset.tdagSetting = 'open-api-keys';
      btn.onClick(async () => {
        closeObsidianSettingsIfOpen(this.app);
        await this.plugin.openCanvasApiKeys();
      });
    });

    new Setting(s1).setName(L.bridgeStatusName).setDesc(
      info
        ? `${L.bridgeServing} ${info.url}`
        : error
          ? `${L.bridgeFailed} ${currentPort ?? '(unset)'}: ${error}`
          : L.bridgeStopped,
    );

    new Setting(s1)
      .setName(L.mountedName)
      .setDesc(L.mountedDesc)
      .addToggle((toggle) => {
        toggle.setValue(ks.mounted).onChange(async (val) => {
          ks.mounted = val;
          this.plugin.getKnowledge()?.updateSettings({ mounted: val });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
        });
      });

    new Setting(s1)
      .setName(L.portName)
      .setDesc(L.portDesc)
      .addText((text) =>
        text
          .setPlaceholder('41000-48999')
          .setValue(this.draftPort)
          .onChange((value) => {
            this.draftPort = value.trim();
          }),
      )
      .addButton((btn) =>
        btn
          .setButtonText(L.saveRestartBtn)
          .setCta()
          .onClick(async () => {
            const parsed = Number(this.draftPort);
            if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
              new Notice(L.portInvalidNotice);
              return;
            }
            if (parsed === this.plugin.settings.port && this.plugin.getBridgeInfo()) {
              new Notice(`${L.portAlreadyNotice} ${parsed}.`);
              return;
            }
            this.plugin.settings.port = parsed;
            await this.plugin.saveSettings();
            await this.plugin.restartBridge();
            this.rerenderPreservingScroll();
          }),
      );
  }

  private renderKnowledgeWorkbenchSection(
    containerEl: HTMLElement,
    lang: Lang,
    L: Record<keyof typeof EN_LABELS, string>,
  ): {
    warningBannerEl: HTMLElement;
    overviewEl: HTMLElement;
    kbGridEl: HTMLElement;
    kbFormHostEl: HTMLElement;
    yoloContainerEl: HTMLElement;
    yoloStatusSetting: Setting;
    localModelsEl: HTMLElement;
  } {
    const ks = this.plugin.settings.knowledge;
    const s2 = containerEl.createDiv({ cls: 'thoughtdag-settings-section' });
    new Setting(s2).setName(L.s2Title).setDesc(L.s2Desc).setHeading();

    const warningBannerEl = s2.createDiv();
    const overviewEl = s2.createDiv({ cls: 'thoughtdag-kb-overview' });
    overviewEl.dataset.tdagSetting = 'stats-summary';
    overviewEl.createSpan({ cls: 'thoughtdag-kb-muted', text: L.overviewLoading });

    // Action row: Auto-update + manual actions
    const autoRow = new Setting(s2)
      .setName(L.autoUpdateName)
      .setDesc(L.autoUpdateDesc)
      .addToggle((toggle) => {
        toggle.setValue(ks.retrieval.autoUpdateEnabled).onChange(async (val) => {
          const nextRetrieval = { ...ks.retrieval, autoUpdateEnabled: val };
          ks.retrieval = nextRetrieval;
          this.plugin.getKnowledge()?.updateSettings({ retrieval: nextRetrieval });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
          this.rerenderPreservingScroll();
        });
      });
    autoRow.addButton((btn) => {
      btn.setButtonText(L.updateNowBtn).setCta();
      btn.buttonEl.dataset.tdagSetting = 'sync-index';
      btn.onClick(async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        await km.reindex({ action: 'sync' });
        this.plugin.notifyViewsVaultChanged();
        new Notice(L.syncDoneNotice);
        this.rerenderPreservingScroll();
      });
    });
    autoRow.addButton((btn) => {
      btn.setButtonText(L.rebuildBtn);
      btn.buttonEl.dataset.tdagSetting = 'rebuild-index';
      btn.onClick(async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        this.chunkSizeChanged = false;
        await km.reindex({ action: 'rebuild' });
        this.plugin.notifyViewsVaultChanged();
        new Notice(L.rebuildDoneNotice);
        this.rerenderPreservingScroll();
      });
    });
    autoRow.addButton((btn) => {
      btn.setButtonText(L.clearIndexBtn);
      btn.buttonEl.dataset.tdagSetting = 'clear-index';
      btn.onClick(async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        await km.reindex({ action: 'clear' });
        this.plugin.notifyViewsVaultChanged();
        new Notice(L.clearDoneNotice);
        this.rerenderPreservingScroll();
      });
    });

    // Multi-KB Header + Quick Template buttons
    const kbHeader = s2.createDiv({ cls: 'thoughtdag-kb-header-row' });
    const kbTitleBox = kbHeader.createDiv();
    kbTitleBox.createEl('h4', { cls: 'thoughtdag-kb-subtitle', text: L.kbSectionTitle });
    kbTitleBox.createEl('p', { cls: 'thoughtdag-kb-muted', text: L.kbSectionDesc });

    const newBtn = kbHeader.createEl('button', {
      cls: 'mod-cta thoughtdag-btn-sm',
      text: L.kbNewBtn,
      attr: { type: 'button', 'data-tdag-setting': 'new-kb' },
    });
    newBtn.addEventListener('click', () => {
      this.editingKbId = 'new';
      this.kbDraft = {
        id: '',
        name: '',
        tierPreset: 'l1-only',
        sourceMode: 'builtin',
        yoloKbId: '',
        includeFolders: '',
        excludeFolders: '',
        writeWhitelistFolders: '',
      };
      this.rerenderPreservingScroll();
    });

    const presetRow = s2.createDiv({ cls: 'thoughtdag-preset-row' });
    presetRow.createSpan({ cls: 'thoughtdag-kb-muted', text: L.kbPresetPrefix });
    for (const tpl of KB_PRESET_TEMPLATES) {
      const tplBtn = presetRow.createEl('button', {
        cls: 'thoughtdag-btn-sm',
        text: lang === 'zh' ? tpl.nameZh : tpl.nameEn,
        attr: {
          type: 'button',
          title: lang === 'zh' ? tpl.descZh : tpl.descEn,
          'data-tdag-preset-tpl': tpl.templateId,
        },
      });
      tplBtn.addEventListener('click', async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        await km.createKnowledgeBase({
          name: lang === 'zh' ? tpl.nameZh : tpl.nameEn,
          tierPreset: tpl.tierPreset,
          sourceMode: tpl.sourceMode,
          includeFolders: [...tpl.includeFolders],
          excludeFolders: [...tpl.excludeFolders],
        });
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.plugin.notifyViewsVaultChanged();
        new Notice(L.kbSavedNotice);
        this.rerenderPreservingScroll();
      });
    }

    const kbGridEl = s2.createDiv({ cls: 'thoughtdag-kb-grid' });
    const kbFormHostEl = s2.createDiv();

    // Retrieval engine & YOLO block
    new Setting(s2).setName(L.lexicalName).setDesc(L.lexicalDesc);

    new Setting(s2)
      .setName(L.backendPrefName)
      .setDesc(L.backendPrefDesc)
      .addDropdown((dd) => {
        dd.addOption('auto', L.optAuto);
        dd.addOption('builtin', L.optBuiltin);
        dd.addOption('yolo', L.optYolo);
        dd.setValue(ks.backendPreference);
        dd.onChange(async (val) => {
          const pref = (val === 'builtin' || val === 'yolo' ? val : 'auto') as BackendPreference;
          ks.backendPreference = pref;
          this.plugin.getKnowledge()?.updateSettings({ backendPreference: pref });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
          this.rerenderPreservingScroll();
        });
      });

    const yoloContainerEl = s2.createDiv({ cls: 'thoughtdag-yolo-card' });
    yoloContainerEl.dataset.tdagSetting = 'yolo-card';
    const yoloStatusSetting = new Setting(yoloContainerEl).setName(L.yoloName).setDesc(L.yoloChecking);

    new Setting(s2)
      .setName(L.embEnableName)
      .setDesc(L.embEnableDesc)
      .addToggle((toggle) => {
        toggle.setValue(ks.embedding.enabled).onChange(async (val) => {
          ks.embedding.enabled = val;
          this.plugin.getKnowledge()?.updateSettings({ embedding: { ...ks.embedding, enabled: val } });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
          this.rerenderPreservingScroll();
        });
      });

    if (ks.embedding.enabled) {
      new Setting(s2).setName(L.embUrlName).addText((text) => {
        text
          .setPlaceholder('http://127.0.0.1:11434/v1')
          .setValue(ks.embedding.baseURL)
          .onChange(async (val) => {
            ks.embedding.baseURL = val.trim();
            this.plugin.getKnowledge()?.updateSettings({ embedding: { ...ks.embedding } });
            await this.plugin.saveSettings();
          });
      });

      new Setting(s2).setName(L.embModelName).addText((text) => {
        text
          .setPlaceholder('nomic-embed-text')
          .setValue(ks.embedding.model)
          .onChange(async (val) => {
            ks.embedding.model = val.trim();
            this.plugin.getKnowledge()?.updateSettings({ embedding: { ...ks.embedding } });
            await this.plugin.saveSettings();
          });
      });

      new Setting(s2).setName(L.embKeyName).addText((text) => {
        text.inputEl.type = 'password';
        text
          .setPlaceholder('sk-...')
          .setValue(ks.embedding.apiKey)
          .onChange(async (val) => {
            ks.embedding.apiKey = val.trim();
            this.plugin.getKnowledge()?.updateSettings({ embedding: { ...ks.embedding } });
            await this.plugin.saveSettings();
          });
      });
    }

    const localModelsEl = s2.createDiv({ cls: 'thoughtdag-model-section' });
    localModelsEl.dataset.tdagSetting = 'local-models';
    localModelsEl.createSpan({ cls: 'thoughtdag-kb-muted', text: L.lmScanning });

    // Collapsible Advanced Retrieval & Indexing Settings
    const advDetails = s2.createEl('details', { cls: 'thoughtdag-advanced-details' });
    advDetails.createEl('summary', { cls: 'thoughtdag-advanced-summary', text: L.advTitle });
    const advBody = advDetails.createDiv({ cls: 'thoughtdag-advanced-body' });

    let rebuildHintEl: HTMLElement | null = null;
    new Setting(advBody)
      .setName(L.advChunkSizeName)
      .setDesc(L.advChunkSizeDesc)
      .addText((text) => {
        text.inputEl.type = 'number';
        text.inputEl.min = '200';
        text.inputEl.max = '4000';
        text.setValue(String(ks.embedding.chunkSize)).onChange(async (val) => {
          const parsed = Number(val);
          if (!Number.isFinite(parsed) || parsed < 200 || parsed > 4000) return;
          const rounded = Math.round(parsed);
          if (rounded !== ks.embedding.chunkSize) {
            ks.embedding.chunkSize = rounded;
            this.chunkSizeChanged = true;
            this.plugin.getKnowledge()?.updateSettings({ embedding: { ...ks.embedding, chunkSize: rounded } });
            await this.plugin.saveSettings();
            if (rebuildHintEl) rebuildHintEl.style.display = 'block';
          }
        });
      });

    rebuildHintEl = advBody.createDiv({
      cls: 'thoughtdag-inline-warn',
      text: L.advChunkRebuildWarn,
    });
    rebuildHintEl.style.display = this.chunkSizeChanged ? 'block' : 'none';

    new Setting(advBody)
      .setName(L.advMinSimName)
      .setDesc(L.advMinSimDesc)
      .addText((text) => {
        text.inputEl.type = 'number';
        text.inputEl.min = '0';
        text.inputEl.max = '1';
        text.inputEl.step = '0.05';
        text.setValue(String(ks.retrieval.minSimilarity)).onChange(async (val) => {
          const parsed = Number(val);
          if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return;
          ks.retrieval.minSimilarity = parsed;
          this.plugin.getKnowledge()?.updateSettings({ retrieval: { ...ks.retrieval } });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
        });
      });

    new Setting(advBody)
      .setName(L.advTopKName)
      .setDesc(L.advTopKDesc)
      .addText((text) => {
        text.inputEl.type = 'number';
        text.inputEl.min = '1';
        text.inputEl.max = '50';
        text.setValue(String(ks.retrieval.topK)).onChange(async (val) => {
          const parsed = Number(val);
          if (!Number.isFinite(parsed) || parsed < 1 || parsed > 50) return;
          ks.retrieval.topK = Math.round(parsed);
          this.plugin.getKnowledge()?.updateSettings({ retrieval: { ...ks.retrieval } });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
        });
      });

    new Setting(advBody)
      .setName(L.advConcurrencyName)
      .setDesc(L.advConcurrencyDesc)
      .addText((text) => {
        text.inputEl.type = 'number';
        text.inputEl.min = '1';
        text.inputEl.max = '24';
        text.setValue(String(ks.retrieval.embeddingConcurrency)).onChange(async (val) => {
          const parsed = Number(val);
          if (!Number.isFinite(parsed) || parsed < 1 || parsed > 24) return;
          ks.retrieval.embeddingConcurrency = Math.round(parsed);
          this.plugin.getKnowledge()?.updateSettings({ retrieval: { ...ks.retrieval } });
          await this.plugin.saveSettings();
        });
      });

    new Setting(advBody)
      .setName(L.advYoloTimeoutName)
      .setDesc(L.advYoloTimeoutDesc)
      .addText((text) => {
        text.inputEl.type = 'number';
        text.inputEl.min = '5';
        text.inputEl.max = '120';
        text.setValue(String(Math.round(ks.retrieval.yoloQueryTimeoutMs / 1000))).onChange(async (val) => {
          const parsed = Number(val);
          if (!Number.isFinite(parsed) || parsed < 5 || parsed > 120) return;
          ks.retrieval.yoloQueryTimeoutMs = Math.round(parsed * 1000);
          this.plugin.getKnowledge()?.updateSettings({ retrieval: { ...ks.retrieval } });
          await this.plugin.saveSettings();
        });
      });

    new Setting(advBody)
      .setName(L.advIndexPdfName)
      .setDesc(L.advIndexPdfDesc)
      .addToggle((toggle) => {
        toggle.setValue(ks.retrieval.indexPdf).onChange(async (val) => {
          ks.retrieval.indexPdf = val;
          const km = this.plugin.getKnowledge();
          km?.updateSettings({ retrieval: { ...ks.retrieval, indexPdf: val } });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
          if (km) {
            void km.reindex({ action: 'sync' }).then(() => {
              this.plugin.notifyViewsVaultChanged();
            });
          }
        });
      });

    return {
      warningBannerEl,
      overviewEl,
      kbGridEl,
      kbFormHostEl,
      yoloContainerEl,
      yoloStatusSetting,
      localModelsEl,
    };
  }

  private renderLocalModelsPanel(
    hostEl: HTMLElement,
    snap: LocalModelsSnapshot,
    lang: Lang,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    const km = this.plugin.getKnowledge();
    const finishLocalScroll = this.beginLocalScrollPreservation();
    hostEl.empty();

    const headRow = hostEl.createDiv({ cls: 'thoughtdag-kb-header-row' });
    const headText = headRow.createDiv();
    headText.createEl('h4', { cls: 'thoughtdag-kb-subtitle', text: L.lmSectionTitle });
    headText.createEl('p', { cls: 'thoughtdag-kb-muted', text: L.lmSectionDesc });

    const rescanBtn = headRow.createEl('button', {
      cls: 'thoughtdag-btn-sm',
      text: L.lmRescanBtn,
      attr: { type: 'button', 'data-tdag-setting': 'rescan-local-models' },
    });
    rescanBtn.addEventListener('click', async () => {
      if (!km) return;
      rescanBtn.disabled = true;
      rescanBtn.setText(L.lmScanning);
      const [refreshed, rtStatus] = await Promise.all([
        km.scanLocalModels(),
        km.getOnnxRuntimeStatus().catch(() => null),
      ]);
      if (rtStatus) this.runtimeStatus = rtStatus;
      this.renderLocalModelsPanel(hostEl, refreshed, lang, L);
    });

    // Local ONNX Web Worker Runtime Status Bar
    const rt = this.runtimeStatus;
    const rtBar = hostEl.createDiv({ cls: 'thoughtdag-runtime-bar' });
    rtBar.dataset.tdagSetting = 'onnx-runtime-bar';
    const rtLeft = rtBar.createDiv({ cls: 'thoughtdag-runtime-meta' });
    const rtHead = rtLeft.createDiv({ cls: 'thoughtdag-kb-badges' });
    rtHead.createSpan({ cls: 'thoughtdag-kb-title', text: L.lmRuntimeTitle });
    if (rt?.ready) {
      rtHead.createSpan({
        cls: 'thoughtdag-badge thoughtdag-badge-ready',
        text: rt.source === 'yolo-reused' ? L.lmRuntimeYoloReused : L.lmRuntimeManagedReady,
      });
    } else if (rt?.installing || this.runtimeBusy) {
      rtHead.createSpan({ cls: 'thoughtdag-badge thoughtdag-badge-indexing', text: L.lmRuntimeInstalling });
    } else {
      rtHead.createSpan({ cls: 'thoughtdag-badge thoughtdag-badge-stale', text: L.lmRuntimeNotInstalled });
    }
    rtHead.createSpan({
      cls: `thoughtdag-badge ${rt?.webgpuSupported && rt?.shaderF16 ? 'thoughtdag-badge-ready' : ''}`,
      text: rt?.webgpuSupported && rt?.shaderF16 ? L.lmRuntimeWebGpuYes : L.lmRuntimeWebGpuNo,
    });
    if (rt?.runtimeDir) {
      rtLeft.createDiv({ cls: 'thoughtdag-kb-scope', text: rt.runtimeDir });
    }

    const rtActions = rtBar.createDiv({ cls: 'thoughtdag-kb-actions' });
    if (rt?.installing || this.runtimeBusy) {
      const cancelRtBtn = rtActions.createEl('button', {
        cls: 'thoughtdag-btn-sm',
        text: L.lmRuntimeCancelBtn,
        attr: { type: 'button', 'data-tdag-runtime-action': 'cancel' },
      });
      cancelRtBtn.addEventListener('click', () => {
        km?.cancelOnnxRuntimeInstall();
      });
    } else if (!rt?.ready) {
      const installRtBtn = rtActions.createEl('button', {
        cls: 'mod-cta thoughtdag-btn-sm',
        text: L.lmRuntimeInstallBtn,
        attr: { type: 'button', 'data-tdag-runtime-action': 'install' },
      });
      installRtBtn.addEventListener('click', async () => {
        if (!km) return;
        this.runtimeBusy = true;
        this.renderLocalModelsPanel(hostEl, snap, lang, L);
        try {
          this.runtimeStatus = await km.installOnnxRuntime();
          new Notice(L.lmRuntimeInstallOk);
        } catch (err) {
          new Notice(`${L.lmRuntimeErrNotice} ${err instanceof Error ? err.message : String(err)}`, 6000);
          this.runtimeStatus = await km.getOnnxRuntimeStatus().catch(() => null);
        } finally {
          this.runtimeBusy = false;
          const refreshed = await km.getLocalModels({ rescan: false });
          this.renderLocalModelsPanel(hostEl, refreshed, lang, L);
        }
      });
    } else if (rt.canUninstall) {
      const uninstallRtBtn = rtActions.createEl('button', {
        cls: 'thoughtdag-btn-sm thoughtdag-btn-danger',
        text: L.lmRuntimeUninstallBtn,
        attr: { type: 'button', 'data-tdag-runtime-action': 'uninstall' },
      });
      uninstallRtBtn.addEventListener('click', async () => {
        if (!km) return;
        try {
          const res = await km.uninstallOnnxRuntime();
          this.runtimeStatus = res.status;
          new Notice(L.lmRuntimeUninstallOk);
        } catch (err) {
          new Notice(`${L.lmRuntimeErrNotice} ${err instanceof Error ? err.message : String(err)}`, 6000);
        }
        const refreshed = await km.getLocalModels({ rescan: false });
        this.renderLocalModelsPanel(hostEl, refreshed, lang, L);
      });
    }

    const selectAndRefresh = async (modelId: string) => {
      if (!km) return;
      const result = await km.selectLocalModel(modelId);
      this.plugin.settings.knowledge = km.getSettings();
      await this.plugin.saveSettings();
      this.plugin.notifyViewsVaultChanged();
      new Notice(`${L.lmSelectedNotice} ${result.model.name} — ${result.guidance}`, 6000);
      this.rerenderPreservingScroll();
    };

    const deleteManagedAndRefresh = async (target: { modelId?: string; localDir?: string; name?: string }) => {
      if (!km) return;
      try {
        const res = await km.deleteDownloadedModel({ modelId: target.modelId, localDir: target.localDir });
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.plugin.notifyViewsVaultChanged();
        new Notice(`${L.lmDeleteDoneNotice} ${target.name || res.catalogId}`, 5000);
        this.renderLocalModelsPanel(hostEl, res.snapshot, lang, L);
      } catch (err) {
        new Notice(`${L.lmDownloadErrNotice} ${err instanceof Error ? err.message : String(err)}`, 6000);
      }
    };

    // Partition A: Discovered locally (direct reuse, 0 download)
    hostEl.createEl('h5', { cls: 'thoughtdag-model-part-title', text: L.lmPartATitle });
    if (snap.reusable.length === 0) {
      hostEl.createDiv({ cls: 'thoughtdag-kb-muted', text: L.lmPartAEmpty });
    } else {
      const gridA = hostEl.createDiv({ cls: 'thoughtdag-model-grid' });
      for (const m of snap.reusable) {
        this.renderDiscoveredReusableCard(
          gridA,
          m,
          snap.selectedModelId === m.id,
          selectAndRefresh,
          deleteManagedAndRefresh,
          L,
        );
      }
    }

    // Partition B: Curated model library & download settings
    hostEl.createEl('h5', { cls: 'thoughtdag-model-part-title', text: L.lmPartBTitle });

    const prefsBar = hostEl.createDiv({ cls: 'thoughtdag-model-prefs' });
    const deviceGroup = prefsBar.createDiv({ cls: 'thoughtdag-device-tabs' });
    deviceGroup.createSpan({ cls: 'thoughtdag-kb-muted', text: `${L.lmDeviceLabel}:` });
    (['cpu', 'gpu'] as const).forEach((dev: LocalModelDevice) => {
      const btn = deviceGroup.createEl('button', {
        cls: `thoughtdag-btn-sm ${snap.device === dev ? 'mod-cta' : ''}`,
        text: dev === 'cpu' ? L.lmDeviceCpu : L.lmDeviceGpu,
        attr: { type: 'button', 'data-tdag-device': dev },
      });
      btn.addEventListener('click', async () => {
        if (!km || snap.device === dev) return;
        const nextSnap = await km.updateLocalModelPreferences({ device: dev });
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.renderLocalModelsPanel(hostEl, nextSnap, lang, L);
      });
    });

    new Setting(prefsBar)
      .setName(L.lmMirrorLabel)
      .addDropdown((dd) => {
        dd.selectEl.setAttr('data-tdag-mirror-select', '1');
        dd.addOption('huggingface', L.lmMirrorHf);
        dd.addOption('hf-mirror', L.lmMirrorCn);
        dd.addOption('custom', L.lmMirrorCustom);
        dd.setValue(snap.downloadSource);
        dd.onChange(async (val) => {
          if (!km) return;
          const ds = (val === 'hf-mirror' || val === 'custom' ? val : 'huggingface') as LocalModelDownloadSource;
          const nextSnap = await km.updateLocalModelPreferences({ downloadSource: ds });
          this.plugin.settings.knowledge = km.getSettings();
          await this.plugin.saveSettings();
          this.renderLocalModelsPanel(hostEl, nextSnap, lang, L);
        });
      });

    if (snap.downloadSource === 'custom') {
      new Setting(prefsBar).setName(L.lmMirrorCustom).addText((t) => {
        t.inputEl.setAttr('data-tdag-custom-mirror-input', '1');
        t.setPlaceholder(L.lmMirrorCustomPlaceholder)
          .setValue(snap.customDownloadUrl)
          .onChange(async (val) => {
            if (!km) return;
            const trimmed = val.trim();
            snap.customDownloadUrl = trimmed;
            await km.updateLocalModelPreferences({ customDownloadUrl: trimmed });
            this.plugin.settings.knowledge = km.getSettings();
            await this.plugin.saveSettings();
          });
      });
    }

    new Setting(prefsBar)
      .setName(L.lmDownloadTargetLabel)
      .addDropdown((dd) => {
        dd.addOption('managed', L.lmDownloadTargetManaged);
        dd.addOption('shared-root', L.lmDownloadTargetShared);
        dd.setValue(snap.downloadTarget);
        dd.onChange(async (val) => {
          if (!km) return;
          const nextTarget: LocalModelDownloadTarget = val === 'shared-root' ? 'shared-root' : 'managed';
          const preferred =
            nextTarget === 'shared-root' && !snap.preferredSharedDownloadDir && snap.sharedModelDirs.length > 0
              ? snap.sharedModelDirs[0]
              : snap.preferredSharedDownloadDir;
          const nextSnap = await km.updateLocalModelPreferences({
            downloadTarget: nextTarget,
            preferredSharedDownloadDir: preferred,
          });
          this.plugin.settings.knowledge = km.getSettings();
          await this.plugin.saveSettings();
          this.renderLocalModelsPanel(hostEl, nextSnap, lang, L);
        });
      });

    if (snap.downloadTarget === 'shared-root') {
      if (snap.sharedModelDirs.length === 0) {
        prefsBar.createDiv({ cls: 'thoughtdag-inline-warn', text: L.lmDownloadSharedNone });
      } else {
        new Setting(prefsBar)
          .setName(L.lmDownloadSharedDirLabel)
          .addDropdown((dd) => {
            for (const dir of snap.sharedModelDirs) {
              dd.addOption(dir, dir);
            }
            const activeDir = snap.sharedModelDirs.includes(snap.preferredSharedDownloadDir)
              ? snap.preferredSharedDownloadDir
              : snap.sharedModelDirs[0];
            dd.setValue(activeDir);
            dd.onChange(async (val) => {
              if (!km) return;
              const nextSnap = await km.updateLocalModelPreferences({ preferredSharedDownloadDir: val });
              this.plugin.settings.knowledge = km.getSettings();
              await this.plugin.saveSettings();
              this.renderLocalModelsPanel(hostEl, nextSnap, lang, L);
            });
          });
      }
    }

    // Shared model root directories
    const sharedBox = hostEl.createDiv({ cls: 'thoughtdag-shared-dirs-box' });
    sharedBox.createDiv({ cls: 'thoughtdag-ar-subhead', text: L.lmSharedDirsTitle });
    sharedBox.createDiv({ cls: 'thoughtdag-kb-muted', text: L.lmSharedDirsDesc });
    const addRow = sharedBox.createDiv({ cls: 'thoughtdag-shared-dir-row' });
    const dirInput = addRow.createEl('input', {
      cls: 'thoughtdag-search-key-input',
      attr: { type: 'text', placeholder: L.lmSharedDirPlaceholder, 'data-tdag-shared-dir-input': '1' },
    });
    const addDirBtn = addRow.createEl('button', {
      cls: 'thoughtdag-btn-sm',
      text: L.lmSharedDirAdd,
      attr: { type: 'button' },
    });
    addDirBtn.addEventListener('click', async () => {
      const nextDir = dirInput.value.trim();
      if (!km || !nextDir) return;
      const merged = [...new Set([...snap.sharedModelDirs, nextDir])];
      const refreshed = await km.scanLocalModels({ sharedModelDirs: merged });
      this.plugin.settings.knowledge = km.getSettings();
      await this.plugin.saveSettings();
      this.renderLocalModelsPanel(hostEl, refreshed, lang, L);
    });

    if (snap.sharedModelDirs.length > 0) {
      const chips = sharedBox.createDiv({ cls: 'thoughtdag-channel-grid' });
      for (const dirPath of snap.sharedModelDirs) {
        const chip = chips.createSpan({ cls: 'thoughtdag-channel-pill' });
        chip.createSpan({ text: dirPath });
        const rmBtn = chip.createEl('button', {
          cls: 'thoughtdag-btn-inline-x',
          text: `× ${L.lmSharedDirRemove}`,
          attr: { type: 'button' },
        });
        rmBtn.addEventListener('click', async () => {
          if (!km) return;
          const remaining = snap.sharedModelDirs.filter((d) => d !== dirPath);
          const refreshed = await km.scanLocalModels({ sharedModelDirs: remaining });
          this.plugin.settings.knowledge = km.getSettings();
          await this.plugin.saveSettings();
          this.renderLocalModelsPanel(hostEl, refreshed, lang, L);
        });
      }
    }

    const startCuratedDownload = async (catalogId: string) => {
      if (!km || this.activeDownloadCatalogId) return;
      this.activeDownloadCatalogId = catalogId;
      this.activeDownloadProgress = null;
      this.renderLocalModelsPanel(hostEl, snap, lang, L);
      try {
        const latestLm = km.getSettings().localModels;
        const res = await km.downloadCuratedModel({
          catalogId,
          device: latestLm.device,
          downloadSource: latestLm.downloadSource,
          customDownloadUrl: latestLm.customDownloadUrl,
          targetMode: latestLm.downloadTarget,
          sharedRootDir: latestLm.preferredSharedDownloadDir,
          onProgress: (p) => {
            this.activeDownloadProgress = p;
            const progEl = hostEl.querySelector(`[data-tdag-dl-progress="${catalogId}"]`);
            if (progEl) {
              const labelEl = progEl.querySelector('.thoughtdag-progress-label');
              const fillEl = progEl.querySelector('.thoughtdag-progress-fill') as HTMLElement | null;
              if (labelEl) {
                labelEl.textContent = `${L.lmBtnDownloading} ${p.percent}% · ${p.currentFile || ''}`;
              }
              if (fillEl) {
                fillEl.style.width = `${Math.max(4, Math.min(100, p.percent))}%`;
              }
            }
          },
        });
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.plugin.notifyViewsVaultChanged();
        new Notice(`${L.lmDownloadDoneNotice} ${res.downloaded.name}`, 5000);
        this.activeDownloadCatalogId = null;
        this.activeDownloadProgress = null;
        this.renderLocalModelsPanel(hostEl, res.snapshot, lang, L);
      } catch (err) {
        const wasCancelled =
          err instanceof Error && (err.message.toLowerCase().includes('abort') || err.message.toLowerCase().includes('cancel'));
        new Notice(
          wasCancelled
            ? L.lmDownloadCancelledNotice
            : `${L.lmDownloadErrNotice} ${err instanceof Error ? err.message : String(err)}`,
          6000,
        );
        this.activeDownloadCatalogId = null;
        this.activeDownloadProgress = null;
        const refreshed = await km.scanLocalModels({ probeServices: false });
        this.renderLocalModelsPanel(hostEl, refreshed, lang, L);
      }
    };

    const gridB = hostEl.createDiv({ cls: 'thoughtdag-model-grid' });
    for (const item of snap.catalog) {
      this.renderCuratedModelCard(
        gridB,
        item,
        snap,
        selectAndRefresh,
        startCuratedDownload,
        () => {
          km?.cancelModelDownload(item.id);
        },
        deleteManagedAndRefresh,
        lang,
        L,
      );
    }

    // Partition C (Collapsible): Other format caches
    const details = hostEl.createEl('details', { cls: 'thoughtdag-incompatible-details' });
    details.createEl('summary', {
      cls: 'thoughtdag-advanced-summary',
      text: `${L.lmPartCTitle} (${snap.incompatible.length})`,
    });
    const bodyC = details.createDiv({ cls: 'thoughtdag-advanced-body' });
    if (snap.incompatible.length === 0) {
      bodyC.createDiv({ cls: 'thoughtdag-kb-muted', text: L.lmPartCEmpty });
    } else {
      for (const inc of snap.incompatible) {
        const row = bodyC.createDiv({ cls: 'thoughtdag-incompatible-row' });
        const head = row.createDiv({ cls: 'thoughtdag-kb-card-top' });
        head.createSpan({ cls: 'thoughtdag-kb-title', text: inc.name });
        const badges = head.createDiv({ cls: 'thoughtdag-kb-badges' });
        badges.createSpan({ cls: 'thoughtdag-badge', text: inc.formatLabel });
        badges.createSpan({ cls: 'thoughtdag-badge thoughtdag-source-badge', text: sourceBadgeLabel(inc.source, L) });
        badges.createSpan({ cls: 'thoughtdag-badge', text: formatBytesHuman(inc.sizeBytes, L.lmSizeUnknown) });
        if (inc.reason) {
          row.createDiv({ cls: 'thoughtdag-kb-muted', text: inc.reason });
        }
        row.createDiv({ cls: 'thoughtdag-kb-scope', text: inc.localDir });
      }
    }
    finishLocalScroll();
  }

  private renderDiscoveredReusableCard(
    gridEl: HTMLElement,
    model: DiscoveredLocalModel,
    isSelected: boolean,
    onSelect: (modelId: string) => Promise<void>,
    onDeleteManaged: (target: { modelId?: string; localDir?: string; name?: string }) => Promise<void>,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    const card = gridEl.createDiv({ cls: `thoughtdag-model-card ${isSelected ? 'is-active' : ''}` });
    card.dataset.tdagLocalModel = model.id;

    const top = card.createDiv({ cls: 'thoughtdag-kb-card-top' });
    top.createSpan({ cls: 'thoughtdag-kb-title', text: model.name });
    const badges = top.createDiv({ cls: 'thoughtdag-kb-badges' });
    badges.createSpan({ cls: 'thoughtdag-badge thoughtdag-source-badge', text: sourceBadgeLabel(model.source, L) });
    badges.createSpan({ cls: 'thoughtdag-badge', text: model.formatLabel });
    if (model.managedByThoughtdag) {
      badges.createSpan({ cls: 'thoughtdag-badge thoughtdag-badge-ready', text: L.lmBadgeManaged });
    }

    const dimText = model.dimension ? `${model.dimension}d` : L.lmDimUnknown;
    const sizeText = formatBytesHuman(model.sizeBytes, L.lmSizeUnknown);
    const statusText =
      model.category === 'onnx-reusable'
        ? L.lmStatusOnnxReady
        : model.serviceOnline
          ? L.lmStatusOnline
          : L.lmStatusOffline;

    card.createDiv({
      cls: 'thoughtdag-kb-muted',
      text: `${dimText} · ${sizeText} · ${statusText}`,
    });
    card.createDiv({ cls: 'thoughtdag-kb-scope', text: model.localDir });

    const actions = card.createDiv({ cls: 'thoughtdag-kb-actions' });
    const btn = actions.createEl('button', {
      cls: `thoughtdag-btn-sm ${isSelected ? '' : 'mod-cta'}`,
      text: isSelected ? L.lmBtnCurrent : L.lmBtnUseModel,
      attr: { type: 'button', 'data-tdag-select-model': model.id },
    });
    btn.disabled = isSelected;
    btn.addEventListener('click', () => {
      void onSelect(model.id);
    });

    if (model.managedByThoughtdag) {
      const delBtn = actions.createEl('button', {
        cls: 'thoughtdag-btn-sm thoughtdag-btn-danger',
        text: L.lmBtnDeleteModel,
        attr: { type: 'button', 'data-tdag-delete-model': model.id },
      });
      delBtn.addEventListener('click', () => {
        void onDeleteManaged({ modelId: model.id, localDir: model.localDir, name: model.name });
      });
    }
  }

  private renderCuratedModelCard(
    gridEl: HTMLElement,
    item: CuratedEmbeddingModel,
    snap: LocalModelsSnapshot,
    onSelectLocal: (modelId: string) => Promise<void>,
    onDownload: (catalogId: string) => Promise<void>,
    onCancelDownload: () => void,
    onDeleteManaged: (target: { modelId?: string; localDir?: string; name?: string }) => Promise<void>,
    lang: Lang,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    const device = snap.device;
    const card = gridEl.createDiv({ cls: 'thoughtdag-model-card' });
    card.dataset.tdagCuratedModel = item.id;

    const top = card.createDiv({ cls: 'thoughtdag-kb-card-top' });
    top.createSpan({ cls: 'thoughtdag-kb-title', text: item.name });
    const badges = top.createDiv({ cls: 'thoughtdag-kb-badges' });
    badges.createSpan({ cls: 'thoughtdag-badge', text: `${item.dimension}d` });
    const quant = device === 'gpu' ? item.gpuQuantization : item.cpuQuantization;
    const size = device === 'gpu' ? item.gpuSizeBytes : item.cpuSizeBytes;
    badges.createSpan({ cls: 'thoughtdag-badge', text: `${quant.toUpperCase()} · ${formatBytesHuman(size, L.lmSizeUnknown)}` });

    if (item.discoveredLocally) {
      badges.createSpan({ cls: 'thoughtdag-badge thoughtdag-badge-ready', text: L.lmBadgeLocalExists });
    }

    card.createDiv({
      cls: 'thoughtdag-kb-muted',
      text: `${item.id} · ${lang === 'zh' ? item.languagesZh : item.languages}`,
    });

    const isDownloadingThis = this.activeDownloadCatalogId === item.id;
    if (isDownloadingThis) {
      const progWrap = card.createDiv({ cls: 'thoughtdag-progress-wrap' });
      progWrap.dataset.tdagDlProgress = item.id;
      const pct = this.activeDownloadProgress?.percent ?? 5;
      progWrap.createDiv({
        cls: 'thoughtdag-progress-label thoughtdag-kb-muted',
        text: `${L.lmBtnDownloading} ${pct}% · ${this.activeDownloadProgress?.currentFile ?? ''}`,
      });
      const bar = progWrap.createDiv({ cls: 'thoughtdag-progress-bar' });
      const fill = bar.createDiv({ cls: 'thoughtdag-progress-fill' });
      fill.style.width = `${Math.max(4, Math.min(100, pct))}%`;
    }

    const actions = card.createDiv({ cls: 'thoughtdag-kb-actions' });
    if (isDownloadingThis) {
      const cancelBtn = actions.createEl('button', {
        cls: 'thoughtdag-btn-sm',
        text: L.lmBtnCancelDownload,
        attr: { type: 'button', 'data-tdag-cancel-download': item.id },
      });
      cancelBtn.addEventListener('click', () => {
        onCancelDownload();
      });
      return;
    }

    if (item.discoveredLocally && item.matchedLocalModelIds.length > 0) {
      const matchedId = item.matchedLocalModelIds[0];
      const matchedModel = snap.reusable.find((r) => r.id === matchedId);
      const isSelected = item.matchedLocalModelIds.includes(snap.selectedModelId);
      const reuseBtn = actions.createEl('button', {
        cls: `${isSelected ? '' : 'mod-cta'} thoughtdag-btn-sm`,
        text: isSelected ? L.lmBtnCurrent : L.lmBtnReuseLocal,
        attr: { type: 'button', 'data-tdag-curated-use': item.id },
      });
      reuseBtn.disabled = isSelected;
      reuseBtn.addEventListener('click', () => {
        void onSelectLocal(matchedId);
      });
      if (matchedModel?.managedByThoughtdag) {
        const delBtn = actions.createEl('button', {
          cls: 'thoughtdag-btn-sm thoughtdag-btn-danger',
          text: L.lmBtnDeleteModel,
          attr: { type: 'button', 'data-tdag-delete-model': matchedModel.id },
        });
        delBtn.addEventListener('click', () => {
          void onDeleteManaged({ modelId: matchedModel.id, localDir: matchedModel.localDir, name: item.name });
        });
      }
    } else {
      const dlBtn = actions.createEl('button', {
        cls: 'mod-cta thoughtdag-btn-sm',
        text: L.lmBtnDownload,
        attr: { type: 'button', 'data-tdag-download-model': item.id },
      });
      dlBtn.disabled = Boolean(this.activeDownloadCatalogId);
      dlBtn.addEventListener('click', () => {
        void onDownload(item.id);
      });
    }
  }

  private hydrateKnowledgeWorkbench(
    status: VaultStatusPayload,
    refs: {
      warningBannerEl: HTMLElement;
      overviewEl: HTMLElement;
      kbGridEl: HTMLElement;
      kbFormHostEl: HTMLElement;
      yoloContainerEl: HTMLElement;
      yoloStatusSetting: Setting;
    },
    lang: Lang,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    const km = this.plugin.getKnowledge();
    const ks = this.plugin.settings.knowledge;

    // 1. Policy unimported warning banner
    refs.warningBannerEl.empty();
    if (status.policyFileDetected && !status.policyLoaded) {
      const banner = refs.warningBannerEl.createDiv({ cls: 'thoughtdag-warning-banner' });
      const textCol = banner.createDiv();
      textCol.createEl('strong', { text: L.policyWarnTitle });
      textCol.createEl('p', { text: L.policyWarnDesc });
      const importBtn = banner.createEl('button', {
        cls: 'mod-cta thoughtdag-btn-sm',
        text: L.importPolicyBtn,
        attr: { type: 'button', 'data-tdag-setting': 'banner-import-policy' },
      });
      importBtn.addEventListener('click', async () => {
        if (!km) return;
        const res = await km.importVaultPolicy();
        if (!res.loaded) {
          new Notice(L.importPolicyMissing);
          return;
        }
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.plugin.notifyViewsVaultChanged();
        new Notice(`${L.importPolicyOk} (${res.ruleCount})`);
        this.rerenderPreservingScroll();
      });
    }

    // 2. Top Overview Bar
    refs.overviewEl.empty();
    const metricsWrap = refs.overviewEl.createDiv({ cls: 'thoughtdag-overview-metrics' });
    const addMetric = (label: string, val: string) => {
      const m = metricsWrap.createDiv({ cls: 'thoughtdag-overview-metric' });
      m.createSpan({ cls: 'thoughtdag-overview-label', text: label });
      m.createSpan({ cls: 'thoughtdag-overview-val', text: val });
    };
    addMetric(L.overviewDocs, String(status.indexedCount));
    addMetric(L.overviewModel, status.activeModelLabel);
    addMetric(L.overviewPending, String(status.pendingChanges));
    addMetric(L.overviewLastSync, formatLastUpdated(status.lastUpdatedAt, L.overviewNever));

    if (status.indexing && km) {
      const cancelBtn = refs.overviewEl.createEl('button', {
        cls: 'thoughtdag-btn-sm',
        text: L.cancelIndexBtn,
        attr: { type: 'button', 'data-tdag-setting': 'cancel-index' },
      });
      cancelBtn.addEventListener('click', () => {
        km.cancelIndex();
        new Notice(L.cancelDoneNotice);
        this.rerenderPreservingScroll();
      });
    }

    // 3. Multi-KB Card Grid
    refs.kbGridEl.empty();
    for (const kbInfo of status.knowledgeBases) {
      this.renderKbCard(refs.kbGridEl, kbInfo, status.knowledgeBases.length, L);
    }

    // 4. Inline Create/Edit KB Form
    refs.kbFormHostEl.empty();
    if (this.editingKbId && this.kbDraft) {
      this.renderKbForm(refs.kbFormHostEl, status, L);
    }

    // 5. YOLO card details & KB stats
    if (status.yoloDetected.present) {
      const kbList = status.yoloDetected.kbList ?? [];
      const ver = status.yoloDetected.version ? ` v${status.yoloDetected.version}` : '';
      const dimSuffix = status.yoloDetected.embeddingDimension ? ` (${status.yoloDetected.embeddingDimension}d)` : '';
      const modelNote = status.yoloDetected.embeddingModelId
        ? ` · ${status.yoloDetected.embeddingModelName || status.yoloDetected.embeddingModelId}${dimSuffix}`
        : '';
      refs.yoloStatusSetting.setDesc(`${L.yoloDetected}${ver} (${kbList.length} KB)${modelNote}`);

      if (kbList.some((k) => k.stats)) {
        const statsStrip = refs.yoloContainerEl.createDiv({ cls: 'thoughtdag-stats-summary' });
        statsStrip.setText(
          kbList
            .map((k) =>
              k.stats
                ? `${k.name}: ${k.stats.indexedDocs} ${L.kbDocsLabel} / ${k.stats.vectorChunks} ${L.kbChunksLabel} / ${k.stats.estimatedMb.toFixed(2)} MB`
                : k.name,
            )
            .join(' | '),
        );
      }

      if (km) {
        new Setting(refs.yoloContainerEl)
          .setName(L.yoloEnableName)
          .setDesc(L.yoloEnableDesc)
          .addToggle((toggle) => {
            toggle.setValue(ks.yoloEnabled).onChange(async (val) => {
              ks.yoloEnabled = val;
              km.updateSettings({ yoloEnabled: val });
              await this.plugin.saveSettings();
              this.plugin.notifyViewsVaultChanged();
              this.rerenderPreservingScroll();
            });
          });

        if (kbList.length > 0) {
          new Setting(refs.yoloContainerEl)
            .setName(L.yoloKbName)
            .setDesc(L.yoloKbDesc)
            .addDropdown((dd) => {
              dd.addOption('', L.yoloKbAuto);
              for (const ykb of kbList) {
                dd.addOption(ykb.id, ykb.model ? `${ykb.name} (${ykb.model})` : ykb.name);
              }
              dd.setValue(ks.yoloKbId);
              dd.onChange(async (val) => {
                ks.yoloKbId = val;
                km.updateSettings({ yoloKbId: val });
                await this.plugin.saveSettings();
                this.plugin.notifyViewsVaultChanged();
              });
            });
        }
      }
    } else {
      refs.yoloStatusSetting.setDesc(L.yoloNotDetected);
    }
    void lang;
  }

  private renderKbCard(
    gridEl: HTMLElement,
    kbInfo: KnowledgeBaseRuntimeInfo,
    totalCount: number,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    const cfg = kbInfo.config;
    const card = gridEl.createDiv({
      cls: `thoughtdag-kb-card ${kbInfo.active ? 'is-active' : ''}`,
    });
    card.dataset.tdagKbCard = cfg.id;

    const top = card.createDiv({ cls: 'thoughtdag-kb-card-top' });
    top.createSpan({ cls: 'thoughtdag-kb-title', text: cfg.name });

    const badges = top.createDiv({ cls: 'thoughtdag-kb-badges' });
    if (kbInfo.active) {
      badges.createSpan({ cls: 'thoughtdag-badge thoughtdag-badge-active', text: L.kbBadgeActive });
    }
    const statusLabelMap = {
      ready: L.kbStatusReady,
      indexing: L.kbStatusIndexing,
      stale: L.kbStatusStale,
      degraded: L.kbStatusDegraded,
    } as const;
    badges.createSpan({
      cls: `thoughtdag-badge thoughtdag-badge-${kbInfo.status}`,
      text: statusLabelMap[kbInfo.status],
    });

    const scopeParts: string[] = [
      cfg.sourceMode === 'yolo-mirror' ? L.kbModeYoloMirror : L.kbModeBuiltin,
      cfg.tierPreset,
    ];
    if (cfg.includeFolders.length > 0) {
      scopeParts.push(`+${cfg.includeFolders.join(', ')}`);
    } else {
      scopeParts.push(L.kbScopeAll);
    }
    if (cfg.excludeFolders.length > 0) {
      scopeParts.push(`-${cfg.excludeFolders.join(', ')}`);
    }
    card.createDiv({ cls: 'thoughtdag-kb-scope', text: scopeParts.join(' · ') });

    const metrics = card.createDiv({ cls: 'thoughtdag-kb-metrics' });
    const addCell = (label: string, value: string) => {
      const cell = metrics.createDiv();
      cell.createDiv({ cls: 'thoughtdag-kb-metric-val', text: value });
      cell.createDiv({ cls: 'thoughtdag-kb-metric-lbl', text: label });
    };
    addCell(L.kbDocsLabel, String(kbInfo.indexedDocs));
    addCell(L.kbChunksLabel, String(kbInfo.vectorChunks));
    addCell(L.kbMbLabel, `${kbInfo.estimatedMb.toFixed(2)} MB`);

    const metaLine = `${L.kbPendingLabel}: ${kbInfo.pendingChanges} · ${formatLastUpdated(kbInfo.lastUpdatedAt, L.overviewNever)}`;
    card.createDiv({ cls: 'thoughtdag-kb-muted', text: metaLine });

    const actions = card.createDiv({ cls: 'thoughtdag-kb-actions' });
    if (!kbInfo.active) {
      const actBtn = actions.createEl('button', {
        cls: 'mod-cta thoughtdag-btn-sm',
        text: L.kbSetActiveBtn,
        attr: { type: 'button' },
      });
      actBtn.addEventListener('click', async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        await km.setActiveKnowledgeBase(cfg.id);
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.plugin.notifyViewsVaultChanged();
        new Notice(L.kbActivatedNotice);
        this.rerenderPreservingScroll();
      });
    }

    const editBtn = actions.createEl('button', {
      cls: 'thoughtdag-btn-sm',
      text: L.kbEditBtn,
      attr: { type: 'button' },
    });
    editBtn.addEventListener('click', () => {
      this.editingKbId = cfg.id;
      this.kbDraft = {
        id: cfg.id,
        name: cfg.name,
        tierPreset: cfg.tierPreset,
        sourceMode: cfg.sourceMode,
        yoloKbId: cfg.yoloKbId ?? '',
        includeFolders: cfg.includeFolders.join(', '),
        excludeFolders: cfg.excludeFolders.join(', '),
        writeWhitelistFolders: (cfg.writeWhitelistFolders ?? []).join(', '),
      };
      this.rerenderPreservingScroll();
    });

    if (totalCount > 1) {
      const delBtn = actions.createEl('button', {
        cls: 'thoughtdag-btn-sm',
        text: L.kbDeleteBtn,
        attr: { type: 'button' },
      });
      delBtn.addEventListener('click', async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        await km.deleteKnowledgeBase(cfg.id);
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.plugin.notifyViewsVaultChanged();
        new Notice(L.kbDeletedNotice);
        this.rerenderPreservingScroll();
      });
    }
  }

  private renderKbForm(
    hostEl: HTMLElement,
    status: VaultStatusPayload,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    const draft = this.kbDraft;
    if (!draft) return;

    const formBox = hostEl.createDiv({ cls: 'thoughtdag-kb-form' });
    formBox.createEl('h4', {
      text: this.editingKbId === 'new' ? L.kbFormCreateTitle : L.kbFormEditTitle,
    });

    new Setting(formBox).setName(L.kbFormName).addText((t) => {
      t.setPlaceholder(L.kbFormNamePlaceholder).setValue(draft.name).onChange((v) => {
        draft.name = v;
      });
    });

    new Setting(formBox).setName(L.kbFormTier).addDropdown((dd) => {
      dd.addOption('l1-only', L.tierL1);
      dd.addOption('l1-l2', L.tierL1L2);
      dd.addOption('all', L.tierAll);
      dd.addOption('custom', L.tierCustom);
      dd.setValue(draft.tierPreset);
      dd.onChange((v) => {
        draft.tierPreset = (v === 'l1-l2' || v === 'all' || v === 'custom' ? v : 'l1-only') as TierPreset;
      });
    });

    new Setting(formBox).setName(L.kbFormMode).addDropdown((dd) => {
      dd.addOption('builtin', L.kbModeBuiltin);
      dd.addOption('yolo-mirror', L.kbModeYoloMirror);
      dd.setValue(draft.sourceMode);
      dd.onChange((v) => {
        draft.sourceMode = v === 'yolo-mirror' ? 'yolo-mirror' : 'builtin';
        this.rerenderPreservingScroll();
      });
    });

    if (draft.sourceMode === 'yolo-mirror') {
      new Setting(formBox).setName(L.kbFormYoloKb).addDropdown((dd) => {
        dd.addOption('', L.kbFormYoloAuto);
        for (const ykb of status.yoloDetected.kbList ?? []) {
          dd.addOption(ykb.id, ykb.model ? `${ykb.name} (${ykb.model})` : ykb.name);
        }
        dd.setValue(draft.yoloKbId);
        dd.onChange((v) => {
          draft.yoloKbId = v;
        });
      });
    }

    new Setting(formBox).setName(L.kbFormInclude).addText((t) => {
      t.setValue(draft.includeFolders).onChange((v) => {
        draft.includeFolders = v;
      });
    });

    new Setting(formBox).setName(L.kbFormExclude).addText((t) => {
      t.setValue(draft.excludeFolders).onChange((v) => {
        draft.excludeFolders = v;
      });
    });

    new Setting(formBox).setName(L.kbFormWriteWhitelist).addText((t) => {
      t.setValue(draft.writeWhitelistFolders).onChange((v) => {
        draft.writeWhitelistFolders = v;
      });
    });

    const footer = formBox.createDiv({ cls: 'thoughtdag-kb-actions' });
    const saveBtn = footer.createEl('button', {
      cls: 'mod-cta thoughtdag-btn-sm',
      text: L.kbFormSave,
      attr: { type: 'button' },
    });
    saveBtn.addEventListener('click', async () => {
      const km = this.plugin.getKnowledge();
      if (!km) return;
      if (!draft.name.trim()) {
        new Notice(L.kbNameRequired);
        return;
      }
      const payload: Partial<Omit<KnowledgeBaseConfig, 'id'>> & { name: string } = {
        name: draft.name.trim(),
        tierPreset: draft.tierPreset,
        sourceMode: draft.sourceMode,
        yoloKbId: draft.sourceMode === 'yolo-mirror' ? draft.yoloKbId.trim() : '',
        includeFolders: splitCsv(draft.includeFolders),
        excludeFolders: splitCsv(draft.excludeFolders),
        writeWhitelistFolders: splitCsv(draft.writeWhitelistFolders),
      };
      if (this.editingKbId === 'new') {
        await km.createKnowledgeBase(payload);
      } else if (this.editingKbId) {
        await km.updateKnowledgeBase(this.editingKbId, payload);
      }
      this.plugin.settings.knowledge = km.getSettings();
      await this.plugin.saveSettings();
      this.plugin.notifyViewsVaultChanged();
      this.editingKbId = null;
      this.kbDraft = null;
      new Notice(L.kbSavedNotice);
      this.rerenderPreservingScroll();
    });

    const cancelBtn = footer.createEl('button', {
      cls: 'thoughtdag-btn-sm',
      text: L.kbFormCancel,
      attr: { type: 'button' },
    });
    cancelBtn.addEventListener('click', () => {
      this.editingKbId = null;
      this.kbDraft = null;
      this.rerenderPreservingScroll();
    });
  }

  private renderPolicySection(containerEl: HTMLElement, L: Record<keyof typeof EN_LABELS, string>): void {
    const ks = this.plugin.settings.knowledge;
    const s3 = containerEl.createDiv({ cls: 'thoughtdag-settings-section' });
    new Setting(s3).setName(L.s3Title).setDesc(L.s3Desc).setHeading();

    new Setting(s3)
      .setName(L.tierPresetName)
      .setDesc(L.tierPresetDesc)
      .addDropdown((dd) => {
        dd.addOption('l1-only', L.tierL1);
        dd.addOption('l1-l2', L.tierL1L2);
        dd.addOption('all', L.tierAll);
        dd.addOption('custom', L.tierCustom);
        dd.setValue(ks.tierPreset);
        dd.onChange(async (val) => {
          const preset = (
            val === 'l1-l2' || val === 'all' || val === 'custom' ? val : 'l1-only'
          ) as TierPreset;
          ks.tierPreset = preset;
          this.plugin.getKnowledge()?.updateSettings({ tierPreset: preset });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
        });
      });

    const policySetting = new Setting(s3)
      .setName(L.importPolicyName)
      .setDesc(
        ks.policyLoaded
          ? `${L.importPolicyLoaded}: ${ks.policySourcePath ?? 'vault-policy.json'} (${Object.keys(ks.policy.directoryDefaults).length} rules)`
          : L.importPolicyNone,
      );
    policySetting.addButton((btn) => {
      btn.setButtonText(L.importPolicyBtn);
      btn.buttonEl.dataset.tdagSetting = 'import-policy';
      btn.onClick(async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        const res = await km.importVaultPolicy();
        if (!res.loaded) {
          new Notice(L.importPolicyMissing);
          return;
        }
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.plugin.notifyViewsVaultChanged();
        new Notice(`${L.importPolicyOk} (${res.ruleCount})`);
        this.rerenderPreservingScroll();
      });
    });

    new Setting(s3)
      .setName(L.writeFolderName)
      .setDesc(L.writeFolderDesc)
      .addText((text) => {
        text
          .setPlaceholder('01_Inbox')
          .setValue(ks.defaultWriteFolder)
          .onChange(async (val) => {
            const clean = val.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || '01_Inbox';
            ks.defaultWriteFolder = clean;
            this.plugin.getKnowledge()?.updateSettings({ defaultWriteFolder: clean });
            await this.plugin.saveSettings();
            this.plugin.notifyViewsVaultChanged();
          });
      });

    new Setting(s3).setName(L.includeFoldersName).addText((text) => {
      text.setValue(ks.policy.includeFolders.join(', ')).onChange(async (val) => {
        ks.policy.includeFolders = splitCsv(val);
        this.plugin.getKnowledge()?.updateSettings({ policy: ks.policy });
        await this.plugin.saveSettings();
      });
    });

    new Setting(s3).setName(L.excludeFoldersName).addText((text) => {
      text.setValue(ks.policy.excludeFolders.join(', ')).onChange(async (val) => {
        ks.policy.excludeFolders = splitCsv(val);
        this.plugin.getKnowledge()?.updateSettings({ policy: ks.policy });
        await this.plugin.saveSettings();
      });
    });

    new Setting(s3).setName(L.includeTagsName).addText((text) => {
      text.setValue(ks.policy.includeTags.join(', ')).onChange(async (val) => {
        ks.policy.includeTags = splitCsv(val);
        this.plugin.getKnowledge()?.updateSettings({ policy: ks.policy });
        await this.plugin.saveSettings();
      });
    });

    new Setting(s3).setName(L.excludeTagsName).addText((text) => {
      text.setValue(ks.policy.excludeTags.join(', ')).onChange(async (val) => {
        ks.policy.excludeTags = splitCsv(val);
        this.plugin.getKnowledge()?.updateSettings({ policy: ks.policy });
        await this.plugin.saveSettings();
      });
    });
  }

  private renderSearchSection(
    containerEl: HTMLElement,
    lang: Lang,
    L: Record<keyof typeof EN_LABELS, string>,
  ): { agentReachStatusEl: HTMLElement } {
    const ss = this.plugin.settings.search;
    const s4 = containerEl.createDiv({ cls: 'thoughtdag-settings-section' });
    new Setting(s4).setName(L.s4Title).setDesc(L.s4Desc).setHeading();

    new Setting(s4)
      .setName(L.preferNativeName)
      .setDesc(L.preferNativeDesc)
      .addToggle((toggle) => {
        toggle.setValue(ss.preferNativeModelSearch).onChange(async (val) => {
          await this.persistSearch({ ...this.plugin.settings.search, preferNativeModelSearch: val });
        });
      });

    const sorted = [...ss.engines].sort((a, b) => a.priority - b.priority);
    const enabledEngines = sorted.filter((e) => e.enabled);
    const availableEngines = sorted.filter((e) => !e.enabled);

    s4.createEl('h4', { cls: 'thoughtdag-search-group-title', text: L.searchEnabledHeader });
    if (enabledEngines.length === 0) {
      s4.createDiv({ cls: 'thoughtdag-kb-muted', text: L.searchEnabledEmpty });
    } else {
      const enabledList = s4.createDiv({ cls: 'thoughtdag-search-list' });
      enabledEngines.forEach((cfg, idx) => {
        this.renderSearchEngineCard(enabledList, cfg, true, idx, enabledEngines, lang, L);
      });
    }

    s4.createEl('h4', { cls: 'thoughtdag-search-group-title', text: L.searchAvailHeader });
    if (availableEngines.length === 0) {
      s4.createDiv({ cls: 'thoughtdag-kb-muted', text: L.searchAvailEmpty });
    } else {
      const availList = s4.createDiv({ cls: 'thoughtdag-search-list' });
      availableEngines.forEach((cfg, idx) => {
        this.renderSearchEngineCard(availList, cfg, false, idx, enabledEngines, lang, L);
      });
    }

    // Academic Search block
    s4.createEl('h4', { cls: 'thoughtdag-search-group-title', text: L.acadTitle });
    new Setting(s4)
      .setName(L.arxivName)
      .setDesc(L.arxivDesc)
      .addToggle((toggle) => {
        toggle.setValue(ss.academic.arxivEnabled).onChange(async (val) => {
          const cur = this.plugin.settings.search;
          await this.persistSearch({ ...cur, academic: { ...cur.academic, arxivEnabled: val } });
        });
      });

    new Setting(s4)
      .setName(L.semScholarName)
      .setDesc(L.semScholarDesc)
      .addToggle((toggle) => {
        toggle.setValue(ss.academic.semanticScholarEnabled).onChange(async (val) => {
          const cur = this.plugin.settings.search;
          await this.persistSearch({ ...cur, academic: { ...cur.academic, semanticScholarEnabled: val } });
        });
      });

    // Local Agent Reach block
    s4.createEl('h4', { cls: 'thoughtdag-search-group-title', text: L.arTitle });
    s4.createDiv({ cls: 'thoughtdag-kb-muted', text: L.arDesc });

    new Setting(s4)
      .setName(L.arEnableName)
      .setDesc(L.arEnableDesc)
      .addToggle((toggle) => {
        toggle.setValue(ss.agentReach.enabled).onChange(async (val) => {
          const cur = this.plugin.settings.search;
          await this.persistSearch({ ...cur, agentReach: { ...cur.agentReach, enabled: val } });
          this.rerenderPreservingScroll();
        });
      });

    new Setting(s4)
      .setName(L.arFallbackName)
      .setDesc(L.arFallbackDesc)
      .addToggle((toggle) => {
        toggle.setValue(ss.agentReach.useAsWebFallback).onChange(async (val) => {
          const cur = this.plugin.settings.search;
          await this.persistSearch({ ...cur, agentReach: { ...cur.agentReach, useAsWebFallback: val } });
        });
      });

    new Setting(s4).setName(L.arCustomPathName).addText((t) => {
      t.setPlaceholder(L.arCustomPathPlaceholder).setValue(ss.agentReach.customPath).onChange(async (val) => {
        const cur = this.plugin.settings.search;
        await this.persistSearch({ ...cur, agentReach: { ...cur.agentReach, customPath: val.trim() } });
      });
    });

    const timeoutRow = new Setting(s4).setName(L.arTimeoutName);
    timeoutRow.addText((t) => {
      t.inputEl.type = 'number';
      t.inputEl.min = '5';
      t.inputEl.max = '60';
      t.setValue(String(Math.round(ss.agentReach.timeoutMs / 1000))).onChange(async (val) => {
        const sec = Number(val);
        if (!Number.isFinite(sec) || sec < 5 || sec > 60) return;
        const cur = this.plugin.settings.search;
        await this.persistSearch({ ...cur, agentReach: { ...cur.agentReach, timeoutMs: Math.round(sec * 1000) } });
      });
    });
    timeoutRow.addButton((btn) => {
      btn.setButtonText(L.arRefreshBtn);
      btn.buttonEl.dataset.tdagSetting = 'refresh-agent-reach';
      btn.onClick(async () => {
        const router = this.plugin.getSearchRouter();
        if (!router) return;
        this.runWithLocalScrollPreserved(() => {
          agentReachStatusEl.empty();
          agentReachStatusEl.createSpan({ cls: 'thoughtdag-kb-muted', text: L.arDetecting });
        });
        const payload = await router.listAgentReachChannels(true);
        this.renderAgentReachStatus(agentReachStatusEl, payload, L);
        this.plugin.notifyViewsVaultChanged();
      });
    });

    const agentReachStatusEl = s4.createDiv({ cls: 'thoughtdag-ar-status' });
    if (ss.agentReach.enabled) {
      agentReachStatusEl.createSpan({ cls: 'thoughtdag-kb-muted', text: L.arDetecting });
    }

    return { agentReachStatusEl };
  }

  private renderSearchEngineCard(
    listEl: HTMLElement,
    cfg: SearchEngineConfig,
    isEnabledGroup: boolean,
    idx: number,
    enabledEngines: SearchEngineConfig[],
    lang: Lang,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    const meta = WEB_SEARCH_ENGINE_META.find((m) => m.id === cfg.id);
    if (!meta) return;

    const card = listEl.createDiv({ cls: 'thoughtdag-search-card' });
    card.dataset.tdagSearchEngine = cfg.id;

    if (isEnabledGroup) {
      card.draggable = true;
      card.addEventListener('dragstart', () => {
        this.draggingEngineId = cfg.id;
        card.addClass('is-dragging');
      });
      card.addEventListener('dragend', () => {
        this.draggingEngineId = null;
        card.removeClass('is-dragging');
      });
      card.addEventListener('dragover', (e) => {
        e.preventDefault();
      });
      card.addEventListener('drop', async (e) => {
        e.preventDefault();
        const fromId = this.draggingEngineId;
        if (!fromId || fromId === cfg.id) return;
        const ids = enabledEngines.map((x) => x.id);
        const fromIdx = ids.indexOf(fromId);
        const toIdx = ids.indexOf(cfg.id);
        if (fromIdx < 0 || toIdx < 0) return;
        ids.splice(fromIdx, 1);
        ids.splice(toIdx, 0, fromId);
        const nextEngines = resequenceEngines(this.plugin.settings.search.engines, ids);
        await this.persistSearch({ ...this.plugin.settings.search, engines: nextEngines });
        this.rerenderPreservingScroll();
      });
    }

    const header = card.createDiv({ cls: 'thoughtdag-search-card-head' });
    const titleWrap = header.createDiv({ cls: 'thoughtdag-search-title-wrap' });
    if (isEnabledGroup) {
      const dragHandle = titleWrap.createSpan({
        cls: 'tdag-drag-handle',
        attr: { 'aria-hidden': 'true' },
      });
      const gripSvg = dragHandle.createSvg('svg', {
        attr: { viewBox: '0 0 10 14', width: '10', height: '14', fill: 'currentColor' },
      });
      for (const cy of [2.5, 7, 11.5]) {
        for (const cx of [2.5, 7.5]) {
          gripSvg.createSvg('circle', { attr: { cx: String(cx), cy: String(cy), r: '1.2' } });
        }
      }
      titleWrap.createSpan({
        cls: 'thoughtdag-search-rank-badge',
        text: String(idx + 1),
        attr: { 'data-tdag-search-rank': String(idx + 1) },
      });
    }
    titleWrap.createSpan({
      cls: 'thoughtdag-kb-title',
      text: lang === 'zh' ? meta.nameZh : meta.name,
    });
    const configuredBadge = titleWrap.createSpan({
      cls: 'thoughtdag-badge thoughtdag-badge-ready',
      text: L.searchKeyConfigured,
      attr: { 'data-tdag-key-badge': cfg.id },
    });
    configuredBadge.style.display = cfg.apiKey.trim() ? '' : 'none';

    const controls = header.createDiv({ cls: 'thoughtdag-kb-actions' });
    if (isEnabledGroup) {
      if (idx > 0) {
        const upBtn = controls.createEl('button', { cls: 'thoughtdag-btn-sm', text: L.searchMoveUp, attr: { type: 'button' } });
        upBtn.addEventListener('click', async () => {
          const ids = enabledEngines.map((x) => x.id);
          [ids[idx - 1], ids[idx]] = [ids[idx], ids[idx - 1]];
          const nextEngines = resequenceEngines(this.plugin.settings.search.engines, ids);
          await this.persistSearch({ ...this.plugin.settings.search, engines: nextEngines });
          this.rerenderPreservingScroll();
        });
      }
      if (idx < enabledEngines.length - 1) {
        const downBtn = controls.createEl('button', { cls: 'thoughtdag-btn-sm', text: L.searchMoveDown, attr: { type: 'button' } });
        downBtn.addEventListener('click', async () => {
          const ids = enabledEngines.map((x) => x.id);
          [ids[idx + 1], ids[idx]] = [ids[idx], ids[idx + 1]];
          const nextEngines = resequenceEngines(this.plugin.settings.search.engines, ids);
          await this.persistSearch({ ...this.plugin.settings.search, engines: nextEngines });
          this.rerenderPreservingScroll();
        });
      }
    }

    const toggleInput = controls.createEl('input', {
      attr: { type: 'checkbox', 'aria-label': meta.name },
    });
    toggleInput.checked = cfg.enabled;
    toggleInput.addEventListener('change', async () => {
      const checked = toggleInput.checked;
      const cur = this.plugin.settings.search.engines;
      const updated = cur.map((x) => (x.id === cfg.id ? { ...x, enabled: checked } : x));
      const enabledIds = updated
        .filter((x) => x.enabled)
        .sort((a, b) => a.priority - b.priority)
        .map((x) => x.id);
      const nextEngines = resequenceEngines(updated, enabledIds);
      await this.persistSearch({ ...this.plugin.settings.search, engines: nextEngines });
      this.rerenderPreservingScroll();
    });

    card.createDiv({ cls: 'thoughtdag-kb-muted', text: lang === 'zh' ? meta.descZh : meta.descEn });

    const keyRow = card.createDiv({ cls: 'thoughtdag-search-key-row' });
    const revealed = this.revealedKeys.has(cfg.id);
    const keyInput = keyRow.createEl('input', {
      cls: 'thoughtdag-search-key-input',
      attr: {
        type: revealed ? 'text' : 'password',
        placeholder: L.searchApiKeyPlaceholder,
      },
    });
    keyInput.value = cfg.apiKey;

    const eyeBtn = keyRow.createEl('button', {
      cls: 'thoughtdag-btn-sm',
      text: revealed ? L.searchHideKey : L.searchShowKey,
      attr: { type: 'button' },
    });
    eyeBtn.addEventListener('click', () => {
      let nowRevealed: boolean;
      if (this.revealedKeys.has(cfg.id)) {
        this.revealedKeys.delete(cfg.id);
        nowRevealed = false;
      } else {
        this.revealedKeys.add(cfg.id);
        nowRevealed = true;
      }
      keyInput.type = nowRevealed ? 'text' : 'password';
      eyeBtn.textContent = nowRevealed ? L.searchHideKey : L.searchShowKey;
    });

    keyRow.createEl('a', {
      cls: 'thoughtdag-btn-sm thoughtdag-link-btn',
      text: L.searchGetKey,
      attr: {
        href: meta.docsUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
      },
    });

    const initialTestState = this.searchTestResults[cfg.id];
    const testBtn = keyRow.createEl('button', {
      cls: 'thoughtdag-btn-sm',
      text: initialTestState?.testing ? L.searchTesting : L.searchTestBtn,
      attr: { type: 'button', 'data-tdag-test-engine': cfg.id },
    });
    testBtn.disabled = Boolean(initialTestState?.testing);

    const testResultEl = card.createDiv({
      cls: 'thoughtdag-test-result',
      attr: { 'data-tdag-test-result': cfg.id },
    });

    const applyTestStateToElements = (
      btnEl: HTMLButtonElement | null,
      resEl: HTMLElement | null,
      state: { ok: boolean; msg: string; testing?: boolean } | undefined,
    ) => {
      if (btnEl) {
        btnEl.disabled = Boolean(state?.testing);
        btnEl.textContent = state?.testing ? L.searchTesting : L.searchTestBtn;
      }
      if (!resEl) return;
      resEl.removeClass('is-ok');
      resEl.removeClass('is-fail');
      resEl.removeClass('is-testing');
      if (!state) {
        resEl.textContent = '';
        resEl.style.display = 'none';
        return;
      }
      resEl.style.display = '';
      resEl.textContent = state.msg;
      if (state.testing) resEl.addClass('is-testing');
      else resEl.addClass(state.ok ? 'is-ok' : 'is-fail');
    };
    applyTestStateToElements(testBtn, testResultEl, initialTestState);

    const commitApiKey = async (clearTestResult: boolean) => {
      const nextVal = keyInput.value.trim();
      configuredBadge.style.display = nextVal ? '' : 'none';
      const cur = this.plugin.settings.search;
      const existing = cur.engines.find((x) => x.id === cfg.id)?.apiKey ?? '';
      if (nextVal === existing) return;
      if (clearTestResult) {
        delete this.searchTestResults[cfg.id];
        applyTestStateToElements(testBtn, testResultEl, undefined);
      }
      const nextEngines = cur.engines.map((x) => (x.id === cfg.id ? { ...x, apiKey: nextVal } : x));
      await this.persistSearch({ ...cur, engines: nextEngines });
    };

    keyInput.addEventListener('input', () => {
      configuredBadge.style.display = keyInput.value.trim() ? '' : 'none';
    });
    keyInput.addEventListener('change', async () => {
      await commitApiKey(true);
    });

    testBtn.addEventListener('click', async () => {
      const router = this.plugin.getSearchRouter();
      if (!router) return;
      const pendingState = { ok: false, msg: L.searchTesting, testing: true };
      this.searchTestResults[cfg.id] = pendingState;
      applyTestStateToElements(testBtn, testResultEl, pendingState);
      try {
        await commitApiKey(false);
        const res = await router.testEngine(cfg.id);
        this.searchTestResults[cfg.id] = {
          ok: res.ok,
          msg: res.ok
            ? `${L.searchTestOk} (${res.count} hit, ${res.durationMs}ms)`
            : `${L.searchTestFail}: ${res.error ?? 'error'}`,
        };
      } catch (err) {
        this.searchTestResults[cfg.id] = {
          ok: false,
          msg: `${L.searchTestFail}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const finalState = this.searchTestResults[cfg.id];
      const liveBtn = testBtn.isConnected
        ? testBtn
        : (this.containerEl.querySelector(`button[data-tdag-test-engine="${cfg.id}"]`) as HTMLButtonElement | null);
      const liveResEl = testResultEl.isConnected
        ? testResultEl
        : (this.containerEl.querySelector(`[data-tdag-test-result="${cfg.id}"]`) as HTMLElement | null);
      applyTestStateToElements(liveBtn, liveResEl, finalState);
    });
  }

  private renderAgentReachStatus(
    hostEl: HTMLElement,
    payload: AgentReachChannelsPayload,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    this.runWithLocalScrollPreserved(() => {
      hostEl.empty();
      if (!payload.installed) {
        hostEl.createDiv({
          cls: 'thoughtdag-kb-muted',
          text: payload.error ? `${L.arNotInstalled} (${payload.error})` : L.arNotInstalled,
        });
        return;
      }

      const ver = payload.version ? ` ${payload.version}` : '';
      hostEl.createDiv({ cls: 'thoughtdag-ar-summary', text: `${L.arInstalled}${ver}` });

      const ready = payload.channels.filter((c) => c.available);
      const optional = payload.channels.filter((c) => !c.available);

      if (ready.length > 0) {
        hostEl.createDiv({ cls: 'thoughtdag-ar-subhead', text: L.arReadyChannels });
        const grid = hostEl.createDiv({ cls: 'thoughtdag-channel-grid' });
        for (const ch of ready) {
          grid.createSpan({
            cls: 'thoughtdag-channel-pill is-ready',
            text: `${ch.name} (${ch.actions.join('/')})`,
            attr: { title: ch.description },
          });
        }
      }

      if (optional.length > 0) {
        hostEl.createDiv({ cls: 'thoughtdag-ar-subhead', text: L.arOptionalChannels });
        const grid = hostEl.createDiv({ cls: 'thoughtdag-channel-grid' });
        for (const ch of optional) {
          grid.createSpan({
            cls: 'thoughtdag-channel-pill is-optional',
            text: `${ch.name} [${ch.status}]`,
            attr: { title: ch.hint || ch.description },
          });
        }
      }
    });
  }
}
