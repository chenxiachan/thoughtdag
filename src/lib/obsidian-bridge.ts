// Obsidian host bridge. The obsidian/ plugin embeds this SPA in an iframe and
// talks to it over postMessage: a note dropped from Obsidian's file explorer
// becomes a material card at the drop point, and the canvas follows the
// host's light/dark theme. Only the Obsidian build installs it; everywhere
// else installObsidianBridge is a no-op.
import {
  IN_OBSIDIAN_FRAME,
  isAllowedObsidianOrigin,
  resolveObsidianHostOrigin,
  setObsidianToken,
} from './embedded';
import { spawnContentNode } from './content';
import { useAppearance } from './appearance';
import { flushPendingWrites } from './persistence';
import { isViewerMode } from './viewer';
import { toast, useUiStore } from './ui-store';
import { useStore } from '../store';
import { useVaultStore, type VaultSourceTier } from './obsidian-vault';
import { t, fmt } from '../i18n';

type FlowPosAt = (screen?: { x: number; y: number } | null) => { x: number; y: number };

export const MAX_OBSIDIAN_NOTE_BYTES = 200 * 1024;

interface DropNoteMessage {
  type: 'thoughtdag:drop-note';
  x?: number;
  y?: number;
  title?: string;
  path?: string;
  content?: string;
  mtime?: number;
  sourceTier?: VaultSourceTier;
  authorship?: string;
}

interface ThemeMessage {
  type: 'thoughtdag:theme';
  theme?: 'light' | 'dark';
}

interface TokenMessage {
  type: 'thoughtdag:token';
  token?: string;
}

interface FlushMessage {
  type: 'thoughtdag:flush';
  id?: string | number;
}

interface OpenApiKeysMessage {
  type: 'thoughtdag:open-api-keys';
}

interface VaultStatusChangedMessage {
  type: 'thoughtdag:vault-status-changed';
}

/**
 * Wrap a vault path in inline-code fences that safely survive backticks in the
 * filename (CommonMark: fence length = longest contiguous backtick run + 1).
 */
export function escapeInlineCode(value: string): string {
  const runs = value.match(/`+/g);
  const maxRun = runs ? Math.max(...runs.map((r) => r.length)) : 0;
  const fence = '`'.repeat(maxRun + 1);
  const pad = value.startsWith('`') || value.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${value}${pad}${fence}`;
}

/**
 * Clean a dropped Obsidian note for canvas rendering:
 * - strip leading YAML frontmatter so it never turns into stray <hr> tags;
 * - drop a duplicate leading `# Title` when it repeats the note heading;
 * - truncate bodies larger than 200 KB cleanly on a UTF-8 character boundary;
 * - add a backtick-safe provenance line naming the vault path.
 */
export function formatObsidianNote(
  title: string,
  vaultPath: string,
  rawBody: string,
): { markdown: string; truncated: boolean; sourceLine: string } {
  const heading = title.trim() || t('obsidian.defaultNoteTitle');
  let body = rawBody
    .replace(/^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/, '')
    .replace(/^(?:[ \t]*\r?\n)+/, '');

  const firstHeading = body.match(/^#[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/);
  if (firstHeading && firstHeading[1].trim().toLowerCase() === heading.toLowerCase()) {
    body = body.slice(firstHeading[0].length).replace(/^(?:[ \t]*\r?\n)+/, '');
  }

  body = body.trimEnd();
  let truncated = false;
  const encoder = new TextEncoder();
  const encoded = encoder.encode(body);
  if (encoded.byteLength > MAX_OBSIDIAN_NOTE_BYTES) {
    truncated = true;
    let cut = MAX_OBSIDIAN_NOTE_BYTES;
    while (cut > 0 && (encoded[cut] & 0xc0) === 0x80) cut--;
    body = new TextDecoder('utf-8', { fatal: false })
      .decode(encoded.subarray(0, cut))
      .replace(/[\uD800-\uDBFF]$/, '')
      .trimEnd();
    body += `\n\n> *(${t('obsidian.noteTruncatedNotice')})*`;
  }

  const source = vaultPath.trim();
  const sourceLine = source ? `> Source: ${escapeInlineCode(source)}` : '';
  const head = sourceLine ? `# ${heading}\n\n${sourceLine}` : `# ${heading}`;
  return {
    markdown: body ? `${head}\n\n${body}` : head,
    truncated,
    sourceLine,
  };
}

let activeHostOrigin: string | null = null;

/**
 * Post a structured message to the verified Obsidian parent host frame.
 */
export function postToObsidianHost(payload: Record<string, unknown>): void {
  if (!IN_OBSIDIAN_FRAME || typeof window === 'undefined') return;
  const targetOrigin = activeHostOrigin ?? resolveObsidianHostOrigin();
  window.parent.postMessage(payload, targetOrigin);
}

/**
 * Install the message listener. Returns the uninstall function so the React
 * effect can clean up on unmount. `flowPosAt` converts iframe viewport
 * coordinates to canvas coordinates — the same helper clipboard drops use.
 */
export function installObsidianBridge(flowPosAt: FlowPosAt): () => void {
  if (!IN_OBSIDIAN_FRAME) return () => {};

  let hostOrigin = resolveObsidianHostOrigin();
  activeHostOrigin = hostOrigin;

  const onMessage = (event: MessageEvent) => {
    // Only the whitelisted Obsidian host frame may steer the canvas.
    if (event.source !== window.parent || !isAllowedObsidianOrigin(event.origin)) return;
    hostOrigin = event.origin;
    activeHostOrigin = hostOrigin;

    const data = event.data as
      | DropNoteMessage
      | ThemeMessage
      | TokenMessage
      | FlushMessage
      | OpenApiKeysMessage
      | VaultStatusChangedMessage
      | null;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'thoughtdag:open-api-keys') {
      useUiStore.getState().setApiKeyModalOpen(true);
      return;
    }

    if (data.type === 'thoughtdag:token' && typeof data.token === 'string' && data.token) {
      // The host rotates the session token (bridge restart); keep the fetch
      // wrapper and sessionStorage in sync without a full reload.
      setObsidianToken(data.token);
      return;
    }

    if (data.type === 'thoughtdag:vault-status-changed') {
      void useVaultStore.getState().refreshStatus();
      window.dispatchEvent(new CustomEvent('thoughtdag:host-config-changed'));
      return;
    }

    if (data.type === 'thoughtdag:drop-note') {
      if (isViewerMode) return;
      const title = String(data.title ?? '');
      const vaultPath = String(data.path ?? '');
      const { markdown, truncated, sourceLine } = formatObsidianNote(
        title,
        vaultPath,
        String(data.content ?? ''),
      );
      if (sourceLine && useStore.getState().nodes.some((n) => n.data.stepKind === 'note' && n.data.question.includes(sourceLine))) {
        toast('info', fmt(t('obsidian.noteDuplicate'), { path: vaultPath.trim() }));
      }
      if (truncated) {
        toast('info', fmt(t('obsidian.noteTruncated'), { name: title.trim() || vaultPath.trim() || t('obsidian.defaultNoteTitle') }));
      }
      const x = Number(data.x);
      const y = Number(data.y);
      const screen = Number.isFinite(x) && Number.isFinite(y)
        ? { x, y }
        : { x: window.innerWidth / 2, y: window.innerHeight / 2 };
      const pos = flowPosAt(screen);
      const nodeId = spawnContentNode('note', pos, { question: markdown });
      if (vaultPath.trim()) {
        const tier: VaultSourceTier = data.sourceTier ?? 'unverified';
        useStore.setState((s) => ({
          nodes: s.nodes.map((n) =>
            n.id === nodeId
              ? {
                  ...n,
                  data: {
                    ...n.data,
                    vaultSource: {
                      path: vaultPath.trim(),
                      title: title.trim() || t('obsidian.defaultNoteTitle'),
                      mtime: typeof data.mtime === 'number' ? data.mtime : Date.now(),
                      sourceTier: tier,
                      authorship: typeof data.authorship === 'string' ? data.authorship : undefined,
                      syncedAt: new Date().toISOString(),
                    },
                  },
                }
              : n,
          ),
        }));
      }
      return;
    }

    if (data.type === 'thoughtdag:theme' && (data.theme === 'light' || data.theme === 'dark')) {
      // The host is the authority while embedded: its css-change event and
      // the iframe's first load both land here.
      if (useAppearance.getState().lighting !== data.theme) {
        useAppearance.getState().setLighting(data.theme);
      }
      return;
    }

    if (data.type === 'thoughtdag:flush') {
      const id = data.id;
      void flushPendingWrites().finally(() => {
        window.parent.postMessage({ type: 'thoughtdag:flushed', id }, hostOrigin);
      });
    }
  };

  const onDocumentClick = (e: MouseEvent) => {
    const target = e.target as Element | null;
    const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!anchor) return;
    const href = anchor.getAttribute('href') ?? '';
    if (!/^https?:\/\//i.test(href)) return;
    if (anchor.target !== '_blank' && !e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    window.parent.postMessage({ type: 'thoughtdag:open-external', url: anchor.href }, hostOrigin);
  };

  window.addEventListener('message', onMessage);
  document.addEventListener('click', onDocumentClick, true);
  // Tell the host the canvas is alive; target the verified host origin.
  window.parent.postMessage({ type: 'thoughtdag:ready' }, hostOrigin);

  return () => {
    window.removeEventListener('message', onMessage);
    document.removeEventListener('click', onDocumentClick, true);
  };
}
