import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { OnnxRuntimeKind, OnnxRuntimeManager, WebGpuCapability } from './onnx-runtime-manager';
import {
  VaultSecurityError,
  type EmbeddingEnginePort,
  type LocalModelDevice,
  type LocalModelPooling,
} from './types';

export const DEFAULT_ONNX_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

export interface OnnxRunnableTargetInput {
  modelId: string;
  name?: string;
  localDir: string;
  onnxFile: string;
  tokenizerFile: string;
  configFile: string | null;
  dimension: number | null;
  quantization: string;
  pooling: LocalModelPooling;
}

export interface OnnxWorkerInitPayload {
  modelId: string;
  localDir: string;
  onnxFile: string;
  tokenizerFile: string;
  configFile: string | null;
  quantization: string;
  pooling: LocalModelPooling;
  requestedDevice: LocalModelDevice;
  executionProvider: 'webgpu' | 'wasm';
  dimension: number | null;
  onnxBuffer: ArrayBuffer;
  tokenizerBuffer: ArrayBuffer;
  configBuffer: ArrayBuffer | null;
  entryFile: string | null;
  runtimeKind?: OnnxRuntimeKind | null;
  wasmDir: string | null;
  wasmBuffers: Record<string, ArrayBuffer>;
}

export interface OnnxTokenOutputItem {
  hiddenStates: Float32Array | number[];
  seqLen: number;
  hiddenDim: number;
  attentionMask?: ArrayLike<number>;
}

export interface OnnxWorkerEmbedOutput {
  embeddings?: Array<Float32Array | number[]>;
  tokenOutputs?: OnnxTokenOutputItem[];
}

export interface OnnxWorkerSession {
  embed(texts: string[], signal?: AbortSignal): Promise<OnnxWorkerEmbedOutput>;
  dispose(): Promise<void> | void;
}

export type OnnxWorkerSessionFactory = (
  payload: OnnxWorkerInitPayload,
  signal?: AbortSignal,
) => Promise<OnnxWorkerSession>;

export interface OnnxAdapterDiagnostics {
  id: string;
  modelId: string;
  requestedDevice: LocalModelDevice;
  effectiveExecutionProvider: 'webgpu' | 'wasm' | null;
  fallbackNotice: string | null;
  sessionActive: boolean;
  initCount: number;
  idleDisposeCount: number;
  dimension: number | null;
  pooling: LocalModelPooling;
  localDir: string;
}

export interface OnnxEmbeddingAdapterOptions {
  target: OnnxRunnableTargetInput;
  device: LocalModelDevice;
  runtimeManager?: OnnxRuntimeManager;
  idleTimeoutMs?: number;
  probeWebGpu?: () => Promise<WebGpuCapability>;
  sessionFactory?: OnnxWorkerSessionFactory;
}

/**
 * L2-normalize an embedding vector in float32 precision.
 */
export function l2NormalizeVector(raw: Float32Array | number[]): Float32Array {
  const out = new Float32Array(raw.length);
  let sumSq = 0;
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    sumSq += v * v;
  }
  const norm = sumSq > 0 ? Math.sqrt(sumSq) : 1;
  for (let i = 0; i < raw.length; i++) {
    out[i] = raw[i] / norm;
  }
  return out;
}

/**
 * Pool sequence token hidden states into a single sentence vector using mean, cls, or last-token pooling.
 */
export function poolTokenEmbeddings(
  hiddenStates: Float32Array | number[],
  seqLen: number,
  hiddenDim: number,
  attentionMask: ArrayLike<number> | undefined,
  pooling: LocalModelPooling,
): Float32Array {
  const safeSeq = Math.max(1, Math.floor(seqLen));
  const safeDim = Math.max(1, Math.floor(hiddenDim));
  const out = new Float32Array(safeDim);

  if (pooling === 'cls') {
    for (let d = 0; d < safeDim; d++) {
      out[d] = hiddenStates[d] ?? 0;
    }
    return out;
  }

  if (pooling === 'last-token') {
    let lastIdx = safeSeq - 1;
    if (attentionMask) {
      let found = -1;
      for (let t = 0; t < safeSeq; t++) {
        if ((attentionMask[t] ?? 0) > 0) found = t;
      }
      if (found >= 0) lastIdx = found;
    }
    const base = lastIdx * safeDim;
    for (let d = 0; d < safeDim; d++) {
      out[d] = hiddenStates[base + d] ?? 0;
    }
    return out;
  }

  // mean pooling over active attention mask tokens
  let activeCount = 0;
  for (let t = 0; t < safeSeq; t++) {
    const active = attentionMask ? (attentionMask[t] ?? 0) > 0 : true;
    if (!active) continue;
    activeCount++;
    const base = t * safeDim;
    for (let d = 0; d < safeDim; d++) {
      out[d] += hiddenStates[base + d] ?? 0;
    }
  }
  if (activeCount === 0) {
    for (let t = 0; t < safeSeq; t++) {
      const base = t * safeDim;
      for (let d = 0; d < safeDim; d++) {
        out[d] += hiddenStates[base + d] ?? 0;
      }
    }
    activeCount = safeSeq;
  }
  for (let d = 0; d < safeDim; d++) {
    out[d] /= activeCount;
  }
  return out;
}

/**
 * Strip Node `globalThis.process` inside the Web Worker so @huggingface/transformers and
 * onnxruntime-web strictly run on browser/WASM/WebGPU paths inside Obsidian Electron.
 */
export function buildWorkerBootstrapSource(entrySource: string): string {
  return [
    'try { delete globalThis.process; } catch {}',
    'try { if (typeof process !== "undefined") globalThis.process = undefined; } catch {}',
    entrySource,
  ].join('\n');
}

function bufferToStandaloneArrayBuffer(buf: Buffer): ArrayBuffer {
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return copy.buffer;
}

function safeReadFileBuffer(filePath: string): ArrayBuffer {
  const buf = readFileSync(filePath);
  return bufferToStandaloneArrayBuffer(buf);
}

function collectWasmBuffers(wasmDir: string | null): Record<string, ArrayBuffer> {
  const out: Record<string, ArrayBuffer> = {};
  if (!wasmDir || !existsSync(wasmDir)) return out;
  try {
    for (const name of readdirSync(wasmDir)) {
      const lower = name.toLowerCase();
      if (lower === 'entry.js' || lower === 'transformers.min.js') continue;
      if (!lower.endsWith('.wasm') && !(lower.startsWith('ort-') && /\.(mjs|js)$/.test(lower))) continue;
      const full = path.join(wasmDir, name);
      if (!statSync(full).isFile()) continue;
      out[name] = safeReadFileBuffer(full);
    }
  } catch {
    /* ignore optional wasm asset read errors */
  }
  return out;
}

interface YoloRuntimeSession {
  embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]>;
  dispose(): Promise<void>;
}

interface YoloRuntimeComponentInstance {
  probeEnvironment(): { ok: boolean; reason?: string; webgpu?: boolean; threads?: number };
  createSession(opts: {
    loadWasm: (assetName: string, signal?: AbortSignal) => Promise<Uint8Array>;
    loadModelFile: (relPath: string, signal?: AbortSignal) => Promise<Uint8Array>;
    spec: {
      dimension: number;
      pooling: LocalModelPooling;
      normalize: boolean;
      maxTokens: number;
      dtype: 'fp16' | 'q8';
    };
    device: 'webgpu' | 'wasm';
    signal?: AbortSignal;
  }): Promise<YoloRuntimeSession>;
  dispose(): Promise<void>;
}

interface YoloRuntimeComponentDescriptor {
  id: string;
  create(): YoloRuntimeComponentInstance;
}

interface PreparedOnnxModelBundle {
  files: Map<string, Uint8Array>;
  spec: {
    dimension: number;
    pooling: LocalModelPooling;
    normalize: boolean;
    maxTokens: number;
    dtype: 'fp16' | 'q8';
  };
}

function parseJsonBufferSafe(buf: ArrayBuffer | null): Record<string, unknown> | null {
  if (!buf) return null;
  try {
    const raw = Buffer.from(buf).toString('utf8');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readOptionalDiskJson(filePath: string): { bytes: Uint8Array; json: Record<string, unknown> | null } | null {
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return null;
    const raw = readFileSync(filePath);
    let parsed: Record<string, unknown> | null = null;
    try {
      const obj = JSON.parse(raw.toString('utf8')) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
    return { bytes: new Uint8Array(raw), json: parsed };
  } catch {
    return null;
  }
}

function extractNumericField(obj: Record<string, unknown> | null, keys: string[]): number | null {
  if (!obj) return null;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.round(v);
  }
  return null;
}

function detectModelFamily(
  modelId: string,
  configJson: Record<string, unknown> | null,
  tokenizerJson: Record<string, unknown> | null,
): 'xlm-roberta' | 'qwen3' | 'bert' {
  const mt = typeof configJson?.model_type === 'string' ? configJson.model_type.toLowerCase() : '';
  if (mt.includes('xlm-roberta') || /bge-m3/i.test(modelId)) return 'xlm-roberta';
  if (mt.includes('qwen3') || /qwen3/i.test(modelId)) return 'qwen3';
  const added = Array.isArray(tokenizerJson?.added_tokens) ? tokenizerJson.added_tokens : [];
  if (added.some((t) => t && typeof t === 'object' && (t as { content?: unknown }).content === '<s>')) {
    return 'xlm-roberta';
  }
  return 'bert';
}

function buildPreparedModelBundle(payload: OnnxWorkerInitPayload): PreparedOnnxModelBundle {
  const files = new Map<string, Uint8Array>();
  const configJson = parseJsonBufferSafe(payload.configBuffer);
  const tokenizerJson = parseJsonBufferSafe(payload.tokenizerBuffer);
  const tokCfgDisk = payload.localDir ? readOptionalDiskJson(path.join(payload.localDir, 'tokenizer_config.json')) : null;
  const specialTokDisk = payload.localDir ? readOptionalDiskJson(path.join(payload.localDir, 'special_tokens_map.json')) : null;

  const family = detectModelFamily(payload.modelId, configJson, tokenizerJson);
  const dimension =
    (typeof payload.dimension === 'number' && Number.isFinite(payload.dimension) && payload.dimension > 0
      ? Math.round(payload.dimension)
      : null) ??
    extractNumericField(configJson, ['hidden_size', 'd_model', 'dim', 'n_embd', 'embedding_size']) ??
    384;

  const rawMaxLen =
    extractNumericField(tokCfgDisk?.json ?? null, ['model_max_length']) ??
    extractNumericField(configJson, ['max_position_embeddings']) ??
    512;
  const maxTokens = Math.max(64, Math.min(2048, rawMaxLen));

  const vocabObj =
    tokenizerJson?.model && typeof tokenizerJson.model === 'object'
      ? (tokenizerJson.model as { vocab?: unknown }).vocab
      : null;
  const inferredVocabSize =
    vocabObj && typeof vocabObj === 'object' && !Array.isArray(vocabObj)
      ? Math.max(1000, Object.keys(vocabObj).length)
      : Array.isArray(vocabObj)
        ? Math.max(1000, vocabObj.length)
        : undefined;

  if (payload.configBuffer) {
    files.set('config.json', new Uint8Array(payload.configBuffer));
  } else {
    const synthCfg =
      family === 'xlm-roberta'
        ? {
            model_type: 'xlm-roberta',
            architectures: ['XLMRobertaModel'],
            hidden_size: dimension,
            max_position_embeddings: 8194,
            type_vocab_size: 1,
            ...(inferredVocabSize ? { vocab_size: inferredVocabSize } : {}),
          }
        : family === 'qwen3'
          ? {
              model_type: 'qwen3',
              architectures: ['Qwen3Model'],
              hidden_size: dimension,
              max_position_embeddings: 32768,
            }
          : {
              model_type: 'bert',
              architectures: ['BertModel'],
              hidden_size: dimension,
              max_position_embeddings: 512,
              type_vocab_size: 2,
              ...(inferredVocabSize ? { vocab_size: inferredVocabSize } : {}),
            };
    files.set('config.json', Buffer.from(JSON.stringify(synthCfg), 'utf8'));
  }

  files.set('tokenizer.json', new Uint8Array(payload.tokenizerBuffer));

  if (tokCfgDisk) {
    files.set('tokenizer_config.json', tokCfgDisk.bytes);
  } else {
    const synthTokCfg =
      family === 'xlm-roberta'
        ? {
            tokenizer_class: 'XLMRobertaTokenizer',
            model_max_length: maxTokens,
            bos_token: '<s>',
            cls_token: '<s>',
            eos_token: '</s>',
            sep_token: '</s>',
            pad_token: '<pad>',
            unk_token: '<unk>',
            mask_token: '<mask>',
          }
        : family === 'qwen3'
          ? {
              tokenizer_class: 'Qwen2Tokenizer',
              model_max_length: maxTokens,
            }
          : {
              tokenizer_class: 'BertTokenizer',
              model_max_length: maxTokens,
              do_lower_case: true,
              cls_token: '[CLS]',
              sep_token: '[SEP]',
              pad_token: '[PAD]',
              unk_token: '[UNK]',
              mask_token: '[MASK]',
            };
    files.set('tokenizer_config.json', Buffer.from(JSON.stringify(synthTokCfg), 'utf8'));
  }

  if (specialTokDisk) {
    files.set('special_tokens_map.json', specialTokDisk.bytes);
  }

  const onnxBase = path.basename(payload.onnxFile || '').toLowerCase();
  const isFp16 = payload.quantization === 'fp16' || onnxBase.includes('fp16');
  const dtype: 'fp16' | 'q8' = isFp16 ? 'fp16' : 'q8';
  const virtualOnnxKey = isFp16 ? 'onnx/model_fp16.onnx' : 'onnx/model_quantized.onnx';
  files.set(virtualOnnxKey, new Uint8Array(payload.onnxBuffer));

  const externalDataCandidates = [
    payload.onnxFile ? `${payload.onnxFile}_data` : '',
    payload.localDir ? path.join(payload.localDir, `${virtualOnnxKey}_data`) : '',
  ].filter(Boolean);
  for (const dataPath of externalDataCandidates) {
    try {
      if (existsSync(dataPath) && statSync(dataPath).isFile()) {
        files.set(`${virtualOnnxKey}_data`, new Uint8Array(readFileSync(dataPath)));
        break;
      }
    } catch {
      /* ignore optional external data errors */
    }
  }

  return {
    files,
    spec: {
      dimension,
      pooling: payload.pooling,
      normalize: true,
      maxTokens,
      dtype,
    },
  };
}

let yoloRegisterChain: Promise<void> = Promise.resolve();

async function loadYoloComponentDescriptor(
  entrySource: string,
  signal?: AbortSignal,
): Promise<YoloRuntimeComponentDescriptor> {
  const run = async (): Promise<YoloRuntimeComponentDescriptor> => {
    if (signal?.aborted) {
      throw new VaultSecurityError(499, 'YOLO component load aborted');
    }
    const g = globalThis as Record<string, unknown>;
    const hookKey = '__yolo_register_runtime_component__';
    const hadHook = Object.prototype.hasOwnProperty.call(g, hookKey);
    const prevHook = g[hookKey];
    let captured: YoloRuntimeComponentDescriptor | null = null;
    let regCount = 0;

    g[hookKey] = (desc: unknown) => {
      regCount++;
      const d = desc as Partial<YoloRuntimeComponentDescriptor> | null;
      if (!d || d.id !== 'embedding-engine' || typeof d.create !== 'function') {
        throw new Error('Invalid YOLO embedding-engine runtime component descriptor');
      }
      captured = d as YoloRuntimeComponentDescriptor;
    };

    try {
      let evalSucceeded = false;
      try {
        const fn = new Function(entrySource) as () => void;
        fn();
        evalSucceeded = true;
      } catch (evalErr) {
        if (typeof document === 'undefined' || !document.head || typeof Blob === 'undefined' || typeof URL?.createObjectURL !== 'function') {
          throw evalErr;
        }
      }

      if (!evalSucceeded) {
        const blobUrl = URL.createObjectURL(new Blob([entrySource], { type: 'text/javascript' }));
        const script = document.createElement('script');
        try {
          await new Promise<void>((resolve, reject) => {
            script.src = blobUrl;
            script.onload = () => resolve();
            script.onerror = () => reject(new Error('Failed to load YOLO runtime component script'));
            document.head.appendChild(script);
          });
        } finally {
          script.remove();
          try {
            URL.revokeObjectURL(blobUrl);
          } catch {
            /* ignore */
          }
        }
      }

      if (regCount !== 1 || !captured) {
        throw new Error('YOLO runtime entry.js did not register embedding-engine component');
      }
      return captured;
    } finally {
      if (hadHook) g[hookKey] = prevHook;
      else delete g[hookKey];
    }
  };

  const next = yoloRegisterChain.then(run, run);
  yoloRegisterChain = next.then(() => undefined, () => undefined);
  return next;
}

async function createYoloComponentOnnxSession(
  payload: OnnxWorkerInitPayload,
  entrySource: string,
  signal?: AbortSignal,
): Promise<OnnxWorkerSession> {
  const bundle = buildPreparedModelBundle(payload);
  const descriptor = await loadYoloComponentDescriptor(entrySource, signal);
  const component = descriptor.create();

  try {
    const probe = component.probeEnvironment();
    if (!probe?.ok) {
      throw new VaultSecurityError(501, `YOLO embedding runtime environment unsupported: ${probe?.reason || 'unknown'}`);
    }

    const session = await component.createSession({
      device: payload.executionProvider,
      signal,
      spec: bundle.spec,
      loadWasm: async (assetName: string) => {
        const buf = payload.wasmBuffers[assetName];
        if (!buf) {
          throw new VaultSecurityError(404, `Missing YOLO runtime WASM asset: ${assetName}`);
        }
        return new Uint8Array(buf.slice(0));
      },
      loadModelFile: async (relPath: string) => {
        const bytes = bundle.files.get(relPath);
        if (!bytes) {
          throw new VaultSecurityError(404, `Optional/missing model file: ${relPath}`);
        }
        return new Uint8Array(bytes);
      },
    });

    return {
      embed: async (texts: string[], embedSignal?: AbortSignal) => {
        const vectors = await session.embed(texts, embedSignal);
        return { embeddings: vectors };
      },
      dispose: async () => {
        await Promise.resolve(session.dispose()).catch(() => {});
        await Promise.resolve(component.dispose()).catch(() => {});
      },
    };
  } catch (err) {
    await Promise.resolve(component.dispose()).catch(() => {});
    throw err;
  }
}

/**
 * Build the self-contained module Web Worker source for ThoughtDAG-managed `@huggingface/transformers` ESM runtimes.
 */
export function buildStandaloneTransformersWorkerSource(): string {
  const body = [
    'let tfMod = null;',
    'let tokenizer = null;',
    'let model = null;',
    'let activeSpec = null;',
    'const blobUrls = [];',
    'function resolveCacheKey(rawUrl, keys) {',
    '  const clean = String(rawUrl || "").split("#", 1)[0].split("?", 1)[0];',
    '  let decoded = clean;',
    '  try { decoded = decodeURIComponent(clean); } catch {}',
    '  for (const k of keys) {',
    '    if (decoded === k || decoded.endsWith("/" + k)) return k;',
    '  }',
    '  return undefined;',
    '}',
    'function findWasmAsset(wasmBuffers, suffix) {',
    '  for (const [k, v] of Object.entries(wasmBuffers || {})) {',
    '    if (k.toLowerCase().endsWith(suffix)) return v;',
    '  }',
    '  return null;',
    '}',
    'self.onmessage = async (ev) => {',
    '  const msg = ev.data || {};',
    '  const id = msg.id;',
    '  try {',
    '    if (msg.type === "init") {',
    '      const tfBlob = new Blob([msg.transformersBuffer], { type: "text/javascript" });',
    '      const tfUrl = URL.createObjectURL(tfBlob);',
    '      blobUrls.push(tfUrl);',
    '      tfMod = await import(tfUrl);',
    '      const fileMap = new Map(Object.entries(msg.modelFiles || {}).map(([k, buf]) => [k, new Uint8Array(buf)]));',
    '      const env = tfMod.env;',
    '      env.allowRemoteModels = false;',
    '      env.allowLocalModels = true;',
    '      env.useBrowserCache = false;',
    '      env.useFSCache = false;',
    '      env.useFS = false;',
    '      env.useCustomCache = true;',
    '      env.customCache = {',
    '        async match(req) {',
    '          const url = typeof req === "string" ? req : req.url;',
    '          const key = resolveCacheKey(url, fileMap.keys());',
    '          if (!key) return undefined;',
    '          const bytes = fileMap.get(key);',
    '          return bytes ? new Response(bytes) : undefined;',
    '        },',
    '        async put() {},',
    '      };',
    '      const mjsBuf = findWasmAsset(msg.wasmBuffers, ".mjs");',
    '      const wasmBuf = findWasmAsset(msg.wasmBuffers, ".wasm");',
    '      if (!mjsBuf || !wasmBuf) throw new Error("Missing ORT JSEP WASM runtime assets");',
    '      const mjsUrl = URL.createObjectURL(new Blob([mjsBuf], { type: "text/javascript" }));',
    '      const wasmUrl = URL.createObjectURL(new Blob([wasmBuf], { type: "application/wasm" }));',
    '      blobUrls.push(mjsUrl, wasmUrl);',
    '      if (env.backends && env.backends.onnx && env.backends.onnx.wasm) {',
    '        env.backends.onnx.wasm.wasmPaths = { mjs: mjsUrl, wasm: wasmUrl };',
    '        env.backends.onnx.wasm.proxy = false;',
    '        env.backends.onnx.wasm.simd = true;',
    '        env.backends.onnx.wasm.numThreads = globalThis.crossOriginIsolated === true ? Math.max(1, Math.min(4, navigator.hardwareConcurrency || 1)) : 1;',
    '      }',
    '      activeSpec = msg.spec || { pooling: "mean", maxTokens: 512, dtype: "q8" };',
    '      const modelId = "thoughtdag-local-embedding";',
    '      tokenizer = await tfMod.AutoTokenizer.from_pretrained(modelId);',
    '      model = await tfMod.AutoModel.from_pretrained(modelId, { device: msg.executionProvider || "wasm", dtype: activeSpec.dtype || "q8" });',
    '      self.postMessage({ id, ok: true, result: { ready: true } });',
    '      return;',
    '    }',
    '    if (msg.type === "embed") {',
    '      if (!tokenizer || !model || !tfMod) throw new Error("Transformers ONNX worker is not initialized");',
    '      const texts = Array.isArray(msg.texts) ? msg.texts : [];',
    '      const maxLen = (msg.maxTokens || activeSpec?.maxTokens || 512);',
    '      const pooling = msg.pooling || activeSpec?.pooling || "mean";',
    '      const encoded = tokenizer([...texts], { padding: true, truncation: true, max_length: maxLen });',
    '      const out = await model(encoded);',
    '      let tensor = out.last_hidden_state ?? out.token_embeddings ?? out.logits ?? out.sentence_embedding;',
    '      if (!tensor) throw new Error("ONNX model produced no usable embedding tensor");',
    '      if (Array.isArray(tensor.dims) && tensor.dims.length === 3) {',
    '        if (pooling === "mean") tensor = tfMod.mean_pooling(tensor, encoded.attention_mask);',
    '        else if (pooling === "last-token") tensor = tensor.slice(null, -1);',
    '        else tensor = tensor.slice(null, 0);',
    '      }',
    '      tensor = tensor.normalize(2, -1);',
    '      const rows = tensor.tolist();',
    '      const buffers = rows.map((row) => Float32Array.from(row).buffer);',
    '      self.postMessage({ id, ok: true, result: { vectors: buffers } }, buffers);',
    '      return;',
    '    }',
    '    if (msg.type === "dispose") {',
    '      try { if (model && typeof model.dispose === "function") await model.dispose(); } catch {}',
    '      model = null;',
    '      tokenizer = null;',
    '      for (const u of blobUrls.splice(0)) { try { URL.revokeObjectURL(u); } catch {} }',
    '      self.postMessage({ id, ok: true, result: { disposed: true } });',
    '      return;',
    '    }',
    '    throw new Error("Unsupported ONNX worker command: " + String(msg.type));',
    '  } catch (err) {',
    '    self.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });',
    '  }',
    '};',
  ].join('\n');
  return buildWorkerBootstrapSource(body);
}

async function createStandaloneTransformersWorkerSession(
  payload: OnnxWorkerInitPayload,
  signal?: AbortSignal,
): Promise<OnnxWorkerSession> {
  if (!payload.entryFile || !existsSync(payload.entryFile)) {
    throw new VaultSecurityError(503, 'ThoughtDAG transformers.min.js runtime is not installed');
  }
  if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL?.createObjectURL !== 'function') {
    throw new VaultSecurityError(501, 'Browser Web Worker API is unavailable in this runtime');
  }
  const bundle = buildPreparedModelBundle(payload);
  const transformersBuffer = safeReadFileBuffer(payload.entryFile);
  const modelFilesRecord: Record<string, ArrayBuffer> = {};
  const transferables: Transferable[] = [transformersBuffer];

  for (const [k, bytes] of bundle.files.entries()) {
    const ab = new Uint8Array(bytes).buffer;
    modelFilesRecord[k] = ab;
    transferables.push(ab);
  }
  const wasmBuffersRecord: Record<string, ArrayBuffer> = {};
  for (const [k, buf] of Object.entries(payload.wasmBuffers)) {
    const ab = new Uint8Array(buf).buffer;
    wasmBuffersRecord[k] = ab;
    transferables.push(ab);
  }

  const workerSource = buildStandaloneTransformersWorkerSource();
  const blobUrl = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
  const worker = new Worker(blobUrl, { type: 'module' });

  let reqSeq = 1;
  const pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();
  let disposed = false;

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    for (const [, waiter] of pending) {
      waiter.reject(new Error('ONNX worker disposed'));
    }
    pending.clear();
    try {
      worker.terminate();
    } catch {
      /* ignore */
    }
    try {
      URL.revokeObjectURL(blobUrl);
    } catch {
      /* ignore */
    }
  };

  worker.onmessage = (ev: MessageEvent) => {
    const data = ev.data as { id?: number; ok?: boolean; error?: string; result?: unknown } | undefined;
    if (!data || typeof data.id !== 'number') return;
    const waiter = pending.get(data.id);
    if (!waiter) return;
    pending.delete(data.id);
    if (data.ok) waiter.resolve(data.result);
    else waiter.reject(new Error(data.error || 'ONNX worker execution error'));
  };

  worker.onerror = (ev: ErrorEvent) => {
    const err = new Error(ev.message || 'ONNX worker error');
    for (const [, waiter] of pending) {
      waiter.reject(err);
    }
    pending.clear();
  };

  const rpc = (type: string, body: Record<string, unknown>, transfer: Transferable[] = [], rpcSignal?: AbortSignal) => {
    if (disposed) return Promise.reject(new Error('ONNX worker already disposed'));
    if (rpcSignal?.aborted) return Promise.reject(new Error('ONNX embed aborted'));
    const id = reqSeq++;
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        pending.delete(id);
        reject(new Error('ONNX embed aborted'));
      };
      rpcSignal?.addEventListener('abort', onAbort, { once: true });
      pending.set(id, {
        resolve: (val) => {
          rpcSignal?.removeEventListener('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          rpcSignal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });
      worker.postMessage({ id, type, ...body }, transfer);
    });
  };

  try {
    await rpc(
      'init',
      {
        modelId: payload.modelId,
        executionProvider: payload.executionProvider,
        spec: bundle.spec,
        transformersBuffer,
        modelFiles: modelFilesRecord,
        wasmBuffers: wasmBuffersRecord,
      },
      transferables,
      signal,
    );
  } catch (err) {
    cleanup();
    throw err;
  }

  return {
    embed: async (texts: string[], embedSignal?: AbortSignal) => {
      const res = (await rpc(
        'embed',
        { texts, pooling: bundle.spec.pooling, maxTokens: bundle.spec.maxTokens },
        [],
        embedSignal,
      )) as { vectors?: ArrayBuffer[] };
      const buffers = Array.isArray(res?.vectors) ? res.vectors : [];
      return {
        embeddings: buffers.map((ab) => new Float32Array(ab)),
      };
    },
    dispose: () => {
      try {
        worker.postMessage({ id: reqSeq++, type: 'dispose' });
      } catch {
        /* ignore */
      }
      cleanup();
    },
  };
}

async function defaultProbeWebGpu(): Promise<WebGpuCapability> {
  try {
    const nav = globalThis.navigator as {
      gpu?: { requestAdapter?: () => Promise<{ features?: { has?: (feat: string) => boolean } } | null> };
    } | undefined;
    if (!nav?.gpu?.requestAdapter) return { supported: false, shaderF16: false };
    const adapter = await nav.gpu.requestAdapter();
    if (!adapter) return { supported: false, shaderF16: false };
    return { supported: true, shaderF16: Boolean(adapter.features?.has?.('shader-f16')) };
  } catch {
    return { supported: false, shaderF16: false };
  }
}

export async function createBrowserOnnxWorkerSession(
  payload: OnnxWorkerInitPayload,
  signal?: AbortSignal,
): Promise<OnnxWorkerSession> {
  if (signal?.aborted) {
    throw new VaultSecurityError(499, 'ONNX worker initialization aborted');
  }
  if (!payload.entryFile || !existsSync(payload.entryFile)) {
    throw new VaultSecurityError(503, 'ONNX Web Worker runtime entry is not installed');
  }

  const baseName = path.basename(payload.entryFile).toLowerCase();
  if (payload.runtimeKind === 'transformers-esm' || baseName === 'transformers.min.js') {
    return createStandaloneTransformersWorkerSession(payload, signal);
  }

  const entrySource = readFileSync(payload.entryFile, 'utf8');
  if (payload.runtimeKind === 'yolo-component' || entrySource.includes('__yolo_register_runtime_component__')) {
    return createYoloComponentOnnxSession(payload, entrySource, signal);
  }

  throw new VaultSecurityError(
    500,
    'Unsupported ONNX runtime entry format; reinstall ThoughtDAG runtime or reuse YOLO runtime',
  );
}

/**
 * Deep module implementing `EmbeddingEnginePort` for zero-byte in-place local ONNX models:
 * reads original ONNX + tokenizer + config strictly read-only from external or managed folders,
 * isolates execution inside a Web Worker with GPU -> WASM automatic fallback,
 * applies pooling + L2 normalization, and releases memory/VRAM after an idle TTL.
 */
export class OnnxEmbeddingAdapter implements EmbeddingEnginePort {
  readonly id: string;

  private target: OnnxRunnableTargetInput;
  private device: LocalModelDevice;
  private runtimeManager?: OnnxRuntimeManager;
  private idleTimeoutMs: number;
  private probeWebGpuFn: () => Promise<WebGpuCapability>;
  private sessionFactory: OnnxWorkerSessionFactory;

  private session: OnnxWorkerSession | null = null;
  private initPromise: Promise<OnnxWorkerSession> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeEmbeds = 0;
  private disposed = false;

  private effectiveExecutionProvider: 'webgpu' | 'wasm' | null = null;
  private fallbackNotice: string | null = null;
  private detectedDimension: number | null;
  private initCount = 0;
  private idleDisposeCount = 0;

  constructor(opts: OnnxEmbeddingAdapterOptions) {
    this.target = { ...opts.target };
    this.device = opts.device;
    this.runtimeManager = opts.runtimeManager;
    this.idleTimeoutMs = Math.max(20, opts.idleTimeoutMs ?? DEFAULT_ONNX_IDLE_TIMEOUT_MS);
    this.probeWebGpuFn = opts.probeWebGpu ?? (() => (this.runtimeManager ? this.runtimeManager.probeWebGpu() : defaultProbeWebGpu()));
    this.sessionFactory = opts.sessionFactory ?? createBrowserOnnxWorkerSession;
    this.detectedDimension = opts.target.dimension;
    this.id = `onnx::${opts.target.modelId}::${opts.target.quantization || 'auto'}::${opts.device}`;
  }

  getDimension(): number | null {
    return this.detectedDimension;
  }

  getDiagnostics(): OnnxAdapterDiagnostics {
    return {
      id: this.id,
      modelId: this.target.modelId,
      requestedDevice: this.device,
      effectiveExecutionProvider: this.effectiveExecutionProvider,
      fallbackNotice: this.fallbackNotice,
      sessionActive: this.session !== null,
      initCount: this.initCount,
      idleDisposeCount: this.idleDisposeCount,
      dimension: this.detectedDimension,
      pooling: this.target.pooling,
      localDir: this.target.localDir,
    };
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private touchIdleTimer(): void {
    this.clearIdleTimer();
    if (this.disposed || !this.session || this.activeEmbeds > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.activeEmbeds === 0 && this.session) {
        void this.releaseSessionForIdle();
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private async releaseSessionForIdle(): Promise<void> {
    const s = this.session;
    if (!s) return;
    this.session = null;
    this.initPromise = null;
    this.idleDisposeCount++;
    await Promise.resolve(s.dispose()).catch(() => {});
  }

  private readInPlaceBuffers(): {
    onnxBuffer: ArrayBuffer;
    tokenizerBuffer: ArrayBuffer;
    configBuffer: ArrayBuffer | null;
    entryFile: string | null;
    wasmDir: string | null;
    wasmBuffers: Record<string, ArrayBuffer>;
  } {
    if (!this.target.onnxFile || !existsSync(this.target.onnxFile) || !statSync(this.target.onnxFile).isFile()) {
      throw new VaultSecurityError(404, `Local ONNX weights not found: ${this.target.onnxFile}`);
    }
    if (!this.target.tokenizerFile || !existsSync(this.target.tokenizerFile) || !statSync(this.target.tokenizerFile).isFile()) {
      throw new VaultSecurityError(404, `Local tokenizer.json not found: ${this.target.tokenizerFile}`);
    }

    const onnxBuffer = safeReadFileBuffer(this.target.onnxFile);
    const tokenizerBuffer = safeReadFileBuffer(this.target.tokenizerFile);
    const configBuffer =
      this.target.configFile && existsSync(this.target.configFile) && statSync(this.target.configFile).isFile()
        ? safeReadFileBuffer(this.target.configFile)
        : null;

    return {
      onnxBuffer,
      tokenizerBuffer,
      configBuffer,
      entryFile: null,
      wasmDir: null,
      wasmBuffers: {},
    };
  }

  private async ensureSession(signal?: AbortSignal): Promise<OnnxWorkerSession> {
    if (this.disposed) {
      throw new VaultSecurityError(409, 'ONNX embedding adapter has been disposed');
    }
    if (this.session) return this.session;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const runtimeStatus = this.runtimeManager
        ? await this.runtimeManager.getStatus({ probeGpu: false })
        : null;
      const runtimeReady = runtimeStatus?.ready ?? false;
      if (this.sessionFactory === createBrowserOnnxWorkerSession && (!runtimeReady || !runtimeStatus?.entryFile)) {
        throw new VaultSecurityError(
          503,
          'Local ONNX embedding runtime is not installed. Install runtime or reuse YOLO runtime first.',
        );
      }

      let preferredProvider: 'webgpu' | 'wasm' = 'wasm';
      if (this.device === 'gpu') {
        const gpu = await this.probeWebGpuFn();
        if (gpu.supported) {
          preferredProvider = 'webgpu';
          this.fallbackNotice = null;
        } else {
          preferredProvider = 'wasm';
          this.fallbackNotice = 'WebGPU unavailable on this device; automatically fell back to CPU/WASM.';
        }
      } else {
        this.fallbackNotice = null;
      }

      const buildPayload = (provider: 'webgpu' | 'wasm'): OnnxWorkerInitPayload => {
        const buffers = this.readInPlaceBuffers();
        const wasmDir = runtimeStatus?.wasmDir ?? null;
        return {
          modelId: this.target.modelId,
          localDir: this.target.localDir,
          onnxFile: this.target.onnxFile,
          tokenizerFile: this.target.tokenizerFile,
          configFile: this.target.configFile,
          quantization: this.target.quantization,
          pooling: this.target.pooling,
          requestedDevice: this.device,
          executionProvider: provider,
          dimension: this.detectedDimension,
          onnxBuffer: buffers.onnxBuffer,
          tokenizerBuffer: buffers.tokenizerBuffer,
          configBuffer: buffers.configBuffer,
          entryFile: runtimeStatus?.entryFile ?? null,
          runtimeKind: runtimeStatus?.runtimeKind ?? null,
          wasmDir,
          wasmBuffers: collectWasmBuffers(wasmDir),
        };
      };

      let created: OnnxWorkerSession;
      if (preferredProvider === 'webgpu') {
        try {
          created = await this.sessionFactory(buildPayload('webgpu'), signal);
          this.effectiveExecutionProvider = 'webgpu';
        } catch (gpuErr) {
          if (signal?.aborted) throw gpuErr;
          const reason = gpuErr instanceof Error ? gpuErr.message : String(gpuErr);
          this.fallbackNotice = `WebGPU initialization failed (${reason}); seamlessly fell back to CPU/WASM.`;
          created = await this.sessionFactory(buildPayload('wasm'), signal);
          this.effectiveExecutionProvider = 'wasm';
        }
      } else {
        created = await this.sessionFactory(buildPayload('wasm'), signal);
        this.effectiveExecutionProvider = 'wasm';
      }

      this.session = created;
      this.initCount++;
      return created;
    })();

    try {
      return await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  async embed(texts: string[], opts?: { signal?: AbortSignal }): Promise<Float32Array[]> {
    if (!Array.isArray(texts) || texts.length === 0) return [];
    if (opts?.signal?.aborted) {
      throw new VaultSecurityError(499, 'ONNX embedding aborted');
    }

    this.clearIdleTimer();
    this.activeEmbeds++;
    try {
      const session = await this.ensureSession(opts?.signal);
      const rawOutput = await session.embed(texts, opts?.signal);

      let vectors: Float32Array[];
      if (Array.isArray(rawOutput.tokenOutputs)) {
        vectors = rawOutput.tokenOutputs.map((item) => {
          const pooled = poolTokenEmbeddings(
            item.hiddenStates,
            item.seqLen,
            item.hiddenDim,
            item.attentionMask,
            this.target.pooling,
          );
          return l2NormalizeVector(pooled);
        });
      } else if (Array.isArray(rawOutput.embeddings)) {
        vectors = rawOutput.embeddings.map((vec) => l2NormalizeVector(vec));
      } else {
        throw new Error('ONNX worker returned neither embeddings nor tokenOutputs');
      }

      if (vectors.length !== texts.length) {
        throw new Error(`ONNX embedding count mismatch: expected ${texts.length}, got ${vectors.length}`);
      }
      if (vectors[0] && vectors[0].length > 0 && !this.detectedDimension) {
        this.detectedDimension = vectors[0].length;
      }
      return vectors;
    } finally {
      this.activeEmbeds = Math.max(0, this.activeEmbeds - 1);
      this.touchIdleTimer();
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    const s = this.session;
    this.session = null;
    this.initPromise = null;
    if (s) {
      await Promise.resolve(s.dispose()).catch(() => {});
    }
  }
}
