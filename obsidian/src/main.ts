import { Notice, Plugin, TFile, type App } from 'obsidian';
import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { BUNDLED_ASSETS } from 'virtual:thoughtdag-assets';
import { startBridgeServer, type BridgeHandle } from './bridge-server';
import { VaultKnowledgeModule } from './knowledge/module';
import { ObsidianVaultHost } from './knowledge/obsidian-host';
import {
  DEFAULT_KNOWLEDGE_SETTINGS,
  mergeKnowledgeSettings,
  type BackendPreference,
  type KnowledgeSettings,
  type TierPreset,
} from './knowledge/types';
import { WebSearchRouter } from './search/router';
import {
  DEFAULT_SEARCH_SETTINGS,
  mergeSearchSettings,
  type SearchSettings,
} from './search/types';
import { ThoughtDAGSettingTab, type SettingsHostPlugin } from './settings-tab';
import { ThoughtDAGView, VIEW_TYPE_THOUGHTDAG, type BridgeRuntimeInfo, type ThoughtDAGHostPlugin } from './view';

interface ThoughtDAGSettings {
  port: number | null;
  knowledge: KnowledgeSettings;
  search: SearchSettings;
}

const DEFAULT_SETTINGS: ThoughtDAGSettings = {
  port: null,
  knowledge: mergeKnowledgeSettings(DEFAULT_KNOWLEDGE_SETTINGS),
  search: mergeSearchSettings(DEFAULT_SEARCH_SETTINGS),
};

const PORT_MIN = 41000;
const PORT_MAX = 48999;

function vaultIdentifier(app: App): string {
  const withId = app as unknown as { appId?: string };
  const adapter = app.vault.adapter as unknown as { basePath?: string };
  return withId.appId || adapter.basePath || app.vault.getName() || 'default-vault';
}

function isPortBindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => {
      probe.close(() => resolve(true));
    });
    probe.listen(port, '127.0.0.1');
  });
}

async function allocateInitialPort(app: App): Promise<number> {
  const digest = createHash('sha256').update(vaultIdentifier(app)).digest();
  const span = PORT_MAX - PORT_MIN + 1;
  const startOffset = digest.readUInt32BE(0) % span;
  for (let i = 0; i < span; i++) {
    const candidate = PORT_MIN + ((startOffset + i) % span);
    if (await isPortBindable(candidate)) {
      return candidate;
    }
  }
  throw new Error(`No available loopback port in ${PORT_MIN}-${PORT_MAX}`);
}

export default class ThoughtDAGPlugin extends Plugin implements ThoughtDAGHostPlugin, SettingsHostPlugin {
  settings: ThoughtDAGSettings = {
    port: DEFAULT_SETTINGS.port,
    knowledge: mergeKnowledgeSettings(DEFAULT_KNOWLEDGE_SETTINGS),
    search: mergeSearchSettings(DEFAULT_SEARCH_SETTINGS),
  };
  private sessionToken = '';
  private bridge: BridgeHandle | null = null;
  private bridgeError: string | null = null;
  private knowledge: VaultKnowledgeModule | null = null;
  private searchRouter: WebSearchRouter | null = null;

  async onload(): Promise<void> {
    this.sessionToken = randomBytes(32).toString('hex');
    await this.loadSettings();

    if (typeof this.settings.port !== 'number' || !Number.isInteger(this.settings.port)) {
      this.settings.port = await allocateInitialPort(this.app);
      await this.saveSettings();
    }

    const host = new ObsidianVaultHost(this.app, this.manifest?.id || 'thoughtdag');
    this.knowledge = new VaultKnowledgeModule(host, this.settings.knowledge, {
      onSettingsChanged: async (next) => {
        this.settings.knowledge = next;
        await this.saveSettings();
        this.notifyViewsVaultChanged();
      },
    });
    this.searchRouter = new WebSearchRouter(this.settings.search);

    void this.knowledge.initialize().catch(() => {
      /* background index warm-up failures stay non-fatal */
    });

    if (typeof this.app.vault?.on === 'function' && typeof this.registerEvent === 'function') {
      this.registerEvent(
        this.app.vault.on('create', (file) => {
          if (file instanceof TFile) this.knowledge?.enqueueAutoUpdate({ type: 'upsert', path: file.path });
        }),
      );
      this.registerEvent(
        this.app.vault.on('modify', (file) => {
          if (file instanceof TFile) this.knowledge?.enqueueAutoUpdate({ type: 'upsert', path: file.path });
        }),
      );
      this.registerEvent(
        this.app.vault.on('delete', (file) => {
          if (file instanceof TFile) this.knowledge?.enqueueAutoUpdate({ type: 'delete', path: file.path });
        }),
      );
      this.registerEvent(
        this.app.vault.on('rename', (file, oldPath) => {
          if (file instanceof TFile) {
            this.knowledge?.enqueueAutoUpdate({ type: 'rename', path: file.path, oldPath });
          }
        }),
      );
    }

    await this.startBridge(this.settings.port);

    this.registerView(VIEW_TYPE_THOUGHTDAG, (leaf) => new ThoughtDAGView(leaf, this));

    this.addRibbonIcon('git-branch', 'Open ThoughtDAG', () => {
      void this.activateView();
    });

    this.addCommand({
      id: 'open-thoughtdag',
      name: 'Open ThoughtDAG canvas',
      callback: () => {
        void this.activateView();
      },
    });

    this.addSettingTab(new ThoughtDAGSettingTab(this.app, this));
  }

  onunload(): void {
    // Synchronously abort in-flight upstream fetches, flush index cache, and release loopback socket.
    this.bridge?.stop();
    this.bridge = null;
    this.sessionToken = '';
    this.knowledge?.dispose();
    this.knowledge = null;
    this.searchRouter = null;
  }

  getBridgeInfo(): BridgeRuntimeInfo | null {
    if (!this.bridge || !this.sessionToken) return null;
    return {
      port: this.bridge.port,
      url: this.bridge.url,
      origin: this.bridge.origin,
      token: this.sessionToken,
    };
  }

  getBridgeError(): string | null {
    return this.bridgeError;
  }

  getKnowledge(): VaultKnowledgeModule | null {
    return this.knowledge;
  }

  getSearchRouter(): WebSearchRouter | null {
    return this.searchRouter;
  }

  async syncVaultPrefs(prefs: {
    tierPreset?: TierPreset;
    backendPreference?: BackendPreference;
    activeKbId?: string;
  }): Promise<void> {
    if (prefs.activeKbId && this.knowledge) {
      try {
        await this.knowledge.setActiveKnowledgeBase(prefs.activeKbId);
      } catch {
        /* ignore invalid activeKbId */
      }
    }

    const patch: Partial<KnowledgeSettings> = {};
    if (prefs.tierPreset) patch.tierPreset = prefs.tierPreset;
    if (prefs.backendPreference) patch.backendPreference = prefs.backendPreference;
    if (Object.keys(patch).length > 0) {
      const next = this.knowledge ? this.knowledge.updateSettings(patch) : mergeKnowledgeSettings({ ...this.settings.knowledge, ...patch });
      this.settings.knowledge = next;
      await this.saveSettings();
      this.notifyViewsVaultChanged();
    }
  }

  notifyViewsVaultChanged(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_THOUGHTDAG)) {
      if (leaf.view instanceof ThoughtDAGView) {
        leaf.view.notifyVaultStatusChanged();
      }
    }
  }

  openSettingsTab(): void {
    const setting = (this.app as unknown as {
      setting?: { open?: () => void; openTabById?: (id: string) => void };
    }).setting;
    setting?.open?.();
    setting?.openTabById?.(this.manifest?.id || 'thoughtdag');
  }

  async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) as Partial<ThoughtDAGSettings> | null;
    this.settings = {
      port: typeof raw?.port === 'number' && Number.isInteger(raw.port) ? raw.port : null,
      knowledge: mergeKnowledgeSettings(raw?.knowledge),
      search: mergeSearchSettings(raw?.search),
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async restartBridge(): Promise<void> {
    const views: ThoughtDAGView[] = [];
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_THOUGHTDAG)) {
      if (leaf.view instanceof ThoughtDAGView) {
        views.push(leaf.view);
      }
    }
    for (const view of views) {
      await view.onClose();
    }
    this.bridge?.stop();
    this.bridge = null;
    if (typeof this.settings.port === 'number') {
      await this.startBridge(this.settings.port);
    }
    for (const view of views) {
      await view.onOpen();
    }
  }

  private async startBridge(port: number): Promise<void> {
    this.bridgeError = null;
    try {
      this.bridge = await startBridgeServer({
        port,
        sessionToken: this.sessionToken,
        assets: BUNDLED_ASSETS,
        knowledge: this.knowledge ?? undefined,
        search: this.searchRouter ?? undefined,
        onKnowledgePersist: async (next) => {
          this.settings.knowledge = next;
          await this.saveSettings();
          this.notifyViewsVaultChanged();
        },
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg =
        code === 'EADDRINUSE'
          ? `Port ${port} is already in use. Free port ${port} or change it in ThoughtDAG settings (export .thoughtdag.json first).`
          : err instanceof Error
            ? err.message
            : String(err);
      this.bridgeError = msg;
      new Notice(`ThoughtDAG: ${msg}`, 8000);
    }
  }

  async activateView(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_THOUGHTDAG);
    if (existing.length > 0) {
      await this.app.workspace.revealLeaf(existing[0]);
      return;
    }
    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.setViewState({ type: VIEW_TYPE_THOUGHTDAG, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  async openCanvasApiKeys(): Promise<void> {
    await this.activateView();
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_THOUGHTDAG);
    for (const leaf of leaves) {
      if (leaf.view instanceof ThoughtDAGView) {
        leaf.view.requestOpenApiKeys();
      }
    }
  }
}
