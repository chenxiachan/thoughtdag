import { readdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LOCAL_MODELS_SETTINGS,
  type LocalModelCategory,
  type LocalModelDevice,
  type LocalModelDownloadSource,
  type LocalModelDownloadTarget,
  type LocalModelPooling,
  type LocalModelsSettings,
  type LocalModelSource,
} from './types';

export type LocalModelQuantization =
  | 'fp16'
  | 'int8'
  | 'q4'
  | 'fp32'
  | 'gguf'
  | 'safetensors'
  | 'pytorch'
  | 'unknown';

export interface DiscoveredLocalModel {
  id: string;
  modelId: string;
  name: string;
  category: LocalModelCategory;
  source: LocalModelSource;
  canonicalFamily: string | null;
  dimension: number | null;
  quantization: LocalModelQuantization;
  pooling?: LocalModelPooling;
  sizeBytes: number;
  localDir: string;
  onnxFile?: string;
  tokenizerFile?: string;
  configFile?: string | null;
  baseUrl?: string;
  modelName?: string;
  serviceOnline?: boolean;
  managedByThoughtdag?: boolean;
  formatLabel: string;
  reason?: string;
}

export interface CuratedEmbeddingModel {
  id: string;
  name: string;
  canonicalFamily: string;
  languages: string;
  languagesZh: string;
  dimension: number;
  contextLength: number;
  cpuQuantization: 'int8';
  cpuSizeBytes: number;
  gpuQuantization: 'fp16';
  gpuSizeBytes: number;
  pooling: LocalModelPooling;
  discoveredLocally: boolean;
  matchedLocalModelIds: string[];
  matchedCategory: 'onnx-reusable' | 'service-reusable' | null;
}

export type RunnableModelTarget =
  | {
      kind: 'onnx-reusable';
      model: DiscoveredLocalModel;
      localDir: string;
      onnxFile: string;
      tokenizerFile: string;
      configFile: string | null;
      dimension: number | null;
      quantization: string;
      pooling: LocalModelPooling;
    }
  | {
      kind: 'service-reusable';
      model: DiscoveredLocalModel;
      baseUrl: string;
      modelName: string;
      serviceOnline: boolean;
      guidance: string;
    };

export interface LocalModelsSnapshot {
  scannedAt: string | null;
  reusable: DiscoveredLocalModel[];
  incompatible: DiscoveredLocalModel[];
  catalog: CuratedEmbeddingModel[];
  sharedModelDirs: string[];
  downloadSource: LocalModelDownloadSource;
  customDownloadUrl: string;
  downloadTarget: LocalModelDownloadTarget;
  preferredSharedDownloadDir: string;
  device: LocalModelDevice;
  selectedModelId: string;
  localOnnxModelPath: string;
  yoloRuntimeReady: boolean;
  yoloRuntimeDir: string | null;
}

export interface LocalModelPathOverrides {
  yoloModelsDir?: string;
  yoloRuntimeDir?: string;
  thoughtdagModelsDir?: string;
  hfCacheDir?: string;
  modelScopeCacheDir?: string;
  ollamaModelsDir?: string;
  lmStudioDirs?: string[];
  knownAppDirs?: Array<{ source: LocalModelSource; dir: string }>;
}

export interface ModelDiscoveryContext {
  vaultBasePath: string | null;
  env: Record<string, string | undefined>;
  homeDir: string;
  sharedModelDirs: string[];
  probeServices: boolean;
  serviceTimeoutMs: number;
  ollamaBaseUrl: string;
  lmStudioBaseUrl: string;
  pathOverrides?: LocalModelPathOverrides;
  isManagedDir?: (dir: string) => boolean;
}

export interface ModelDiscoveryResult {
  models: DiscoveredLocalModel[];
  yoloRuntimeReady?: boolean;
  yoloRuntimeDir?: string | null;
}

export interface ModelDiscoveryAdapter {
  readonly id: string;
  discover(ctx: ModelDiscoveryContext): Promise<ModelDiscoveryResult>;
}

export interface LocalModelRegistryOptions {
  vaultBasePath?: string | null;
  initialPreferences?: Partial<LocalModelsSettings> | null;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  ollamaBaseUrl?: string;
  lmStudioBaseUrl?: string;
  serviceTimeoutMs?: number;
  pathOverrides?: LocalModelPathOverrides;
  adapters?: ModelDiscoveryAdapter[];
  isManagedDir?: (dir: string) => boolean;
}

export const CURATED_DOWNLOAD_ENDPOINTS: Record<Exclude<LocalModelDownloadSource, 'custom'>, string> = {
  huggingface: 'https://huggingface.co',
  'hf-mirror': 'https://hf-mirror.com',
};

export type BaseCuratedCatalogEntry = Omit<
  CuratedEmbeddingModel,
  'discoveredLocally' | 'matchedLocalModelIds' | 'matchedCategory'
>;

export const BASE_CURATED_CATALOG: ReadonlyArray<BaseCuratedCatalogEntry> = [
  {
    id: 'Xenova/bge-small-en-v1.5',
    name: 'BGE-Small-EN v1.5',
    canonicalFamily: 'bge-small-en-v1.5',
    languages: 'English (512 tok)',
    languagesZh: '英文通用 (512 tok)',
    dimension: 384,
    contextLength: 512,
    cpuQuantization: 'int8',
    cpuSizeBytes: 33 * 1024 * 1024,
    gpuQuantization: 'fp16',
    gpuSizeBytes: 67 * 1024 * 1024,
    pooling: 'cls',
  },
  {
    id: 'Xenova/bge-small-zh-v1.5',
    name: 'BGE-Small-ZH v1.5',
    canonicalFamily: 'bge-small-zh-v1.5',
    languages: 'Chinese (512 tok)',
    languagesZh: '中文轻量 (512 tok)',
    dimension: 512,
    contextLength: 512,
    cpuQuantization: 'int8',
    cpuSizeBytes: 25 * 1024 * 1024,
    gpuQuantization: 'fp16',
    gpuSizeBytes: 48 * 1024 * 1024,
    pooling: 'cls',
  },
  {
    id: 'Xenova/multilingual-e5-small',
    name: 'Multilingual-E5-Small',
    canonicalFamily: 'multilingual-e5-small',
    languages: '100+ Languages (512 tok)',
    languagesZh: '百种语言 (512 tok)',
    dimension: 384,
    contextLength: 512,
    cpuQuantization: 'int8',
    cpuSizeBytes: 118 * 1024 * 1024,
    gpuQuantization: 'fp16',
    gpuSizeBytes: 236 * 1024 * 1024,
    pooling: 'mean',
  },
  {
    id: 'nomic-ai/nomic-embed-text-v1.5',
    name: 'Nomic-Embed-Text v1.5',
    canonicalFamily: 'nomic-embed-text-v1.5',
    languages: 'English Long (8K tok)',
    languagesZh: '英文长文本 (8K tok)',
    dimension: 768,
    contextLength: 8192,
    cpuQuantization: 'int8',
    cpuSizeBytes: 137 * 1024 * 1024,
    gpuQuantization: 'fp16',
    gpuSizeBytes: 274 * 1024 * 1024,
    pooling: 'mean',
  },
  {
    id: 'Xenova/bge-m3',
    name: 'BGE-M3',
    canonicalFamily: 'bge-m3',
    languages: 'Multilingual + ZH (8K tok)',
    languagesZh: '中英多语旗舰 (8K tok)',
    dimension: 1024,
    contextLength: 8192,
    cpuQuantization: 'int8',
    cpuSizeBytes: 570 * 1024 * 1024,
    gpuQuantization: 'fp16',
    gpuSizeBytes: 1134 * 1024 * 1024,
    pooling: 'cls',
  },
  {
    id: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
    name: 'Qwen3-Embedding 0.6B',
    canonicalFamily: 'qwen3-embedding-0.6b',
    languages: 'Multilingual + Code (32K tok)',
    languagesZh: '多语与代码 (32K tok)',
    dimension: 1024,
    contextLength: 32768,
    cpuQuantization: 'int8',
    cpuSizeBytes: 615 * 1024 * 1024,
    gpuQuantization: 'fp16',
    gpuSizeBytes: 1220 * 1024 * 1024,
    pooling: 'last-token',
  },
];

export function getCuratedModelSpec(catalogId: string): BaseCuratedCatalogEntry | null {
  return BASE_CURATED_CATALOG.find((item) => item.id === catalogId) ?? null;
}

const NON_EMBEDDING_PATTERNS = [
  'kompress',
  'whisper',
  'clip',
  'clap',
  'ast-finetuned',
  'ocr',
  'pp-ocr',
  'rerank',
  'bge-reranker',
  'moondream',
  'llava',
  'blip',
  'siglip',
  'qwen2vl',
  'qwen2_5_vl',
  'qwen2.5vl',
  'detr',
  'sam',
  'tts',
  'asr',
  'vad',
  'silero',
];

const NON_EMBEDDING_ARCHITECTURES = [
  'ForCausalLM',
  'ForSequenceClassification',
  'ForTokenClassification',
  'ForQuestionAnswering',
  'ForConditionalGeneration',
  'ForImageClassification',
  'ForObjectDetection',
  'WhisperForConditionalGeneration',
  'CLIPModel',
  'CLAPModel',
];

const POSITIVE_EMBEDDING_ARCHITECTURES = [
  'BertModel',
  'XLMRobertaModel',
  'NomicBertModel',
  'MPNetModel',
  'Qwen3Model',
  'Qwen2Model',
  'DistilBertModel',
  'AlbertModel',
  'RobertaModel',
  'E5Model',
  'NewModel',
];

const KNOWN_FAMILY_HINTS: Array<{
  pattern: RegExp;
  family: string;
  dimension: number;
  pooling: LocalModelPooling;
}> = [
  { pattern: /bge-small-en/i, family: 'bge-small-en-v1.5', dimension: 384, pooling: 'cls' },
  { pattern: /bge-small-zh/i, family: 'bge-small-zh-v1.5', dimension: 512, pooling: 'cls' },
  { pattern: /multilingual-e5-small/i, family: 'multilingual-e5-small', dimension: 384, pooling: 'mean' },
  { pattern: /nomic-embed-text/i, family: 'nomic-embed-text-v1.5', dimension: 768, pooling: 'mean' },
  { pattern: /bge-m3/i, family: 'bge-m3', dimension: 1024, pooling: 'cls' },
  { pattern: /qwen3[-_]?embedding[-_]?0\.6b/i, family: 'qwen3-embedding-0.6b', dimension: 1024, pooling: 'last-token' },
  { pattern: /all-minilm-l6-v2/i, family: 'all-minilm-l6-v2', dimension: 384, pooling: 'mean' },
  { pattern: /all-minilm-l12-v2/i, family: 'all-minilm-l12-v2', dimension: 384, pooling: 'mean' },
  { pattern: /snowflake-arctic-embed/i, family: 'snowflake-arctic-embed', dimension: 384, pooling: 'cls' },
  { pattern: /mxbai-embed-large/i, family: 'mxbai-embed-large', dimension: 1024, pooling: 'cls' },
  { pattern: /gte-small/i, family: 'gte-small', dimension: 384, pooling: 'mean' },
  { pattern: /bge-base/i, family: 'bge-base', dimension: 768, pooling: 'cls' },
  { pattern: /bge-large/i, family: 'bge-large', dimension: 1024, pooling: 'cls' },
];

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function safeStat(target: string) {
  try {
    return statSync(target);
  } catch {
    return null;
  }
}

function safeReadJson(file: string): Record<string, unknown> | null {
  try {
    const raw = readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function sumDirFileBytes(dir: string, depth = 0): number {
  if (depth > 3) return 0;
  let total = 0;
  for (const name of safeReaddir(dir)) {
    const full = path.join(dir, name);
    const st = safeStat(full);
    if (!st) continue;
    if (st.isFile()) total += st.size;
    else if (st.isDirectory()) total += sumDirFileBytes(full, depth + 1);
  }
  return total;
}

function inferFamilyHint(name: string): { family: string | null; dimension: number | null; pooling?: LocalModelPooling } {
  for (const hint of KNOWN_FAMILY_HINTS) {
    if (hint.pattern.test(name)) {
      return { family: hint.family, dimension: hint.dimension, pooling: hint.pooling };
    }
  }
  return { family: null, dimension: null };
}

function isBlocklistedModel(name: string, config: Record<string, unknown> | null): boolean {
  const lower = name.toLowerCase();
  if (NON_EMBEDDING_PATTERNS.some((p) => lower.includes(p))) return true;
  if (!config) return false;
  const modelType = typeof config.model_type === 'string' ? config.model_type.toLowerCase() : '';
  if (NON_EMBEDDING_PATTERNS.some((p) => modelType.includes(p))) return true;
  const archs = Array.isArray(config.architectures)
    ? config.architectures.filter((x): x is string => typeof x === 'string')
    : [];
  if (archs.some((a) => NON_EMBEDDING_ARCHITECTURES.some((blk) => a.includes(blk)))) {
    return true;
  }
  return false;
}

function isEmbeddingModelName(name: string): boolean {
  const lower = name.toLowerCase();
  if (NON_EMBEDDING_PATTERNS.some((p) => lower.includes(p))) return false;
  if (inferFamilyHint(lower).family) return true;
  return /(embed|bge-|e5-|minilm|gte-|arctic-embed|mxbai|jina-embeddings|text-embedding)/i.test(lower);
}

function inferQuantizationFromFile(fileName: string): LocalModelQuantization {
  const lower = fileName.toLowerCase();
  if (lower.includes('fp16')) return 'fp16';
  if (lower.includes('int8') || lower.includes('quantized') || lower.includes('q8')) return 'int8';
  if (lower.includes('q4')) return 'q4';
  return 'fp32';
}

function formatLabelForOnnx(q: LocalModelQuantization): string {
  switch (q) {
    case 'fp16':
      return 'ONNX FP16';
    case 'int8':
      return 'ONNX INT8';
    case 'q4':
      return 'ONNX Q4';
    default:
      return 'ONNX FP32';
  }
}

function extractDimensionFromConfig(config: Record<string, unknown> | null): number | null {
  if (!config) return null;
  for (const key of ['hidden_size', 'd_model', 'dim', 'n_embd', 'embedding_size']) {
    const v = config[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.round(v);
  }
  return null;
}

function collectOnnxCandidates(dir: string): string[] {
  const results: string[] = [];
  for (const name of safeReaddir(dir)) {
    if (name.toLowerCase().endsWith('.onnx')) {
      const full = path.join(dir, name);
      if (safeStat(full)?.isFile()) results.push(full);
    }
  }
  const subOnnx = path.join(dir, 'onnx');
  if (safeStat(subOnnx)?.isDirectory()) {
    for (const name of safeReaddir(subOnnx)) {
      if (name.toLowerCase().endsWith('.onnx')) {
        const full = path.join(subOnnx, name);
        if (safeStat(full)?.isFile()) results.push(full);
      }
    }
  }
  results.sort((a, b) => {
    const score = (p: string) => {
      const bn = path.basename(p).toLowerCase();
      if (bn === 'model_quantized.onnx' || bn === 'model_int8.onnx') return 0;
      if (bn === 'model_fp16.onnx') return 1;
      if (bn === 'model.onnx') return 2;
      return 3;
    };
    return score(a) - score(b) || a.localeCompare(b);
  });
  return results;
}

function hasPositiveEmbeddingSignal(
  modelDir: string,
  modelId: string,
  config: Record<string, unknown> | null,
  fromYoloEmbeddingCache: boolean,
): boolean {
  if (fromYoloEmbeddingCache) return true;
  if (isEmbeddingModelName(modelId)) return true;
  if (safeStat(path.join(modelDir, '1_Pooling', 'config.json'))?.isFile()) return true;
  if (safeStat(path.join(modelDir, 'modules.json'))?.isFile()) return true;
  if (!config) return false;
  const archs = Array.isArray(config.architectures)
    ? config.architectures.filter((x): x is string => typeof x === 'string')
    : [];
  if (archs.some((a) => POSITIVE_EMBEDDING_ARCHITECTURES.some((pos) => a === pos || a.endsWith(pos)))) {
    return true;
  }
  return false;
}

function hasThoughtdagManagedMarker(dir: string): boolean {
  const marker = safeReadJson(path.join(dir, '.thoughtdag-managed.json'));
  return marker?.managedBy === 'thoughtdag';
}

function inspectModelDirectory(opts: {
  dir: string;
  source: LocalModelSource;
  modelId: string;
  displayName?: string;
  fromYoloEmbeddingCache?: boolean;
  yoloManifest?: Record<string, unknown> | null;
  isManagedDir?: (dir: string) => boolean;
}): DiscoveredLocalModel | null {
  const st = safeStat(opts.dir);
  if (!st?.isDirectory()) return null;

  const managedByThoughtdag =
    (opts.source === 'thoughtdag' || opts.source === 'shared-root') &&
    hasThoughtdagManagedMarker(opts.dir) &&
    (opts.isManagedDir ? opts.isManagedDir(opts.dir) : true);

  const configPath = path.join(opts.dir, 'config.json');
  const config = safeStat(configPath)?.isFile() ? safeReadJson(configPath) : null;
  const tokenizerPath = path.join(opts.dir, 'tokenizer.json');
  const hasTokenizer = safeStat(tokenizerPath)?.isFile() ?? false;
  const onnxFiles = collectOnnxCandidates(opts.dir);
  const files = safeReaddir(opts.dir);
  const safetensorsFiles = files.filter((f) => f.toLowerCase().endsWith('.safetensors'));
  const ptFiles = files.filter((f) => /\.(pt|pth|bin)$/i.test(f));
  const ggufFiles = files.filter((f) => f.toLowerCase().endsWith('.gguf'));

  if (onnxFiles.length === 0 && safetensorsFiles.length === 0 && ptFiles.length === 0 && ggufFiles.length === 0) {
    return null;
  }

  const hint = inferFamilyHint(opts.modelId);
  const manifestDim =
    opts.yoloManifest && typeof opts.yoloManifest.dimension === 'number'
      ? Math.round(opts.yoloManifest.dimension)
      : null;
  const dimension = manifestDim ?? extractDimensionFromConfig(config) ?? hint.dimension;
  const displayName = opts.displayName || opts.modelId;
  const totalBytes = Math.max(
    sumDirFileBytes(opts.dir),
    onnxFiles.reduce((acc, f) => acc + (safeStat(f)?.size ?? 0), 0),
  );

  if (onnxFiles.length > 0 && hasTokenizer) {
    const primaryOnnx = onnxFiles[0];
    if (isBlocklistedModel(opts.modelId, config) || isBlocklistedModel(path.basename(primaryOnnx), config)) {
      return {
        id: `${opts.source}::${opts.modelId}::${opts.dir}`,
        modelId: opts.modelId,
        name: displayName,
        category: 'incompatible-format',
        source: opts.source,
        canonicalFamily: null,
        dimension,
        quantization: inferQuantizationFromFile(path.basename(primaryOnnx)),
        sizeBytes: totalBytes,
        localDir: opts.dir,
        onnxFile: primaryOnnx,
        tokenizerFile: tokenizerPath,
        configFile: config ? configPath : null,
        formatLabel: 'ONNX (Non-Embedding)',
        reason: 'Detected non-embedding / compression / multimodal ONNX model; excluded from text embedding reuse.',
      };
    }

    if (hasPositiveEmbeddingSignal(opts.dir, opts.modelId, config, Boolean(opts.fromYoloEmbeddingCache) || managedByThoughtdag)) {
      const quant = inferQuantizationFromFile(path.basename(primaryOnnx));
      return {
        id: `${opts.source}::${opts.modelId}::${opts.dir}`,
        modelId: opts.modelId,
        name: displayName,
        category: 'onnx-reusable',
        source: opts.source,
        canonicalFamily: hint.family,
        dimension,
        quantization: quant,
        pooling: hint.pooling ?? 'mean',
        sizeBytes: totalBytes,
        localDir: opts.dir,
        onnxFile: primaryOnnx,
        tokenizerFile: tokenizerPath,
        configFile: config ? configPath : null,
        ...(managedByThoughtdag ? { managedByThoughtdag: true } : {}),
        formatLabel: formatLabelForOnnx(quant),
      };
    }

    return {
      id: `${opts.source}::${opts.modelId}::${opts.dir}`,
      modelId: opts.modelId,
      name: displayName,
      category: 'incompatible-format',
      source: opts.source,
      canonicalFamily: null,
      dimension,
      quantization: inferQuantizationFromFile(path.basename(primaryOnnx)),
      sizeBytes: totalBytes,
      localDir: opts.dir,
      onnxFile: primaryOnnx,
      formatLabel: 'ONNX (Unverified)',
      reason: 'Missing text-embedding encoder signature in config.json; skipped to prevent misloading.',
    };
  }

  if (safetensorsFiles.length > 0) {
    return {
      id: `${opts.source}::${opts.modelId}::${opts.dir}`,
      modelId: opts.modelId,
      name: displayName,
      category: 'incompatible-format',
      source: opts.source,
      canonicalFamily: hint.family,
      dimension,
      quantization: 'safetensors',
      sizeBytes: totalBytes,
      localDir: opts.dir,
      formatLabel: 'Safetensors',
      reason: 'PyTorch Safetensors weights require Python Transformers; local ONNX runtime cannot load directly.',
    };
  }

  if (ggufFiles.length > 0) {
    return {
      id: `${opts.source}::${opts.modelId}::${opts.dir}`,
      modelId: opts.modelId,
      name: displayName,
      category: 'incompatible-format',
      source: opts.source,
      canonicalFamily: hint.family,
      dimension,
      quantization: 'gguf',
      sizeBytes: totalBytes,
      localDir: opts.dir,
      formatLabel: 'GGUF',
      reason: 'Standalone GGUF weights cannot load in ONNX directly; mount via Ollama or LM Studio to reuse.',
    };
  }

  return {
    id: `${opts.source}::${opts.modelId}::${opts.dir}`,
    modelId: opts.modelId,
    name: displayName,
    category: 'incompatible-format',
    source: opts.source,
    canonicalFamily: hint.family,
    dimension,
    quantization: 'pytorch',
    sizeBytes: totalBytes,
    localDir: opts.dir,
    formatLabel: 'PyTorch (.pt/.bin)',
    reason: 'PyTorch / binary weights are not directly compatible with the local ONNX runtime.',
  };
}

function inspectStandaloneFile(filePath: string, source: LocalModelSource): DiscoveredLocalModel | null {
  const st = safeStat(filePath);
  if (!st?.isFile()) return null;
  const base = path.basename(filePath);
  const lower = base.toLowerCase();
  if (!/\.(gguf|safetensors|pt|pth|bin)$/i.test(lower)) return null;

  const modelId = base.replace(/\.(gguf|safetensors|pt|pth|bin)$/i, '');
  const hint = inferFamilyHint(modelId);
  if (lower.endsWith('.gguf')) {
    return {
      id: `${source}::${base}::${filePath}`,
      modelId,
      name: modelId,
      category: 'incompatible-format',
      source,
      canonicalFamily: hint.family,
      dimension: hint.dimension,
      quantization: 'gguf',
      sizeBytes: st.size,
      localDir: filePath,
      formatLabel: 'GGUF',
      reason: 'Standalone GGUF weights cannot load in ONNX directly; mount via Ollama or LM Studio to reuse.',
    };
  }
  if (lower.endsWith('.safetensors')) {
    return {
      id: `${source}::${base}::${filePath}`,
      modelId,
      name: modelId,
      category: 'incompatible-format',
      source,
      canonicalFamily: hint.family,
      dimension: hint.dimension,
      quantization: 'safetensors',
      sizeBytes: st.size,
      localDir: filePath,
      formatLabel: 'Safetensors',
      reason: 'PyTorch Safetensors weights cannot run directly in local ONNX runtime.',
    };
  }
  return {
    id: `${source}::${base}::${filePath}`,
    modelId,
    name: modelId,
    category: 'incompatible-format',
    source,
    canonicalFamily: hint.family,
    dimension: hint.dimension,
    quantization: 'pytorch',
    sizeBytes: st.size,
    localDir: filePath,
    formatLabel: 'PyTorch (.pt)',
    reason: 'PyTorch checkpoint format is not compatible with the local ONNX runtime.',
  };
}

async function fetchJsonWithTimeout(urlStr: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    return null;
  }
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    let done = false;
    const finish = (val: Record<string, unknown> | null) => {
      if (done) return;
      done = true;
      resolve(val);
    };
    const req = transport.request(
      url,
      { method: 'GET', timeout: Math.max(200, timeoutMs) },
      (res) => {
        if ((res.statusCode ?? 500) >= 400) {
          res.resume();
          finish(null);
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
            finish(
              parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                ? (parsed as Record<string, unknown>)
                : null,
            );
          } catch {
            finish(null);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      finish(null);
    });
    req.on('error', () => finish(null));
    req.end();
  });
}

class YoloCacheDiscoveryAdapter implements ModelDiscoveryAdapter {
  readonly id = 'yolo-cache';

  async discover(ctx: ModelDiscoveryContext): Promise<ModelDiscoveryResult> {
    const baseModelsDir =
      ctx.pathOverrides?.yoloModelsDir ||
      (ctx.vaultBasePath
        ? path.join(ctx.vaultBasePath, '.obsidian', 'plugins', 'yolo', 'runtime', 'embedding-models')
        : null);
    const runtimeDir =
      ctx.pathOverrides?.yoloRuntimeDir ||
      (ctx.vaultBasePath
        ? path.join(ctx.vaultBasePath, '.obsidian', 'plugins', 'yolo', 'runtime', 'components', 'embedding-engine')
        : null);

    let yoloRuntimeReady = false;
    let resolvedRuntimeDir: string | null = null;
    if (runtimeDir && safeStat(runtimeDir)?.isDirectory()) {
      const files = safeReaddir(runtimeDir);
      const hasEngineEntry = files.some((f) => {
        if (f === 'entry.js') return true;
        const sub = path.join(runtimeDir, f);
        return safeStat(sub)?.isDirectory() && safeStat(path.join(sub, 'entry.js'))?.isFile();
      });
      if (hasEngineEntry) {
        yoloRuntimeReady = true;
        resolvedRuntimeDir = runtimeDir;
      }
    }

    const models: DiscoveredLocalModel[] = [];
    if (!baseModelsDir || !safeStat(baseModelsDir)?.isDirectory()) {
      return { models, yoloRuntimeReady, yoloRuntimeDir: resolvedRuntimeDir };
    }

    for (const modelKey of safeReaddir(baseModelsDir)) {
      const modelRoot = path.join(baseModelsDir, modelKey);
      if (!safeStat(modelRoot)?.isDirectory()) continue;

      const revisions = safeReaddir(modelRoot);
      let foundInSubdir = false;
      for (const rev of revisions) {
        const revDir = path.join(modelRoot, rev);
        if (!safeStat(revDir)?.isDirectory()) continue;
        const manifest = safeReadJson(path.join(revDir, 'manifest.json'));
        const hfRepo =
          (typeof manifest?.hfRepo === 'string' && manifest.hfRepo.trim()) ||
          (typeof manifest?.repoId === 'string' && manifest.repoId.trim()) ||
          modelKey;
        const inspected = inspectModelDirectory({
          dir: revDir,
          source: 'yolo',
          modelId: hfRepo,
          displayName: typeof manifest?.name === 'string' && manifest.name.trim() ? manifest.name.trim() : hfRepo,
          fromYoloEmbeddingCache: true,
          yoloManifest: manifest,
        });
        if (inspected) {
          models.push(inspected);
          foundInSubdir = true;
          break;
        }
      }
      if (!foundInSubdir) {
        const direct = inspectModelDirectory({
          dir: modelRoot,
          source: 'yolo',
          modelId: modelKey,
          fromYoloEmbeddingCache: true,
        });
        if (direct) models.push(direct);
      }
    }

    return { models, yoloRuntimeReady, yoloRuntimeDir: resolvedRuntimeDir };
  }
}

class HuggingFaceHubDiscoveryAdapter implements ModelDiscoveryAdapter {
  readonly id = 'huggingface-hub';

  async discover(ctx: ModelDiscoveryContext): Promise<ModelDiscoveryResult> {
    const cacheDir =
      ctx.pathOverrides?.hfCacheDir ||
      ctx.env.HUGGINGFACE_HUB_CACHE?.trim() ||
      (ctx.env.HF_HOME?.trim() ? path.join(ctx.env.HF_HOME.trim(), 'hub') : '') ||
      path.join(ctx.homeDir, '.cache', 'huggingface', 'hub');

    if (!cacheDir || !safeStat(cacheDir)?.isDirectory()) {
      return { models: [] };
    }

    const models: DiscoveredLocalModel[] = [];
    for (const entry of safeReaddir(cacheDir)) {
      if (!entry.startsWith('models--')) continue;
      const repoDir = path.join(cacheDir, entry);
      if (!safeStat(repoDir)?.isDirectory()) continue;

      const parts = entry.slice('models--'.length).split('--');
      const repoId = parts.length >= 2 ? `${parts[0]}/${parts.slice(1).join('--')}` : entry.slice('models--'.length);

      const snapshotsDir = path.join(repoDir, 'snapshots');
      if (!safeStat(snapshotsDir)?.isDirectory()) continue;

      let preferredRev = '';
      try {
        const refMain = path.join(repoDir, 'refs', 'main');
        if (safeStat(refMain)?.isFile()) {
          preferredRev = readFileSync(refMain, 'utf8').trim();
        }
      } catch {
        /* ignore ref read failure */
      }

      const revList = safeReaddir(snapshotsDir);
      if (preferredRev && revList.includes(preferredRev)) {
        revList.sort((a, b) => (a === preferredRev ? -1 : b === preferredRev ? 1 : a.localeCompare(b)));
      }

      for (const rev of revList) {
        const snapDir = path.join(snapshotsDir, rev);
        const inspected = inspectModelDirectory({
          dir: snapDir,
          source: 'huggingface',
          modelId: repoId,
          displayName: repoId,
        });
        if (inspected) {
          models.push(inspected);
          break;
        }
      }
    }

    return { models };
  }
}

class ModelScopeDiscoveryAdapter implements ModelDiscoveryAdapter {
  readonly id = 'modelscope-hub';

  async discover(ctx: ModelDiscoveryContext): Promise<ModelDiscoveryResult> {
    const baseDir =
      ctx.pathOverrides?.modelScopeCacheDir ||
      ctx.env.MODELSCOPE_CACHE?.trim() ||
      path.join(ctx.homeDir, '.cache', 'modelscope', 'hub');

    if (!baseDir || !safeStat(baseDir)?.isDirectory()) {
      return { models: [] };
    }

    const models: DiscoveredLocalModel[] = [];
    const candidates: string[] = [baseDir, path.join(baseDir, 'models')];
    for (const root of candidates) {
      if (!safeStat(root)?.isDirectory()) continue;
      for (const org of safeReaddir(root)) {
        if (org === 'credentials' || org === 'models' || org.startsWith('.')) continue;
        const orgPath = path.join(root, org);
        if (!safeStat(orgPath)?.isDirectory()) continue;
        const direct = inspectModelDirectory({
          dir: orgPath,
          source: 'modelscope',
          modelId: org,
        });
        if (direct) {
          models.push(direct);
          continue;
        }
        for (const repo of safeReaddir(orgPath)) {
          if (repo.startsWith('.')) continue;
          const repoPath = path.join(orgPath, repo);
          const inspected = inspectModelDirectory({
            dir: repoPath,
            source: 'modelscope',
            modelId: `${org}/${repo}`,
          });
          if (inspected) models.push(inspected);
        }
      }
    }

    return { models };
  }
}

function walkFiles(dir: string, maxDepth = 5, depth = 0): string[] {
  if (depth > maxDepth) return [];
  const out: string[] = [];
  for (const name of safeReaddir(dir)) {
    if (name.startsWith('.')) continue;
    const full = path.join(dir, name);
    const st = safeStat(full);
    if (!st) continue;
    if (st.isFile()) out.push(full);
    else if (st.isDirectory()) out.push(...walkFiles(full, maxDepth, depth + 1));
  }
  return out;
}

class OllamaDiscoveryAdapter implements ModelDiscoveryAdapter {
  readonly id = 'ollama';

  async discover(ctx: ModelDiscoveryContext): Promise<ModelDiscoveryResult> {
    const modelsRoot =
      ctx.pathOverrides?.ollamaModelsDir ||
      ctx.env.OLLAMA_MODELS?.trim() ||
      path.join(ctx.homeDir, '.ollama', 'models');

    const baseUrl = `${ctx.ollamaBaseUrl.replace(/\/+$/, '')}/v1`;
    let serviceOnline = false;
    const onlineTags = new Map<string, number>();

    if (ctx.probeServices) {
      const payload = await fetchJsonWithTimeout(`${ctx.ollamaBaseUrl.replace(/\/+$/, '')}/api/tags`, ctx.serviceTimeoutMs);
      if (payload && Array.isArray(payload.models)) {
        serviceOnline = true;
        for (const rawItem of payload.models) {
          if (!rawItem || typeof rawItem !== 'object') continue;
          const item = rawItem as Record<string, unknown>;
          const name = typeof item.name === 'string' ? item.name.trim() : '';
          const size = typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 0;
          if (name) onlineTags.set(name, size);
        }
      }
    }

    const discoveredByTag = new Map<string, DiscoveredLocalModel>();
    const manifestsRoot = path.join(modelsRoot, 'manifests');
    if (safeStat(manifestsRoot)?.isDirectory()) {
      for (const manifestFile of walkFiles(manifestsRoot, 5)) {
        const rel = path.relative(manifestsRoot, manifestFile).split(path.sep);
        if (rel.length < 2) continue;
        const tag = rel[rel.length - 1];
        const modelName = rel[rel.length - 2];
        const namespace = rel.length >= 3 ? rel[rel.length - 3] : 'library';
        const fullTag = namespace === 'library' ? `${modelName}:${tag}` : `${namespace}/${modelName}:${tag}`;
        if (!isEmbeddingModelName(fullTag)) continue;

        const parsed = safeReadJson(manifestFile);
        let sizeBytes = onlineTags.get(fullTag) ?? 0;
        if (sizeBytes === 0 && parsed) {
          const layers = Array.isArray(parsed.layers) ? parsed.layers : [];
          for (const layer of layers) {
            if (layer && typeof layer === 'object' && typeof (layer as { size?: unknown }).size === 'number') {
              sizeBytes += (layer as { size: number }).size;
            }
          }
          if (
            parsed.config &&
            typeof parsed.config === 'object' &&
            typeof (parsed.config as { size?: unknown }).size === 'number'
          ) {
            sizeBytes += (parsed.config as { size: number }).size;
          }
        }

        const hint = inferFamilyHint(fullTag);
        discoveredByTag.set(fullTag, {
          id: `ollama::${fullTag}`,
          modelId: fullTag,
          name: fullTag,
          category: 'service-reusable',
          source: 'ollama',
          canonicalFamily: hint.family,
          dimension: hint.dimension,
          quantization: 'gguf',
          sizeBytes,
          localDir: manifestFile,
          baseUrl,
          modelName: fullTag,
          serviceOnline,
          formatLabel: 'Ollama',
          reason: serviceOnline
            ? undefined
            : 'Discovered in offline Ollama cache; start Ollama to serve embeddings on 127.0.0.1:11434.',
        });
      }
    }

    for (const [tag, sizeBytes] of onlineTags) {
      if (discoveredByTag.has(tag) || !isEmbeddingModelName(tag)) continue;
      const hint = inferFamilyHint(tag);
      discoveredByTag.set(tag, {
        id: `ollama::${tag}`,
        modelId: tag,
        name: tag,
        category: 'service-reusable',
        source: 'ollama',
        canonicalFamily: hint.family,
        dimension: hint.dimension,
        quantization: 'gguf',
        sizeBytes,
        localDir: baseUrl,
        baseUrl,
        modelName: tag,
        serviceOnline: true,
        formatLabel: 'Ollama',
      });
    }

    return { models: [...discoveredByTag.values()] };
  }
}

class LmStudioDiscoveryAdapter implements ModelDiscoveryAdapter {
  readonly id = 'lmstudio';

  async discover(ctx: ModelDiscoveryContext): Promise<ModelDiscoveryResult> {
    const dirs = ctx.pathOverrides?.lmStudioDirs ?? [
      path.join(ctx.homeDir, '.lmstudio', 'models'),
      path.join(ctx.homeDir, '.cache', 'lm-studio', 'models'),
    ];
    const baseUrl = `${ctx.lmStudioBaseUrl.replace(/\/+$/, '')}/v1`;
    let serviceOnline = false;
    const onlineIds = new Set<string>();

    if (ctx.probeServices) {
      const payload = await fetchJsonWithTimeout(`${baseUrl}/models`, ctx.serviceTimeoutMs);
      if (payload && Array.isArray(payload.data)) {
        serviceOnline = true;
        for (const item of payload.data) {
          if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
            const id = (item as { id: string }).id.trim();
            if (id) onlineIds.add(id);
          }
        }
      }
    }

    const modelsByKey = new Map<string, DiscoveredLocalModel>();
    for (const dir of dirs) {
      if (!safeStat(dir)?.isDirectory()) continue;
      for (const filePath of walkFiles(dir, 4)) {
        if (!filePath.toLowerCase().endsWith('.gguf')) continue;
        const base = path.basename(filePath, '.gguf');
        if (!isEmbeddingModelName(base)) continue;
        const st = safeStat(filePath);
        const hint = inferFamilyHint(base);
        modelsByKey.set(base, {
          id: `lmstudio::${base}`,
          modelId: base,
          name: base,
          category: 'service-reusable',
          source: 'lmstudio',
          canonicalFamily: hint.family,
          dimension: hint.dimension,
          quantization: 'gguf',
          sizeBytes: st?.size ?? 0,
          localDir: filePath,
          baseUrl,
          modelName: base,
          serviceOnline,
          formatLabel: 'LM Studio',
          reason: serviceOnline
            ? undefined
            : 'Discovered in LM Studio cache; start LM Studio Local Server to serve embeddings.',
        });
      }
    }

    for (const id of onlineIds) {
      if (modelsByKey.has(id) || !isEmbeddingModelName(id)) continue;
      const hint = inferFamilyHint(id);
      modelsByKey.set(id, {
        id: `lmstudio::${id}`,
        modelId: id,
        name: id,
        category: 'service-reusable',
        source: 'lmstudio',
        canonicalFamily: hint.family,
        dimension: hint.dimension,
        quantization: 'gguf',
        sizeBytes: 0,
        localDir: baseUrl,
        baseUrl,
        modelName: id,
        serviceOnline: true,
        formatLabel: 'LM Studio',
      });
    }

    return { models: [...modelsByKey.values()] };
  }
}

function isStructuredModelDirectory(dir: string): boolean {
  if (collectOnnxCandidates(dir).length > 0) return true;
  if (safeStat(path.join(dir, 'config.json'))?.isFile()) return true;
  if (safeStat(path.join(dir, 'tokenizer.json'))?.isFile()) return true;
  return false;
}

class KnownAppAndSharedRootAdapter implements ModelDiscoveryAdapter {
  readonly id = 'known-apps-and-shared';

  private scanRoot(
    dir: string,
    source: LocalModelSource,
    out: DiscoveredLocalModel[],
    isManagedDir?: (dir: string) => boolean,
  ): void {
    if (!dir || !safeStat(dir)?.isDirectory()) return;

    if (isStructuredModelDirectory(dir)) {
      const directMarker = safeReadJson(path.join(dir, '.thoughtdag-managed.json'));
      const direct = inspectModelDirectory({
        dir,
        source,
        modelId:
          typeof directMarker?.catalogId === 'string' && directMarker.catalogId.trim()
            ? directMarker.catalogId.trim()
            : path.basename(dir),
        displayName: typeof directMarker?.name === 'string' && directMarker.name.trim() ? directMarker.name.trim() : undefined,
        isManagedDir,
      });
      if (direct) {
        out.push(direct);
        return;
      }
    }

    for (const entry of safeReaddir(dir)) {
      if (entry.startsWith('.')) continue;
      const full = path.join(dir, entry);
      const st = safeStat(full);
      if (!st) continue;
      if (st.isFile()) {
        const fileModel = inspectStandaloneFile(full, source);
        if (fileModel) out.push(fileModel);
      } else if (st.isDirectory()) {
        const nestedMarker = safeReadJson(path.join(full, '.thoughtdag-managed.json'));
        const nested = isStructuredModelDirectory(full)
          ? inspectModelDirectory({
              dir: full,
              source,
              modelId:
                typeof nestedMarker?.catalogId === 'string' && nestedMarker.catalogId.trim()
                  ? nestedMarker.catalogId.trim()
                  : entry,
              displayName: typeof nestedMarker?.name === 'string' && nestedMarker.name.trim() ? nestedMarker.name.trim() : undefined,
              isManagedDir,
            })
          : null;
        if (nested) {
          out.push(nested);
        } else {
          for (const sub of safeReaddir(full)) {
            if (sub.startsWith('.')) continue;
            const subPath = path.join(full, sub);
            const subSt = safeStat(subPath);
            if (!subSt) continue;
            if (subSt.isFile()) {
              const fm = inspectStandaloneFile(subPath, source);
              if (fm) out.push(fm);
            } else if (subSt.isDirectory()) {
              const deepMarker = safeReadJson(path.join(subPath, '.thoughtdag-managed.json'));
              const deepModel = inspectModelDirectory({
                dir: subPath,
                source,
                modelId:
                  typeof deepMarker?.catalogId === 'string' && deepMarker.catalogId.trim()
                    ? deepMarker.catalogId.trim()
                    : `${entry}/${sub}`,
                displayName:
                  typeof deepMarker?.name === 'string' && deepMarker.name.trim() ? deepMarker.name.trim() : undefined,
                isManagedDir,
              });
              if (deepModel) out.push(deepModel);
            }
          }
        }
      }
    }
  }

  async discover(ctx: ModelDiscoveryContext): Promise<ModelDiscoveryResult> {
    const models: DiscoveredLocalModel[] = [];
    const thoughtdagDir = ctx.pathOverrides?.thoughtdagModelsDir;
    if (thoughtdagDir) {
      this.scanRoot(thoughtdagDir, 'thoughtdag', models, ctx.isManagedDir);
    }

    const appRoots: Array<{ source: LocalModelSource; dir: string }> = ctx.pathOverrides?.knownAppDirs ?? [
      { source: 'openwhispr', dir: path.join(ctx.homeDir, '.cache', 'openwhispr', 'embedding-models') },
      { source: 'fastembed', dir: path.join(ctx.homeDir, '.cache', 'fastembed') },
      { source: 'nmem-rs', dir: path.join(ctx.homeDir, '.cache', 'nmem-rs', 'models') },
    ];

    for (const root of appRoots) {
      this.scanRoot(root.dir, root.source, models);
    }

    for (const sharedDir of ctx.sharedModelDirs) {
      this.scanRoot(sharedDir, 'shared-root', models, ctx.isManagedDir);
    }

    return { models };
  }
}

function normalizeSharedDirs(dirs: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Deep module discovering and classifying locally cached embedding models across
 * YOLO, HuggingFace Hub, ModelScope, Ollama, LM Studio, known desktop apps,
 * and user-configured shared root directories with zero-duplicate reuse.
 */
export class LocalModelRegistry {
  private vaultBasePath: string | null;
  private preferences: LocalModelsSettings;
  private env: Record<string, string | undefined>;
  private homeDir: string;
  private ollamaBaseUrl: string;
  private lmStudioBaseUrl: string;
  private serviceTimeoutMs: number;
  private pathOverrides?: LocalModelPathOverrides;
  private adapters: ModelDiscoveryAdapter[];
  private isManagedDir?: (dir: string) => boolean;
  private lastScannedAt: string | null = null;
  private lastDiscovered: DiscoveredLocalModel[] = [];
  private lastYoloRuntimeReady = false;
  private lastYoloRuntimeDir: string | null = null;

  constructor(opts?: LocalModelRegistryOptions) {
    this.vaultBasePath = opts?.vaultBasePath ?? null;
    const init = opts?.initialPreferences ?? {};
    this.preferences = {
      ...DEFAULT_LOCAL_MODELS_SETTINGS,
      ...init,
      sharedModelDirs: normalizeSharedDirs(init.sharedModelDirs ?? []),
    };
    this.env = opts?.env ?? (process.env as Record<string, string | undefined>);
    this.homeDir = opts?.homeDir ?? os.homedir();
    this.ollamaBaseUrl = opts?.ollamaBaseUrl ?? 'http://127.0.0.1:11434';
    this.lmStudioBaseUrl = opts?.lmStudioBaseUrl ?? 'http://127.0.0.1:1234';
    this.serviceTimeoutMs = opts?.serviceTimeoutMs ?? 1200;
    this.pathOverrides = opts?.pathOverrides;
    this.isManagedDir = opts?.isManagedDir;
    this.adapters = opts?.adapters ?? [
      new YoloCacheDiscoveryAdapter(),
      new HuggingFaceHubDiscoveryAdapter(),
      new ModelScopeDiscoveryAdapter(),
      new OllamaDiscoveryAdapter(),
      new LmStudioDiscoveryAdapter(),
      new KnownAppAndSharedRootAdapter(),
    ];
  }

  getPreferences(): LocalModelsSettings {
    return {
      ...this.preferences,
      sharedModelDirs: [...this.preferences.sharedModelDirs],
    };
  }

  updatePreferences(patch: Partial<LocalModelsSettings>): LocalModelsSettings {
    this.preferences = {
      ...this.preferences,
      ...patch,
      sharedModelDirs:
        patch.sharedModelDirs !== undefined
          ? normalizeSharedDirs(patch.sharedModelDirs)
          : [...this.preferences.sharedModelDirs],
    };
    return this.getPreferences();
  }

  setSharedModelDirs(dirs: string[]): string[] {
    this.preferences.sharedModelDirs = normalizeSharedDirs(dirs);
    return [...this.preferences.sharedModelDirs];
  }

  getCatalog(): CuratedEmbeddingModel[] {
    const reusable = this.lastDiscovered.filter((m) => m.category !== 'incompatible-format');
    return BASE_CURATED_CATALOG.map((item) => {
      const matched = reusable.filter((m) => m.canonicalFamily === item.canonicalFamily);
      const onnxMatch = matched.find((m) => m.category === 'onnx-reusable');
      const svcMatch = matched.find((m) => m.category === 'service-reusable');
      return {
        ...item,
        discoveredLocally: matched.length > 0,
        matchedLocalModelIds: matched.map((m) => m.id),
        matchedCategory: onnxMatch ? 'onnx-reusable' : svcMatch ? 'service-reusable' : null,
      };
    });
  }

  getSnapshot(): LocalModelsSnapshot {
    const reusable = this.lastDiscovered
      .filter((m) => m.category !== 'incompatible-format')
      .sort((a, b) => {
        const rank = (m: DiscoveredLocalModel) =>
          m.category === 'onnx-reusable' ? 0 : m.serviceOnline ? 1 : 2;
        return rank(a) - rank(b) || a.name.localeCompare(b.name);
      });
    const incompatible = this.lastDiscovered
      .filter((m) => m.category === 'incompatible-format')
      .sort((a, b) => a.name.localeCompare(b.name));

    return {
      scannedAt: this.lastScannedAt,
      reusable,
      incompatible,
      catalog: this.getCatalog(),
      sharedModelDirs: [...this.preferences.sharedModelDirs],
      downloadSource: this.preferences.downloadSource,
      customDownloadUrl: this.preferences.customDownloadUrl,
      downloadTarget: this.preferences.downloadTarget,
      preferredSharedDownloadDir: this.preferences.preferredSharedDownloadDir,
      device: this.preferences.device,
      selectedModelId: this.preferences.selectedModelId,
      localOnnxModelPath: this.preferences.localOnnxModelPath,
      yoloRuntimeReady: this.lastYoloRuntimeReady,
      yoloRuntimeDir: this.lastYoloRuntimeDir,
    };
  }

  async scanAll(opts?: { probeServices?: boolean; serviceTimeoutMs?: number }): Promise<LocalModelsSnapshot> {
    const ctx: ModelDiscoveryContext = {
      vaultBasePath: this.vaultBasePath,
      env: this.env,
      homeDir: this.homeDir,
      sharedModelDirs: [...this.preferences.sharedModelDirs],
      probeServices: opts?.probeServices ?? true,
      serviceTimeoutMs: opts?.serviceTimeoutMs ?? this.serviceTimeoutMs,
      ollamaBaseUrl: this.ollamaBaseUrl,
      lmStudioBaseUrl: this.lmStudioBaseUrl,
      pathOverrides: this.pathOverrides,
      isManagedDir: this.isManagedDir,
    };

    const results = await Promise.all(
      this.adapters.map(async (adapter) => {
        try {
          return await adapter.discover(ctx);
        } catch {
          return { models: [] } as ModelDiscoveryResult;
        }
      }),
    );

    const deduped = new Map<string, DiscoveredLocalModel>();
    let yoloReady = false;
    let yoloDir: string | null = null;

    for (const res of results) {
      if (res.yoloRuntimeReady) yoloReady = true;
      if (res.yoloRuntimeDir) yoloDir = res.yoloRuntimeDir;
      for (const m of res.models) {
        if (!deduped.has(m.id)) deduped.set(m.id, m);
      }
    }

    this.lastDiscovered = [...deduped.values()];
    this.lastYoloRuntimeReady = yoloReady;
    this.lastYoloRuntimeDir = yoloDir;
    this.lastScannedAt = new Date().toISOString();
    return this.getSnapshot();
  }

  async resolveRunnableTarget(modelRef: string): Promise<RunnableModelTarget | null> {
    const ref = modelRef.trim();
    if (!ref) return null;
    if (!this.lastScannedAt) {
      await this.scanAll();
    }

    const found =
      this.lastDiscovered.find((m) => m.id === ref) ??
      this.lastDiscovered.find((m) => m.modelId === ref) ??
      this.lastDiscovered.find((m) => m.localDir === ref);
    if (!found) return null;

    if (found.category === 'incompatible-format') {
      throw new Error(found.reason || `Model "${found.name}" (${found.formatLabel}) is incompatible with direct reuse.`);
    }

    if (found.category === 'onnx-reusable') {
      return {
        kind: 'onnx-reusable',
        model: found,
        localDir: found.localDir,
        onnxFile: found.onnxFile ?? '',
        tokenizerFile: found.tokenizerFile ?? path.join(found.localDir, 'tokenizer.json'),
        configFile: found.configFile ?? null,
        dimension: found.dimension,
        quantization: found.quantization,
        pooling: found.pooling ?? 'mean',
      };
    }

    const baseUrl = found.baseUrl ?? `${this.ollamaBaseUrl.replace(/\/+$/, '')}/v1`;
    const modelName = found.modelName ?? found.modelId;
    const online = Boolean(found.serviceOnline);
    const guidance = online
      ? `Connected to ${found.formatLabel} at ${baseUrl} using ${modelName}.`
      : found.source === 'ollama'
        ? `Offline Ollama model ${modelName} selected (${baseUrl}). Run "ollama serve" locally to activate vector indexing.`
        : `Offline ${found.formatLabel} model ${modelName} selected (${baseUrl}). Start the local server to activate vector indexing.`;

    return {
      kind: 'service-reusable',
      model: found,
      baseUrl,
      modelName,
      serviceOnline: online,
      guidance,
    };
  }
}
