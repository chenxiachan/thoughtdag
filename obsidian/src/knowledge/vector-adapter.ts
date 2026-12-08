import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { stripFrontmatter } from './lexical-adapter';
import { assertWithinVaultRoot } from './path-guard';
import type { PdfPageText, PdfTextExtractor } from './pdf-extractor';
import { classifyNoteWithContent, isPathIgnoredByPolicy } from './policy-filter';
import {
  DEFAULT_POLICY_CONFIG,
  type EmbeddingConfig,
  type EmbeddingEnginePort,
  type RawSearchCandidate,
  type RetrievalAdapter,
  type VaultHostPort,
  type VaultPolicyConfig,
} from './types';

export interface MarkdownChunk {
  chunkIndex: number;
  text: string;
  startLine: number;
  endLine: number;
  page?: number;
  contentHash: string;
}

interface StoredVectorChunk {
  id: string;
  path: string;
  model: string;
  mtime: number;
  chunkIndex: number;
  startLine: number;
  endLine: number;
  page?: number;
  contentHash: string;
  snippet: string;
  vector: Float32Array;
}

interface QuantizedEntry {
  id: string;
  path: string;
  q: Int8Array;
  scale: number;
}

interface VectorStorePort {
  loadAll(model: string): Promise<StoredVectorChunk[]>;
  replaceForPath(relPath: string, model: string, chunks: StoredVectorChunk[]): Promise<void>;
  deleteForPath(relPath: string): Promise<void>;
  clearAll(): Promise<void>;
}

const SEPARATORS = ['\n## ', '\n### ', '\n#### ', '\n##### ', '\n###### ', '\n```\n', '\n---\n', '\n\n', '\n', ' ', ''];

function l2Normalize(raw: number[] | Float32Array): Float32Array {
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

function quantizeInt8(vec: Float32Array): { q: Int8Array; scale: number } {
  let maxAbs = 0;
  for (let i = 0; i < vec.length; i++) {
    const a = Math.abs(vec[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 0 ? maxAbs / 127 : 1;
  const q = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    q[i] = Math.max(-127, Math.min(127, Math.round(vec[i] / scale)));
  }
  return { q, scale };
}

function dotInt8(a: Int8Array, b: Int8Array): number {
  const len = Math.min(a.length, b.length);
  let acc = 0;
  for (let i = 0; i < len; i++) {
    acc += a[i] * b[i];
  }
  return acc;
}

function dotFloat32(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let acc = 0;
  for (let i = 0; i < len; i++) {
    acc += a[i] * b[i];
  }
  return acc;
}

function recursiveSplitText(text: string, maxLen: number, sepIndex = 0): string[] {
  if (text.length <= maxLen || sepIndex >= SEPARATORS.length) {
    if (text.length <= maxLen) return [text];
    const parts: string[] = [];
    for (let i = 0; i < text.length; i += maxLen) {
      parts.push(text.slice(i, i + maxLen));
    }
    return parts;
  }

  const sep = SEPARATORS[sepIndex];
  if (sep === '') return recursiveSplitText(text, maxLen, SEPARATORS.length);
  const rawParts = text.split(sep);
  if (rawParts.length === 1) return recursiveSplitText(text, maxLen, sepIndex + 1);

  const pieces = rawParts.map((part, idx) => (idx === 0 ? part : `${sep}${part}`));
  const out: string[] = [];
  let buf = '';
  for (const piece of pieces) {
    if (piece.length > maxLen) {
      if (buf) {
        out.push(buf);
        buf = '';
      }
      out.push(...recursiveSplitText(piece, maxLen, sepIndex + 1));
      continue;
    }
    if (buf.length + piece.length > maxLen && buf.length > 0) {
      out.push(buf);
      buf = piece;
    } else {
      buf += piece;
    }
  }
  if (buf) out.push(buf);
  return out;
}

/**
 * Split Markdown into overlapping line-indexed chunks with 16-hex SHA-256 hashes.
 */
export function splitMarkdownChunks(
  rawMarkdown: string,
  chunkSize = 1000,
  chunkOverlap = 200,
): MarkdownChunk[] {
  const { body, frontmatterLines } = stripFrontmatter(rawMarkdown);
  const trimmed = body.trim();
  if (!trimmed) return [];

  const safeSize = Math.max(20, Math.round(chunkSize));
  const safeOverlap = Math.max(0, Math.min(Math.floor(safeSize / 2), Math.round(chunkOverlap)));
  const rawPieces = recursiveSplitText(body, safeSize);

  const merged: string[] = [];
  let acc = '';
  for (const piece of rawPieces) {
    if (!piece.trim()) continue;
    if (acc && acc.length + piece.length > safeSize) {
      merged.push(acc.trim());
      const tail = safeOverlap > 0 ? acc.slice(-safeOverlap) : '';
      acc = `${tail}${piece}`;
    } else {
      acc += piece;
    }
  }
  if (acc.trim()) merged.push(acc.trim());

  const chunks: MarkdownChunk[] = [];
  let searchOffset = 0;
  for (let i = 0; i < merged.length; i++) {
    const chunkText = merged[i];
    const probe = chunkText.slice(0, Math.min(48, chunkText.length));
    let charPos = body.indexOf(probe, searchOffset);
    if (charPos < 0) charPos = Math.max(0, body.indexOf(probe));
    const prefix = charPos >= 0 ? body.slice(0, charPos) : '';
    const startLine = frontmatterLines + prefix.split(/\r?\n/).length;
    const spanLines = Math.max(1, chunkText.split(/\r?\n/).length);
    const endLine = startLine + spanLines - 1;
    if (charPos >= 0) {
      searchOffset = Math.max(searchOffset, charPos + Math.max(1, chunkText.length - safeOverlap));
    }
    const contentHash = createHash('sha256').update(chunkText, 'utf8').digest('hex').slice(0, 16);
    chunks.push({ chunkIndex: i, text: chunkText, startLine, endLine, contentHash });
  }
  return chunks;
}

/**
 * Split extracted PDF pages into page-stamped chunks for vector indexing.
 */
export function splitPdfPageChunks(
  pages: PdfPageText[],
  chunkSize = 1000,
  chunkOverlap = 200,
): MarkdownChunk[] {
  const safeSize = Math.max(20, Math.round(chunkSize));
  const safeOverlap = Math.max(0, Math.min(Math.floor(safeSize / 2), Math.round(chunkOverlap)));
  const out: MarkdownChunk[] = [];
  let chunkIndex = 0;

  for (const p of pages) {
    const trimmed = p.text.trim();
    if (!trimmed) continue;
    const rawPieces = recursiveSplitText(trimmed, safeSize);
    const merged: string[] = [];
    let acc = '';
    for (const piece of rawPieces) {
      if (!piece.trim()) continue;
      if (acc && acc.length + piece.length > safeSize) {
        merged.push(acc.trim());
        const tail = safeOverlap > 0 ? acc.slice(-safeOverlap) : '';
        acc = `${tail}${piece}`;
      } else {
        acc += piece;
      }
    }
    if (acc.trim()) merged.push(acc.trim());

    for (const chunkText of merged) {
      const contentHash = createHash('sha256').update(`${p.page}:${chunkText}`, 'utf8').digest('hex').slice(0, 16);
      out.push({
        chunkIndex: chunkIndex++,
        text: chunkText,
        startLine: 1,
        endLine: 1,
        page: p.page,
        contentHash,
      });
    }
  }
  return out;
}

class MemoryVectorStore implements VectorStorePort {
  private rows = new Map<string, StoredVectorChunk>();

  async loadAll(model: string): Promise<StoredVectorChunk[]> {
    return [...this.rows.values()].filter((r) => r.model === model);
  }

  async replaceForPath(relPath: string, model: string, chunks: StoredVectorChunk[]): Promise<void> {
    for (const [k, v] of this.rows) {
      if (v.path === relPath && v.model === model) this.rows.delete(k);
    }
    for (const c of chunks) this.rows.set(c.id, c);
  }

  async deleteForPath(relPath: string): Promise<void> {
    for (const [k, v] of this.rows) {
      if (v.path === relPath) this.rows.delete(k);
    }
  }

  async clearAll(): Promise<void> {
    this.rows.clear();
  }
}

class IndexedDbVectorStore implements VectorStorePort {
  private dbName: string;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(vaultId: string) {
    this.dbName = `thoughtdag-vector:${vaultId}`;
  }

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('chunks')) {
          const store = db.createObjectStore('chunks', { keyPath: 'id' });
          store.createIndex('path', 'path', { unique: false });
          store.createIndex('model', 'model', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('Failed to open vector IndexedDB'));
    });
    return this.dbPromise;
  }

  async loadAll(model: string): Promise<StoredVectorChunk[]> {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('chunks', 'readonly');
      const idx = tx.objectStore('chunks').index('model');
      const req = idx.getAll(IDBKeyRange.only(model));
      req.onsuccess = () => {
        const raw = (req.result ?? []) as Array<StoredVectorChunk & { vector: Float32Array | number[] }>;
        resolve(
          raw.map((r) => ({
            ...r,
            vector: r.vector instanceof Float32Array ? r.vector : new Float32Array(r.vector),
          })),
        );
      };
      req.onerror = () => reject(req.error ?? new Error('Failed to read vector chunks'));
    });
  }

  async replaceForPath(relPath: string, model: string, chunks: StoredVectorChunk[]): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('chunks', 'readwrite');
      const store = tx.objectStore('chunks');
      const idx = store.index('path');
      const cursorReq = idx.openCursor(IDBKeyRange.only(relPath));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          const val = cursor.value as StoredVectorChunk;
          if (val.model === model) cursor.delete();
          cursor.continue();
          return;
        }
        for (const chunk of chunks) {
          store.put(chunk);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to update vector chunks'));
    });
  }

  async deleteForPath(relPath: string): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('chunks', 'readwrite');
      const idx = tx.objectStore('chunks').index('path');
      const cursorReq = idx.openCursor(IDBKeyRange.only(relPath));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to delete vector chunks'));
    });
  }

  async clearAll(): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('chunks', 'readwrite');
      tx.objectStore('chunks').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to clear vector chunks'));
    });
  }
}

const MAX_EMBEDDING_RETRIES = 3;
const DEFAULT_RETRY_BASE_MS = 400;

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Embedding sync aborted'));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Embedding sync aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(headerVal: string | string[] | undefined): number | null {
  const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(30_000, Math.round(secs * 1000));
  }
  return null;
}

class RetryableEmbeddingError extends Error {
  status: number;
  retryAfterMs: number | null;
  constructor(status: number, message: string, retryAfterMs: number | null) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

async function fetchEmbeddingsOnce(
  cfg: EmbeddingConfig,
  inputs: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Float32Array[]> {
  if (signal?.aborted) {
    throw new Error('Embedding request aborted');
  }
  const base = cfg.baseURL.replace(/\/+$/, '');
  const endpoint = base.endsWith('/embeddings') ? base : `${base}/embeddings`;
  const url = new URL(endpoint);
  const payload = JSON.stringify({ model: cfg.model, input: inputs });
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(payload)),
  };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  const rawBody = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(
      url,
      { method: 'POST', headers, timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          signal?.removeEventListener('abort', onAbort);
          if (settled) return;
          settled = true;
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 500;
          if (status === 429 || status === 503) {
            const retryAfter = parseRetryAfterMs(res.headers['retry-after']);
            reject(new RetryableEmbeddingError(status, `Embedding HTTP ${status}: ${text.slice(0, 200)}`, retryAfter));
            return;
          }
          if (status >= 400) {
            reject(new Error(`Embedding HTTP ${status}: ${text.slice(0, 200)}`));
            return;
          }
          resolve(text);
        });
      },
    );
    const onAbort = () => {
      if (settled) return;
      settled = true;
      req.destroy(new Error('Embedding request aborted'));
      reject(new Error('Embedding request aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => {
      signal?.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        req.destroy(new Error('Embedding request timed out'));
        reject(new Error('Embedding request timed out'));
      }
    });
    req.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.write(payload);
    req.end();
  });

  const parsed = JSON.parse(rawBody) as {
    data?: Array<{ index?: number; embedding?: number[] }>;
    embeddings?: number[][];
  };

  if (Array.isArray(parsed.data)) {
    const sorted = [...parsed.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return sorted.map((item) => l2Normalize(item.embedding ?? []));
  }
  if (Array.isArray(parsed.embeddings)) {
    return parsed.embeddings.map((vec) => l2Normalize(vec));
  }
  throw new Error('Unexpected embeddings response payload');
}

async function fetchEmbeddingsBatch(
  cfg: EmbeddingConfig,
  inputs: string[],
  opts?: { timeoutMs?: number; signal?: AbortSignal; retryBaseDelayMs?: number },
): Promise<Float32Array[]> {
  const timeoutMs = opts?.timeoutMs ?? 20_000;
  const baseDelay = opts?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS;

  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_EMBEDDING_RETRIES; attempt++) {
    try {
      return await fetchEmbeddingsOnce(cfg, inputs, timeoutMs, opts?.signal);
    } catch (err) {
      lastErr = err;
      if (opts?.signal?.aborted) throw err;
      if (err instanceof RetryableEmbeddingError && attempt < MAX_EMBEDDING_RETRIES) {
        const delayMs = err.retryAfterMs !== null ? err.retryAfterMs : Math.min(30_000, baseDelay * Math.pow(2, attempt));
        await sleepWithSignal(delayMs, opts?.signal);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

export class BuiltInVectorAdapter implements RetrievalAdapter {
  readonly id = 'vector' as const;

  private host: VaultHostPort;
  private getConfig: () => EmbeddingConfig;
  private getPolicy: () => VaultPolicyConfig;
  private isPdfEnabled: () => boolean;
  private pdfExtractor?: PdfTextExtractor;
  private getEngine?: () => EmbeddingEnginePort | null;
  private retryBaseDelayMs: number;
  private store: VectorStorePort;
  private chunksById = new Map<string, StoredVectorChunk>();
  private quantized: QuantizedEntry[] = [];
  private loadedModel = '';

  constructor(
    host: VaultHostPort,
    getConfig: () => EmbeddingConfig,
    getPolicy: () => VaultPolicyConfig = () => DEFAULT_POLICY_CONFIG,
    opts?: {
      retryBaseDelayMs?: number;
      isPdfEnabled?: () => boolean;
      pdfExtractor?: PdfTextExtractor;
      getEngine?: () => EmbeddingEnginePort | null;
    },
  ) {
    this.host = host;
    this.getConfig = getConfig;
    this.getPolicy = getPolicy;
    this.isPdfEnabled = opts?.isPdfEnabled ?? (() => false);
    this.pdfExtractor = opts?.pdfExtractor;
    this.getEngine = opts?.getEngine;
    this.retryBaseDelayMs = opts?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS;
    this.store =
      typeof indexedDB !== 'undefined'
        ? new IndexedDbVectorStore(host.getVaultId())
        : new MemoryVectorStore();
  }

  private resolveVectorProvider():
    | { mode: 'engine'; modelKey: string; engine: EmbeddingEnginePort; chunkSize: number; chunkOverlap: number }
    | { mode: 'http'; modelKey: string; cfg: EmbeddingConfig; chunkSize: number; chunkOverlap: number }
    | null {
    const cfg = this.getConfig();
    const engine = this.getEngine?.() ?? null;
    if (engine) {
      return {
        mode: 'engine',
        modelKey: engine.id,
        engine,
        chunkSize: cfg.chunkSize,
        chunkOverlap: cfg.chunkOverlap,
      };
    }
    if (cfg.enabled && cfg.baseURL && cfg.model) {
      return {
        mode: 'http',
        modelKey: cfg.model,
        cfg,
        chunkSize: cfg.chunkSize,
        chunkOverlap: cfg.chunkOverlap,
      };
    }
    return null;
  }

  private async embedTexts(
    provider: NonNullable<ReturnType<BuiltInVectorAdapter['resolveVectorProvider']>>,
    inputs: string[],
    signal?: AbortSignal,
  ): Promise<Float32Array[]> {
    if (provider.mode === 'engine') {
      const vecs = await provider.engine.embed(inputs, { signal });
      return vecs.map((v) => l2Normalize(v));
    }
    return fetchEmbeddingsBatch(provider.cfg, inputs, {
      signal,
      retryBaseDelayMs: this.retryBaseDelayMs,
    });
  }

  getChunkCount(): number {
    return this.chunksById.size;
  }

  getDimension(): number {
    for (const c of this.chunksById.values()) {
      if (c.vector.length > 0) return c.vector.length;
    }
    return this.getEngine?.()?.getDimension() ?? 0;
  }

  getStats(pathFilter?: (p: string) => boolean): {
    docCount: number;
    chunkCount: number;
    vectorBytes: number;
    estimatedMb: number;
    dimension: number;
  } {
    const docs = new Set<string>();
    let chunkCount = 0;
    let dimension = 0;
    for (const chunk of this.chunksById.values()) {
      if (pathFilter && !pathFilter(chunk.path)) continue;
      docs.add(chunk.path);
      chunkCount++;
      if (dimension === 0 && chunk.vector.length > 0) {
        dimension = chunk.vector.length;
      }
    }
    if (dimension === 0) dimension = this.getDimension();
    const vectorBytes = chunkCount * dimension * 4;
    const estimatedMb = dimension > 0 ? Number(((chunkCount * (dimension + 4)) / 1e6).toFixed(2)) : 0;
    return {
      docCount: docs.size,
      chunkCount,
      vectorBytes,
      estimatedMb,
      dimension,
    };
  }

  async clear(): Promise<void> {
    await this.store.clearAll();
    this.chunksById.clear();
    this.quantized = [];
    this.loadedModel = '';
  }

  private rebuildQuantized(): void {
    this.quantized = [];
    for (const chunk of this.chunksById.values()) {
      const { q, scale } = quantizeInt8(chunk.vector);
      this.quantized.push({ id: chunk.id, path: chunk.path, q, scale });
    }
  }

  private async ensureLoaded(model: string): Promise<void> {
    if (this.loadedModel === model && this.chunksById.size > 0) return;
    const rows = await this.store.loadAll(model);
    this.chunksById.clear();
    for (const r of rows) {
      this.chunksById.set(r.id, r);
    }
    this.loadedModel = model;
    this.rebuildQuantized();
  }

  async sync(full = false, opts?: { signal?: AbortSignal; concurrency?: number }): Promise<void> {
    const provider = this.resolveVectorProvider();
    if (!provider) return;
    if (full) {
      await this.store.clearAll();
      this.chunksById.clear();
      this.quantized = [];
      this.loadedModel = provider.modelKey;
    } else {
      await this.ensureLoaded(provider.modelKey);
    }

    const existingByPath = new Map<string, StoredVectorChunk[]>();
    for (const chunk of this.chunksById.values()) {
      const list = existingByPath.get(chunk.path) ?? [];
      list.push(chunk);
      existingByPath.set(chunk.path, list);
    }

    const policy = this.getPolicy();
    const metas = this.host.listMarkdownMeta();
    const livePaths = new Set<string>();
    const tasks: Array<{
      normPath: string;
      basename: string;
      mtime: number;
      split: MarkdownChunk[];
      prev?: StoredVectorChunk[];
    }> = [];

    for (const meta of metas) {
      if (opts?.signal?.aborted) break;
      let normPath: string;
      try {
        normPath = assertWithinVaultRoot(this.host.getVaultBasePath(), meta.path);
      } catch {
        continue;
      }
      if (!normPath.toLowerCase().endsWith('.md')) continue;
      if (isPathIgnoredByPolicy(normPath, policy)) continue;

      const prev = existingByPath.get(normPath);
      if (!full && prev && prev.length > 0 && prev.every((c) => c.mtime === meta.mtime)) {
        const needRaw =
          !meta.frontmatter ||
          Object.keys(meta.frontmatter).length === 0 ||
          (meta.tags.length === 0 && (policy.excludeTags.length > 0 || policy.includeTags.length > 0));
        const cachedRaw = needRaw ? await this.host.readNote(normPath) : undefined;
        if (cachedRaw === null) continue;
        const cachedCls = classifyNoteWithContent(
          { path: normPath, frontmatter: meta.frontmatter, tags: meta.tags },
          cachedRaw,
          policy,
        );
        if (cachedCls.ignored || cachedCls.sourceTier === 'ignore') continue;
        livePaths.add(normPath);
        continue;
      }
      const raw = await this.host.readNote(normPath);
      if (!raw) continue;
      const cls = classifyNoteWithContent(
        { path: normPath, frontmatter: meta.frontmatter, tags: meta.tags },
        raw,
        policy,
      );
      if (cls.ignored || cls.sourceTier === 'ignore') continue;

      livePaths.add(normPath);
      const split = splitMarkdownChunks(raw, provider.chunkSize, provider.chunkOverlap);
      if (split.length === 0) continue;
      tasks.push({ normPath, basename: meta.basename, mtime: meta.mtime, split, prev });
    }

    if (this.isPdfEnabled() && this.pdfExtractor && this.host.listPdfMeta && this.host.readBinary) {
      const pdfMetas = this.host.listPdfMeta();
      for (const meta of pdfMetas) {
        if (opts?.signal?.aborted) break;
        let normPath: string;
        try {
          normPath = assertWithinVaultRoot(this.host.getVaultBasePath(), meta.path);
        } catch {
          continue;
        }
        if (!normPath.toLowerCase().endsWith('.pdf')) continue;
        if (isPathIgnoredByPolicy(normPath, policy)) continue;
        const cls = classifyNoteWithContent(
          { path: normPath, frontmatter: meta.frontmatter, tags: meta.tags },
          undefined,
          policy,
        );
        if (cls.ignored || cls.sourceTier === 'ignore') continue;

        const prev = existingByPath.get(normPath);
        if (!full && prev && prev.length > 0 && prev.every((c) => c.mtime === meta.mtime)) {
          livePaths.add(normPath);
          continue;
        }

        const extracted = await this.pdfExtractor.extract({
          path: normPath,
          mtime: meta.mtime,
          size: meta.size,
          readBytes: () => this.host.readBinary!(normPath),
        });
        if (!extracted.ok || extracted.pages.length === 0) continue;
        livePaths.add(normPath);
        const split = splitPdfPageChunks(extracted.pages, provider.chunkSize, provider.chunkOverlap);
        if (split.length === 0) continue;
        tasks.push({ normPath, basename: meta.basename, mtime: meta.mtime, split, prev });
      }
    }

    for (const p of existingByPath.keys()) {
      if (!livePaths.has(p)) {
        await this.store.deleteForPath(p);
        for (const old of existingByPath.get(p) ?? []) this.chunksById.delete(old.id);
      }
    }

    const concurrency = provider.mode === 'engine' ? 1 : Math.max(1, Math.min(24, Math.round(opts?.concurrency ?? 10)));
    let nextIdx = 0;
    let workerError: unknown = null;
    const workerCount = Math.min(concurrency, tasks.length);

    if (workerCount > 0 && !opts?.signal?.aborted) {
      const workers = Array.from({ length: workerCount }, async () => {
        while (!opts?.signal?.aborted && !workerError) {
          const idx = nextIdx++;
          if (idx >= tasks.length) break;
          const task = tasks[idx];
          try {
            const vectors = await this.embedTexts(
              provider,
              task.split.map((s) => `${task.basename}\n${s.text}`),
              opts?.signal,
            );
            const nextChunks: StoredVectorChunk[] = task.split.map((s, chunkIdx) => ({
              id: `${provider.modelKey}::${task.normPath}#${s.chunkIndex}`,
              path: task.normPath,
              model: provider.modelKey,
              mtime: task.mtime,
              chunkIndex: s.chunkIndex,
              startLine: s.startLine,
              endLine: s.endLine,
              ...(typeof s.page === 'number' ? { page: s.page } : {}),
              contentHash: s.contentHash,
              snippet: s.text.replace(/\s+/g, ' ').trim().slice(0, 220),
              vector: vectors[chunkIdx] ?? new Float32Array(0),
            }));
            await this.store.replaceForPath(task.normPath, provider.modelKey, nextChunks);
            for (const old of task.prev ?? []) this.chunksById.delete(old.id);
            for (const nc of nextChunks) this.chunksById.set(nc.id, nc);
          } catch (err) {
            if (!workerError) workerError = err;
            break;
          }
        }
      });
      await Promise.all(workers);
    }

    this.loadedModel = provider.modelKey;
    this.rebuildQuantized();
    if (workerError) throw workerError;
    if (opts?.signal?.aborted) throw new Error('Embedding sync aborted');
  }

  async upsertPath(relPath: string): Promise<void> {
    const provider = this.resolveVectorProvider();
    if (!provider) return;
    await this.ensureLoaded(provider.modelKey);
    let normPath: string;
    try {
      normPath = assertWithinVaultRoot(this.host.getVaultBasePath(), relPath);
    } catch {
      await this.removePath(relPath);
      return;
    }
    const isMd = normPath.toLowerCase().endsWith('.md');
    const isPdf = normPath.toLowerCase().endsWith('.pdf');
    if (!isMd && !(isPdf && this.isPdfEnabled())) {
      await this.removePath(normPath);
      return;
    }
    const policy = this.getPolicy();
    if (isPathIgnoredByPolicy(normPath, policy)) {
      await this.removePath(normPath);
      return;
    }

    let basename = '';
    let mtime = 0;
    let split: MarkdownChunk[] = [];
    if (isPdf) {
      if (!this.pdfExtractor || !this.host.getPdfMeta || !this.host.readBinary) return;
      const meta = this.host.getPdfMeta(normPath);
      if (!meta) {
        await this.removePath(normPath);
        return;
      }
      const cls = classifyNoteWithContent(
        { path: normPath, frontmatter: meta.frontmatter, tags: meta.tags },
        undefined,
        policy,
      );
      if (cls.ignored || cls.sourceTier === 'ignore') {
        await this.removePath(normPath);
        return;
      }
      const extracted = await this.pdfExtractor.extract({
        path: normPath,
        mtime: meta.mtime,
        size: meta.size,
        readBytes: () => this.host.readBinary!(normPath),
      });
      if (!extracted.ok || extracted.pages.length === 0) return;
      basename = meta.basename;
      mtime = meta.mtime;
      split = splitPdfPageChunks(extracted.pages, provider.chunkSize, provider.chunkOverlap);
    } else {
      const meta = this.host.getMarkdownMeta(normPath);
      if (!meta) {
        await this.removePath(normPath);
        return;
      }
      const raw = await this.host.readNote(normPath);
      if (!raw) return;
      const cls = classifyNoteWithContent(
        { path: normPath, frontmatter: meta.frontmatter, tags: meta.tags },
        raw,
        policy,
      );
      if (cls.ignored || cls.sourceTier === 'ignore') {
        await this.removePath(normPath);
        return;
      }
      basename = meta.basename;
      mtime = meta.mtime;
      split = splitMarkdownChunks(raw, provider.chunkSize, provider.chunkOverlap);
    }
    if (split.length === 0) return;
    const vectors = await this.embedTexts(
      provider,
      split.map((s) => `${basename}\n${s.text}`),
    );
    const nextChunks: StoredVectorChunk[] = split.map((s, idx) => ({
      id: `${provider.modelKey}::${normPath}#${s.chunkIndex}`,
      path: normPath,
      model: provider.modelKey,
      mtime,
      chunkIndex: s.chunkIndex,
      startLine: s.startLine,
      endLine: s.endLine,
      ...(typeof s.page === 'number' ? { page: s.page } : {}),
      contentHash: s.contentHash,
      snippet: s.text.replace(/\s+/g, ' ').trim().slice(0, 220),
      vector: vectors[idx] ?? new Float32Array(0),
    }));
    await this.store.replaceForPath(normPath, provider.modelKey, nextChunks);
    for (const [id, c] of [...this.chunksById.entries()]) {
      if (c.path === normPath) this.chunksById.delete(id);
    }
    for (const nc of nextChunks) this.chunksById.set(nc.id, nc);
    this.rebuildQuantized();
  }

  async removePath(relPath: string): Promise<void> {
    await this.store.deleteForPath(relPath);
    let removed = false;
    for (const [id, c] of [...this.chunksById.entries()]) {
      if (c.path === relPath) {
        this.chunksById.delete(id);
        removed = true;
      }
    }
    if (removed) this.rebuildQuantized();
  }

  private scoreVector(
    queryVec: Float32Array,
    limit: number,
    excludePath?: string,
    minSimilarity = 0,
  ): RawSearchCandidate[] {
    if (this.quantized.length === 0 || queryVec.length === 0) return [];
    const { q: qQuery, scale: qScale } = quantizeInt8(queryVec);
    const shortlistLimit = Math.max(limit * 4, 32);

    const coarse: Array<{ id: string; approx: number }> = [];
    for (const entry of this.quantized) {
      if (excludePath && entry.path === excludePath) continue;
      const approx = dotInt8(qQuery, entry.q) * qScale * entry.scale;
      coarse.push({ id: entry.id, approx });
    }
    coarse.sort((a, b) => b.approx - a.approx);

    const byPath = new Map<string, RawSearchCandidate>();
    for (const cand of coarse.slice(0, shortlistLimit)) {
      const chunk = this.chunksById.get(cand.id);
      if (!chunk || chunk.vector.length === 0) continue;
      const exact = dotFloat32(queryVec, chunk.vector);
      if (minSimilarity > 0 && exact < minSimilarity) continue;
      const prev = byPath.get(chunk.path);
      if (!prev || exact > prev.score) {
        byPath.set(chunk.path, {
          path: chunk.path,
          score: Number(exact.toFixed(6)),
          snippet: chunk.snippet,
          lineRange: [chunk.startLine, chunk.endLine],
          ...(typeof chunk.page === 'number' ? { page: chunk.page } : {}),
          backend: 'vector',
        });
      }
    }

    return [...byPath.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  async search(opts: { query: string; limit: number; minSimilarity?: number }): Promise<RawSearchCandidate[]> {
    const provider = this.resolveVectorProvider();
    if (!provider) return [];
    await this.ensureLoaded(provider.modelKey);
    if (this.chunksById.size === 0 || !opts.query.trim()) return [];
    const [qVec] = await this.embedTexts(provider, [opts.query.trim()]);
    if (!qVec) return [];
    const minSim = typeof opts.minSimilarity === 'number' && Number.isFinite(opts.minSimilarity) ? opts.minSimilarity : 0;
    return this.scoreVector(qVec, Math.max(1, opts.limit || 12), undefined, minSim);
  }

  async findSimilar(opts: { path: string; limit: number; minSimilarity?: number }): Promise<RawSearchCandidate[]> {
    const provider = this.resolveVectorProvider();
    if (!provider) return [];
    await this.ensureLoaded(provider.modelKey);
    const docChunks = [...this.chunksById.values()].filter((c) => c.path === opts.path && c.vector.length > 0);
    if (docChunks.length === 0) return [];
    const dim = docChunks[0].vector.length;
    const mean = new Float32Array(dim);
    for (const c of docChunks) {
      for (let i = 0; i < dim; i++) {
        mean[i] += c.vector[i] ?? 0;
      }
    }
    const queryVec = l2Normalize(mean);
    const minSim = typeof opts.minSimilarity === 'number' && Number.isFinite(opts.minSimilarity) ? opts.minSimilarity : 0;
    return this.scoreVector(queryVec, Math.max(1, opts.limit || 12), opts.path, minSim);
  }
}
