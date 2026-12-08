// Self-contained OpenAI-compatible provider forwarding for the Obsidian local bridge.
// Uses Node's built-in http/https instead of renderer fetch so upstream endpoints
// without CORS headers (OpenAI, DeepSeek, Zhipu, Ollama, local gateways) work directly.

import http from 'node:http';
import https from 'node:https';
import type { WebSearchRouter } from './search/router';
import type { SearchResultItem } from './search/types';

export class HttpError extends Error {
  status: number;
  upstreamStatus?: number;

  constructor(status: number, message: string, upstreamStatus?: number) {
    super(message);
    this.status = status;
    this.upstreamStatus = upstreamStatus;
  }
}

export interface ProviderModel {
  id: string;
  vision?: boolean;
  contextLength?: number;
}

export interface SanitizedProvider {
  name: string;
  baseURL: string;
  apiKey: string;
  models: ProviderModel[];
}

export interface ModelCatalogEntry {
  id: string;
  name: string;
  provider: string;
  vision?: boolean;
}

export interface ImageInput {
  data: string;
  mimeType: string;
}

export interface ChatMessageInput {
  role?: string;
  content?: string;
}

export interface ResolvedTarget {
  provider: SanitizedProvider;
  model: ProviderModel;
  reroutedFrom?: string;
}

const OWN_PROVIDER_CAP = 12;
const OWN_MODEL_CAP = 60;
const IMAGE_MEDIA = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const UNCHANGEABLE_STATUS = new Set([401, 402, 403, 429]);
const REFUSAL_STATUS = new Set([400, 404, 422]);
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

export function isOpenRouterURL(baseURL: unknown): boolean {
  return /openrouter\.ai/i.test(String(baseURL ?? ''));
}

export function baseDirective(): string {
  return [
    `Current date: ${new Date().toISOString().slice(0, 10)}.`,
    'Respond in the language of the latest user message unless asked otherwise.',
    'Bracketed markers such as [Note], [Reference: …], [Link snapshot: …], [Important]…[/Important] and [Stale: …] are provenance labels attached to your context by the canvas. Use them to judge where information came from and how much to trust it; never repeat the markers themselves in your answer.',
  ].join(' ');
}

/** Sanitize client-supplied providers while keeping `vision` strictly 3-state (`true | false | undefined`). */
export function sanitizeProviders(list: unknown): SanitizedProvider[] {
  const out: SanitizedProvider[] = [];
  for (const item of (Array.isArray(list) ? list : []).slice(0, OWN_PROVIDER_CAP)) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const baseURL = String(raw.baseURL ?? '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(baseURL)) continue;
    const name = String(raw.name || 'Custom').slice(0, 40);
    const rawModels = Array.isArray(raw.models) ? raw.models : [];
    const models: ProviderModel[] = [];
    for (const entry of rawModels.slice(0, OWN_MODEL_CAP)) {
      const m = typeof entry === 'string'
        ? { id: entry }
        : entry && typeof entry === 'object'
          ? (entry as Record<string, unknown>)
          : null;
      if (!m || typeof m.id !== 'string' || !m.id.trim()) continue;
      const model: ProviderModel = { id: m.id.trim() };
      if (typeof m.vision === 'boolean') model.vision = m.vision;
      if (typeof m.contextLength === 'number' && Number.isFinite(m.contextLength)) {
        model.contextLength = m.contextLength;
      }
      models.push(model);
    }
    if (models.length === 0) continue;
    out.push({
      name,
      baseURL,
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
      models,
    });
  }
  return out;
}

export function buildModelsPayload(
  providers: SanitizedProvider[],
  searchRouter?: WebSearchRouter,
): {
  models: ModelCatalogEntry[];
  default: string | null;
  capabilities: {
    webSearch: boolean;
    searchEngine: string;
    scholarSearch: boolean;
    vision: boolean;
    agentReach?: boolean;
    preferNativeModelSearch?: boolean;
  };
} {
  const taken = new Set<string>();
  const models: ModelCatalogEntry[] = [];
  for (const p of providers) {
    for (const m of p.models) {
      if (taken.has(m.id)) continue;
      taken.add(m.id);
      const shortId = m.id.includes('/') ? m.id.split('/').slice(1).join('/') : m.id;
      const entry: ModelCatalogEntry = {
        id: m.id,
        name: `${shortId} (${p.name})`,
        provider: p.name,
      };
      if (typeof m.vision === 'boolean') entry.vision = m.vision;
      models.push(entry);
    }
  }
  const openrouterPresent = providers.some((p) => isOpenRouterURL(p.baseURL));
  if (!searchRouter) {
    return {
      models,
      default: models[0]?.id ?? null,
      capabilities: {
        webSearch: openrouterPresent,
        searchEngine: 'none',
        scholarSearch: false,
        vision: models.some((m) => m.vision === true),
      },
    };
  }
  const sc = searchRouter.getCapabilities();
  return {
    models,
    default: models[0]?.id ?? null,
    capabilities: {
      webSearch: openrouterPresent || sc.webSearch,
      searchEngine: sc.primaryEngine !== 'none' ? sc.primaryEngine : openrouterPresent ? 'openrouter' : 'none',
      scholarSearch: sc.scholarSearch,
      vision: models.some((m) => m.vision === true),
      agentReach: sc.agentReach,
      preferNativeModelSearch: sc.preferNativeModelSearch,
    },
  };
}

interface NodeFetchResponse {
  ok: boolean;
  status: number;
  body: ReadableStream<Uint8Array>;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
}

const CROSS_ORIGIN_SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);
const REDIRECT_BODY_HEADERS = new Set(['content-length', 'content-type']);

function stripHeaders(
  headers: Record<string, string> | undefined,
  dropSet: Set<string>,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!dropSet.has(key.toLowerCase())) {
      out[key] = value;
    }
  }
  return out;
}

function abortReasonError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  if (typeof reason === 'string' && reason) return new Error(reason);
  return new Error('Aborted');
}

export function nodeFetch(
  urlStr: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  } = {},
  redirectsLeft = 3,
): Promise<NodeFetchResponse> {
  return new Promise((resolve, reject) => {
    if (init.signal?.aborted) {
      reject(abortReasonError(init.signal));
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      reject(new Error(`Invalid URL: ${urlStr}`));
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error(`Unsupported protocol: ${parsed.protocol}`));
      return;
    }

    const transport = parsed.protocol === 'https:' ? https : http;
    const headers: Record<string, string> = {
      'Accept-Encoding': 'identity',
      ...(init.headers ?? {}),
    };
    if (init.body !== undefined && !('Content-Length' in headers) && !('content-length' in headers)) {
      headers['Content-Length'] = String(Buffer.byteLength(init.body, 'utf8'));
    }

    let settled = false;
    const req = transport.request(
      parsed,
      {
        method: init.method ?? 'GET',
        headers,
      },
      (res) => {
        init.signal?.removeEventListener('abort', onPreResponseAbort);
        const status = res.statusCode ?? 0;
        const loc = res.headers.location;
        if (status >= 300 && status < 400 && loc && redirectsLeft > 0) {
          res.resume();
          let nextParsed: URL;
          try {
            nextParsed = new URL(loc, parsed);
          } catch {
            settled = true;
            reject(new Error(`Invalid redirect URL: ${loc}`));
            return;
          }
          // Mirror standard Fetch redirect behavior: never forward credentials cross-origin.
          const crossOrigin = nextParsed.origin !== parsed.origin;
          const baseHeaders = crossOrigin
            ? stripHeaders(init.headers, CROSS_ORIGIN_SENSITIVE_HEADERS)
            : init.headers;
          const nextInit = status === 307 || status === 308
            ? { ...init, headers: baseHeaders }
            : { method: 'GET', headers: stripHeaders(baseHeaders, REDIRECT_BODY_HEADERS), signal: init.signal };
          settled = true;
          resolve(nodeFetch(nextParsed.href, nextInit, redirectsLeft - 1));
          return;
        }

        let streamClosed = false;
        let cleanupStreamAbort = () => {};
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const closeOnce = () => {
              if (streamClosed) return;
              streamClosed = true;
              cleanupStreamAbort();
              try { controller.close(); } catch { /* ignore */ }
            };
            const errorOnce = (err: Error) => {
              if (streamClosed) return;
              streamClosed = true;
              cleanupStreamAbort();
              try { controller.error(err); } catch { /* ignore */ }
            };
            const onStreamAbort = () => {
              const err = abortReasonError(init.signal);
              errorOnce(err);
              req.destroy();
              res.destroy();
            };
            cleanupStreamAbort = () => {
              init.signal?.removeEventListener('abort', onStreamAbort);
            };
            if (init.signal?.aborted) {
              onStreamAbort();
              return;
            }
            init.signal?.addEventListener('abort', onStreamAbort, { once: true });

            res.on('data', (chunk: Buffer | string) => {
              if (streamClosed) return;
              const bytes = Buffer.isBuffer(chunk) ? new Uint8Array(chunk) : new TextEncoder().encode(chunk);
              try { controller.enqueue(bytes); } catch { /* stream cancelled */ }
            });
            res.on('end', closeOnce);
            res.on('close', () => {
              if (streamClosed) return;
              if (!res.complete) {
                errorOnce(new Error('Upstream connection closed prematurely'));
              } else {
                closeOnce();
              }
            });
            res.on('error', (err) => {
              errorOnce(err);
            });
          },
          cancel() {
            streamClosed = true;
            cleanupStreamAbort();
            req.destroy();
            res.destroy();
          },
        });

        const readText = async () => {
          const reader = body.getReader();
          const parts: Uint8Array[] = [];
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) parts.push(value);
            }
          } finally {
            reader.releaseLock();
          }
          return Buffer.concat(parts).toString('utf8');
        };

        settled = true;
        resolve({
          ok: status >= 200 && status < 300,
          status,
          body,
          text: readText,
          json: async () => JSON.parse(await readText()),
        });
      },
    );

    const onPreResponseAbort = () => {
      const err = abortReasonError(init.signal);
      req.destroy(err);
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    init.signal?.addEventListener('abort', onPreResponseAbort, { once: true });

    req.on('error', (err) => {
      init.signal?.removeEventListener('abort', onPreResponseAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    if (init.body !== undefined) {
      req.write(init.body);
    }
    req.end();
  });
}

export async function probeUpstreamModels(
  baseURLRaw: unknown,
  apiKeyRaw: unknown,
  signal?: AbortSignal,
): Promise<Array<{ id: string; created?: number; vision?: boolean; contextLength?: number }>> {
  const baseURL = String(baseURLRaw ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(baseURL)) {
    throw new HttpError(400, 'baseURL required');
  }
  const apiKey = typeof apiKeyRaw === 'string' ? apiKeyRaw.trim() : '';
  const timeout = AbortSignal.timeout(15_000);
  const combined = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([timeout, signal]) : timeout;

  let res: NodeFetchResponse;
  try {
    res = await nodeFetch(`${baseURL}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: combined,
    });
  } catch (err) {
    throw new HttpError(502, `could not reach the endpoint: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!res.ok) {
    throw new HttpError(res.status, `endpoint answered HTTP ${res.status}`, res.status);
  }

  const body = (await res.json()) as { data?: unknown[]; models?: unknown[] };
  const rawList = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
  const models: Array<{ id: string; created?: number; vision?: boolean; contextLength?: number }> = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    const rawId = typeof m.id === 'string' ? m.id : typeof m.name === 'string' ? m.name : '';
    const id = rawId.replace(/^models\//, '').trim();
    if (!id) continue;
    const out: { id: string; created?: number; vision?: boolean; contextLength?: number } = { id };
    if (typeof m.created === 'number') out.created = m.created;
    const arch = m.architecture as { input_modalities?: unknown } | undefined;
    if (Array.isArray(arch?.input_modalities)) {
      out.vision = arch.input_modalities.includes('image');
    }
    if (typeof m.context_length === 'number') {
      out.contextLength = m.context_length;
    }
    models.push(out);
  }
  return models;
}

export function resolveTarget(
  requestedId: unknown,
  hasImages: boolean,
  requestProviders: SanitizedProvider[],
  registeredProviders: SanitizedProvider[],
): ResolvedTarget | null {
  const pool = [...requestProviders, ...registeredProviders];
  if (pool.length === 0) return null;

  let picked: ResolvedTarget | null = null;
  if (typeof requestedId === 'string' && requestedId.trim()) {
    for (const p of pool) {
      const match = p.models.find((m) => m.id === requestedId);
      if (match) {
        picked = { provider: p, model: match };
        break;
      }
    }
  }
  if (!picked) {
    for (const p of pool) {
      if (p.models.length > 0) {
        picked = { provider: p, model: p.models[0] };
        break;
      }
    }
  }
  if (!picked) return null;

  // Reroute ONLY when explicitly marked text-only (`vision === false`).
  if (hasImages && picked.model.vision === false) {
    for (const p of pool) {
      const visionModel = p.models.find((m) => m.vision === true);
      if (visionModel) {
        return { provider: p, model: visionModel, reroutedFrom: picked.model.id };
      }
    }
  }
  return picked;
}

interface OpenAiToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

type UpstreamMessage =
  | { role: 'system' | 'user' | 'assistant'; content: string }
  | {
      role: 'user';
      content: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
    }
  | { role: 'assistant'; content: string | null; tool_calls?: OpenAiToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export function buildUpstreamMessages(rawMessages: unknown, rawImages: unknown): UpstreamMessage[] {
  const systemParts: string[] = [baseDirective()];
  const out: UpstreamMessage[] = [];

  for (const item of Array.isArray(rawMessages) ? rawMessages : []) {
    if (!item || typeof item !== 'object') continue;
    const m = item as ChatMessageInput;
    if (typeof m.content !== 'string') continue;
    if (m.role === 'system') {
      systemParts.push(m.content);
      continue;
    }
    out.push({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    });
  }

  if (out.length === 0) {
    throw new HttpError(400, 'messages: nothing to send');
  }

  const images = (Array.isArray(rawImages) ? rawImages : []).filter(
    (img): img is ImageInput =>
      !!img &&
      typeof img === 'object' &&
      typeof (img as ImageInput).data === 'string' &&
      IMAGE_MEDIA.has((img as ImageInput).mimeType),
  );

  if (images.length > 0) {
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i].role !== 'user') continue;
      const textContent = typeof out[i].content === 'string' ? (out[i].content as string) : '';
      out[i] = {
        role: 'user',
        content: [
          { type: 'text', text: textContent },
          ...images.map((img) => ({
            type: 'image_url' as const,
            image_url: { url: `data:${img.mimeType};base64,${img.data}` },
          })),
        ],
      };
      break;
    }
  }

  return [{ role: 'system', content: systemParts.join('\n\n') }, ...out];
}

function buildHeaders(provider: SanitizedProvider, openrouter: boolean): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
    ...(openrouter
      ? {
          'HTTP-Referer': 'https://github.com/chenxiachan/thoughtdag',
          'X-Title': 'ThoughtDAG',
        }
      : {}),
  };
}

async function fetchUpstreamChat(
  provider: SanitizedProvider,
  modelId: string,
  messages: UpstreamMessage[],
  stream: boolean,
  openrouter: boolean,
  reasoningEnabled: boolean | undefined,
  signal: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS,
  tools?: OpenAiToolDef[],
): Promise<{ res: NodeFetchResponse; timedOut: () => boolean }> {
  const payload: Record<string, unknown> = {
    model: modelId,
    messages,
    stream,
  };
  if (stream) {
    payload.stream_options = { include_usage: true };
  }
  if (openrouter && typeof reasoningEnabled === 'boolean') {
    payload.reasoning = { enabled: reasoningEnabled };
  }
  if (tools && tools.length > 0) {
    payload.tools = tools;
    payload.tool_choice = 'auto';
  }

  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = typeof AbortSignal.any === 'function' ? AbortSignal.any([deadline, signal]) : signal;
  const timedOut = () => deadline.aborted && !signal.aborted;
  let res: NodeFetchResponse;
  try {
    res = await nodeFetch(`${provider.baseURL}/chat/completions`, {
      method: 'POST',
      headers: buildHeaders(provider, openrouter),
      body: JSON.stringify(payload),
      signal: combined,
    });
  } catch (err) {
    if (timedOut()) {
      throw new HttpError(504, `${provider.name}: upstream request timed out`);
    }
    throw err;
  }
  if (res.ok) return { res, timedOut };

  const raw = await res.text().catch(() => '');
  if (timedOut()) {
    throw new HttpError(504, `${provider.name}: upstream request timed out`);
  }
  let detail = raw.slice(0, 300);
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string }; message?: string };
    detail = parsed?.error?.message ?? parsed?.message ?? detail;
  } catch {
    /* non-JSON upstream error body */
  }
  const status = res.status === 401 || res.status === 403 ? 401 : 502;
  throw new HttpError(status, `${provider.name}: HTTP ${res.status}${detail ? ` · ${detail}` : ''}`, res.status);
}

const quietRefused = new Set<string>();

export async function callChatCompletion(opts: {
  target: ResolvedTarget;
  messages: unknown;
  images: unknown;
  fast?: boolean;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<{ text: string; usage?: unknown; model: string }> {
  const { target, fast, signal, timeoutMs } = opts;
  const messages = buildUpstreamMessages(opts.messages, opts.images);
  const openrouter = isOpenRouterURL(target.provider.baseURL);
  const key = `${target.provider.baseURL} ${target.model.id}`;

  const runOnce = async (reasoningEnabled: boolean | undefined) => {
    const { res: upstream, timedOut } = await fetchUpstreamChat(
      target.provider,
      target.model.id,
      messages,
      false,
      openrouter,
      reasoningEnabled,
      signal,
      timeoutMs,
    );
    let json: {
      choices?: Array<{ message?: { content?: unknown } }>;
      usage?: unknown;
    };
    try {
      json = (await upstream.json()) as {
        choices?: Array<{ message?: { content?: unknown } }>;
        usage?: unknown;
      };
    } catch (err) {
      if (timedOut()) {
        throw new HttpError(504, `${target.provider.name}: upstream response timed out`);
      }
      throw err;
    }
    const content = json?.choices?.[0]?.message?.content;
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((part) => (typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : '')).join('')
        : '';
    return { text, usage: json?.usage, model: target.model.id };
  };

  if (!openrouter || !fast || quietRefused.has(key)) {
    return runOnce(openrouter ? true : undefined);
  }

  try {
    return await runOnce(false);
  } catch (err) {
    const status = err instanceof HttpError ? err.upstreamStatus : undefined;
    if (
      signal.aborted ||
      (err instanceof HttpError && err.status === 504) ||
      (status !== undefined && UNCHANGEABLE_STATUS.has(status))
    ) {
      throw err;
    }
    const out = await runOnce(true);
    if (status !== undefined && REFUSAL_STATUS.has(status)) {
      quietRefused.add(key);
    }
    return out;
  }
}

interface StreamReference {
  title: string;
  url: string;
  media: string;
  date?: string;
}

const MAX_TOOL_ROUNDS = 3;
const TOOL_REFUSAL_STATUS = new Set([400, 404, 422, 501]);

function extractLastUserText(messages: UpstreamMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content.trim();
    if (Array.isArray(m.content)) {
      const txt = m.content
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join(' ')
        .trim();
      if (txt) return txt;
    }
  }
  return '';
}

function buildSearchTools(
  searchRouter: WebSearchRouter | undefined,
  prefs: { webSearch: boolean; scholarSearch: boolean; gatewayOnline: boolean },
): OpenAiToolDef[] {
  if (!searchRouter) return [];
  const sc = searchRouter.getCapabilities();
  const s = searchRouter.getSettings();
  const tools: OpenAiToolDef[] = [];

  if (prefs.webSearch && !prefs.gatewayOnline && sc.webSearch) {
    tools.push({
      type: 'function',
      function: {
        name: 'web_search',
        description:
          'Search the web for current facts, documentation, news, or verifiable claims. Cite results inline as [n].',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Concise search query' },
          },
          required: ['query'],
        },
      },
    });
  }

  if (prefs.webSearch && !prefs.gatewayOnline && sc.agentReach) {
    tools.push({
      type: 'function',
      function: {
        name: 'platform_search',
        description:
          'Search specific platforms (github, v2ex, youtube, bilibili, web) or read a direct URL via local Agent Reach.',
        parameters: {
          type: 'object',
          properties: {
            channel: { type: 'string', description: 'Platform channel: web, github, v2ex, youtube, bilibili' },
            action: { type: 'string', description: 'Read-only action: search, read, hot, subtitle' },
            query: { type: 'string', description: 'Search keywords or target URL' },
          },
          required: ['query'],
        },
      },
    });
  }

  if (prefs.scholarSearch && s.academic.arxivEnabled) {
    tools.push({
      type: 'function',
      function: {
        name: 'arxiv_search',
        description: 'Search arXiv for academic preprints and papers. Cite results inline as [n].',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Paper topic, title, or author in English' },
          },
          required: ['query'],
        },
      },
    });
  }

  if (prefs.scholarSearch && s.academic.semanticScholarEnabled) {
    tools.push({
      type: 'function',
      function: {
        name: 'semantic_scholar',
        description: 'Search Semantic Scholar across peer-reviewed papers with citation counts. Cite results inline as [n].',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Paper topic, title, or author in English' },
          },
          required: ['query'],
        },
      },
    });
  }

  return tools;
}

export async function streamChatCompletion(opts: {
  target: ResolvedTarget;
  messages: unknown;
  images: unknown;
  webSearch?: boolean;
  scholarSearch?: boolean;
  searchEngine?: string;
  searchRouter?: WebSearchRouter;
  signal: AbortSignal;
  writeEvent: (payload: unknown) => void;
  timeoutMs?: number;
}): Promise<{ emittedChars: number }> {
  const { target, webSearch, scholarSearch, searchEngine, searchRouter, signal, writeEvent, timeoutMs } = opts;
  const messages = buildUpstreamMessages(opts.messages, opts.images);
  const openrouter = isOpenRouterURL(target.provider.baseURL);

  if (target.reroutedFrom) {
    writeEvent({ rerouted: { from: target.reroutedFrom, to: target.model.id } });
  }

  const preferNative = searchRouter ? searchRouter.getSettings().preferNativeModelSearch : true;
  const gatewayOnline =
    openrouter &&
    webSearch !== false &&
    preferNative &&
    !target.model.id.endsWith(':online') &&
    (!searchEngine || searchEngine === 'server' || searchEngine === 'openrouter');
  if (gatewayOnline) {
    writeEvent({ gatewaySearch: true });
  }

  const activeTools = buildSearchTools(searchRouter, {
    webSearch: webSearch !== false,
    scholarSearch: scholarSearch !== false,
    gatewayOnline,
  });

  const orderedSources: StreamReference[] = [];
  const citations = new Map<string, StreamReference>();
  let emittedChars = 0;
  let sawStreamError = false;
  let lastUsage: unknown;

  const pushNumberedSources = (items: SearchResultItem[]): string => {
    if (items.length === 0) return 'No results found.';
    const start = orderedSources.length;
    const lines: string[] = [];
    items.forEach((item, idx) => {
      const ref: StreamReference = {
        title: item.title,
        url: item.url,
        media: item.source,
        ...(item.publishedAt ? { date: item.publishedAt } : {}),
      };
      orderedSources.push(ref);
      lines.push(
        `[${start + idx + 1}] ${item.title}${item.authors ? ` — ${item.authors}` : ''}${item.publishedAt ? ` (${item.publishedAt})` : ''}\n${item.url}\n${item.snippet}`,
      );
    });
    return lines.join('\n\n');
  };

  const runTool = async (name: string, rawArgs: string): Promise<string> => {
    if (!searchRouter) return 'Search router unavailable.';
    let args: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(rawArgs || '{}');
      if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>;
    } catch {
      /* fallback to empty */
    }
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    writeEvent({ tool: { name, query: query || name } });

    if (name === 'web_search') {
      const res = await searchRouter.searchWeb({ query, limit: 5 }, signal);
      return res.ok ? pushNumberedSources(res.items) : `Search failed: ${res.error || 'no results'}`;
    }
    if (name === 'platform_search') {
      const channel = typeof args.channel === 'string' && args.channel.trim() ? args.channel.trim() : 'web';
      const action = typeof args.action === 'string' && args.action.trim() ? args.action.trim() : 'search';
      const res = await searchRouter.searchAgentReach({ channel, action, query, url: query, limit: 5 }, signal);
      return res.ok ? pushNumberedSources(res.items) : `Platform search failed: ${res.error || res.guidance || 'no results'}`;
    }
    if (name === 'arxiv_search') {
      const res = await searchRouter.searchAcademic({ query, source: 'arxiv', limit: 5 }, signal);
      return res.items.length > 0 ? pushNumberedSources(res.items) : 'No arXiv results found.';
    }
    if (name === 'semantic_scholar') {
      const res = await searchRouter.searchAcademic({ query, source: 'semantic_scholar', limit: 5 }, signal);
      return res.items.length > 0 ? pushNumberedSources(res.items) : 'No Semantic Scholar results found.';
    }
    return `Unsupported tool: ${name}`;
  };

  const consumeStream = async (
    modelId: string,
    reqMessages: UpstreamMessage[],
    reqTools?: OpenAiToolDef[],
  ): Promise<{ roundText: string; toolCalls: OpenAiToolCall[] }> => {
    const { res: upstream, timedOut } = await fetchUpstreamChat(
      target.provider,
      modelId,
      reqMessages,
      true,
      openrouter,
      openrouter ? true : undefined,
      signal,
      timeoutMs,
      reqTools,
    );
    if (!upstream.body) {
      throw new HttpError(502, `${target.provider.name}: empty response body`);
    }

    const reader = upstream.body.getReader();
    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const decoder = new TextDecoder();
    let buffer = '';
    let streamDone = false;
    let roundText = '';
    const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();

    const processLine = (rawLine: string): boolean => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return false;
      const data = line.slice(5).trim();
      if (!data) return false;
      if (data === '[DONE]') return true;

      let parsed: {
        error?: { message?: string } | string;
        usage?: unknown;
        choices?: Array<{
          delta?: {
            content?: string;
            reasoning?: string;
            reasoning_content?: string;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
            annotations?: Array<{ type?: string; url_citation?: { url?: string; title?: string } }>;
          };
        }>;
      };
      try {
        parsed = JSON.parse(data);
      } catch {
        return false;
      }

      if (parsed.error) {
        sawStreamError = true;
        const msg = typeof parsed.error === 'string' ? parsed.error : (parsed.error.message ?? String(parsed.error));
        writeEvent({ error: msg });
        return true;
      }

      if (parsed.usage) lastUsage = parsed.usage;

      const delta = parsed.choices?.[0]?.delta;
      if (!delta) return false;

      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === 'string' && reasoning.length > 0) {
        writeEvent({ reasoning });
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          const prev = toolCallMap.get(idx) ?? {
            id: tc.id || `call_${idx}_${Date.now()}`,
            name: '',
            arguments: '',
          };
          if (tc.id) prev.id = tc.id;
          if (typeof tc.function?.name === 'string') prev.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string') prev.arguments += tc.function.arguments;
          toolCallMap.set(idx, prev);
        }
      }
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        emittedChars += delta.content.length;
        roundText += delta.content;
        writeEvent({ text: delta.content });
      }
      for (const ann of delta.annotations ?? []) {
        const c = ann.url_citation;
        if (c?.url && !citations.has(c.url)) {
          citations.set(c.url, { title: c.title || c.url, url: c.url, media: 'Web' });
        }
      }
      return false;
    };

    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          streamDone = true;
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (processLine(line)) {
            const toolCalls: OpenAiToolCall[] = [...toolCallMap.entries()]
              .sort((a, b) => a[0] - b[0])
              .filter(([, v]) => Boolean(v.name))
              .map(([, v]) => ({
                id: v.id,
                type: 'function',
                function: { name: v.name, arguments: v.arguments },
              }));
            return { roundText, toolCalls };
          }
        }
      }
      if (!signal.aborted && buffer.trim()) {
        processLine(buffer);
      }
    } catch (err) {
      if (signal.aborted) {
        return { roundText, toolCalls: [] };
      }
      if (timedOut()) {
        throw new HttpError(504, `${target.provider.name}: upstream stream timed out`);
      }
      throw err;
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (!streamDone) {
        await reader.cancel().catch(() => {});
      }
      reader.releaseLock();
    }

    const toolCalls: OpenAiToolCall[] = [...toolCallMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, v]) => Boolean(v.name))
      .map(([, v]) => ({
        id: v.id,
        type: 'function',
        function: { name: v.name, arguments: v.arguments },
      }));
    return { roundText, toolCalls };
  };

  if (activeTools.length === 0) {
    await consumeStream(gatewayOnline ? `${target.model.id}:online` : target.model.id, messages);
    if (gatewayOnline && emittedChars === 0 && !sawStreamError && !signal.aborted) {
      await consumeStream(target.model.id, messages);
    }
  } else {
    const toolDirective =
      'Search tools are available when needed for recent facts, external links, or papers. Cite any tool result inline using [n]. Never end immediately after a tool call without writing a synthesized answer.';
    const loopMessages: UpstreamMessage[] = messages.map((m, idx) =>
      idx === 0 && m.role === 'system' && typeof m.content === 'string'
        ? { ...m, content: `${m.content}\n\n${toolDirective}` }
        : m,
    );

    let fallbackUsed = false;
    let lastRoundHadTools = false;
    for (let round = 0; round < MAX_TOOL_ROUNDS && !signal.aborted && !sawStreamError; round++) {
      let roundOutcome: { roundText: string; toolCalls: OpenAiToolCall[] };
      try {
        roundOutcome = await consumeStream(target.model.id, loopMessages, activeTools);
      } catch (err) {
        const upStatus = err instanceof HttpError ? err.upstreamStatus : undefined;
        if (round === 0 && upStatus !== undefined && TOOL_REFUSAL_STATUS.has(upStatus) && searchRouter) {
          fallbackUsed = true;
          const query = extractLastUserText(messages).slice(0, 180);
          if (query) {
            const sc = searchRouter.getCapabilities();
            const preBlocks: string[] = [];
            if (webSearch !== false && sc.webSearch) {
              writeEvent({ tool: { name: 'web_search', query } });
              const wRes = await searchRouter.searchWeb({ query, limit: 5 }, signal);
              if (wRes.ok && wRes.items.length > 0) preBlocks.push(pushNumberedSources(wRes.items));
            } else if (scholarSearch !== false && sc.scholarSearch) {
              writeEvent({ tool: { name: 'arxiv_search', query } });
              const aRes = await searchRouter.searchAcademic({ query, source: 'both', limit: 5 }, signal);
              if (aRes.items.length > 0) preBlocks.push(pushNumberedSources(aRes.items));
            }
            const fallbackMessages: UpstreamMessage[] = [...messages];
            if (preBlocks.length > 0) {
              fallbackMessages.push({
                role: 'user',
                content:
                  `Search results (cite inline as [n]):\n\n${preBlocks.join('\n\n')}\n\n` +
                  'Please answer the previous question using these results and your own knowledge.',
              });
            }
            await consumeStream(target.model.id, fallbackMessages);
          } else {
            await consumeStream(target.model.id, messages);
          }
          break;
        }
        throw err;
      }

      if (roundOutcome.toolCalls.length === 0) {
        lastRoundHadTools = false;
        break;
      }

      lastRoundHadTools = true;
      loopMessages.push({
        role: 'assistant',
        content: roundOutcome.roundText || null,
        tool_calls: roundOutcome.toolCalls,
      });

      for (const tc of roundOutcome.toolCalls) {
        if (signal.aborted) break;
        const toolResult = await runTool(tc.function.name, tc.function.arguments);
        loopMessages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: toolResult,
        });
      }
    }

    if (!fallbackUsed && lastRoundHadTools && !signal.aborted && !sawStreamError) {
      await consumeStream(target.model.id, loopMessages);
    }
  }

  if (!signal.aborted) {
    if (emittedChars === 0 && !sawStreamError) {
      writeEvent({ error: `Model produced no text (model: ${target.model.id}${gatewayOnline ? ' via :online' : ''})` });
    }
    const mergedSources: StreamReference[] = [...orderedSources];
    const seenUrls = new Set(orderedSources.map((s) => s.url));
    for (const c of citations.values()) {
      if (!seenUrls.has(c.url)) {
        seenUrls.add(c.url);
        mergedSources.push(c);
      }
    }
    if (mergedSources.length > 0) {
      writeEvent({ sources: mergedSources });
    }
    if (lastUsage) {
      writeEvent({ usage: lastUsage });
    }
  }

  return { emittedChars };
}
