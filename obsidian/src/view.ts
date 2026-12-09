import { ItemView, Notice, TFile, TFolder, type WorkspaceLeaf } from 'obsidian';
import { fmt, t } from './i18n';
import type { VaultKnowledgeModule } from './knowledge/module';
import type { BackendPreference, SourceTier, TierPreset } from './knowledge/types';

export const VIEW_TYPE_THOUGHTDAG = 'thoughtdag-canvas';

export interface BridgeRuntimeInfo {
  port: number;
  url: string;
  origin: string;
  token: string;
}

export interface ThoughtDAGHostPlugin {
  getBridgeInfo(): BridgeRuntimeInfo | null;
  getBridgeError(): string | null;
  getKnowledge(): VaultKnowledgeModule | null;
  syncVaultPrefs(prefs: {
    tierPreset?: TierPreset;
    backendPreference?: BackendPreference;
    activeKbId?: string;
  }): Promise<void>;
  openSettingsTab(): void;
}

interface PendingNote {
  x: number;
  y: number;
  title: string;
  path: string;
  content: string;
  mtime?: number;
  sourceTier?: SourceTier;
  authorship?: string;
}

interface ObsidianDraggable {
  type?: string;
  file?: unknown;
  files?: unknown[];
}

type DragClassification =
  | { kind: 'none' }
  | { kind: 'md'; files: TFile[]; skippedCount: number }
  | { kind: 'unsupported'; reason: 'folder' | 'non-md' };

function currentObsidianTheme(doc: Document): 'dark' | 'light' {
  return doc.body.classList.contains('theme-dark') ? 'dark' : 'light';
}

function openExternalUrl(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  try {
    // Obsidian desktop renders inside Electron with Node integration available.
    const req = (globalThis as { require?: (id: string) => unknown }).require;
    const electron = req?.('electron') as { shell?: { openExternal?: (u: string) => Promise<void> } } | undefined;
    if (electron?.shell?.openExternal) {
      void electron.shell.openExternal(url);
      return;
    }
  } catch {
    /* fall back to window.open */
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export class ThoughtDAGView extends ItemView {
  private plugin: ThoughtDAGHostPlugin;
  private iframe: HTMLIFrameElement | null = null;
  private overlay: HTMLDivElement | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private mounted = false;
  private mountedOrigin: string | null = null;
  private ready = false;
  private dragMode: 'md' | 'unsupported' | null = null;
  private pendingNotes: PendingNote[] = [];
  private pendingOpenApiKeys = false;
  private flushWaiters: Array<() => void> = [];
  private cleanups: Array<() => void> = [];

  constructor(leaf: WorkspaceLeaf, plugin: ThoughtDAGHostPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_THOUGHTDAG;
  }

  getDisplayText(): string {
    return t('viewDisplayText');
  }

  getIcon(): string {
    return 'git-branch';
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass('thoughtdag-view-content');
    const viewWin = this.contentEl.win;
    const viewDoc = this.contentEl.doc;

    const bridge = this.plugin.getBridgeInfo();
    if (!bridge) {
      const msg = this.plugin.getBridgeError() ?? t('viewBridgeNotRunning');
      const errBox = this.contentEl.createDiv({ cls: 'thoughtdag-bridge-error' });
      errBox.createEl('h3', { text: t('viewBridgeUnavailableTitle') });
      errBox.createEl('p', { text: msg });
      return;
    }

    const iframe = this.contentEl.createEl('iframe', {
      cls: 'thoughtdag-iframe is-loading',
    });
    iframe.setAttribute('allow', 'clipboard-read; clipboard-write');
    iframe.setAttribute('title', t('viewIframeTitle'));
    this.iframe = iframe;

    const overlay = this.contentEl.createDiv({ cls: 'thoughtdag-drop-overlay' });
    this.overlay = overlay;

    let fallbackRevealTimer: number | null = null;
    const clearFallbackTimer = () => {
      if (fallbackRevealTimer !== null) {
        window.clearTimeout(fallbackRevealTimer);
        fallbackRevealTimer = null;
      }
    };

    const tryMountIframe = () => {
      if (this.mounted || !this.iframe) return;
      if (viewDoc.visibilityState === 'hidden') return;
      if (this.contentEl.clientWidth <= 0 || this.contentEl.clientHeight <= 0) return;

      const info = this.plugin.getBridgeInfo();
      if (!info) return;

      this.mounted = true;
      this.mountedOrigin = info.origin;
      this.resizeObserver?.disconnect();
      this.resizeObserver = null;

      const theme = currentObsidianTheme(viewDoc);
      this.iframe.src = `${info.url}/#obs-token=${encodeURIComponent(info.token)}&obs-theme=${theme}`;
      this.syncTokenToViewStorage(info);
      fallbackRevealTimer = window.setTimeout(() => {
        this.iframe?.classList.remove('is-loading');
      }, 1500);
    };

    this.resizeObserver = new ResizeObserver(() => tryMountIframe());
    this.resizeObserver.observe(this.contentEl);

    const onVisibility = () => tryMountIframe();
    viewDoc.addEventListener('visibilitychange', onVisibility);
    this.cleanups.push(() => {
      viewDoc.removeEventListener('visibilitychange', onVisibility);
      clearFallbackTimer();
    });

    const onMessage = (event: MessageEvent) => {
      if (!this.mountedOrigin || event.source !== this.iframe?.contentWindow || event.origin !== this.mountedOrigin) {
        return;
      }
      const data = event.data as {
        type?: string;
        url?: unknown;
        tierPreset?: unknown;
        backendPreference?: unknown;
        activeKbId?: unknown;
      } | null;
      if (!data || typeof data !== 'object') return;

      if (data.type === 'thoughtdag:ready') {
        this.ready = true;
        clearFallbackTimer();
        this.iframe?.classList.remove('is-loading');
        this.postTheme();
        this.postToken();
        this.flushQueuedNotes();
        if (this.pendingOpenApiKeys) {
          this.pendingOpenApiKeys = false;
          this.postToIframe({ type: 'thoughtdag:open-api-keys' });
        }
        return;
      }

      if (data.type === 'thoughtdag:flushed') {
        const waiters = this.flushWaiters.splice(0, this.flushWaiters.length);
        for (const resolve of waiters) resolve();
        return;
      }

      if (data.type === 'thoughtdag:open-external' && typeof data.url === 'string') {
        openExternalUrl(data.url);
        return;
      }

      if (data.type === 'thoughtdag:open-settings') {
        this.plugin.openSettingsTab();
        return;
      }

      if (data.type === 'thoughtdag:vault-prefs') {
        const tierPreset =
          data.tierPreset === 'l1-only' ||
          data.tierPreset === 'l1-l2' ||
          data.tierPreset === 'all' ||
          data.tierPreset === 'custom'
            ? (data.tierPreset as TierPreset)
            : undefined;
        const backendPreference =
          data.backendPreference === 'auto' ||
          data.backendPreference === 'builtin' ||
          data.backendPreference === 'yolo'
            ? (data.backendPreference as BackendPreference)
            : undefined;
        const activeKbId = typeof data.activeKbId === 'string' && data.activeKbId.trim() ? data.activeKbId.trim() : undefined;
        void this.plugin.syncVaultPrefs({ tierPreset, backendPreference, activeKbId });
      }
    };
    viewWin.addEventListener('message', onMessage);
    this.cleanups.push(() => viewWin.removeEventListener('message', onMessage));

    const cssChangeRef = this.app.workspace.on('css-change', () => {
      this.postTheme();
    });
    this.cleanups.push(() => this.app.workspace.offref(cssChangeRef));

    const classifyDrag = (): DragClassification => {
      const dm = (this.app as unknown as { dragManager?: { draggable?: ObsidianDraggable | null } }).dragManager;
      const draggable = dm?.draggable;
      if (!draggable) return { kind: 'none' };

      if (draggable.type === 'folder') {
        return { kind: 'unsupported', reason: 'folder' };
      }
      if (draggable.type === 'file') {
        const f = draggable.file;
        if (f instanceof TFolder) return { kind: 'unsupported', reason: 'folder' };
        if (f instanceof TFile) {
          return f.extension.toLowerCase() === 'md'
            ? { kind: 'md', files: [f], skippedCount: 0 }
            : { kind: 'unsupported', reason: 'non-md' };
        }
        return { kind: 'none' };
      }
      if (draggable.type === 'files' && Array.isArray(draggable.files)) {
        const mdFiles: TFile[] = [];
        let skipped = 0;
        for (const item of draggable.files) {
          if (item instanceof TFile && item.extension.toLowerCase() === 'md') {
            mdFiles.push(item);
          } else {
            skipped++;
          }
        }
        if (mdFiles.length > 0) return { kind: 'md', files: mdFiles, skippedCount: skipped };
        if (skipped > 0) return { kind: 'unsupported', reason: 'non-md' };
        return { kind: 'none' };
      }
      return { kind: 'none' };
    };

    const showOverlay = (mode: 'md' | 'unsupported') => {
      if (!this.overlay) return;
      this.dragMode = mode;
      this.overlay.dataset.mode = mode;
      this.overlay.classList.add('is-active');
    };

    const hideOverlay = () => {
      this.dragMode = null;
      if (!this.overlay) return;
      delete this.overlay.dataset.mode;
      this.overlay.classList.remove('is-active');
    };

    const onWindowDragStartOrOver = () => {
      const classified = classifyDrag();
      if (classified.kind === 'none') {
        if (this.dragMode) hideOverlay();
        return;
      }
      showOverlay(classified.kind);
    };

    const onWindowDragStart = () => {
      queueMicrotask(onWindowDragStartOrOver);
      window.setTimeout(onWindowDragStartOrOver, 0);
    };

    const onOverlayDragEnter = (e: DragEvent) => {
      if (!this.dragMode) return;
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'copy';
      }
    };

    const onOverlayDragOver = (e: DragEvent) => {
      if (!this.dragMode) return;
      e.preventDefault();
      if (e.dataTransfer) {
        // Keep dropEffect='copy' even for unsupported drags so Chromium/Win32 enters onOverlayDrop to show Notice.
        e.dataTransfer.dropEffect = 'copy';
      }
    };

    const onOverlayDrop = async (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const classified = classifyDrag();
      hideOverlay();

      if (classified.kind === 'unsupported') {
        new Notice(
          classified.reason === 'folder'
            ? t('viewDropFolder')
            : t('viewDropNonMd'),
        );
        return;
      }
      if (classified.kind !== 'md' || !this.iframe) return;

      if (classified.skippedCount > 0) {
        new Notice(fmt(t('viewDropSkipped'), { count: classified.skippedCount }));
      }

      const rect = this.iframe.getBoundingClientRect();
      const baseX = e.clientX - rect.left;
      const baseY = e.clientY - rect.top;

      const km = this.plugin.getKnowledge();
      for (let i = 0; i < classified.files.length; i++) {
        const file = classified.files[i];
        try {
          const content = await this.app.vault.cachedRead(file);
          const noteMeta = km ? await km.getNote(file.path).catch(() => null) : null;
          this.sendOrQueueNote({
            x: baseX + i * 28,
            y: baseY + i * 28,
            title: file.basename,
            path: file.path,
            content,
            mtime: noteMeta?.mtime ?? file.stat?.mtime,
            sourceTier: noteMeta?.sourceTier,
            authorship: noteMeta?.authorship,
          });
        } catch (err) {
          new Notice(
            fmt(t('viewNoteReadFailed'), {
              name: file.name,
              message: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      }
    };

    // Five-layer anti-stick dismissal: drop + dragend + blur + Escape + pointermove(buttons===0)
    const onDragEnd = () => hideOverlay();
    const onWindowBlur = () => hideOverlay();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && this.dragMode) hideOverlay();
    };
    const onPointerMove = (e: PointerEvent) => {
      if (this.dragMode && e.buttons === 0) hideOverlay();
    };

    viewWin.addEventListener('dragstart', onWindowDragStart, true);
    viewWin.addEventListener('dragenter', onWindowDragStartOrOver, true);
    viewWin.addEventListener('dragover', onWindowDragStartOrOver, true);
    viewWin.addEventListener('dragend', onDragEnd, true);
    viewWin.addEventListener('blur', onWindowBlur);
    viewWin.addEventListener('keydown', onKeyDown, true);
    viewWin.addEventListener('pointermove', onPointerMove, true);
    overlay.addEventListener('dragenter', onOverlayDragEnter);
    overlay.addEventListener('dragover', onOverlayDragOver);
    overlay.addEventListener('drop', (e) => { void onOverlayDrop(e); });

    this.cleanups.push(() => {
      viewWin.removeEventListener('dragstart', onWindowDragStart, true);
      viewWin.removeEventListener('dragenter', onWindowDragStartOrOver, true);
      viewWin.removeEventListener('dragover', onWindowDragStartOrOver, true);
      viewWin.removeEventListener('dragend', onDragEnd, true);
      viewWin.removeEventListener('blur', onWindowBlur);
      viewWin.removeEventListener('keydown', onKeyDown, true);
      viewWin.removeEventListener('pointermove', onPointerMove, true);
    });

    requestAnimationFrame(() => tryMountIframe());
  }

  async onClose(): Promise<void> {
    const origin = this.mountedOrigin;
    if (this.ready && this.iframe?.contentWindow && origin) {
      const flushed = new Promise<void>((resolve) => {
        this.flushWaiters.push(resolve);
      });
      try {
        this.iframe.contentWindow.postMessage({ type: 'thoughtdag:flush', id: Date.now() }, origin);
      } catch {
        /* ignore postMessage failure during teardown */
      }
      await Promise.race([
        flushed,
        new Promise<void>((resolve) => window.setTimeout(resolve, 120)),
      ]);
    }

    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    for (const fn of this.cleanups.splice(0, this.cleanups.length)) fn();
    this.flushWaiters.splice(0, this.flushWaiters.length);
    this.pendingNotes = [];
    this.ready = false;
    this.mounted = false;
    this.mountedOrigin = null;
    this.dragMode = null;
    this.iframe = null;
    this.overlay = null;
    this.contentEl.empty();
  }

  requestOpenApiKeys(): void {
    if (!this.ready || !this.iframe?.contentWindow || !this.mountedOrigin) {
      this.pendingOpenApiKeys = true;
      return;
    }
    this.postToIframe({ type: 'thoughtdag:open-api-keys' });
  }

  notifyVaultStatusChanged(): void {
    this.postToIframe({ type: 'thoughtdag:vault-status-changed' });
  }

  private postToIframe(payload: unknown): void {
    if (!this.ready || !this.iframe?.contentWindow || !this.mountedOrigin) return;
    this.iframe.contentWindow.postMessage(payload, this.mountedOrigin);
  }

  private postTheme(): void {
    this.postToIframe({ type: 'thoughtdag:theme', theme: currentObsidianTheme(this.contentEl.doc) });
  }

  private postToken(): void {
    const info = this.plugin.getBridgeInfo();
    if (!info) return;
    this.postToIframe({ type: 'thoughtdag:token', token: info.token });
    this.syncTokenToViewStorage(info);
  }

  private syncTokenToViewStorage(info: BridgeRuntimeInfo): void {
    try {
      const win = this.contentEl.win;
      if (new URL(info.url).origin !== win.location.origin) return;
      win.sessionStorage.setItem('thoughtdag.obsidian.token', info.token);
    } catch {
      /* cross-origin storage or storage disabled */
    }
  }

  private sendOrQueueNote(note: PendingNote): void {
    if (!this.ready || !this.iframe?.contentWindow || !this.mountedOrigin) {
      this.pendingNotes.push(note);
      return;
    }
    this.iframe.contentWindow.postMessage({ type: 'thoughtdag:drop-note', ...note }, this.mountedOrigin);
  }

  private flushQueuedNotes(): void {
    if (!this.ready || !this.iframe?.contentWindow || !this.mountedOrigin) return;
    const queued = this.pendingNotes.splice(0, this.pendingNotes.length);
    for (const note of queued) {
      this.iframe.contentWindow.postMessage({ type: 'thoughtdag:drop-note', ...note }, this.mountedOrigin);
    }
  }
}
