// Session-only in-memory scroll progress store for canvas cards and Focus Panel.
// Never persisted to IndexedDB, localStorage, sessionStorage, or Zustand; resets on page reload.

const offsets = new Map<string, number>();

export const scrollKey = {
  cardQuestion: (nodeId: string) => `card-q:${nodeId}`,
  cardResponse: (nodeId: string, version: number | string) => `card-r:${nodeId}:${version}`,
  contentBody: (nodeId: string) => `content:${nodeId}`,
  contentLink: (nodeId: string) => `content-link:${nodeId}`,
  panelMain: (nodeId: string) => `panel-main:${nodeId}`,
  panelQuestion: (nodeId: string) => `panel-q:${nodeId}`,
} as const;

const SINGLE_PREFIXES = ['card-q:', 'content:', 'content-link:', 'panel-main:', 'panel-q:'] as const;
const VERSIONED_PREFIXES = ['card-r:'] as const;

export function getScrollOffset(key: string): number {
  return offsets.get(key) ?? 0;
}

export function setScrollOffset(key: string, scrollTop: number): void {
  if (!Number.isFinite(scrollTop) || scrollTop <= 0) {
    offsets.delete(key);
    return;
  }
  offsets.set(key, scrollTop);
}

export function clearScrollOffset(key: string): void {
  offsets.delete(key);
}

export function clearNodeScrollOffsets(nodeId: string): void {
  clearNodesScrollOffsets([nodeId]);
}

export function clearNodesScrollOffsets(ids: Iterable<string>): void {
  const idSet = ids instanceof Set ? ids : new Set(ids);
  if (idSet.size === 0) return;

  for (const k of Array.from(offsets.keys())) {
    let matched = false;
    for (const prefix of SINGLE_PREFIXES) {
      if (k.startsWith(prefix)) {
        const nid = k.slice(prefix.length);
        if (idSet.has(nid)) offsets.delete(k);
        matched = true;
        break;
      }
    }
    if (matched) continue;
    for (const prefix of VERSIONED_PREFIXES) {
      if (k.startsWith(prefix)) {
        const rest = k.slice(prefix.length);
        const sep = rest.lastIndexOf(':');
        if (sep > 0) {
          const nid = rest.slice(0, sep);
          if (idSet.has(nid)) offsets.delete(k);
        }
        break;
      }
    }
  }
}

export function shiftVersionScrollOffsets(nodeId: string, deletedIndex: number): void {
  if (!Number.isInteger(deletedIndex) || deletedIndex < 0) return;

  for (const prefix of VERSIONED_PREFIXES) {
    const keyPrefix = `${prefix}${nodeId}:`;
    const toDelete: string[] = [];
    const updates: Array<[number, number]> = [];

    for (const [k, value] of offsets.entries()) {
      if (!k.startsWith(keyPrefix)) continue;
      const verStr = k.slice(keyPrefix.length);
      const idx = Number(verStr);
      if (!Number.isInteger(idx) || verStr !== String(idx)) continue;
      if (idx === deletedIndex) {
        toDelete.push(k);
      } else if (idx > deletedIndex) {
        toDelete.push(k);
        updates.push([idx - 1, value]);
      }
    }

    for (const k of toDelete) offsets.delete(k);
    for (const [newIdx, value] of updates) {
      offsets.set(`${keyPrefix}${newIdx}`, value);
    }
  }
}

export function clearAllScrollOffsets(): void {
  offsets.clear();
}
