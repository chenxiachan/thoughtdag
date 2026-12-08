import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import path from 'node:path';
import { VaultSecurityError } from './types';

export type OnnxRuntimeSource = 'yolo-reused' | 'thoughtdag-managed' | 'none';
export type OnnxRuntimeState = 'ready' | 'installing' | 'not-installed' | 'error';
export type OnnxRuntimeKind = 'yolo-component' | 'transformers-esm';

export interface OnnxRuntimeStatus {
  ready: boolean;
  state: OnnxRuntimeState;
  source: OnnxRuntimeSource;
  runtimeKind: OnnxRuntimeKind | null;
  runtimeDir: string | null;
  entryFile: string | null;
  wasmDir: string | null;
  wasmFiles: string[];
  managedByThoughtdag: boolean;
  canUninstall: boolean;
  yoloRuntimeDetected: boolean;
  yoloRuntimeDir: string | null;
  webgpuSupported: boolean;
  shaderF16: boolean;
  installing: boolean;
  progress: RuntimeInstallProgress | null;
  lastError: string | null;
}

export interface RuntimeInstallProgress {
  phase: 'downloading' | 'verifying' | 'ready' | 'cancelled' | 'error';
  currentFile: string;
  filesCompleted: number;
  totalFiles: number;
  bytesDownloaded: number;
  totalBytes: number | null;
  percent: number;
}

export interface RuntimeFileSpec {
  relPath: string;
  url?: string;
  sha256?: string;
  optional?: boolean;
}

export interface RuntimeManifestInput {
  version?: string;
  files: RuntimeFileSpec[];
}

export interface WebGpuCapability {
  supported: boolean;
  shaderF16: boolean;
}

export interface OnnxRuntimeManagerOptions {
  pluginRuntimeDir?: string | null;
  vaultBasePath?: string | null;
  yoloRuntimeDirOverride?: string | null;
  defaultBaseUrl?: string;
  probeWebGpu?: () => Promise<WebGpuCapability>;
}

export const DEFAULT_RUNTIME_BASE_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1/dist';
export const DEFAULT_RUNTIME_FILES: readonly RuntimeFileSpec[] = [
  { relPath: 'transformers.min.js' },
  { relPath: 'ort-wasm-simd-threaded.jsep.mjs' },
  { relPath: 'ort-wasm-simd-threaded.jsep.wasm' },
];
const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);

function isDisallowedIpAddress(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const ipVer = isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (ipVer === 6) {
    if (host === '::' || host === '::1') return true;
    if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
    const v4Mapped = host.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (v4Mapped) return isDisallowedIpAddress(v4Mapped[1]);
    return false;
  }
  return false;
}

/**
 * Validate remote download URLs against SSRF rules.
 * Allows https:// public endpoints or http://127.0.0.1 loopback test mirrors only.
 */
export function assertSafeDownloadUrl(rawUrl: string): URL {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new VaultSecurityError(400, 'Download URL must not be empty');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new VaultSecurityError(400, `Invalid download URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new VaultSecurityError(400, 'Download URL must not contain embedded credentials');
  }
  const hostLower = parsed.hostname.toLowerCase();
  if (parsed.protocol === 'http:') {
    if (hostLower !== '127.0.0.1') {
      throw new VaultSecurityError(400, `Insecure http:// download URL is blocked (only https:// or 127.0.0.1 allowed): ${rawUrl}`);
    }
    return parsed;
  }
  if (parsed.protocol !== 'https:') {
    throw new VaultSecurityError(400, `Unsupported download protocol "${parsed.protocol}"`);
  }
  if (
    !hostLower ||
    hostLower === 'localhost' ||
    hostLower.endsWith('.local') ||
    hostLower.endsWith('.internal') ||
    hostLower === 'metadata.google.internal' ||
    isDisallowedIpAddress(hostLower)
  ) {
    throw new VaultSecurityError(400, `Blocked private or loopback HTTPS download host: ${parsed.hostname}`);
  }
  return parsed;
}

/**
 * Validate a relative artifact path inside `rootDir` against traversal and escapes.
 */
export function assertSafeRelativePath(rootDir: string, relPath: string): string {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new VaultSecurityError(400, 'Artifact relative path must not be empty');
  }
  for (let i = 0; i < relPath.length; i++) {
    const code = relPath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new VaultSecurityError(400, 'Artifact relative path contains control characters');
    }
  }
  const trimmed = relPath.trim();
  if (/^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    throw new VaultSecurityError(403, `Absolute artifact path is forbidden: ${relPath}`);
  }
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') {
      throw new VaultSecurityError(403, `Path traversal segment is forbidden: ${relPath}`);
    }
  }
  const rootResolved = path.resolve(rootDir);
  const targetResolved = path.resolve(rootResolved, ...parts);
  const cmpRoot = process.platform === 'win32' ? rootResolved.toLowerCase() : rootResolved;
  const cmpTarget = process.platform === 'win32' ? targetResolved.toLowerCase() : targetResolved;
  const prefix = cmpRoot.endsWith(path.sep) ? cmpRoot : cmpRoot + path.sep;
  if (!cmpTarget.startsWith(prefix)) {
    throw new VaultSecurityError(403, `Resolved path escapes target directory: ${relPath}`);
  }
  return targetResolved;
}

export function isValidSha256Hex(raw: unknown): raw is string {
  return typeof raw === 'string' && /^[0-9a-f]{64}$/i.test(raw.trim());
}

function safeUnlink(target: string): void {
  try {
    if (existsSync(target)) unlinkSync(target);
  } catch {
    /* ignore cleanup failure */
  }
}

export async function downloadFileAtomically(opts: {
  url: string;
  destPath: string;
  expectedSha256?: string;
  signal?: AbortSignal;
  onBytes?: (chunkBytes: number, totalBytes: number | null) => void;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRedirects?: number;
}): Promise<{ bytesWritten: number; sha256: string }> {
  const maxRedirects = opts.maxRedirects ?? 5;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const expected = opts.expectedSha256?.trim().toLowerCase();
  if (expected && !isValidSha256Hex(expected)) {
    throw new VaultSecurityError(400, `Invalid SHA-256 checksum format: ${opts.expectedSha256}`);
  }

  const currentUrl = assertSafeDownloadUrl(opts.url);
  const activeHeaders: Record<string, string> = { ...(opts.headers ?? {}) };

  const attemptRequest = (
    targetUrl: URL,
    reqHeaders: Record<string, string>,
    redirectsLeft: number,
  ): Promise<{ bytesWritten: number; sha256: string }> => {
    if (opts.signal?.aborted) {
      return Promise.reject(new VaultSecurityError(499, 'Download aborted'));
    }

    mkdirSync(path.dirname(opts.destPath), { recursive: true });
    const tmpPath = `${opts.destPath}.tmp.${randomBytes(6).toString('hex')}`;

    return new Promise((resolve, reject) => {
      let settled = false;
      let streamOut: ReturnType<typeof createWriteStream> | null = null;
      const transport = targetUrl.protocol === 'https:' ? https : http;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        opts.signal?.removeEventListener('abort', onAbort);
        try {
          streamOut?.destroy();
        } catch {
          /* ignore */
        }
        safeUnlink(tmpPath);
        reject(err);
      };

      const req = transport.request(
        targetUrl,
        { method: 'GET', headers: reqHeaders, timeout: timeoutMs },
        (res) => {
          const status = res.statusCode ?? 500;
          if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
            res.resume();
            safeUnlink(tmpPath);
            if (redirectsLeft <= 0) {
              fail(new VaultSecurityError(502, `Too many redirects downloading ${targetUrl.href}`));
              return;
            }
            let nextUrl: URL;
            try {
              nextUrl = assertSafeDownloadUrl(new URL(res.headers.location, targetUrl).href);
            } catch (err) {
              fail(err instanceof Error ? err : new Error(String(err)));
              return;
            }
            const nextHeaders = { ...reqHeaders };
            if (nextUrl.origin !== targetUrl.origin) {
              for (const k of Object.keys(nextHeaders)) {
                if (SENSITIVE_REDIRECT_HEADERS.has(k.toLowerCase())) delete nextHeaders[k];
              }
            }
            settled = true;
            opts.signal?.removeEventListener('abort', onAbort);
            void attemptRequest(nextUrl, nextHeaders, redirectsLeft - 1).then(resolve, reject);
            return;
          }

          if (status >= 400) {
            res.resume();
            fail(new VaultSecurityError(status, `Download HTTP ${status} for ${targetUrl.href}`));
            return;
          }

          const rawLen = res.headers['content-length'];
          const parsedLen = typeof rawLen === 'string' ? Number(rawLen) : NaN;
          const totalBytes = Number.isFinite(parsedLen) && parsedLen > 0 ? parsedLen : null;
          const hash = createHash('sha256');
          let bytesWritten = 0;

          streamOut = createWriteStream(tmpPath);
          streamOut.on('error', (err) => fail(err));

          res.on('data', (chunk: Buffer | string) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytesWritten += buf.length;
            hash.update(buf);
            streamOut?.write(buf);
            opts.onBytes?.(buf.length, totalBytes);
          });

          res.on('error', (err) => fail(err));

          res.on('end', () => {
            if (settled) return;
            if (res.aborted || opts.signal?.aborted) {
              fail(new VaultSecurityError(499, 'Download aborted'));
              return;
            }
            if (bytesWritten <= 0) {
              fail(new VaultSecurityError(422, `Downloaded 0 bytes from ${targetUrl.href}`));
              return;
            }
            streamOut?.end(() => {
              if (settled) return;
              const actualSha = hash.digest('hex').toLowerCase();
              if (expected && actualSha !== expected) {
                fail(
                  new VaultSecurityError(
                    422,
                    `SHA-256 integrity verification failed for ${path.basename(opts.destPath)}: expected ${expected}, got ${actualSha}`,
                  ),
                );
                return;
              }
              try {
                renameSync(tmpPath, opts.destPath);
                settled = true;
                opts.signal?.removeEventListener('abort', onAbort);
                resolve({ bytesWritten, sha256: actualSha });
              } catch (err) {
                fail(err instanceof Error ? err : new Error(String(err)));
              }
            });
          });
        },
      );

      const onAbort = () => {
        const abortErr = new VaultSecurityError(499, 'Download aborted');
        req.destroy(abortErr);
        fail(abortErr);
      };

      opts.signal?.addEventListener('abort', onAbort, { once: true });
      req.on('timeout', () => {
        const err = new VaultSecurityError(504, `Download timed out for ${targetUrl.href}`);
        req.destroy(err);
        fail(err);
      });
      req.on('error', (err) => fail(err));
      req.end();
    });
  };

  return attemptRequest(currentUrl, activeHeaders, maxRedirects);
}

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

function collectWasmFiles(baseDir: string): { wasmDir: string; wasmFiles: string[] } {
  const assetsDir = path.join(baseDir, 'assets');
  if (safeStat(assetsDir)?.isDirectory()) {
    const inAssets = safeReaddir(assetsDir)
      .filter((n) => n.toLowerCase().endsWith('.wasm'))
      .map((n) => path.join(assetsDir, n));
    if (inAssets.length > 0) return { wasmDir: assetsDir, wasmFiles: inAssets };
  }
  const direct = safeReaddir(baseDir)
    .filter((n) => n.toLowerCase().endsWith('.wasm'))
    .map((n) => path.join(baseDir, n));
  return { wasmDir: safeStat(assetsDir)?.isDirectory() ? assetsDir : baseDir, wasmFiles: direct };
}

function inspectRuntimeDir(
  dir: string | null,
  requireManifestAndWasm: boolean,
): { runtimeDir: string; entryFile: string; runtimeKind: OnnxRuntimeKind; wasmDir: string; wasmFiles: string[] } | null {
  if (!dir || !safeStat(dir)?.isDirectory()) return null;

  const checkCandidate = (candidateDir: string) => {
    const yoloEntry = path.join(candidateDir, 'entry.js');
    const tfEntry = path.join(candidateDir, 'transformers.min.js');
    let entryFile: string | null = null;
    let runtimeKind: OnnxRuntimeKind | null = null;
    if (safeStat(yoloEntry)?.isFile()) {
      entryFile = yoloEntry;
      runtimeKind = 'yolo-component';
    } else if (safeStat(tfEntry)?.isFile()) {
      entryFile = tfEntry;
      runtimeKind = 'transformers-esm';
    }
    if (!entryFile || !runtimeKind) return null;

    const { wasmDir, wasmFiles } = collectWasmFiles(candidateDir);
    if (requireManifestAndWasm) {
      const manifestPath = path.join(candidateDir, 'manifest.json');
      if (!safeStat(manifestPath)?.isFile() || wasmFiles.length === 0) return null;
    }
    return { runtimeDir: candidateDir, entryFile, runtimeKind, wasmDir, wasmFiles };
  };

  const direct = checkCandidate(dir);
  if (direct) return direct;

  for (const sub of safeReaddir(dir)) {
    if (sub.startsWith('.')) continue;
    const subDir = path.join(dir, sub);
    if (!safeStat(subDir)?.isDirectory()) continue;
    const nested = checkCandidate(subDir);
    if (nested) return nested;
  }
  return null;
}

async function defaultProbeWebGpu(): Promise<WebGpuCapability> {
  try {
    const nav = globalThis.navigator as {
      gpu?: { requestAdapter?: () => Promise<{ features?: { has?: (feat: string) => boolean } } | null> };
    } | undefined;
    if (!nav?.gpu?.requestAdapter) return { supported: false, shaderF16: false };
    const adapter = await nav.gpu.requestAdapter();
    if (!adapter) return { supported: false, shaderF16: false };
    const shaderF16 = Boolean(adapter.features?.has?.('shader-f16'));
    return { supported: true, shaderF16 };
  } catch {
    return { supported: false, shaderF16: false };
  }
}

export function cleanupTempFilesRecursively(dir: string): void {
  if (!safeStat(dir)?.isDirectory()) return;
  for (const entry of safeReaddir(dir)) {
    const full = path.join(dir, entry);
    const st = safeStat(full);
    if (!st) continue;
    if (st.isDirectory()) {
      cleanupTempFilesRecursively(full);
      if (safeReaddir(full).length === 0) {
        try {
          rmSync(full, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    } else if (/\.tmp(\.[0-9a-f]+)?$/i.test(entry)) {
      safeUnlink(full);
    }
  }
}

/**
 * Deep module managing the external, zero-bundle local ONNX Web Worker runtime:
 * detects & zero-redundantly reuses existing YOLO embedding-engine runtimes,
 * handles atomic on-demand installation with SHA-256 verification and cancellation,
 * probes WebGPU shader-f16 readiness, and protects external directories from deletion.
 */
export class OnnxRuntimeManager {
  private pluginRuntimeDir: string | null;
  private vaultBasePath: string | null;
  private yoloRuntimeDirOverride: string | null;
  private defaultBaseUrl: string;
  private probeWebGpuFn: () => Promise<WebGpuCapability>;
  private cachedGpu: WebGpuCapability | null = null;
  private activeController: AbortController | null = null;
  private currentProgress: RuntimeInstallProgress | null = null;
  private lastError: string | null = null;

  constructor(opts?: OnnxRuntimeManagerOptions) {
    this.pluginRuntimeDir = opts?.pluginRuntimeDir ?? null;
    this.vaultBasePath = opts?.vaultBasePath ?? null;
    this.yoloRuntimeDirOverride = opts?.yoloRuntimeDirOverride ?? null;
    this.defaultBaseUrl = opts?.defaultBaseUrl ?? DEFAULT_RUNTIME_BASE_URL;
    this.probeWebGpuFn = opts?.probeWebGpu ?? defaultProbeWebGpu;
  }

  getManagedRuntimeDir(): string | null {
    return this.pluginRuntimeDir ? path.join(this.pluginRuntimeDir, 'embedding-engine') : null;
  }

  getYoloRuntimeProbeDir(): string | null {
    if (this.yoloRuntimeDirOverride) return this.yoloRuntimeDirOverride;
    if (!this.vaultBasePath) return null;
    return path.join(this.vaultBasePath, '.obsidian', 'plugins', 'yolo', 'runtime', 'components', 'embedding-engine');
  }

  async probeWebGpu(force = false): Promise<WebGpuCapability> {
    if (this.cachedGpu && !force) return this.cachedGpu;
    this.cachedGpu = await this.probeWebGpuFn();
    return this.cachedGpu;
  }

  async getStatus(opts?: { probeGpu?: boolean }): Promise<OnnxRuntimeStatus> {
    const gpu = opts?.probeGpu !== false ? await this.probeWebGpu(false) : (this.cachedGpu ?? { supported: false, shaderF16: false });
    const managedDir = this.getManagedRuntimeDir();
    const yoloProbeDir = this.getYoloRuntimeProbeDir();

    const managedHit = inspectRuntimeDir(managedDir, true);
    const yoloHit = inspectRuntimeDir(yoloProbeDir, false);
    const installing = this.activeController !== null;

    if (yoloHit && !managedHit) {
      return {
        ready: true,
        state: installing ? 'installing' : 'ready',
        source: 'yolo-reused',
        runtimeKind: yoloHit.runtimeKind,
        runtimeDir: yoloHit.runtimeDir,
        entryFile: yoloHit.entryFile,
        wasmDir: yoloHit.wasmDir,
        wasmFiles: yoloHit.wasmFiles,
        managedByThoughtdag: false,
        canUninstall: false,
        yoloRuntimeDetected: true,
        yoloRuntimeDir: yoloHit.runtimeDir,
        webgpuSupported: gpu.supported,
        shaderF16: gpu.shaderF16,
        installing,
        progress: this.currentProgress,
        lastError: this.lastError,
      };
    }

    if (managedHit) {
      return {
        ready: true,
        state: installing ? 'installing' : 'ready',
        source: 'thoughtdag-managed',
        runtimeKind: managedHit.runtimeKind,
        runtimeDir: managedHit.runtimeDir,
        entryFile: managedHit.entryFile,
        wasmDir: managedHit.wasmDir,
        wasmFiles: managedHit.wasmFiles,
        managedByThoughtdag: true,
        canUninstall: true,
        yoloRuntimeDetected: Boolean(yoloHit),
        yoloRuntimeDir: yoloHit?.runtimeDir ?? null,
        webgpuSupported: gpu.supported,
        shaderF16: gpu.shaderF16,
        installing,
        progress: this.currentProgress,
        lastError: this.lastError,
      };
    }

    return {
      ready: false,
      state: installing ? 'installing' : this.lastError ? 'error' : 'not-installed',
      source: 'none',
      runtimeKind: null,
      runtimeDir: null,
      entryFile: null,
      wasmDir: null,
      wasmFiles: [],
      managedByThoughtdag: false,
      canUninstall: false,
      yoloRuntimeDetected: Boolean(yoloHit),
      yoloRuntimeDir: yoloHit?.runtimeDir ?? null,
      webgpuSupported: gpu.supported,
      shaderF16: gpu.shaderF16,
      installing,
      progress: this.currentProgress,
      lastError: this.lastError,
    };
  }

  async install(opts?: {
    baseUrl?: string;
    manifest?: RuntimeManifestInput;
    force?: boolean;
    signal?: AbortSignal;
    onProgress?: (p: RuntimeInstallProgress) => void;
  }): Promise<OnnxRuntimeStatus> {
    if (this.activeController) {
      throw new VaultSecurityError(409, 'ONNX runtime installation is already in progress');
    }

    const current = await this.getStatus({ probeGpu: false });
    if (current.source === 'yolo-reused' && !opts?.force && !opts?.baseUrl && !opts?.manifest) {
      return current;
    }

    const managedDir = this.getManagedRuntimeDir();
    if (!managedDir) {
      throw new VaultSecurityError(400, 'Plugin runtime directory is unavailable in this host');
    }

    const rawBaseUrl = (opts?.baseUrl ?? this.defaultBaseUrl).trim().replace(/\/+$/, '');
    if (opts?.baseUrl || (!opts?.manifest?.files.every((f) => Boolean(f.url)))) {
      assertSafeDownloadUrl(rawBaseUrl);
    }

    const filesToDownload = opts?.manifest?.files?.length ? opts.manifest.files : [...DEFAULT_RUNTIME_FILES];
    const resolvedTargets = filesToDownload.map((spec) => {
      const destPath = assertSafeRelativePath(managedDir, spec.relPath);
      const url = spec.url ? assertSafeDownloadUrl(spec.url).href : `${rawBaseUrl}/${spec.relPath.replace(/^\/+/, '')}`;
      return { spec, destPath, url };
    });

    const ac = new AbortController();
    this.activeController = ac;
    this.lastError = null;
    const onExternalAbort = () => ac.abort();
    opts?.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const preExistingDir = existsSync(managedDir);
    let bytesDownloaded = 0;
    const fileManifestEntries: Array<{ relPath: string; sha256: string; bytes: number }> = [];

    const emitProgress = (p: RuntimeInstallProgress) => {
      this.currentProgress = p;
      opts?.onProgress?.(p);
    };

    try {
      mkdirSync(managedDir, { recursive: true });
      for (let i = 0; i < resolvedTargets.length; i++) {
        const { spec, destPath, url } = resolvedTargets[i];
        emitProgress({
          phase: 'downloading',
          currentFile: spec.relPath,
          filesCompleted: i,
          totalFiles: resolvedTargets.length,
          bytesDownloaded,
          totalBytes: null,
          percent: Math.round((i / resolvedTargets.length) * 100),
        });

        const res = await downloadFileAtomically({
          url,
          destPath,
          expectedSha256: spec.sha256,
          signal: ac.signal,
          onBytes: (chunkLen) => {
            bytesDownloaded += chunkLen;
            emitProgress({
              phase: 'downloading',
              currentFile: spec.relPath,
              filesCompleted: i,
              totalFiles: resolvedTargets.length,
              bytesDownloaded,
              totalBytes: null,
              percent: Math.round(((i + 0.5) / resolvedTargets.length) * 100),
            });
          },
        });
        fileManifestEntries.push({ relPath: spec.relPath, sha256: res.sha256, bytes: res.bytesWritten });
      }

      const manifestTmp = path.join(managedDir, `manifest.json.tmp.${randomBytes(4).toString('hex')}`);
      const manifestFinal = path.join(managedDir, 'manifest.json');
      writeFileSync(
        manifestTmp,
        JSON.stringify(
          {
            version: opts?.manifest?.version ?? '1.0.0',
            managedBy: 'thoughtdag',
            installedAt: new Date().toISOString(),
            files: fileManifestEntries,
          },
          null,
          2,
        ),
        'utf8',
      );
      renameSync(manifestTmp, manifestFinal);

      emitProgress({
        phase: 'ready',
        currentFile: '',
        filesCompleted: resolvedTargets.length,
        totalFiles: resolvedTargets.length,
        bytesDownloaded,
        totalBytes: bytesDownloaded,
        percent: 100,
      });

      return this.getStatus({ probeGpu: true });
    } catch (err) {
      cleanupTempFilesRecursively(managedDir);
      if (!preExistingDir && existsSync(managedDir)) {
        try {
          rmSync(managedDir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      emitProgress({
        phase: ac.signal.aborted ? 'cancelled' : 'error',
        currentFile: '',
        filesCompleted: fileManifestEntries.length,
        totalFiles: resolvedTargets.length,
        bytesDownloaded,
        totalBytes: null,
        percent: 0,
      });
      throw err;
    } finally {
      opts?.signal?.removeEventListener('abort', onExternalAbort);
      if (this.activeController === ac) {
        this.activeController = null;
      }
    }
  }

  cancelInstall(): { cancelled: boolean } {
    if (!this.activeController) return { cancelled: false };
    this.activeController.abort();
    return { cancelled: true };
  }

  async uninstall(): Promise<{ uninstalled: true; status: OnnxRuntimeStatus }> {
    const cur = await this.getStatus({ probeGpu: false });
    const managedDir = this.getManagedRuntimeDir();
    if (!managedDir || !existsSync(managedDir)) {
      if (cur.yoloRuntimeDetected) {
        throw new VaultSecurityError(403, 'Refused to uninstall external YOLO embedding-engine runtime');
      }
      throw new VaultSecurityError(404, 'No ThoughtDAG-managed ONNX runtime installed');
    }
    const statusBefore = await this.getStatus({ probeGpu: false });
    if (!statusBefore.managedByThoughtdag && statusBefore.yoloRuntimeDetected) {
      throw new VaultSecurityError(403, 'Refused to uninstall external YOLO embedding-engine runtime');
    }
    this.cancelInstall();
    rmSync(managedDir, { recursive: true, force: true });
    this.currentProgress = null;
    this.lastError = null;
    return {
      uninstalled: true,
      status: await this.getStatus({ probeGpu: false }),
    };
  }
}
