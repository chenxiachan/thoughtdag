import type { RawSearchCandidate } from './types';

export interface RrfInputList {
  backend: 'bm25' | 'vector' | 'yolo';
  items: RawSearchCandidate[];
}

export interface FusedCandidate {
  path: string;
  score: number;
  snippet: string;
  lineRange: [number, number];
  page?: number;
  backend: 'bm25' | 'vector' | 'yolo' | 'hybrid';
}

/**
 * Reciprocal Rank Fusion (k=60) across multiple retrieval adapters.
 */
export function fuseRrf(lists: RrfInputList[], k = 60): FusedCandidate[] {
  const nonEmpty = lists.filter((l) => l.items.length > 0);
  if (nonEmpty.length === 0) return [];

  const byPath = new Map<
    string,
    {
      rrfScore: number;
      snippet: string;
      lineRange: [number, number];
      page?: number;
      backends: Set<'bm25' | 'vector' | 'yolo'>;
      bestRawScore: number;
    }
  >();

  for (const list of nonEmpty) {
    for (let rank = 0; rank < list.items.length; rank++) {
      const item = list.items[rank];
      const contrib = 1 / (k + rank + 1);
      const existing = byPath.get(item.path);
      if (!existing) {
        byPath.set(item.path, {
          rrfScore: contrib,
          snippet: item.snippet,
          lineRange: item.lineRange,
          ...(typeof item.page === 'number' ? { page: item.page } : {}),
          backends: new Set([list.backend]),
          bestRawScore: item.score,
        });
      } else {
        existing.rrfScore += contrib;
        existing.backends.add(list.backend);
        if ((!existing.snippet && item.snippet) || item.score > existing.bestRawScore) {
          if (item.snippet) existing.snippet = item.snippet;
          if (item.lineRange[0] > 0) existing.lineRange = item.lineRange;
          if (typeof item.page === 'number') existing.page = item.page;
          existing.bestRawScore = item.score;
        }
      }
    }
  }

  return [...byPath.entries()]
    .sort((a, b) => b[1].rrfScore - a[1].rrfScore)
    .map(([path, entry]) => {
      const backend: FusedCandidate['backend'] =
        entry.backends.size > 1 ? 'hybrid' : ([...entry.backends][0] ?? 'bm25');
      return {
        path,
        score: Number(entry.rrfScore.toFixed(6)),
        snippet: entry.snippet,
        lineRange: entry.lineRange,
        ...(typeof entry.page === 'number' ? { page: entry.page } : {}),
        backend,
      };
    });
}
