// Self-contained loopback HTTP bridge for the Obsidian plugin.
// Security invariants:
//   1. Binds strictly to 127.0.0.1.
//   2. Rejects any Host != 127.0.0.1:<exactPort>.
//   3. Rejects any Origin != http://127.0.0.1:<exactPort>; never sends Access-Control-Allow-Origin: *.
//   4. Requires timing-safe X-ThoughtDAG-Token on every /api/* request.
//   5. Serves only static bundled SPA assets + the 5 core model routes + GET /api/tools.

import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import {
  HttpError,
  buildModelsPayload,
  callChatCompletion,
  probeUpstreamModels,
  resolveTarget,
  sanitizeProviders,
  streamChatCompletion,
  type SanitizedProvider,
} from './providers';
import type { VaultKnowledgeModule } from './knowledge/module';
import type {
  KnowledgeBaseConfig,
  KnowledgeBaseSourceMode,
  KnowledgeSettings,
  LocalModelDevice,
  LocalModelDownloadSource,
  LocalModelDownloadTarget,
  NeighborsRequest,
  SaveNoteRequest,
  SearchRequest,
  TierPreset,
} from './knowledge/types';
import type { RuntimeManifestInput } from './knowledge/onnx-runtime-manager';
import type { WebSearchRouter } from './search/router';
import { WEB_SEARCH_ENGINE_IDS, type AcademicSearchRequest, type AgentReachRequest, type WebSearchEngineId, type WebSearchRequest } from './search/types';

export interface BundledAssetInput {
  mime: string;
  data: string; // base64 of gzipped bytes
}

export interface BridgeHandle {
  port: number;
  url: string;
  origin: string;
  stop: () => void;
}

const MAX_BODY_BYTES = 50 * 1024 * 1024; // 50 MiB
const STATIC_EXTENSION_RE = /\.[a-z0-9]{1,10}$/i;

function sendJson(res: http.ServerResponse, status: number, payload: unknown, originHeader?: string): void {
  const body = JSON.stringify(payload);
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  };
  if (status === 413) {
    headers['Connection'] = 'close';
  }
  if (originHeader) {
    headers['Access-Control-Allow-Origin'] = originHeader;
    headers['Vary'] = 'Origin';
  }
  res.writeHead(status, headers);
  res.end(body);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const rawLen = req.headers['content-length'];
  if (typeof rawLen === 'string') {
    const parsedLen = Number(rawLen);
    if (Number.isFinite(parsedLen) && parsedLen > MAX_BODY_BYTES) {
      req.on('error', () => { /* ignore post-413 socket reset */ });
      req.resume();
      return Promise.reject(new HttpError(413, 'Request body exceeds 50 MiB limit'));
    }
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        cleanup();
        // Keep a silent error sink and drain incoming bytes so Windows TCP does not RST before 413 is read.
        req.on('error', () => { /* ignore post-413 socket reset */ });
        req.resume();
        reject(new HttpError(413, 'Request body exceeds 50 MiB limit'));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (total === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {});
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(err);
    };

    const onAborted = () => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(new HttpError(400, 'Request aborted'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

export async function startBridgeServer(opts: {
  port: number;
  sessionToken: string;
  assets: Record<string, BundledAssetInput>;
  knowledge?: VaultKnowledgeModule;
  search?: WebSearchRouter;
  onKnowledgePersist?: (next: KnowledgeSettings) => void | Promise<void>;
}): Promise<BridgeHandle> {
  const { port, sessionToken } = opts;
  const expectedHost = `127.0.0.1:${port}`;
  const expectedOrigin = `http://127.0.0.1:${port}`;
  const expectedTokenDigest = createHash('sha256').update(sessionToken, 'utf8').digest();

  const decodedAssets = new Map<string, { mime: string; gz: Buffer }>();
  for (const [assetPath, entry] of Object.entries(opts.assets)) {
    const mime = assetPath.endsWith('.mjs') ? 'text/javascript; charset=utf-8' : entry.mime;
    decodedAssets.set(assetPath, { mime, gz: Buffer.from(entry.data, 'base64') });
  }

  let registeredProviders: SanitizedProvider[] = [];
  const activeControllers = new Set<AbortController>();

  const verifyToken = (req: http.IncomingMessage): boolean => {
    const header = req.headers['x-thoughtdag-token'];
    const token = Array.isArray(header) ? header[0] : header;
    if (typeof token !== 'string' || !token) return false;
    const actualDigest = createHash('sha256').update(token, 'utf8').digest();
    return timingSafeEqual(actualDigest, expectedTokenDigest);
  };

  const server = http.createServer(async (req, res) => {
    const hostHeader = req.headers.host;
    if (hostHeader !== expectedHost) {
      sendJson(res, 403, { error: 'Forbidden host' });
      return;
    }

    const rawOrigin = req.headers.origin;
    if (typeof rawOrigin === 'string' && rawOrigin !== expectedOrigin) {
      sendJson(res, 403, { error: 'Forbidden origin' });
      return;
    }
    const safeOrigin = rawOrigin === expectedOrigin ? expectedOrigin : undefined;

    if (req.method === 'OPTIONS') {
      const headers: Record<string, string> = {
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-ThoughtDAG-Token',
        'Vary': 'Origin',
      };
      if (safeOrigin) headers['Access-Control-Allow-Origin'] = safeOrigin;
      res.writeHead(204, headers);
      res.end();
      return;
    }

    let pathname: string;
    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url || '/', expectedOrigin);
      pathname = decodeURIComponent(reqUrl.pathname);
    } catch {
      sendJson(res, 400, { error: 'Malformed URL' }, safeOrigin);
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (!verifyToken(req)) {
        sendJson(res, 401, { error: 'Unauthorized' }, safeOrigin);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/tools') {
        sendJson(res, 200, { mcpServers: [] }, safeOrigin);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/models') {
        sendJson(res, 200, buildModelsPayload(registeredProviders, opts.search), safeOrigin);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/runtime-providers') {
        try {
          const body = await readJsonBody(req);
          registeredProviders = sanitizeProviders(body.providers);
          sendJson(res, 200, buildModelsPayload(registeredProviders, opts.search), safeOrigin);
        } catch (err) {
          const status = err instanceof HttpError ? err.status : 400;
          sendJson(res, status, { error: err instanceof Error ? err.message : String(err) }, safeOrigin);
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/probe-models') {
        const ac = new AbortController();
        activeControllers.add(ac);
        const onClose = () => { if (!res.writableFinished) ac.abort(); };
        res.on('close', onClose);
        req.on('aborted', () => ac.abort());
        try {
          const body = await readJsonBody(req);
          const models = await probeUpstreamModels(body.baseURL, body.apiKey, ac.signal);
          sendJson(res, 200, { models }, safeOrigin);
        } catch (err) {
          if (ac.signal.aborted) return;
          const status = err instanceof HttpError ? err.status : 502;
          sendJson(res, status, { error: err instanceof Error ? err.message : String(err) }, safeOrigin);
        } finally {
          res.off('close', onClose);
          activeControllers.delete(ac);
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/claude') {
        const ac = new AbortController();
        activeControllers.add(ac);
        const onClose = () => { if (!res.writableFinished) ac.abort(); };
        res.on('close', onClose);
        req.on('aborted', () => ac.abort());
        try {
          const body = await readJsonBody(req);
          const reqProviders = sanitizeProviders(body.providers);
          const hasImages = Array.isArray(body.images) && body.images.length > 0;
          const target = resolveTarget(body.model, hasImages, reqProviders, registeredProviders);
          if (!target) {
            sendJson(res, 503, { error: 'No model configured. Add an API key first.' }, safeOrigin);
            return;
          }
          const result = await callChatCompletion({
            target,
            messages: body.messages,
            images: body.images,
            fast: Boolean(body.fast),
            signal: ac.signal,
          });
          sendJson(res, 200, result, safeOrigin);
        } catch (err) {
          if (ac.signal.aborted) return;
          const status = err instanceof HttpError ? err.status : 500;
          sendJson(res, status, { error: err instanceof Error ? err.message : String(err) }, safeOrigin);
        } finally {
          res.off('close', onClose);
          activeControllers.delete(ac);
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/stream') {
        const ac = new AbortController();
        activeControllers.add(ac);
        const onClose = () => { if (!res.writableFinished) ac.abort(); };
        res.on('close', onClose);
        req.on('aborted', () => ac.abort());
        let sseStarted = false;
        const writeEvent = (payload: unknown) => {
          if (ac.signal.aborted || res.writableEnded) return;
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        try {
          const body = await readJsonBody(req);
          const reqProviders = sanitizeProviders(body.providers);
          const hasImages = Array.isArray(body.images) && body.images.length > 0;
          const target = resolveTarget(body.model, hasImages, reqProviders, registeredProviders);
          if (!target) {
            sendJson(res, 503, { error: 'No model configured. Add an API key first.' }, safeOrigin);
            return;
          }

          const sseHeaders: Record<string, string> = {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
          };
          if (safeOrigin) {
            sseHeaders['Access-Control-Allow-Origin'] = safeOrigin;
            sseHeaders['Vary'] = 'Origin';
          }
          res.writeHead(200, sseHeaders);
          sseStarted = true;

          await streamChatCompletion({
            target,
            messages: body.messages,
            images: body.images,
            webSearch: body.webSearch === false ? false : true,
            scholarSearch: body.scholarSearch === false ? false : true,
            searchEngine: typeof body.searchEngine === 'string' ? body.searchEngine : undefined,
            searchRouter: opts.search,
            signal: ac.signal,
            writeEvent,
          });

          if (!ac.signal.aborted && !res.writableEnded) {
            res.write('data: [DONE]\n\n');
            res.end();
          }
        } catch (err) {
          if (ac.signal.aborted) return;
          const msg = err instanceof Error ? err.message : String(err);
          if (sseStarted) {
            writeEvent({ error: msg });
            if (!res.writableEnded) {
              res.write('data: [DONE]\n\n');
              res.end();
            }
          } else {
            const status = err instanceof HttpError ? err.status : 500;
            sendJson(res, status, { error: msg }, safeOrigin);
          }
        } finally {
          res.off('close', onClose);
          activeControllers.delete(ac);
        }
        return;
      }

      if (pathname.startsWith('/api/vault/')) {
        const km = opts.knowledge;
        if (!km) {
          sendJson(res, 503, { error: 'Vault knowledge bridge unavailable' }, safeOrigin);
          return;
        }
        try {
          if (req.method === 'GET' && pathname === '/api/vault/status') {
            sendJson(res, 200, await km.getStatus(), safeOrigin);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/vault/search') {
            const body = await readJsonBody(req);
            const result = await km.search(body as unknown as SearchRequest);
            sendJson(res, 200, result, safeOrigin);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/vault/neighbors') {
            const body = await readJsonBody(req);
            const result = await km.neighbors(body as unknown as NeighborsRequest);
            sendJson(res, 200, result, safeOrigin);
            return;
          }
          if (req.method === 'GET' && pathname === '/api/vault/note') {
            const notePath = reqUrl.searchParams.get('path') ?? '';
            const rawPage = reqUrl.searchParams.get('page');
            const parsedPage = rawPage ? Number(rawPage) : undefined;
            const page =
              typeof parsedPage === 'number' && Number.isFinite(parsedPage) && parsedPage >= 1
                ? Math.floor(parsedPage)
                : undefined;
            const result = await km.getNote(notePath, { page });
            sendJson(res, 200, result, safeOrigin);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/vault/mtime-check') {
            const body = await readJsonBody(req);
            const paths = Array.isArray(body.paths) ? (body.paths as string[]) : [];
            const result = await km.mtimeCheck(paths);
            sendJson(res, 200, result, safeOrigin);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/vault/open') {
            const body = await readJsonBody(req);
            const line = typeof body.line === 'number' ? body.line : undefined;
            const page = typeof body.page === 'number' ? body.page : undefined;
            const result = await km.openNote(String(body.path ?? ''), line, page);
            sendJson(res, 200, result, safeOrigin);
            return;
          }
          if (req.method === 'GET' && pathname === '/api/vault/local-models/runtime') {
            const runtime = await km.getOnnxRuntimeStatus();
            sendJson(
              res,
              200,
              {
                ...runtime,
                download: km.getModelDownloadStatus(),
                managedModels: km.listManagedDownloadedModels(),
              },
              safeOrigin,
            );
            return;
          }
          if (req.method === 'POST' && pathname === '/api/vault/local-models/runtime/install') {
            const body = await readJsonBody(req);
            if (body.action === 'cancel') {
              sendJson(res, 200, km.cancelOnnxRuntimeInstall(), safeOrigin);
              return;
            }
            if (body.action === 'uninstall') {
              const out = await km.uninstallOnnxRuntime();
              sendJson(res, 200, out, safeOrigin);
              return;
            }
            const baseUrl = typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : undefined;
            const manifest =
              body.manifest && typeof body.manifest === 'object' && Array.isArray((body.manifest as { files?: unknown }).files)
                ? (body.manifest as RuntimeManifestInput)
                : undefined;
            const result = await km.installOnnxRuntime({
              baseUrl,
              manifest,
              force: Boolean(body.force),
            });
            sendJson(res, 200, result, safeOrigin);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/vault/local-models/download') {
            const body = await readJsonBody(req);
            const catalogId = typeof body.catalogId === 'string' ? body.catalogId.trim() : '';
            if (!catalogId) {
              sendJson(res, 400, { error: 'catalogId is required' }, safeOrigin);
              return;
            }
            const device: LocalModelDevice | undefined =
              body.device === 'gpu' || body.device === 'cpu' ? body.device : undefined;
            const downloadSource: LocalModelDownloadSource | undefined =
              body.downloadSource === 'huggingface' ||
              body.downloadSource === 'hf-mirror' ||
              body.downloadSource === 'custom'
                ? body.downloadSource
                : undefined;
            const targetMode: LocalModelDownloadTarget | undefined =
              body.targetMode === 'shared-root' || body.targetMode === 'managed' ? body.targetMode : undefined;
            const customDownloadUrl =
              typeof body.customDownloadUrl === 'string' ? body.customDownloadUrl.trim() : undefined;
            const sharedRootDir = typeof body.sharedRootDir === 'string' ? body.sharedRootDir.trim() : undefined;
            const expectedSha256 =
              body.expectedSha256 && typeof body.expectedSha256 === 'object' && !Array.isArray(body.expectedSha256)
                ? (body.expectedSha256 as Record<string, string>)
                : undefined;

            const result = await km.downloadCuratedModel({
              catalogId,
              device,
              downloadSource,
              customDownloadUrl,
              targetMode,
              sharedRootDir,
              expectedSha256,
              setAsCurrent: Boolean(body.setAsCurrent),
            });
            await opts.onKnowledgePersist?.(km.getSettings());
            sendJson(res, 200, result, safeOrigin);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/vault/local-models/download/cancel') {
            const body = await readJsonBody(req);
            const catalogId = typeof body.catalogId === 'string' ? body.catalogId.trim() : undefined;
            sendJson(res, 200, km.cancelModelDownload(catalogId), safeOrigin);
            return;
          }
          if (req.method === 'DELETE' && pathname === '/api/vault/local-models/downloaded') {
            const body = await readJsonBody(req);
            const modelId =
              typeof body.modelId === 'string'
                ? body.modelId
                : (reqUrl.searchParams.get('modelId') ?? undefined);
            const localDir =
              typeof body.localDir === 'string'
                ? body.localDir
                : (reqUrl.searchParams.get('localDir') ?? undefined);
            const catalogId =
              typeof body.catalogId === 'string'
                ? body.catalogId
                : (reqUrl.searchParams.get('catalogId') ?? undefined);
            const result = await km.deleteDownloadedModel({ modelId, localDir, catalogId });
            await opts.onKnowledgePersist?.(km.getSettings());
            sendJson(res, 200, result, safeOrigin);
            return;
          }
          if (req.method === 'GET' && pathname === '/api/vault/local-models') {
            const result = await km.getLocalModels({ rescan: false });
            sendJson(res, 200, result, safeOrigin);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/vault/local-models/scan') {
            const body = await readJsonBody(req);
            const sharedModelDirs = Array.isArray(body.sharedModelDirs)
              ? body.sharedModelDirs.filter((x): x is string => typeof x === 'string')
              : undefined;
            const probeServices = typeof body.probeServices === 'boolean' ? body.probeServices : undefined;
            const result = await km.scanLocalModels({ sharedModelDirs, probeServices });
            if (sharedModelDirs !== undefined) {
              await opts.onKnowledgePersist?.(km.getSettings());
            }
            sendJson(res, 200, result, safeOrigin);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/vault/local-models/select') {
            const body = await readJsonBody(req);
            const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
            if (!modelId) {
              sendJson(res, 400, { error: 'modelId is required' }, safeOrigin);
              return;
            }
            const result = await km.selectLocalModel(modelId);
            await opts.onKnowledgePersist?.(km.getSettings());
            sendJson(res, 200, result, safeOrigin);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/vault/save-note') {
            const body = await readJsonBody(req);
            const result = await km.saveNote(body as unknown as SaveNoteRequest);
            sendJson(res, 200, result, safeOrigin);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/vault/reindex') {
            const body = await readJsonBody(req);
            const action =
              body.action === 'sync' || body.action === 'rebuild' || body.action === 'clear' || body.action === 'cancel'
                ? body.action
                : undefined;
            const result = await km.reindex({
              full: Boolean(body.full),
              importPolicy: Boolean(body.importPolicy),
              ...(action ? { action } : {}),
            });
            if (body.importPolicy) {
              await opts.onKnowledgePersist?.(km.getSettings());
            }
            sendJson(res, 200, result, safeOrigin);
            return;
          }
          if (req.method === 'GET' && pathname === '/api/vault/kbs') {
            const knowledgeBases = await km.listKnowledgeBases();
            sendJson(res, 200, { activeKbId: km.getSettings().activeKbId, knowledgeBases }, safeOrigin);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/vault/kbs') {
            const body = await readJsonBody(req);
            const created = await km.createKnowledgeBase({
              id: typeof body.id === 'string' ? body.id : undefined,
              name: String(body.name ?? ''),
              includeFolders: Array.isArray(body.includeFolders) ? (body.includeFolders as string[]) : [],
              excludeFolders: Array.isArray(body.excludeFolders) ? (body.excludeFolders as string[]) : [],
              tierPreset: body.tierPreset as TierPreset | undefined,
              sourceMode: body.sourceMode as KnowledgeBaseSourceMode | undefined,
              yoloKbId: typeof body.yoloKbId === 'string' ? body.yoloKbId : undefined,
              yoloKbIds: Array.isArray(body.yoloKbIds) ? (body.yoloKbIds as string[]) : undefined,
              writeWhitelistFolders: Array.isArray(body.writeWhitelistFolders)
                ? (body.writeWhitelistFolders as string[])
                : undefined,
            });
            await opts.onKnowledgePersist?.(km.getSettings());
            sendJson(res, 200, created, safeOrigin);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/vault/kbs/activate') {
            const body = await readJsonBody(req);
            const nextStatus = await km.setActiveKnowledgeBase(String(body.id ?? ''));
            await opts.onKnowledgePersist?.(km.getSettings());
            sendJson(res, 200, nextStatus, safeOrigin);
            return;
          }
          if (pathname.startsWith('/api/vault/kbs/')) {
            const rest = pathname.slice('/api/vault/kbs/'.length);
            if (req.method === 'POST' && rest.endsWith('/activate')) {
              const kbId = rest.slice(0, -'/activate'.length);
              const nextStatus = await km.setActiveKnowledgeBase(kbId);
              await opts.onKnowledgePersist?.(km.getSettings());
              sendJson(res, 200, nextStatus, safeOrigin);
              return;
            }
            const kbId = rest;
            if (req.method === 'PUT' && kbId && !kbId.includes('/')) {
              const body = await readJsonBody(req);
              const updated = await km.updateKnowledgeBase(kbId, body as Partial<Omit<KnowledgeBaseConfig, 'id'>>);
              await opts.onKnowledgePersist?.(km.getSettings());
              sendJson(res, 200, updated, safeOrigin);
              return;
            }
            if (req.method === 'DELETE' && kbId && !kbId.includes('/')) {
              const removed = await km.deleteKnowledgeBase(kbId);
              await opts.onKnowledgePersist?.(km.getSettings());
              sendJson(res, 200, removed, safeOrigin);
              return;
            }
          }
          sendJson(res, 404, { error: 'Not found' }, safeOrigin);
          return;
        } catch (err) {
          const rawStatus = (err as { status?: unknown } | null)?.status;
          const status =
            err instanceof HttpError
              ? err.status
              : err instanceof Error && typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 600
                ? rawStatus
                : 500;
          sendJson(res, status, { error: err instanceof Error ? err.message : String(err) }, safeOrigin);
          return;
        }
      }

      if (pathname.startsWith('/api/search/')) {
        const sr = opts.search;
        if (!sr) {
          sendJson(res, 503, { error: 'Search router unavailable' }, safeOrigin);
          return;
        }
        if (req.method === 'GET' && pathname === '/api/search/config') {
          sendJson(res, 200, await sr.getPublicConfig(), safeOrigin);
          return;
        }
        if (req.method === 'GET' && pathname === '/api/search/agent-reach/channels') {
          const force = reqUrl.searchParams.get('refresh') === '1';
          sendJson(res, 200, await sr.listAgentReachChannels(force), safeOrigin);
          return;
        }
        if (req.method === 'POST') {
          const ac = new AbortController();
          activeControllers.add(ac);
          const onClose = () => { if (!res.writableFinished) ac.abort(); };
          res.on('close', onClose);
          req.on('aborted', () => ac.abort());
          try {
            const body = await readJsonBody(req);
            if (pathname === '/api/search/web') {
              const result = await sr.searchWeb(body as unknown as WebSearchRequest, ac.signal);
              sendJson(res, 200, result, safeOrigin);
              return;
            }
            if (pathname === '/api/search/academic') {
              const result = await sr.searchAcademic(body as unknown as AcademicSearchRequest, ac.signal);
              sendJson(res, 200, result, safeOrigin);
              return;
            }
            if (pathname === '/api/search/agent-reach') {
              const result = await sr.searchAgentReach(body as unknown as AgentReachRequest, ac.signal);
              sendJson(res, 200, result, safeOrigin);
              return;
            }
            if (pathname === '/api/search/test') {
              const engineId = body.engine;
              if (typeof engineId !== 'string' || !WEB_SEARCH_ENGINE_IDS.has(engineId as WebSearchEngineId)) {
                sendJson(res, 400, { error: 'Unknown or unsupported search engine' }, safeOrigin);
                return;
              }
              const result = await sr.testEngine(engineId, ac.signal);
              sendJson(res, 200, result, safeOrigin);
              return;
            }
            sendJson(res, 404, { error: 'Not found' }, safeOrigin);
            return;
          } catch (err) {
            if (ac.signal.aborted) return;
            const status = err instanceof HttpError ? err.status : 500;
            sendJson(res, status, { error: err instanceof Error ? err.message : String(err) }, safeOrigin);
            return;
          } finally {
            res.off('close', onClose);
            activeControllers.delete(ac);
          }
        }
        sendJson(res, 404, { error: 'Not found' }, safeOrigin);
        return;
      }

      sendJson(res, 404, { error: 'Not found' }, safeOrigin);
      return;
    }

    if (pathname === '/oauth' || pathname.startsWith('/oauth/')) {
      sendJson(res, 404, { error: 'Not found' }, safeOrigin);
      return;
    }

    // Static hosting (GET / HEAD only)
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method not allowed' }, safeOrigin);
      return;
    }

    const assetKey = pathname === '/' ? '/index.html' : pathname;
    let entry = decodedAssets.get(assetKey);
    let isHtml = assetKey === '/index.html' || assetKey.endsWith('.html');

    if (!entry) {
      // Missing static asset paths with extensions must return 404 rather than SPA fallback.
      if (STATIC_EXTENSION_RE.test(pathname)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      entry = decodedAssets.get('/index.html');
      isHtml = true;
    }

    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
    const supportsGzip = /\bgzip\b/i.test(acceptEncoding);
    const body = supportsGzip ? entry.gz : gunzipSync(entry.gz);

    const headers: Record<string, string | number> = {
      'Content-Type': entry.mime,
      'Content-Length': body.length,
      'Vary': 'Accept-Encoding',
      'Cache-Control': isHtml
        ? 'no-cache'
        : pathname.startsWith('/assets/')
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=3600',
    };
    if (supportsGzip) {
      headers['Content-Encoding'] = 'gzip';
    }
    if (isHtml) {
      headers['Content-Security-Policy'] = 'frame-ancestors app://obsidian.md';
    }

    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(body);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });

  let stopped = false;
  return {
    port,
    url: expectedOrigin,
    origin: expectedOrigin,
    stop: () => {
      if (stopped) return;
      stopped = true;
      for (const ac of activeControllers) {
        try {
          ac.abort(new Error('Bridge stopped'));
        } catch {
          /* ignore */
        }
      }
      activeControllers.clear();
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      server.close();
    },
  };
}
