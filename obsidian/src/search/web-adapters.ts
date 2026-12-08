import { nodeFetch } from '../providers';
import {
  redactSecrets,
  type SearchResultItem,
  type WebSearchEngineId,
} from './types';

export type SearchHttpFetch = typeof nodeFetch;

export interface WebSearchAdapterOptions {
  query: string;
  limit: number;
  apiKey: string;
  signal?: AbortSignal;
  endpointOverride?: string;
  fetchFn?: SearchHttpFetch;
}

export interface WebSearchEngineAdapter {
  readonly id: WebSearchEngineId;
  search(opts: WebSearchAdapterOptions): Promise<SearchResultItem[]>;
}

const DEFAULT_ENDPOINTS: Record<WebSearchEngineId, string> = {
  tavily: 'https://api.tavily.com/search',
  exa: 'https://api.exa.ai/search',
  metaso: 'https://metaso.cn/api/v1/search',
  firecrawl: 'https://api.firecrawl.dev/v2/search',
  brave: 'https://api.search.brave.com/res/v1/web/search',
  serper: 'https://google.serper.dev/search',
};

function makeL3Item(raw: {
  title?: unknown;
  url?: unknown;
  snippet?: unknown;
  engine: WebSearchEngineId;
  source: string;
  publishedAt?: unknown;
  authors?: unknown;
}): SearchResultItem | null {
  const url = typeof raw.url === 'string' ? raw.url.trim() : '';
  if (!url) return null;
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : url;
  const snippet = typeof raw.snippet === 'string' ? raw.snippet.replace(/\s+/g, ' ').trim().slice(0, 500) : '';
  const publishedAt =
    typeof raw.publishedAt === 'string' && raw.publishedAt.trim() ? raw.publishedAt.trim().slice(0, 32) : undefined;
  const authors = typeof raw.authors === 'string' && raw.authors.trim() ? raw.authors.trim() : undefined;
  return {
    title,
    url,
    snippet,
    engine: raw.engine,
    source: raw.source,
    ...(publishedAt ? { publishedAt } : {}),
    ...(authors ? { authors } : {}),
    sourceTier: 'L3',
    authorship: 'external_reference',
    profileEligible: false,
  };
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs = 20_000): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (signal && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeout, signal]);
  }
  return signal ?? timeout;
}

async function postJsonSafe(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  apiKey: string,
  signal?: AbortSignal,
  fetchFn: SearchHttpFetch = nodeFetch,
): Promise<unknown> {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
    signal: combineSignal(signal),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(redactSecrets(`HTTP ${res.status}: ${text.slice(0, 200)}`, [apiKey]));
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(redactSecrets(`Invalid JSON response: ${text.slice(0, 120)}`, [apiKey]));
  }
}

async function getJsonSafe(
  url: string,
  headers: Record<string, string>,
  apiKey: string,
  signal?: AbortSignal,
  fetchFn: SearchHttpFetch = nodeFetch,
): Promise<unknown> {
  const res = await fetchFn(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      ...headers,
    },
    signal: combineSignal(signal),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(redactSecrets(`HTTP ${res.status}: ${text.slice(0, 200)}`, [apiKey]));
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(redactSecrets(`Invalid JSON response: ${text.slice(0, 120)}`, [apiKey]));
  }
}

function requireKey(apiKey: string, engine: string): string {
  const k = apiKey.trim();
  if (!k) throw new Error(`${engine} API key is not configured`);
  return k;
}

const tavilyAdapter: WebSearchEngineAdapter = {
  id: 'tavily',
  async search(opts) {
    const key = requireKey(opts.apiKey, 'Tavily');
    const data = (await postJsonSafe(
      opts.endpointOverride || DEFAULT_ENDPOINTS.tavily,
      { Authorization: `Bearer ${key}` },
      { query: opts.query, max_results: opts.limit },
      key,
      opts.signal,
      opts.fetchFn,
    )) as { results?: Array<Record<string, unknown>> };
    const rows = Array.isArray(data?.results) ? data.results : [];
    return rows
      .map((r) =>
        makeL3Item({
          title: r.title,
          url: r.url,
          snippet: r.content ?? r.snippet,
          engine: 'tavily',
          source: 'Tavily',
          publishedAt: r.published_date,
        }),
      )
      .filter((x): x is SearchResultItem => x !== null)
      .slice(0, opts.limit);
  },
};

const exaAdapter: WebSearchEngineAdapter = {
  id: 'exa',
  async search(opts) {
    const key = requireKey(opts.apiKey, 'Exa');
    const data = (await postJsonSafe(
      opts.endpointOverride || DEFAULT_ENDPOINTS.exa,
      { 'x-api-key': key },
      { query: opts.query, numResults: opts.limit, contents: { text: { maxCharacters: 600 } } },
      key,
      opts.signal,
      opts.fetchFn,
    )) as { results?: Array<Record<string, unknown>> };
    const rows = Array.isArray(data?.results) ? data.results : [];
    return rows
      .map((r) =>
        makeL3Item({
          title: r.title,
          url: r.url,
          snippet:
            typeof r.text === 'string'
              ? r.text
              : Array.isArray(r.highlights) && typeof r.highlights[0] === 'string'
                ? r.highlights[0]
                : r.snippet,
          engine: 'exa',
          source: 'Exa',
          publishedAt: r.publishedDate,
          authors: r.author,
        }),
      )
      .filter((x): x is SearchResultItem => x !== null)
      .slice(0, opts.limit);
  },
};

const metasoAdapter: WebSearchEngineAdapter = {
  id: 'metaso',
  async search(opts) {
    const key = requireKey(opts.apiKey, 'Metaso');
    const data = (await postJsonSafe(
      opts.endpointOverride || DEFAULT_ENDPOINTS.metaso,
      { Authorization: `Bearer ${key}` },
      {
        q: opts.query,
        scope: 'webpage',
        size: String(opts.limit),
        includeSummary: false,
        includeRawContent: false,
        conciseSnippet: true,
      },
      key,
      opts.signal,
      opts.fetchFn,
    )) as { webpages?: Array<Record<string, unknown>>; errMsg?: string };
    // Metaso can return HTTP 200 with an error body lacking `webpages`.
    if (!data || !Array.isArray(data.webpages)) {
      throw new Error(redactSecrets(`Metaso error: ${JSON.stringify(data).slice(0, 180)}`, [key]));
    }
    return data.webpages
      .map((r) =>
        makeL3Item({
          title: r.title,
          url: r.link ?? r.url,
          snippet: r.snippet,
          engine: 'metaso',
          source: 'Metaso',
          publishedAt: r.date,
        }),
      )
      .filter((x): x is SearchResultItem => x !== null)
      .slice(0, opts.limit);
  },
};

const firecrawlAdapter: WebSearchEngineAdapter = {
  id: 'firecrawl',
  async search(opts) {
    const key = requireKey(opts.apiKey, 'Firecrawl');
    const data = (await postJsonSafe(
      opts.endpointOverride || DEFAULT_ENDPOINTS.firecrawl,
      { Authorization: `Bearer ${key}` },
      { query: opts.query, limit: opts.limit },
      key,
      opts.signal,
      opts.fetchFn,
    )) as {
      success?: boolean;
      error?: string;
      data?: { web?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
    };
    if (data?.success === false) {
      throw new Error(redactSecrets(String(data.error ?? 'Firecrawl search failed'), [key]));
    }
    const rows = Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.data?.web)
        ? data.data.web
        : [];
    return rows
      .map((r) =>
        makeL3Item({
          title: r.title,
          url: r.url,
          snippet: r.description ?? r.markdown ?? r.snippet,
          engine: 'firecrawl',
          source: 'Firecrawl',
        }),
      )
      .filter((x): x is SearchResultItem => x !== null)
      .slice(0, opts.limit);
  },
};

const braveAdapter: WebSearchEngineAdapter = {
  id: 'brave',
  async search(opts) {
    const key = requireKey(opts.apiKey, 'Brave Search');
    const base = opts.endpointOverride || DEFAULT_ENDPOINTS.brave;
    const u = new URL(base);
    u.searchParams.set('q', opts.query);
    u.searchParams.set('count', String(opts.limit));
    const data = (await getJsonSafe(
      u.href,
      { 'X-Subscription-Token': key },
      key,
      opts.signal,
      opts.fetchFn,
    )) as { web?: { results?: Array<Record<string, unknown>> } };
    const rows = Array.isArray(data?.web?.results) ? data.web.results : [];
    return rows
      .map((r) =>
        makeL3Item({
          title: r.title,
          url: r.url,
          snippet: r.description,
          engine: 'brave',
          source: 'Brave',
          publishedAt: r.page_age ?? r.age,
        }),
      )
      .filter((x): x is SearchResultItem => x !== null)
      .slice(0, opts.limit);
  },
};

const serperAdapter: WebSearchEngineAdapter = {
  id: 'serper',
  async search(opts) {
    const key = requireKey(opts.apiKey, 'Serper');
    const data = (await postJsonSafe(
      opts.endpointOverride || DEFAULT_ENDPOINTS.serper,
      { 'X-API-KEY': key },
      { q: opts.query, num: opts.limit },
      key,
      opts.signal,
      opts.fetchFn,
    )) as { organic?: Array<Record<string, unknown>> };
    const rows = Array.isArray(data?.organic) ? data.organic : [];
    return rows
      .map((r) =>
        makeL3Item({
          title: r.title,
          url: r.link ?? r.url,
          snippet: r.snippet,
          engine: 'serper',
          source: 'Serper',
          publishedAt: r.date,
        }),
      )
      .filter((x): x is SearchResultItem => x !== null)
      .slice(0, opts.limit);
  },
};

export const WEB_SEARCH_ADAPTERS: Record<WebSearchEngineId, WebSearchEngineAdapter> = {
  tavily: tavilyAdapter,
  exa: exaAdapter,
  metaso: metasoAdapter,
  firecrawl: firecrawlAdapter,
  brave: braveAdapter,
  serper: serperAdapter,
};
