import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertWithinVaultRoot } from './path-guard';
import type { RawSearchCandidate, RetrievalAdapter, VaultFileMeta, VaultHostPort } from './types';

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
const CACHE_FILENAME = 'lexical-index.json';
const CACHE_VERSION = 1;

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
}

interface PersistedLexicalCache {
  version: number;
  savedAt: string;
  docs: IndexedDoc[];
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
  return {
    path: meta.path,
    basename: meta.basename,
    mtime: meta.mtime,
    size: meta.size,
    aliases: [...meta.aliases],
    tags: [...meta.tags],
    headings: [...meta.headings],
    excerpt: compactBody.slice(0, 220),
    totalWeightLen: Math.max(1, totalWeightLen),
    tf,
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

export class BuiltInLexicalAdapter implements RetrievalAdapter {
  readonly id = 'bm25' as const;

  private host: VaultHostPort;
  private docs = new Map<string, IndexedDoc>();
  private postings = new Map<string, Set<string>>();
  private avgDocLen = 1;
  private cacheBytes = 0;
  private lastUpdatedAt: string | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(host: VaultHostPort) {
    this.host = host;
  }

  dispose(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
      this.saveCacheNow();
    }
  }

  getStats(): { indexedCount: number; cacheBytes: number; lastUpdatedAt: string | null } {
    return {
      indexedCount: this.docs.size,
      cacheBytes: this.cacheBytes,
      lastUpdatedAt: this.lastUpdatedAt,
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
    this.avgDocLen = 1;
    this.cacheBytes = 0;
    this.lastUpdatedAt = null;
    const file = this.cacheFilePath();
    if (file && existsSync(file)) {
      try {
        unlinkSync(file);
      } catch {
        /* ignore unlink errors */
      }
    }
  }

  private cacheFilePath(): string | null {
    const dir = this.host.getPluginCacheDir();
    return dir ? path.join(dir, CACHE_FILENAME) : null;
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

  private loadCacheFromDisk(): boolean {
    const file = this.cacheFilePath();
    if (!file || !existsSync(file)) return false;
    try {
      const raw = readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw) as PersistedLexicalCache;
      if (!parsed || parsed.version !== CACHE_VERSION || !Array.isArray(parsed.docs)) return false;
      this.docs.clear();
      for (const d of parsed.docs) {
        if (d && typeof d.path === 'string' && d.tf && typeof d.tf === 'object') {
          const cleanTf: Record<string, number> = Object.create(null) as Record<string, number>;
          for (const [term, val] of Object.entries(d.tf)) {
            if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
              cleanTf[term] = val;
            }
          }
          this.docs.set(d.path, { ...d, tf: cleanTf });
        }
      }
      this.rebuildPostings();
      this.cacheBytes = statSync(file).size;
      this.lastUpdatedAt = typeof parsed.savedAt === 'string' ? parsed.savedAt : null;
      return true;
    } catch {
      return false;
    }
  }

  private saveCacheNow(): void {
    const file = this.cacheFilePath();
    if (!file) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const payload: PersistedLexicalCache = {
        version: CACHE_VERSION,
        savedAt: new Date().toISOString(),
        docs: [...this.docs.values()],
      };
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      renameSync(tmp, file);
      this.cacheBytes = statSync(file).size;
      this.lastUpdatedAt = payload.savedAt;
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
    } else if (this.docs.size === 0) {
      this.loadCacheFromDisk();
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
      changed = true;
    }

    for (const existingPath of [...this.docs.keys()]) {
      if (!livePaths.has(existingPath)) {
        this.docs.delete(existingPath);
        changed = true;
      }
    }

    if (changed || full) {
      this.rebuildPostings();
      this.saveCacheNow();
    }
  }

  async upsertPath(relPath: string): Promise<void> {
    let normPath: string;
    try {
      normPath = assertWithinVaultRoot(this.host.getVaultBasePath(), relPath);
    } catch {
      this.removePath(relPath);
      return;
    }
    if (!normPath.toLowerCase().endsWith('.md')) {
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
    this.rebuildPostings();
    this.schedulePersist();
  }

  removePath(relPath: string): void {
    if (this.docs.delete(relPath)) {
      this.rebuildPostings();
      this.schedulePersist();
    }
  }

  async renamePath(oldPath: string, newPath: string): Promise<void> {
    this.docs.delete(oldPath);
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
