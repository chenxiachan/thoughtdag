import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { OnnxRuntimeManager, WebGpuCapability } from './onnx-runtime-manager';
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
      if (!/\.(wasm|mjs|js)$/i.test(name)) continue;
      const full = path.join(wasmDir, name);
      if (!statSync(full).isFile()) continue;
      out[name] = safeReadFileBuffer(full);
    }
  } catch {
    /* ignore optional wasm asset read errors */
  }
  return out;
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
    throw new VaultSecurityError(503, 'ONNX Web Worker runtime entry.js is not installed');
  }
  if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL?.createObjectURL !== 'function') {
    throw new VaultSecurityError(501, 'Browser Web Worker API is unavailable in this runtime');
  }

  const entrySource = readFileSync(payload.entryFile, 'utf8');
  const wrappedSource = buildWorkerBootstrapSource(entrySource);
  const blobUrl = URL.createObjectURL(new Blob([wrappedSource], { type: 'text/javascript' }));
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
    const transferables: Transferable[] = [payload.onnxBuffer, payload.tokenizerBuffer];
    if (payload.configBuffer) transferables.push(payload.configBuffer);
    for (const buf of Object.values(payload.wasmBuffers)) {
      transferables.push(buf);
    }

    await rpc(
      'init',
      {
        modelId: payload.modelId,
        quantization: payload.quantization,
        pooling: payload.pooling,
        executionProvider: payload.executionProvider,
        dimension: payload.dimension,
        onnxBuffer: payload.onnxBuffer,
        tokenizerBuffer: payload.tokenizerBuffer,
        configBuffer: payload.configBuffer,
        wasmBuffers: payload.wasmBuffers,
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
      const result = (await rpc('embed', { texts, pooling: payload.pooling }, [], embedSignal)) as OnnxWorkerEmbedOutput;
      return result;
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
