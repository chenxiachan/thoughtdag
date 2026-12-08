import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const MAX_PDF_BYTES = 50 * 1024 * 1024;
export const MAX_PDF_PAGES = 500;
const PDF_CACHE_DIRNAME = 'pdf-text-cache';
const PDF_CACHE_VERSION = 1;

export interface PdfPageText {
  page: number;
  text: string;
}

export interface PdfExtractionResult {
  ok: boolean;
  pages: PdfPageText[];
  totalPages: number;
  fromCache: boolean;
  skippedReason?: string;
}

export interface PdfExtractionInput {
  path: string;
  mtime: number;
  size: number;
  readBytes: () => Promise<Uint8Array | null>;
}

export type PdfParseDelegate = (bytes: Uint8Array, opts: { maxPages: number }) => Promise<{
  totalPages: number;
  pages: PdfPageText[];
  skippedReason?: string;
}>;

export interface PdfTextExtractorOptions {
  cacheDir?: string | null;
  maxBytes?: number;
  maxPages?: number;
  parseImpl?: PdfParseDelegate;
}

interface PersistedPdfCacheEntry {
  version: number;
  path: string;
  mtime: number;
  size: number;
  totalPages: number;
  pages: PdfPageText[];
}

interface PdfTextItemLike {
  str?: unknown;
  hasEOL?: unknown;
}

const CJK_BOUNDARY_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const CJK_INTRA_SPACE_RE =
  /(?<=[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af])[ \t]+(?=[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af])/g;

function joinPdfTextItems(items: PdfTextItemLike[]): string {
  let out = '';
  let prevEndedWithCjk = false;
  let needsSpace = false;
  let pendingSpace = false;

  for (const item of items) {
    const rawStr = typeof item.str === 'string' ? item.str : '';
    const str = rawStr.includes('\0') ? rawStr.split('\0').join('') : rawStr;
    const hasEOL = item.hasEOL === true;

    if (str.length > 0) {
      const core = str.trim();
      if (core.length === 0) {
        if (out.length > 0 && !out.endsWith('\n')) {
          pendingSpace = true;
        }
      } else {
        const hadLeadingSpace = /^[ \t]/.test(str);
        const hadTrailingSpace = /[ \t]$/.test(str);
        const cleanSegment = str.replace(/^[ \t]+|[ \t]+$/g, '');
        const startsWithCjk = CJK_BOUNDARY_RE.test(cleanSegment[0]);
        if (
          out.length > 0 &&
          !out.endsWith('\n') &&
          (pendingSpace || needsSpace || hadLeadingSpace) &&
          !(prevEndedWithCjk && startsWithCjk)
        ) {
          out += ' ';
        }
        out += cleanSegment;
        const lastChar = cleanSegment[cleanSegment.length - 1];
        prevEndedWithCjk = CJK_BOUNDARY_RE.test(lastChar);
        pendingSpace = hadTrailingSpace;
        needsSpace = !hadTrailingSpace;
      }
    }

    if (hasEOL) {
      if (out.length > 0 && !out.endsWith('\n')) out += '\n';
      pendingSpace = false;
      needsSpace = false;
      prevEndedWithCjk = false;
    }
  }

  return out
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').replace(CJK_INTRA_SPACE_RE, '').trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1].length > 0))
    .join('\n')
    .trim();
}

function hasPdfHeader(bytes: Uint8Array): boolean {
  const probeLen = Math.min(bytes.byteLength, 1024);
  const head = Buffer.from(bytes.subarray(0, probeLen)).toString('latin1');
  return head.includes('%PDF-');
}

type PdfjsLibModule = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
type PdfjsWorkerInstance = InstanceType<PdfjsLibModule['PDFWorker']>;

let pdfjsRuntimePromise: Promise<{
  pdfjsLib: PdfjsLibModule;
  worker: PdfjsWorkerInstance;
}> | null = null;

async function ensurePdfjsRuntime(): Promise<{
  pdfjsLib: PdfjsLibModule;
  worker: PdfjsWorkerInstance;
}> {
  if (pdfjsRuntimePromise) return pdfjsRuntimePromise;

  pdfjsRuntimePromise = (async () => {
    const [pdfjsLib, pdfjsWorker] = await Promise.all([
      import('pdfjs-dist/legacy/build/pdf.mjs'),
      import('pdfjs-dist/legacy/build/pdf.worker.mjs'),
    ]);

    const g = globalThis as { pdfjsWorker?: unknown };
    const prevWorkerGlobal = g.pdfjsWorker;
    g.pdfjsWorker = pdfjsWorker;
    try {
      const worker = new pdfjsLib.PDFWorker({
        verbosity: pdfjsLib.VerbosityLevel?.ERRORS ?? 0,
      });
      await worker.promise;
      return { pdfjsLib, worker };
    } finally {
      if (prevWorkerGlobal === undefined) {
        delete g.pdfjsWorker;
      } else {
        g.pdfjsWorker = prevWorkerGlobal;
      }
    }
  })().catch((err) => {
    pdfjsRuntimePromise = null;
    throw err;
  });

  return pdfjsRuntimePromise;
}

async function parsePdfWithPdfjs(
  bytes: Uint8Array,
  opts: { maxPages: number },
): Promise<{
  totalPages: number;
  pages: PdfPageText[];
  skippedReason?: string;
}> {
  const { pdfjsLib, worker } = await ensurePdfjsRuntime();
  const data = bytes instanceof Uint8Array ? new Uint8Array(bytes) : new Uint8Array(0);
  const loadingTask = pdfjsLib.getDocument({
    data,
    worker,
    useSystemFonts: false,
    disableFontFace: true,
    isEvalSupported: false,
    useWorkerFetch: false,
    verbosity: pdfjsLib.VerbosityLevel?.ERRORS ?? 0,
  });

  const doc = await loadingTask.promise;
  try {
    const totalPages = doc.numPages;
    if (totalPages > opts.maxPages) {
      return {
        totalPages,
        pages: [],
        skippedReason: `PDF exceeds maximum page limit (${totalPages} > ${opts.maxPages})`,
      };
    }

    const pages: PdfPageText[] = [];
    for (let pageNo = 1; pageNo <= totalPages; pageNo++) {
      const page = await doc.getPage(pageNo);
      try {
        const textContent = await page.getTextContent();
        const text = joinPdfTextItems(textContent.items as PdfTextItemLike[]);
        pages.push({ page: pageNo, text });
      } finally {
        page.cleanup();
      }
    }

    return { totalPages, pages };
  } finally {
    await doc.destroy().catch(() => {});
  }
}

/**
 * Deep module extracting per-page text from PDFs with strict size/page bounds,
 * in-process worker isolation, and persistent (path, mtime, size) disk caching.
 */
export class PdfTextExtractor {
  private cacheDir: string | null;
  private maxBytes: number;
  private maxPages: number;
  private parseImpl: PdfParseDelegate;

  constructor(opts?: PdfTextExtractorOptions) {
    this.cacheDir = opts?.cacheDir ?? null;
    this.maxBytes = Math.max(1024, opts?.maxBytes ?? MAX_PDF_BYTES);
    this.maxPages = Math.max(1, opts?.maxPages ?? MAX_PDF_PAGES);
    this.parseImpl = opts?.parseImpl ?? parsePdfWithPdfjs;
  }

  setCacheDir(cacheDir: string | null): void {
    this.cacheDir = cacheDir;
  }

  private cacheFileFor(relPath: string): string | null {
    if (!this.cacheDir) return null;
    const digest = createHash('sha256').update(relPath, 'utf8').digest('hex').slice(0, 24);
    return path.join(this.cacheDir, PDF_CACHE_DIRNAME, `${digest}.json`);
  }

  readCached(meta: { path: string; mtime: number; size: number }): PdfExtractionResult | null {
    const file = this.cacheFileFor(meta.path);
    if (!file || !existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<PersistedPdfCacheEntry>;
      if (
        parsed.version !== PDF_CACHE_VERSION ||
        parsed.path !== meta.path ||
        parsed.mtime !== meta.mtime ||
        parsed.size !== meta.size ||
        !Array.isArray(parsed.pages)
      ) {
        return null;
      }
      const pages: PdfPageText[] = parsed.pages
        .filter(
          (p): p is PdfPageText =>
            Boolean(p) &&
            typeof p.page === 'number' &&
            Number.isFinite(p.page) &&
            p.page >= 1 &&
            typeof p.text === 'string',
        )
        .map((p) => ({ page: Math.floor(p.page), text: p.text }));

      return {
        ok: true,
        pages,
        totalPages: typeof parsed.totalPages === 'number' ? parsed.totalPages : pages.length,
        fromCache: true,
      };
    } catch {
      return null;
    }
  }

  private writeCache(meta: { path: string; mtime: number; size: number }, totalPages: number, pages: PdfPageText[]): void {
    const file = this.cacheFileFor(meta.path);
    if (!file) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const payload: PersistedPdfCacheEntry = {
        version: PDF_CACHE_VERSION,
        path: meta.path,
        mtime: meta.mtime,
        size: meta.size,
        totalPages,
        pages,
      };
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      renameSync(tmp, file);
    } catch {
      /* ignore non-writable cache path */
    }
  }

  invalidate(relPath: string): void {
    const file = this.cacheFileFor(relPath);
    if (file && existsSync(file)) {
      try {
        unlinkSync(file);
      } catch {
        /* ignore unlink error */
      }
    }
  }

  clearCache(): void {
    if (!this.cacheDir) return;
    const dir = path.join(this.cacheDir, PDF_CACHE_DIRNAME);
    if (existsSync(dir)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore cache clear error */
      }
    }
  }

  async extract(input: PdfExtractionInput): Promise<PdfExtractionResult> {
    if (input.size > this.maxBytes) {
      const mb = (input.size / (1024 * 1024)).toFixed(1);
      const limitMb = (this.maxBytes / (1024 * 1024)).toFixed(0);
      return {
        ok: false,
        pages: [],
        totalPages: 0,
        fromCache: false,
        skippedReason: `PDF exceeds ${limitMb} MB size limit (${mb} MB)`,
      };
    }

    const cached = this.readCached({ path: input.path, mtime: input.mtime, size: input.size });
    if (cached) return cached;

    let bytes: Uint8Array | null;
    try {
      bytes = await input.readBytes();
    } catch (err) {
      return {
        ok: false,
        pages: [],
        totalPages: 0,
        fromCache: false,
        skippedReason: `Failed to read PDF bytes: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!bytes || bytes.byteLength === 0) {
      return {
        ok: false,
        pages: [],
        totalPages: 0,
        fromCache: false,
        skippedReason: 'PDF file is empty or unreadable',
      };
    }

    if (bytes.byteLength > this.maxBytes) {
      const mb = (bytes.byteLength / (1024 * 1024)).toFixed(1);
      const limitMb = (this.maxBytes / (1024 * 1024)).toFixed(0);
      return {
        ok: false,
        pages: [],
        totalPages: 0,
        fromCache: false,
        skippedReason: `PDF exceeds ${limitMb} MB size limit (${mb} MB)`,
      };
    }

    if (!hasPdfHeader(bytes)) {
      return {
        ok: false,
        pages: [],
        totalPages: 0,
        fromCache: false,
        skippedReason: 'Invalid PDF header',
      };
    }

    try {
      const parsed = await this.parseImpl(bytes, { maxPages: this.maxPages });
      if (parsed.skippedReason) {
        return {
          ok: false,
          pages: [],
          totalPages: parsed.totalPages,
          fromCache: false,
          skippedReason: parsed.skippedReason,
        };
      }
      this.writeCache({ path: input.path, mtime: input.mtime, size: input.size }, parsed.totalPages, parsed.pages);
      return {
        ok: true,
        pages: parsed.pages,
        totalPages: parsed.totalPages,
        fromCache: false,
      };
    } catch (err) {
      return {
        ok: false,
        pages: [],
        totalPages: 0,
        fromCache: false,
        skippedReason: `PDF parse failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async dispose(): Promise<void> {
    if (!pdfjsRuntimePromise) return;
    const pending = pdfjsRuntimePromise;
    pdfjsRuntimePromise = null;
    try {
      const { worker } = await pending;
      worker.destroy();
    } catch {
      /* ignore runtime cleanup errors */
    }
  }
}
