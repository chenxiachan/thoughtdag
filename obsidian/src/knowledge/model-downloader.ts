import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  CURATED_DOWNLOAD_ENDPOINTS,
  getCuratedModelSpec,
  type BaseCuratedCatalogEntry,
} from './local-models';
import {
  assertSafeDownloadUrl,
  assertSafeRelativePath,
  cleanupTempFilesRecursively,
  downloadFileAtomically,
} from './onnx-runtime-manager';
import {
  VaultSecurityError,
  type LocalModelDevice,
  type LocalModelDownloadSource,
  type LocalModelDownloadTarget,
  type LocalModelPooling,
} from './types';

export interface ManagedDownloadedModel {
  catalogId: string;
  name: string;
  canonicalFamily: string;
  dimension: number;
  pooling: LocalModelPooling;
  quantization: 'int8' | 'fp16';
  device: LocalModelDevice;
  targetMode: LocalModelDownloadTarget;
  localDir: string;
  onnxFile: string;
  tokenizerFile: string;
  configFile: string;
  sizeBytes: number;
  downloadedAt: string;
}

export interface ModelDownloadProgress {
  active: boolean;
  phase: 'downloading' | 'verifying' | 'ready' | 'cancelled' | 'error';
  catalogId: string;
  device: LocalModelDevice;
  quantization: 'int8' | 'fp16';
  targetDir: string;
  currentFile: string;
  filesCompleted: number;
  totalFiles: number;
  bytesDownloaded: number;
  totalBytes: number | null;
  percent: number;
  error: string | null;
}

export interface DownloadModelRequest {
  catalogId: string;
  device?: LocalModelDevice;
  downloadSource?: LocalModelDownloadSource;
  customDownloadUrl?: string;
  targetMode?: LocalModelDownloadTarget;
  sharedRootDir?: string;
  expectedSha256?: Record<string, string>;
  signal?: AbortSignal;
  onProgress?: (progress: ModelDownloadProgress) => void;
}

export interface ModelDownloaderOptions {
  pluginRuntimeDir?: string | null;
  getSharedModelDirs?: () => string[];
  getPreferredSharedDownloadDir?: () => string;
}

interface ManagedRegistryFile {
  version: number;
  models: ManagedDownloadedModel[];
}

const BLOCKED_EXTERNAL_PATH_FRAGMENTS = [
  '/.obsidian/plugins/yolo',
  '/.cache/openwhispr',
  '/.cache/huggingface',
  '/.cache/modelscope',
  '/.ollama',
  '/.lmstudio',
  '/.cache/lm-studio',
  '/.cache/fastembed',
  '/.cache/nmem-rs',
];

function normalizePathForCmp(p: string): string {
  const norm = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function isBlockedExternalPath(targetPath: string): boolean {
  const norm = targetPath.replace(/\\/g, '/').toLowerCase();
  return BLOCKED_EXTERNAL_PATH_FRAGMENTS.some((frag) => norm.includes(frag));
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function validateJsonFile(filePath: string): void {
  const raw = readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new VaultSecurityError(422, `Invalid JSON metadata object in ${path.basename(filePath)}`);
  }
}

function sumDirBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    try {
      const st = statSync(full);
      if (st.isFile()) total += st.size;
      else if (st.isDirectory()) total += sumDirBytes(full);
    } catch {
      /* ignore */
    }
  }
  return total;
}

/**
 * Deep module managing curated embedding model downloads (CPU int8 / GPU fp16),
 * mirror selection with SSRF guards, target placement (self-managed vs shared root),
 * progress/cancellation with .tmp cleanup, and strict ownership-gated deletion
 * that never modifies external tool model directories.
 */
export class ModelDownloader {
  private pluginRuntimeDir: string | null;
  private getSharedModelDirs: () => string[];
  private getPreferredSharedDownloadDir: () => string;
  private activeDownload: { catalogId: string; controller: AbortController } | null = null;
  private lastProgress: ModelDownloadProgress | null = null;

  constructor(opts?: ModelDownloaderOptions) {
    this.pluginRuntimeDir = opts?.pluginRuntimeDir ?? null;
    this.getSharedModelDirs = opts?.getSharedModelDirs ?? (() => []);
    this.getPreferredSharedDownloadDir = opts?.getPreferredSharedDownloadDir ?? (() => '');
  }

  getManagedModelsDir(): string | null {
    return this.pluginRuntimeDir ? path.join(this.pluginRuntimeDir, 'embedding-models') : null;
  }

  private getRegistryPath(): string | null {
    return this.pluginRuntimeDir ? path.join(this.pluginRuntimeDir, 'managed-models.json') : null;
  }

  getProgressSnapshot(): ModelDownloadProgress | null {
    return this.lastProgress ? { ...this.lastProgress } : null;
  }

  private readRegistry(): ManagedDownloadedModel[] {
    const regPath = this.getRegistryPath();
    if (!regPath || !existsSync(regPath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(regPath, 'utf8')) as Partial<ManagedRegistryFile>;
      if (!Array.isArray(parsed.models)) return [];
      return parsed.models.filter(
        (m): m is ManagedDownloadedModel =>
          Boolean(m) &&
          typeof m.catalogId === 'string' &&
          typeof m.localDir === 'string' &&
          m.localDir.trim().length > 0,
      );
    } catch {
      return [];
    }
  }

  private writeRegistry(models: ManagedDownloadedModel[]): void {
    const regPath = this.getRegistryPath();
    if (!regPath) return;
    mkdirSync(path.dirname(regPath), { recursive: true });
    const tmp = `${regPath}.tmp.${randomBytes(6).toString('hex')}`;
    writeFileSync(tmp, JSON.stringify({ version: 1, models }, null, 2), 'utf8');
    renameSync(tmp, regPath);
  }

  listManagedModels(): ManagedDownloadedModel[] {
    return this.readRegistry().filter((m) => this.isManagedDirectory(m.localDir));
  }

  isManagedDirectory(dirPath: string): boolean {
    if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
    if (isBlockedExternalPath(dirPath)) return false;
    if (!existsSync(dirPath)) return false;

    const markerPath = path.join(dirPath, '.thoughtdag-managed.json');
    if (!existsSync(markerPath)) return false;
    try {
      const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as { managedBy?: unknown };
      if (marker?.managedBy !== 'thoughtdag') return false;
    } catch {
      return false;
    }

    const cmpCandidate = normalizePathForCmp(safeRealpath(dirPath));
    const records = this.readRegistry();
    return records.some((rec) => {
      if (isBlockedExternalPath(rec.localDir)) return false;
      return normalizePathForCmp(safeRealpath(rec.localDir)) === cmpCandidate;
    });
  }

  resolveDownloadEndpoint(source: LocalModelDownloadSource, customUrl?: string): string {
    if (source === 'huggingface') return CURATED_DOWNLOAD_ENDPOINTS.huggingface;
    if (source === 'hf-mirror') return CURATED_DOWNLOAD_ENDPOINTS['hf-mirror'];
    const validated = assertSafeDownloadUrl(customUrl ?? '');
    return validated.href.replace(/\/+$/, '');
  }

  private resolveTargetDir(
    spec: BaseCuratedCatalogEntry,
    quant: 'int8' | 'fp16',
    targetMode: LocalModelDownloadTarget,
    requestedSharedDir?: string,
  ): { targetDir: string; rootGuardDir: string } {
    const [rawOrg, rawRepo] = spec.id.includes('/') ? spec.id.split('/', 2) : ['curated', spec.id];
    const safeOrg = rawOrg.replace(/[^a-zA-Z0-9._-]/g, '_');
    const safeRepo = `${rawRepo.replace(/[^a-zA-Z0-9._-]/g, '_')}-${quant}`;

    if (targetMode === 'shared-root') {
      const configured = this.getSharedModelDirs();
      const chosen = (requestedSharedDir || this.getPreferredSharedDownloadDir() || configured[0] || '').trim();
      if (!chosen) {
        throw new VaultSecurityError(400, 'No shared model root directory is configured');
      }
      if (chosen.includes('\0') || /(^|[\\/])\.\.([\\/]|$)/.test(chosen)) {
        throw new VaultSecurityError(403, 'Invalid shared model root directory');
      }
      if (isBlockedExternalPath(chosen)) {
        throw new VaultSecurityError(403, 'External software model directory cannot be used as ThoughtDAG download root');
      }
      if (configured.length > 0) {
        const chosenCmp = normalizePathForCmp(path.resolve(chosen));
        const allowed = configured.some((d) => normalizePathForCmp(path.resolve(d)) === chosenCmp);
        if (!allowed) {
          throw new VaultSecurityError(403, 'Selected shared download directory must be registered in sharedModelDirs');
        }
      }
      const rootAbs = path.resolve(chosen);
      const targetDir = assertSafeRelativePath(rootAbs, `${safeOrg}/${safeRepo}`);
      return { targetDir, rootGuardDir: rootAbs };
    }

    const managedRoot = this.getManagedModelsDir();
    if (!managedRoot) {
      throw new VaultSecurityError(400, 'Plugin runtime directory is unavailable for managed model downloads');
    }
    const targetDir = assertSafeRelativePath(managedRoot, `${safeOrg}/${safeRepo}`);
    return { targetDir, rootGuardDir: managedRoot };
  }

  async download(req: DownloadModelRequest): Promise<ManagedDownloadedModel> {
    if (this.activeDownload) {
      throw new VaultSecurityError(409, `Another model download is already in progress (${this.activeDownload.catalogId})`);
    }

    const catalogId = typeof req.catalogId === 'string' ? req.catalogId.trim() : '';
    const spec = getCuratedModelSpec(catalogId);
    if (!spec) {
      throw new VaultSecurityError(400, `Unknown curated model catalogId: ${catalogId}`);
    }

    const device: LocalModelDevice = req.device === 'gpu' ? 'gpu' : 'cpu';
    const quant: 'int8' | 'fp16' = device === 'gpu' ? 'fp16' : 'int8';
    const downloadSource: LocalModelDownloadSource = req.downloadSource ?? 'huggingface';
    const endpoint = this.resolveDownloadEndpoint(downloadSource, req.customDownloadUrl);
    const targetMode: LocalModelDownloadTarget = req.targetMode === 'shared-root' ? 'shared-root' : 'managed';
    const { targetDir } = this.resolveTargetDir(spec, quant, targetMode, req.sharedRootDir);

    const onnxRel = quant === 'fp16' ? 'onnx/model_fp16.onnx' : 'onnx/model_quantized.onnx';
    const files: Array<{ relPath: string; optional: boolean; kind: 'json' | 'onnx' }> = [
      { relPath: 'config.json', optional: false, kind: 'json' },
      { relPath: 'tokenizer.json', optional: false, kind: 'json' },
      { relPath: 'tokenizer_config.json', optional: true, kind: 'json' },
      { relPath: onnxRel, optional: false, kind: 'onnx' },
    ];

    const ac = new AbortController();
    this.activeDownload = { catalogId: spec.id, controller: ac };
    const onExternalAbort = () => ac.abort();
    req.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const preExistingDir = existsSync(targetDir);
    let bytesDownloaded = 0;

    const emit = (patch: Partial<ModelDownloadProgress> & Pick<ModelDownloadProgress, 'active' | 'phase' | 'percent'>) => {
      const next: ModelDownloadProgress = {
        catalogId: spec.id,
        device,
        quantization: quant,
        targetDir,
        currentFile: '',
        filesCompleted: 0,
        totalFiles: files.length,
        bytesDownloaded,
        totalBytes: null,
        error: null,
        ...patch,
      };
      this.lastProgress = next;
      req.onProgress?.(next);
    };

    try {
      mkdirSync(targetDir, { recursive: true });

      for (let i = 0; i < files.length; i++) {
        const fileSpec = files[i];
        const destPath = assertSafeRelativePath(targetDir, fileSpec.relPath);
        const fileUrl = assertSafeDownloadUrl(`${endpoint}/${spec.id}/resolve/main/${fileSpec.relPath}`).href;

        emit({
          active: true,
          phase: 'downloading',
          currentFile: fileSpec.relPath,
          filesCompleted: i,
          percent: Math.round((i / files.length) * 100),
        });

        try {
          await downloadFileAtomically({
            url: fileUrl,
            destPath,
            expectedSha256: req.expectedSha256?.[fileSpec.relPath],
            signal: ac.signal,
            onBytes: (chunkLen, fileTotal) => {
              bytesDownloaded += chunkLen;
              emit({
                active: true,
                phase: 'downloading',
                currentFile: fileSpec.relPath,
                filesCompleted: i,
                bytesDownloaded,
                totalBytes: fileTotal,
                percent: Math.min(99, Math.round(((i + 0.5) / files.length) * 100)),
              });
            },
          });
        } catch (err) {
          const status = (err as { status?: unknown } | null)?.status;
          if (fileSpec.optional && status === 404) {
            continue;
          }
          throw err;
        }

        if (fileSpec.kind === 'json') {
          try {
            validateJsonFile(destPath);
          } catch (err) {
            rmSync(destPath, { force: true });
            throw err;
          }
        }
      }

      emit({
        active: true,
        phase: 'verifying',
        currentFile: onnxRel,
        filesCompleted: files.length,
        percent: 98,
      });

      const onnxAbs = path.join(targetDir, onnxRel);
      const tokenizerAbs = path.join(targetDir, 'tokenizer.json');
      const configAbs = path.join(targetDir, 'config.json');
      const sizeBytes = sumDirBytes(targetDir);

      const record: ManagedDownloadedModel = {
        catalogId: spec.id,
        name: spec.name,
        canonicalFamily: spec.canonicalFamily,
        dimension: spec.dimension,
        pooling: spec.pooling,
        quantization: quant,
        device,
        targetMode,
        localDir: targetDir,
        onnxFile: onnxAbs,
        tokenizerFile: tokenizerAbs,
        configFile: configAbs,
        sizeBytes,
        downloadedAt: new Date().toISOString(),
      };

      const markerPath = path.join(targetDir, '.thoughtdag-managed.json');
      const markerTmp = `${markerPath}.tmp.${randomBytes(4).toString('hex')}`;
      writeFileSync(
        markerTmp,
        JSON.stringify(
          {
            managedBy: 'thoughtdag',
            ...record,
          },
          null,
          2,
        ),
        'utf8',
      );
      renameSync(markerTmp, markerPath);

      const existing = this.readRegistry().filter(
        (m) => normalizePathForCmp(m.localDir) !== normalizePathForCmp(targetDir),
      );
      this.writeRegistry([...existing, record]);

      emit({
        active: false,
        phase: 'ready',
        currentFile: '',
        filesCompleted: files.length,
        bytesDownloaded,
        totalBytes: bytesDownloaded,
        percent: 100,
      });

      return record;
    } catch (err) {
      cleanupTempFilesRecursively(targetDir);
      if (!preExistingDir && existsSync(targetDir)) {
        try {
          rmSync(targetDir, { recursive: true, force: true });
        } catch {
          /* ignore cleanup failure */
        }
      }
      const msg = err instanceof Error ? err.message : String(err);
      emit({
        active: false,
        phase: ac.signal.aborted ? 'cancelled' : 'error',
        currentFile: '',
        filesCompleted: 0,
        percent: 0,
        error: msg,
      });
      throw err;
    } finally {
      req.signal?.removeEventListener('abort', onExternalAbort);
      if (this.activeDownload?.controller === ac) {
        this.activeDownload = null;
      }
    }
  }

  cancelDownload(catalogId?: string): { cancelled: boolean; catalogId?: string } {
    if (!this.activeDownload) return { cancelled: false };
    if (catalogId && catalogId.trim() && this.activeDownload.catalogId !== catalogId.trim()) {
      return { cancelled: false };
    }
    const targetId = this.activeDownload.catalogId;
    this.activeDownload.controller.abort();
    return { cancelled: true, catalogId: targetId };
  }

  deleteDownloadedModel(req: {
    modelId?: string;
    localDir?: string;
    catalogId?: string;
  }): { ok: true; deleted: true; localDir: string; catalogId: string } {
    const reqDir = typeof req.localDir === 'string' ? req.localDir.trim() : '';
    const reqModelId = typeof req.modelId === 'string' ? req.modelId.trim() : '';
    const reqCatalogId = typeof req.catalogId === 'string' ? req.catalogId.trim() : '';

    if (!reqDir && !reqModelId && !reqCatalogId) {
      throw new VaultSecurityError(400, 'Specify modelId, localDir, or catalogId to delete');
    }

    // Immediate guard: reject any external tool cache path (YOLO, OpenWhispr, HuggingFace, Ollama, etc.)
    if (reqDir && isBlockedExternalPath(reqDir)) {
      throw new VaultSecurityError(403, `Refused to delete protected external model directory: ${reqDir}`);
    }
    if (reqModelId && isBlockedExternalPath(reqModelId)) {
      throw new VaultSecurityError(403, `Refused to delete protected external model: ${reqModelId}`);
    }

    const records = this.readRegistry();
    let matched: ManagedDownloadedModel | undefined;

    if (reqDir) {
      const reqCmp = normalizePathForCmp(safeRealpath(reqDir));
      matched = records.find((r) => normalizePathForCmp(safeRealpath(r.localDir)) === reqCmp);
    } else if (reqModelId) {
      // DiscoveredLocalModel.id format: "<source>::<modelId>::<localDir>"
      const parts = reqModelId.split('::');
      const extractedDir = parts.length >= 3 ? parts.slice(2).join('::') : '';
      if (extractedDir) {
        if (isBlockedExternalPath(extractedDir)) {
          throw new VaultSecurityError(403, `Refused to delete protected external model directory: ${extractedDir}`);
        }
        const cmp = normalizePathForCmp(safeRealpath(extractedDir));
        matched = records.find((r) => normalizePathForCmp(safeRealpath(r.localDir)) === cmp);
      }
      if (!matched) {
        matched = records.find((r) => r.catalogId === reqModelId);
      }
    } else if (reqCatalogId) {
      matched = records.find((r) => r.catalogId === reqCatalogId);
    }

    if (!matched) {
      throw new VaultSecurityError(
        403,
        'Only models downloaded and managed by ThoughtDAG can be deleted; external model directories are strictly protected.',
      );
    }

    if (!this.isManagedDirectory(matched.localDir)) {
      throw new VaultSecurityError(
        403,
        `Refused to delete unmanaged or external directory: ${matched.localDir}`,
      );
    }

    const targetReal = safeRealpath(matched.localDir);
    if (isBlockedExternalPath(targetReal)) {
      throw new VaultSecurityError(403, `Refused to delete protected external path: ${targetReal}`);
    }

    rmSync(targetReal, { recursive: true, force: true });

    // Clean empty org subdir only if strictly inside our own managedModelsDir
    const managedRoot = this.getManagedModelsDir();
    if (managedRoot && matched.targetMode === 'managed') {
      const parentDir = path.dirname(matched.localDir);
      const rootCmp = normalizePathForCmp(managedRoot);
      const parentCmp = normalizePathForCmp(parentDir);
      if (parentCmp !== rootCmp && parentCmp.startsWith(rootCmp + '/')) {
        try {
          if (existsSync(parentDir) && readdirSync(parentDir).length === 0) {
            rmSync(parentDir, { recursive: true, force: true });
          }
        } catch {
          /* ignore */
        }
      }
    }

    const remaining = records.filter(
      (r) => normalizePathForCmp(safeRealpath(r.localDir)) !== normalizePathForCmp(targetReal),
    );
    this.writeRegistry(remaining);

    return {
      ok: true,
      deleted: true,
      localDir: matched.localDir,
      catalogId: matched.catalogId,
    };
  }
}
