import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertWithinVaultRoot } from './path-guard';
import type { PdfPageText, PdfTextExtractor } from './pdf-extractor';
import { isPathIgnoredByPolicy } from './policy-filter';
import type { RawSearchCandidate, RetrievalAdapter, VaultFileMeta, VaultHostPort, VaultPolicyConfig } from './types';

const TOKEN_SEGMENT_RE = /[a-z0-9_]+|[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]+|[\u3040-\u30ff\uac00-\ud7af]+/gi;
const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;

const WEIGHTS = {
  title: 4.0,
  aliases: 3.5,
  tags: 3.0,
  path: 2.0,
  headings: 2.0,
  body: 1.0,
} as const;

const BM25_K1 = 1.5;
const BM25_B = 0.75;
export const LEGACY_CACHE_FILENAME = 'lexical-index.json';
export const LEXICAL_SHARD_DIR = 'lexical-index';
export const LEXICAL_SHARD_COUNT = 16;
const LEGACY_CACHE_VERSION = 1;
const SHARD_CACHE_VERSION = 2;

interface IndexedDoc {
  path: string;
  basename: string;
  mtime: number;
  size: number;
  aliases: string[];
  tags: string[];
  headings: string[];
  excerpt: string;
  totalWeightLen: number;
  tf: Record<string, number>;
  kind?: 'md' | 'pdf';
  pageCount?: number;
  chunkCount?: number;
  approxBytes?: number;
}

interface PersistedLegacyLexicalCache {
  version: number;
  savedAt: string;
  docs: IndexedDoc[];
}

export interface ShardManifestEntry {
  shardId: number;
  file: string;
  docCount: number;
  chunkCount: number;
  bytes: number;
  updatedAt: string;
}

export interface LexicalShardManifest {
  version: number;
  shardCount: number;
  savedAt: string;
  totalDocs: number;
  totalChunks: number;
  totalBytes: number;
  shards: ShardManifestEntry[];
  pathToShard: Record<string, number>;
}

interface LexicalShardFile {
  version: number;
  shardId: number;
  savedAt: string;
  docs: IndexedDoc[];
}

export interface LexicalAdapterOptions {
  isPdfEnabled?: () => boolean;
  pdfExtractor?: PdfTextExtractor;
  getPolicy?: () => VaultPolicyConfig;
}

/**
 * Deterministic FNV-1a shard assignment in [0, LEXICAL_SHARD_COUNT - 1].
 */
export function shardIdForPath(relPath: string): number {
  const bytes = Buffer.from(relPath, 'utf8');
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % LEXICAL_SHARD_COUNT;
}

function shardFileName(shardId: number): string {
  return `shard-${String(shardId).padStart(2, '0')}.json`;
}

function sanitizeTfObject(rawTf: Record<string, number>): Record<string, number> {
  const cleanTf: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const [term, val] of Object.entries(rawTf)) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      cleanTf[term] = val;
    }
  }
  return cleanTf;
}

function estimateDocBytes(doc: Pick<IndexedDoc, 'path' | 'excerpt' | 'tf'>): number {
  const termCount = Object.keys(doc.tf).length;
  return 220 + Buffer.byteLength(doc.path, 'utf8') + Buffer.byteLength(doc.excerpt ?? '', 'utf8') + termCount * 22;
}

export function stripFrontmatter(raw: string): { body: string; frontmatterLines: number } {
  const m = raw.match(FRONTMATTER_RE);
  if (!m) return { body: raw, frontmatterLines: 0 };
  const frontmatterLines = m[0].split(/\r?\n/).length - 1;
  return { body: raw.slice(m[0].length), frontmatterLines };
}

/**
 * Tokenize mixed Latin/CJK text into lowercased Latin words and CJK bigrams.
 */
export function tokenizeText(text: string): string[] {
  if (!text) return [];
  const tokens: string[] = [];
  const matches = text.toLowerCase().match(TOKEN_SEGMENT_RE);
  if (!matches) return tokens;

  for (const seg of matches) {
    if (/^[a-z0-9_]+$/.test(seg)) {
      tokens.push(seg);
      continue;
    }
    const chars = Array.from(seg);
    if (chars.length === 1) {
      tokens.push(chars[0]);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i++) {
      tokens.push(chars[i] + chars[i + 1]);
    }
  }
  return tokens;
}

function addWeightedTokens(tf: Record<string, number>, text: string, weight: number): number {
  const tokens = tokenizeText(text);
  for (const tok of tokens) {
    const prev = Object.hasOwn(tf, tok) && typeof tf[tok] === 'number' ? tf[tok] : 0;
    tf[tok] = prev + weight;
  }
  return tokens.length * weight;
}

function buildDocRecord(meta: VaultFileMeta, rawContent: string): IndexedDoc {
  const tf: Record<string, number> = Object.create(null) as Record<string, number>;
  const { body } = stripFrontmatter(rawContent);
  let totalWeightLen = 0;

  totalWeightLen += addWeightedTokens(tf, meta.basename, WEIGHTS.title);
  if (meta.aliases.length > 0) {
    totalWeightLen += addWeightedTokens(tf, meta.aliases.join(' '), WEIGHTS.aliases);
  }
  if (meta.tags.length > 0) {
    totalWeightLen += addWeightedTokens(tf, meta.tags.map((t) => t.replace(/^#/, '')).join(' '), WEIGHTS.tags);
  }
  totalWeightLen += addWeightedTokens(tf, meta.path.replace(/\.md$/i, '').replace(/[/\\_-]+/g, ' '), WEIGHTS.path);
  if (meta.headings.length > 0) {
    totalWeightLen += addWeightedTokens(tf, meta.headings.join(' '), WEIGHTS.headings);
  }
  totalWeightLen += addWeightedTokens(tf, body, WEIGHTS.body);

  const compactBody = body.replace(/\s+/g, ' ').trim();
  const excerpt = compactBody.slice(0, 220);
  const chunkCount = Math.max(1, Math.ceil(Math.max(1, body.length) / 1000));
  return {
    path: meta.path,
    basename: meta.basename,
    mtime: meta.mtime,
    size: meta.size,
    aliases: [...meta.aliases],
    tags: [...meta.tags],
    headings: [...meta.headings],
    excerpt,
    totalWeightLen: Math.max(1, totalWeightLen),
    tf,
    kind: 'md',
    chunkCount,
    approxBytes: estimateDocBytes({ path: meta.path, excerpt, tf }),
  };
}

function buildPdfDocRecord(meta: VaultFileMeta, pages: PdfPageText[]): IndexedDoc {
  const tf: Record<string, number> = Object.create(null) as Record<string, number>;
  let totalWeightLen = 0;

  totalWeightLen += addWeightedTokens(tf, meta.basename, WEIGHTS.title);
  if (meta.tags.length > 0) {
    totalWeightLen += addWeightedTokens(tf, meta.tags.map((t) => t.replace(/^#/, '')).join(' '), WEIGHTS.tags);
  }
  totalWeightLen += addWeightedTokens(tf, meta.path.replace(/\.pdf$/i, '').replace(/[/\\_-]+/g, ' '), WEIGHTS.path);

  const nonEmptyTexts: string[] = [];
  for (const p of pages) {
    if (!p.text.trim()) continue;
    nonEmptyTexts.push(p.text);
    totalWeightLen += addWeightedTokens(tf, p.text, WEIGHTS.body);
  }

  const compactBody = nonEmptyTexts.join(' ').replace(/\s+/g, ' ').trim();
  const excerpt = compactBody.slice(0, 220);
  return {
    path: meta.path,
    basename: meta.basename,
    mtime: meta.mtime,
    size: meta.size,
    aliases: [...meta.aliases],
    tags: [...meta.tags],
    headings: [],
    excerpt,
    totalWeightLen: Math.max(1, totalWeightLen),
    tf,
    kind: 'pdf',
    pageCount: pages.length,
    chunkCount: Math.max(1, pages.length),
    approxBytes: estimateDocBytes({ path: meta.path, excerpt, tf }),
  };
}

function extractBestSnippet(
  rawContent: string,
  queryTerms: string[],
  rawQuery: string,
): { snippet: string; lineRange: [number, number] } {
  const lines = rawContent.split(/\r?\n/);
  const { frontmatterLines } = stripFrontmatter(rawContent);
  const startSearchIdx = Math.min(lines.length, Math.max(0, frontmatterLines));
  const rawLower = rawQuery.trim().toLowerCase();

  let bestIdx = startSearchIdx;
  let bestHits = -1;
  for (let i = startSearchIdx; i < lines.length; i++) {
    const lineLower = lines[i].toLowerCase();
    if (!lineLower.trim()) continue;
    let hits = 0;
    if (rawLower.length >= 2 && lineLower.includes(rawLower)) hits += 5;
    const lineTokens = new Set(tokenizeText(lineLower));
    for (const qt of queryTerms) {
      if (lineTokens.has(qt)) hits += 1;
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestIdx = i;
    }
  }

  const from = Math.max(startSearchIdx, bestIdx);
  const to = Math.min(lines.length - 1, from + 2);
  const joined = lines
    .slice(from, to + 1)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!joined) {
    const fallback = rawContent.replace(FRONTMATTER_RE, '').replace(/\s+/g, ' ').trim().slice(0, 220);
    return { snippet: fallback, lineRange: [1, 1] };
  }

  return {
    snippet: joined.length > 220 ? `${joined.slice(0, 219)}…` : joined,
    lineRange: [from + 1, Math.max(from + 1, to + 1)],
  };
}

function extractBestPdfPageSnippet(
  pages: PdfPageText[],
  queryTerms: string[],
  rawQuery: string,
): { snippet: string; page: number } {
  const rawLower = rawQuery.trim().toLowerCase();
  let bestPage = pages[0]?.page ?? 1;
  let bestScore = -1;
  let bestText = pages[0]?.text ?? '';

  for (const p of pages) {
    const text = p.text ?? '';
    if (!text.trim()) continue;
    const lower = text.toLowerCase();
    let score = 0;
    if (rawLower.length >= 2 && lower.includes(rawLower)) score += 6;
    const pageTokens = new Set(tokenizeText(lower));
    for (const qt of queryTerms) {
      if (pageTokens.has(qt)) score += 2;
    }
    if (score > bestScore) {
      bestScore = score;
      bestPage = p.page;
      bestText = text;
    }
  }

  const { snippet } = extractBestSnippet(bestText, queryTerms, rawQuery);
  return { snippet, page: Math.max(1, bestPage) };
}

export class BuiltInLexicalAdapter implements RetrievalAdapter {
  readonly id = 'bm25' as const;

  private host: VaultHostPort;
  private isPdfEnabled: () => boolean;
  private pdfExtractor?: PdfTextExtractor;
  private getPolicy?: () => VaultPolicyConfig;
  private docs = new Map<string, IndexedDoc>();
  private postings = new Map<string, Set<string>>();
  private avgDocLen = 1;
  private cacheBytes = 0;
  private lastUpdatedAt: string | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private dirtyShards = new Set<number>();
  private shardBytes: number[] = Array(LEXICAL_SHARD_COUNT).fill(0);
  private shardUpdatedAt: string[] = Array(LEXICAL_SHARD_COUNT).fill('');
  private cacheLoaded = false;

  constructor(host: VaultHostPort, opts?: LexicalAdapterOptions) {
    this.host = host;
    this.isPdfEnabled = opts?.isPdfEnabled ?? (() => false);
    this.pdfExtractor = opts?.pdfExtractor;
    this.getPolicy = opts?.getPolicy;
  }

  dispose(): void {
    if (this.persistTimer || this.dirtyShards.size > 0) {
      this.flushPersist();
    }
  }

  flushPersist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.saveCacheNow();
  }

  getStats(): { indexedCount: number; cacheBytes: number; lastUpdatedAt: string | null } {
    return {
      indexedCount: this.docs.size,
      cacheBytes: this.cacheBytes,
      lastUpdatedAt: this.lastUpdatedAt,
    };
  }

  getScopedStats(pathFilter?: (p: string) => boolean): {
    docCount: number;
    chunkCount: number;
    estimatedBytes: number;
    estimatedMb: number;
  } {
    let docCount = 0;
    let chunkCount = 0;
    let estimatedBytes = 0;
    for (const doc of this.docs.values()) {
      if (pathFilter && !pathFilter(doc.path)) continue;
      docCount++;
      chunkCount += doc.chunkCount ?? 1;
      estimatedBytes += doc.approxBytes ?? estimateDocBytes(doc);
    }
    if (!pathFilter && this.cacheBytes > 0) {
      estimatedBytes = this.cacheBytes;
    }
    return {
      docCount,
      chunkCount,
      estimatedBytes,
      estimatedMb: Number((estimatedBytes / 1e6).toFixed(2)),
    };
  }

  listIndexedPaths(): string[] {
    return [...this.docs.keys()];
  }

  clear(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.docs.clear();
    this.postings.clear();
    this.dirtyShards.clear();
    this.shardBytes.fill(0);
    this.shardUpdatedAt.fill('');
    this.avgDocLen = 1;
    this.cacheBytes = 0;
    this.lastUpdatedAt = null;
    this.cacheLoaded = true;

    const shardDir = this.shardDirPath();
    if (shardDir && existsSync(shardDir)) {
      try {
        rmSync(shardDir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup errors */
      }
    }
    const legacy = this.legacyCacheFilePath();
    if (legacy && existsSync(legacy)) {
      try {
        unlinkSync(legacy);
      } catch {
        /* ignore unlink errors */
      }
    }
  }

  private legacyCacheFilePath(): string | null {
    const dir = this.host.getPluginCacheDir();
    return dir ? path.join(dir, LEGACY_CACHE_FILENAME) : null;
  }

  private shardDirPath(): string | null {
    const dir = this.host.getPluginCacheDir();
    return dir ? path.join(dir, LEXICAL_SHARD_DIR) : null;
  }

  private manifestFilePath(): string | null {
    const shardDir = this.shardDirPath();
    return shardDir ? path.join(shardDir, 'manifest.json') : null;
  }

  private markAllShardsDirty(): void {
    for (let i = 0; i < LEXICAL_SHARD_COUNT; i++) {
      this.dirtyShards.add(i);
    }
  }

  private rebuildPostings(): void {
    this.postings.clear();
    let totalLen = 0;
    for (const doc of this.docs.values()) {
      totalLen += doc.totalWeightLen;
      for (const term of Object.keys(doc.tf)) {
        let set = this.postings.get(term);
        if (!set) {
          set = new Set();
          this.postings.set(term, set);
        }
        set.add(doc.path);
      }
    }
    this.avgDocLen = this.docs.size > 0 ? Math.max(1, totalLen / this.docs.size) : 1;
  }

  private hydrateRecord(d: IndexedDoc): IndexedDoc {
    const cleanTf = sanitizeTfObject(d.tf);
    const kind: 'md' | 'pdf' = d.kind === 'pdf' || d.path.toLowerCase().endsWith('.pdf') ? 'pdf' : 'md';
    const chunkCount =
      typeof d.chunkCount === 'number' && Number.isFinite(d.chunkCount) && d.chunkCount >= 1
        ? Math.round(d.chunkCount)
        : kind === 'pdf'
          ? Math.max(1, d.pageCount ?? 1)
          : 1;
    const approxBytes =
      typeof d.approxBytes === 'number' && Number.isFinite(d.approxBytes) && d.approxBytes > 0
        ? d.approxBytes
        : estimateDocBytes({ path: d.path, excerpt: d.excerpt ?? '', tf: cleanTf });
    return {
      ...d,
      kind,
      chunkCount,
      approxBytes,
      tf: cleanTf,
    };
  }

  private loadShardedFromDisk(): boolean {
    const shardDir = this.shardDirPath();
    const manifestPath = this.manifestFilePath();
    if (!shardDir || !manifestPath || !existsSync(manifestPath)) return false;
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<LexicalShardManifest>;
      if (
        !manifest ||
        manifest.version !== SHARD_CACHE_VERSION ||
        manifest.shardCount !== LEXICAL_SHARD_COUNT ||
        !Array.isArray(manifest.shards)
      ) {
        return false;
      }

      const loadedDocs = new Map<string, IndexedDoc>();
      const nextShardBytes = Array<number>(LEXICAL_SHARD_COUNT).fill(0);
      const nextShardUpdatedAt = Array<string>(LEXICAL_SHARD_COUNT).fill('');

      for (let i = 0; i < LEXICAL_SHARD_COUNT; i++) {
        const sFile = path.join(shardDir, shardFileName(i));
        if (!existsSync(sFile)) return false;
        const parsedShard = JSON.parse(readFileSync(sFile, 'utf8')) as Partial<LexicalShardFile>;
        if (!parsedShard || parsedShard.version !== SHARD_CACHE_VERSION || !Array.isArray(parsedShard.docs)) {
          return false;
        }
        nextShardBytes[i] = statSync(sFile).size;
        nextShardUpdatedAt[i] = typeof parsedShard.savedAt === 'string' ? parsedShard.savedAt : '';
        for (const d of parsedShard.docs) {
          if (d && typeof d.path === 'string' && d.tf && typeof d.tf === 'object') {
            loadedDocs.set(d.path, this.hydrateRecord(d));
          }
        }
      }

      this.docs = loadedDocs;
      this.shardBytes = nextShardBytes;
      this.shardUpdatedAt = nextShardUpdatedAt;
      this.dirtyShards.clear();
      this.rebuildPostings();
      this.cacheBytes =
        nextShardBytes.reduce((sum, n) => sum + n, 0) + statSync(manifestPath).size;
      this.lastUpdatedAt = typeof manifest.savedAt === 'string' ? manifest.savedAt : null;
      this.cacheLoaded = true;
      return true;
    } catch {
      return false;
    }
  }

  private loadLegacyAndMigrate(): boolean {
    const legacyFile = this.legacyCacheFilePath();
    if (!legacyFile || !existsSync(legacyFile)) return false;
    try {
      const raw = readFileSync(legacyFile, 'utf8');
      const parsed = JSON.parse(raw) as PersistedLegacyLexicalCache;
      if (!parsed || parsed.version !== LEGACY_CACHE_VERSION || !Array.isArray(parsed.docs)) return false;

      this.docs.clear();
      for (const d of parsed.docs) {
        if (d && typeof d.path === 'string' && d.tf && typeof d.tf === 'object') {
          this.docs.set(d.path, this.hydrateRecord(d));
        }
      }
      this.rebuildPostings();
      this.markAllShardsDirty();
      this.cacheLoaded = true;
      this.saveCacheNow();

      const manifestPath = this.manifestFilePath();
      if (manifestPath && existsSync(manifestPath)) {
        try {
          unlinkSync(legacyFile);
        } catch {
          /* ignore legacy unlink failure */
        }
      }
      if (typeof parsed.savedAt === 'string' && !this.lastUpdatedAt) {
        this.lastUpdatedAt = parsed.savedAt;
      }
      return true;
    } catch {
      return false;
    }
  }

  private loadCacheFromDisk(): boolean {
    if (this.loadShardedFromDisk()) return true;
    return this.loadLegacyAndMigrate();
  }

  private saveCacheNow(): void {
    const shardDir = this.shardDirPath();
    const manifestPath = this.manifestFilePath();
    if (!shardDir || !manifestPath) return;

    const manifestMissing = !existsSync(manifestPath);
    if (this.dirtyShards.size === 0 && !manifestMissing) {
      return;
    }

    try {
      mkdirSync(shardDir, { recursive: true });
      const nowIso = new Date().toISOString();

      const bucketed: IndexedDoc[][] = Array.from({ length: LEXICAL_SHARD_COUNT }, () => []);
      const pathToShard: Record<string, number> = Object.create(null) as Record<string, number>;
      let totalChunks = 0;

      for (const doc of this.docs.values()) {
        const sid = shardIdForPath(doc.path);
        bucketed[sid].push(doc);
        pathToShard[doc.path] = sid;
        totalChunks += doc.chunkCount ?? 1;
      }

      for (let sid = 0; sid < LEXICAL_SHARD_COUNT; sid++) {
        const file = path.join(shardDir, shardFileName(sid));
        if (!this.dirtyShards.has(sid) && existsSync(file)) continue;
        const payload: LexicalShardFile = {
          version: SHARD_CACHE_VERSION,
          shardId: sid,
          savedAt: nowIso,
          docs: bucketed[sid],
        };
        const tmp = `${file}.tmp`;
        writeFileSync(tmp, JSON.stringify(payload), 'utf8');
        renameSync(tmp, file);
        this.shardBytes[sid] = statSync(file).size;
        this.shardUpdatedAt[sid] = nowIso;
      }

      const shards: ShardManifestEntry[] = [];
      let shardsTotalBytes = 0;
      for (let sid = 0; sid < LEXICAL_SHARD_COUNT; sid++) {
        const docsInShard = bucketed[sid];
        const shardChunks = docsInShard.reduce((acc, d) => acc + (d.chunkCount ?? 1), 0);
        const bytes = this.shardBytes[sid] || 0;
        shardsTotalBytes += bytes;
        shards.push({
          shardId: sid,
          file: shardFileName(sid),
          docCount: docsInShard.length,
          chunkCount: shardChunks,
          bytes,
          updatedAt: this.shardUpdatedAt[sid] || nowIso,
        });
      }

      const manifest: LexicalShardManifest = {
        version: SHARD_CACHE_VERSION,
        shardCount: LEXICAL_SHARD_COUNT,
        savedAt: nowIso,
        totalDocs: this.docs.size,
        totalChunks,
        totalBytes: shardsTotalBytes,
        shards,
        pathToShard,
      };
      const manifestTmp = `${manifestPath}.tmp`;
      writeFileSync(manifestTmp, JSON.stringify(manifest), 'utf8');
      renameSync(manifestTmp, manifestPath);

      this.dirtyShards.clear();
      this.cacheBytes = shardsTotalBytes + statSync(manifestPath).size;
      this.lastUpdatedAt = nowIso;
      this.cacheLoaded = true;
    } catch {
      /* ignore cache write failure on read-only paths */
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.saveCacheNow();
    }, 300);
  }

  /**
   * Sync index against the current vault file list (full rebuild or incremental diff).
   */
  async sync(full = false): Promise<void> {
    if (full) {
      this.docs.clear();
      this.postings.clear();
      this.markAllShardsDirty();
      this.cacheLoaded = true;
    } else if (!this.cacheLoaded && this.docs.size === 0) {
      this.loadCacheFromDisk();
      this.cacheLoaded = true;
    }

    const metas = this.host.listMarkdownMeta();
    const livePaths = new Set<string>();
    let changed = false;

    for (const meta of metas) {
      let normPath: string;
      try {
        normPath = assertWithinVaultRoot(this.host.getVaultBasePath(), meta.path);
      } catch {
        continue;
      }
      if (!normPath.toLowerCase().endsWith('.md')) continue;
      livePaths.add(normPath);
      const prev = this.docs.get(normPath);
      if (!full && prev && prev.mtime === meta.mtime && prev.size === meta.size) {
        continue;
      }
      const content = await this.host.readNote(normPath);
      if (content === null) continue;
      this.docs.set(normPath, buildDocRecord({ ...meta, path: normPath }, content));
      this.dirtyShards.add(shardIdForPath(normPath));
      changed = true;
    }

    if (this.isPdfEnabled() && this.pdfExtractor && this.host.listPdfMeta && this.host.readBinary) {
      const policy = this.getPolicy?.();
      for (const meta of this.host.listPdfMeta()) {
        let normPath: string;
        try {
          normPath = assertWithinVaultRoot(this.host.getVaultBasePath(), meta.path);
        } catch {
          continue;
        }
        if (!normPath.toLowerCase().endsWith('.pdf')) continue;
        if (policy && isPathIgnoredByPolicy(normPath, policy, { ignoreIncludeRules: true })) {
          continue;
        }
        livePaths.add(normPath);
        const prev = this.docs.get(normPath);
        if (!full && prev && prev.mtime === meta.mtime && prev.size === meta.size) {
          continue;
        }
        const extracted = await this.pdfExtractor.extract({
          path: normPath,
          mtime: meta.mtime,
          size: meta.size,
          readBytes: () => this.host.readBinary!(normPath),
        });
        if (!extracted.ok || extracted.pages.length === 0) continue;
        this.docs.set(normPath, buildPdfDocRecord({ ...meta, path: normPath }, extracted.pages));
        this.dirtyShards.add(shardIdForPath(normPath));
        changed = true;
      }
    }

    for (const existingPath of [...this.docs.keys()]) {
      if (!livePaths.has(existingPath)) {
        this.docs.delete(existingPath);
        this.dirtyShards.add(shardIdForPath(existingPath));
        changed = true;
      }
    }

    if (changed || full) {
      this.rebuildPostings();
      this.saveCacheNow();
    }
  }

  async upsertPath(relPath: string): Promise<void> {
    if (!this.cacheLoaded && this.docs.size === 0) {
      this.loadCacheFromDisk();
      this.cacheLoaded = true;
    }

    let normPath: string;
    try {
      normPath = assertWithinVaultRoot(this.host.getVaultBasePath(), relPath);
    } catch {
      this.removePath(relPath);
      return;
    }

    const lower = normPath.toLowerCase();
    if (lower.endsWith('.pdf')) {
      if (!this.isPdfEnabled() || !this.pdfExtractor || !this.host.getPdfMeta || !this.host.readBinary) {
        this.removePath(normPath);
        return;
      }
      const policy = this.getPolicy?.();
      if (policy && isPathIgnoredByPolicy(normPath, policy, { ignoreIncludeRules: true })) {
        this.removePath(normPath);
        return;
      }
      const meta = this.host.getPdfMeta(normPath);
      if (!meta) {
        this.removePath(normPath);
        return;
      }
      const extracted = await this.pdfExtractor.extract({
        path: normPath,
        mtime: meta.mtime,
        size: meta.size,
        readBytes: () => this.host.readBinary!(normPath),
      });
      if (!extracted.ok || extracted.pages.length === 0) {
        this.removePath(normPath);
        return;
      }
      this.docs.set(normPath, buildPdfDocRecord({ ...meta, path: normPath }, extracted.pages));
      this.dirtyShards.add(shardIdForPath(normPath));
      this.rebuildPostings();
      this.schedulePersist();
      return;
    }

    if (!lower.endsWith('.md')) {
      this.removePath(normPath);
      return;
    }
    const meta = this.host.getMarkdownMeta(normPath);
    if (!meta) {
      this.removePath(normPath);
      return;
    }
    const content = await this.host.readNote(normPath);
    if (content === null) return;
    this.docs.set(normPath, buildDocRecord({ ...meta, path: normPath }, content));
    this.dirtyShards.add(shardIdForPath(normPath));
    this.rebuildPostings();
    this.schedulePersist();
  }

  removePath(relPath: string): void {
    if (this.docs.delete(relPath)) {
      this.dirtyShards.add(shardIdForPath(relPath));
      this.rebuildPostings();
      this.schedulePersist();
    }
  }

  async renamePath(oldPath: string, newPath: string): Promise<void> {
    if (this.docs.delete(oldPath)) {
      this.dirtyShards.add(shardIdForPath(oldPath));
    }
    await this.upsertPath(newPath);
  }

  async search(opts: { query: string; limit: number }): Promise<RawSearchCandidate[]> {
    const limit = Math.max(1, Math.min(100, opts.limit || 12));
    const rawQuery = (opts.query ?? '').trim();
    if (!rawQuery || this.docs.size === 0) return [];

    const qTerms = Array.from(new Set(tokenizeText(rawQuery)));
    const rawLower = rawQuery.toLowerCase();
    const N = this.docs.size;

    const candidatePaths = new Set<string>();
    for (const term of qTerms) {
      const set = this.postings.get(term);
      if (set) {
        for (const p of set) candidatePaths.add(p);
      }
    }

    // Also allow instant substring matching on basename/path/aliases even for 1-char or partial prefix
    for (const [p, doc] of this.docs) {
      if (
        doc.basename.toLowerCase().includes(rawLower) ||
        p.toLowerCase().includes(rawLower) ||
        doc.aliases.some((a) => a.toLowerCase().includes(rawLower))
      ) {
        candidatePaths.add(p);
      }
    }

    const scored: Array<{ doc: IndexedDoc; score: number }> = [];
    for (const p of candidatePaths) {
      const doc = this.docs.get(p);
      if (!doc) continue;

      let score = 0;
      for (const term of qTerms) {
        if (!Object.hasOwn(doc.tf, term)) continue;
        const tf = doc.tf[term];
        if (typeof tf !== 'number' || !Number.isFinite(tf) || tf <= 0) continue;
        const df = this.postings.get(term)?.size ?? 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const norm = tf + BM25_K1 * (1 - BM25_B + BM25_B * (doc.totalWeightLen / this.avgDocLen));
        score += idf * ((tf * (BM25_K1 + 1)) / norm);
      }

      const baseLower = doc.basename.toLowerCase();
      if (baseLower === rawLower) score += 8.0;
      else if (baseLower.includes(rawLower)) score += 3.5;
      else if (doc.aliases.some((a) => a.toLowerCase().includes(rawLower))) score += 3.0;
      else if (p.toLowerCase().includes(rawLower)) score += 1.5;

      if (score > 0) {
        scored.push({ doc, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, limit);

    const out: RawSearchCandidate[] = [];
    for (const entry of top) {
      if (entry.doc.kind === 'pdf' || entry.doc.path.toLowerCase().endsWith('.pdf')) {
        let snippet = entry.doc.excerpt;
        let page = 1;
        if (this.pdfExtractor) {
          let extracted = this.pdfExtractor.readCached({
            path: entry.doc.path,
            mtime: entry.doc.mtime,
            size: entry.doc.size,
          });
          if (!extracted && this.host.readBinary) {
            extracted = await this.pdfExtractor.extract({
              path: entry.doc.path,
              mtime: entry.doc.mtime,
              size: entry.doc.size,
              readBytes: () => this.host.readBinary!(entry.doc.path),
            });
          }
          if (extracted?.ok && extracted.pages.length > 0) {
            const best = extractBestPdfPageSnippet(extracted.pages, qTerms, rawQuery);
            if (best.snippet) snippet = best.snippet;
            page = best.page;
          }
        }
        out.push({
          path: entry.doc.path,
          score: Number(entry.score.toFixed(6)),
          snippet,
          lineRange: [1, 1],
          page,
          backend: 'bm25',
        });
        continue;
      }

      const rawContent = await this.host.readNote(entry.doc.path);
      const { snippet, lineRange } = rawContent
        ? extractBestSnippet(rawContent, qTerms, rawQuery)
        : { snippet: entry.doc.excerpt, lineRange: [1, 1] as [number, number] };
      out.push({
        path: entry.doc.path,
        score: Number(entry.score.toFixed(6)),
        snippet,
        lineRange,
        backend: 'bm25',
      });
    }
    return out;
  }

  async findSimilar(opts: { path: string; limit: number }): Promise<RawSearchCandidate[]> {
    const src = this.docs.get(opts.path);
    if (!src) return [];
    const N = this.docs.size;
    const topTerms = Object.entries(src.tf)
      .map(([term, tf]) => {
        const df = this.postings.get(term)?.size ?? 1;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        return { term, weight: tf * idf };
      })
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 12)
      .map((x) => x.term);

    if (topTerms.length === 0) return [];
    const rawHits = await this.search({ query: topTerms.join(' '), limit: opts.limit + 3 });
    return rawHits.filter((h) => h.path !== opts.path).slice(0, opts.limit);
  }
}
