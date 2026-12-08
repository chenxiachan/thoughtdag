import { nodeFetch } from '../providers';
import type { SearchResultItem } from './types';

type FetchFn = typeof nodeFetch;

const DEFAULT_ARXIV_ENDPOINT = 'https://export.arxiv.org/api/query';
const DEFAULT_S2_ENDPOINT = 'https://api.semanticscholar.org/graph/v1/paper/search';

function combineSignal(signal: AbortSignal | undefined, timeoutMs = 20_000): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (signal && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeout, signal]);
  }
  return signal ?? timeout;
}

export async function arxivSearch(
  query: string,
  maxResults = 5,
  signal?: AbortSignal,
  fetchFn: FetchFn = nodeFetch,
  endpointOverride?: string,
): Promise<SearchResultItem[]> {
  const u = new URL(endpointOverride || DEFAULT_ARXIV_ENDPOINT);
  u.searchParams.set('search_query', `all:${query}`);
  u.searchParams.set('max_results', String(maxResults));
  u.searchParams.set('sortBy', 'relevance');

  const res = await fetchFn(u.href, { signal: combineSignal(signal) });
  if (!res.ok) throw new Error(`arXiv HTTP ${res.status}`);
  const xml = await res.text();
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => m[1]);
  const field = (s: string, tag: string) => {
    const m = s.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
    return m ? m[1].replace(/\s+/g, ' ').trim() : '';
  };

  return entries
    .map((e): SearchResultItem | null => {
      const url = field(e, 'id').replace(/^http:\/\//i, 'https://');
      if (!url) return null;
      const published = field(e, 'published').slice(0, 10) || undefined;
      const authors = [...e.matchAll(/<name>([^<]+)<\/name>/g)]
        .map((m) => m[1].trim())
        .filter(Boolean)
        .slice(0, 3)
        .join(', ');
      return {
        title: field(e, 'title') || url,
        url,
        snippet: field(e, 'summary').slice(0, 500),
        engine: 'arxiv',
        source: 'arXiv',
        ...(published ? { publishedAt: published } : {}),
        ...(authors ? { authors } : {}),
        sourceTier: 'L3',
        authorship: 'external_reference',
        profileEligible: false,
      };
    })
    .filter((x): x is SearchResultItem => x !== null);
}

export async function semanticScholarSearch(
  query: string,
  limit = 5,
  signal?: AbortSignal,
  fetchFn: FetchFn = nodeFetch,
  endpointOverride?: string,
): Promise<SearchResultItem[]> {
  const u = new URL(endpointOverride || DEFAULT_S2_ENDPOINT);
  u.searchParams.set('query', query);
  u.searchParams.set('limit', String(limit));
  u.searchParams.set('fields', 'title,abstract,year,citationCount,url,authors');

  const res = await fetchFn(u.href, { signal: combineSignal(signal) });
  if (!res.ok) throw new Error(`Semantic Scholar HTTP ${res.status}`);
  const data = (await res.json()) as {
    data?: Array<{
      title?: string;
      url?: string;
      abstract?: string;
      year?: number;
      citationCount?: number;
      authors?: Array<{ name?: string }>;
    }>;
  };

  return (data.data ?? [])
    .map((p): SearchResultItem | null => {
      const title = (p.title ?? '').trim();
      const url = (p.url ?? '').trim();
      if (!title && !url) return null;
      const citePart = p.citationCount != null ? ` (cited ${p.citationCount}×)` : '';
      const snippet = `${(p.abstract ?? '').replace(/\s+/g, ' ').trim().slice(0, 460)}${citePart}`.trim();
      const authors = (p.authors ?? [])
        .map((a) => a.name?.trim() ?? '')
        .filter(Boolean)
        .slice(0, 3)
        .join(', ');
      return {
        title: title || url,
        url: url || `https://www.semanticscholar.org/search?q=${encodeURIComponent(title)}`,
        snippet,
        engine: 'semantic_scholar',
        source: 'Semantic Scholar',
        ...(p.year ? { publishedAt: String(p.year) } : {}),
        ...(authors ? { authors } : {}),
        sourceTier: 'L3',
        authorship: 'external_reference',
        profileEligible: false,
      };
    })
    .filter((x): x is SearchResultItem => x !== null);
}
