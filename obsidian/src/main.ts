import { App, Notice, Plugin, PluginSettingTab, Setting } from 'obsidian';
import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { BUNDLED_ASSETS } from 'virtual:thoughtdag-assets';
import { startBridgeServer, type BridgeHandle } from './bridge-server';
import { ThoughtDAGView, VIEW_TYPE_THOUGHTDAG, type BridgeRuntimeInfo, type ThoughtDAGHostPlugin } from './view';

interface ThoughtDAGSettings {
  port: number | null;
}

const DEFAULT_SETTINGS: ThoughtDAGSettings = {
  port: null,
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

class ThoughtDAGSettingTab extends PluginSettingTab {
  private plugin: ThoughtDAGPlugin;
  private draftPort = '';

  constructor(app: App, plugin: ThoughtDAGPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const currentPort = this.plugin.settings.port;
    this.draftPort = currentPort ? String(currentPort) : '';
    const info = this.plugin.getBridgeInfo();
    const error = this.plugin.getBridgeError();

    new Setting(containerEl)
      .setName('Local bridge status')
      .setDesc(
        info
          ? `Serving ThoughtDAG on ${info.url}`
          : error
            ? `Failed to bind port ${currentPort ?? '(unset)'}: ${error}`
            : 'Bridge not running',
      );

    new Setting(containerEl)
      .setName('Fixed bridge port')
      .setDesc(
        'Each vault keeps its own fixed loopback port so its canvases and provider keys stay isolated in IndexedDB. ' +
        'Export a .thoughtdag.json backup before changing this port, because IndexedDB storage is scoped to the port.',
      )
      .addText((text) =>
        text
          .setPlaceholder('41000-48999')
          .setValue(this.draftPort)
          .onChange((value) => {
            this.draftPort = value.trim();
          }),
      )
      .addButton((btn) =>
        btn
          .setButtonText('Save & restart')
          .setCta()
          .onClick(async () => {
            const parsed = Number(this.draftPort);
            if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
              new Notice('Enter a valid TCP port between 1024 and 65535.');
              return;
            }
            if (parsed === this.plugin.settings.port && this.plugin.getBridgeInfo()) {
              new Notice(`ThoughtDAG bridge is already running on port ${parsed}.`);
              return;
            }
            this.plugin.settings.port = parsed;
            await this.plugin.saveSettings();
            await this.plugin.restartBridge();
            this.display();
          }),
      );
  }
}

export default class ThoughtDAGPlugin extends Plugin implements ThoughtDAGHostPlugin {
  settings: ThoughtDAGSettings = { ...DEFAULT_SETTINGS };
  private sessionToken = '';
  private bridge: BridgeHandle | null = null;
  private bridgeError: string | null = null;

  async onload(): Promise<void> {
    this.sessionToken = randomBytes(32).toString('hex');
    await this.loadSettings();

    if (typeof this.settings.port !== 'number' || !Number.isInteger(this.settings.port)) {
      this.settings.port = await allocateInitialPort(this.app);
      await this.saveSettings();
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
    // Synchronously abort in-flight upstream fetches and release the loopback socket.
    this.bridge?.stop();
    this.bridge = null;
    this.sessionToken = '';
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

  async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) as Partial<ThoughtDAGSettings> | null;
    this.settings = {
      port: typeof raw?.port === 'number' && Number.isInteger(raw.port) ? raw.port : null,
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
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg = code === 'EADDRINUSE'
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
}
