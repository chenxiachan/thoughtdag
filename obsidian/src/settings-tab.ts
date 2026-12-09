import { Notice, PluginSettingTab, Setting, type App } from 'obsidian';
import type {
  CuratedEmbeddingModel,
  DiscoveredLocalModel,
  LocalModelsSnapshot,
} from './knowledge/local-models';
import type { VaultKnowledgeModule } from './knowledge/module';
import type { ModelDownloadProgress } from './knowledge/model-downloader';
import type { OnnxRuntimeStatus } from './knowledge/onnx-runtime-manager';
import {
  KB_PRESET_TEMPLATES,
  type BackendPreference,
  type KnowledgeBaseConfig,
  type KnowledgeBaseRuntimeInfo,
  type KnowledgeBaseSourceMode,
  type KnowledgeSettings,
  type LocalModelDevice,
  type LocalModelDownloadSource,
  type LocalModelDownloadTarget,
  type LocalModelSource,
  type TierPreset,
  type VaultStatusPayload,
} from './knowledge/types';
import type { WebSearchRouter } from './search/router';
import {
  WEB_SEARCH_ENGINE_META,
  type AgentReachChannelsPayload,
  type SearchEngineConfig,
  type SearchSettings,
  type WebSearchEngineId,
} from './search/types';
import { LABELS, detectObsidianLang, en as EN_LABELS, type Lang } from './i18n';

export interface SettingsHostPlugin {
  settings: {
    port: number | null;
    knowledge: KnowledgeSettings;
    search: SearchSettings;
  };
  getBridgeInfo(): { port: number; url: string; origin: string; token: string } | null;
  getBridgeError(): string | null;
  getKnowledge(): VaultKnowledgeModule | null;
  getSearchRouter(): WebSearchRouter | null;
  saveSettings(): Promise<void>;
  restartBridge(): Promise<void>;
  activateView(): Promise<void>;
  openCanvasApiKeys(): Promise<void>;
  notifyViewsVaultChanged(): void;
}


function splitCsv(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function closeObsidianSettingsIfOpen(app: App): void {
  const withSetting = app as unknown as { setting?: { close?: () => void } };
  withSetting.setting?.close?.();
}

function formatLastUpdated(iso: string | null, neverLabel: string): string {
  if (!iso) return neverLabel;
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function resequenceEngines(
  engines: SearchEngineConfig[],
  orderedEnabledIds: WebSearchEngineId[],
): SearchEngineConfig[] {
  const byId = new Map(engines.map((e) => [e.id, e]));
  const result: SearchEngineConfig[] = [];
  let priority = 0;

  for (const id of orderedEnabledIds) {
    const item = byId.get(id);
    if (!item) continue;
    result.push({ ...item, enabled: true, priority: priority++ });
    byId.delete(id);
  }

  for (const item of [...engines].sort((a, b) => a.priority - b.priority)) {
    if (!byId.has(item.id)) continue;
    result.push({ ...item, priority: priority++ });
  }
  return result;
}

function formatBytesHuman(bytes: number, unknownLabel: string): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return unknownLabel;
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function sourceBadgeLabel(source: LocalModelSource, L: Record<keyof typeof EN_LABELS, string>): string {
  switch (source) {
    case 'yolo':
      return L.lmSourceYolo;
    case 'thoughtdag':
      return L.lmSourceThoughtdag;
    case 'huggingface':
      return L.lmSourceHf;
    case 'modelscope':
      return L.lmSourceMs;
    case 'ollama':
      return L.lmSourceOllama;
    case 'lmstudio':
      return L.lmSourceLmStudio;
    case 'openwhispr':
      return L.lmSourceOpenWhispr;
    case 'fastembed':
      return L.lmSourceFastEmbed;
    case 'nmem-rs':
      return L.lmSourceNmem;
    case 'shared-root':
      return L.lmSourceShared;
  }
}

interface KbFormDraft {
  id: string;
  name: string;
  tierPreset: TierPreset;
  sourceMode: KnowledgeBaseSourceMode;
  yoloKbId: string;
  includeFolders: string;
  excludeFolders: string;
  writeWhitelistFolders: string;
}

export class ThoughtDAGSettingTab extends PluginSettingTab {
  private plugin: SettingsHostPlugin;
  private draftPort = '';
  private editingKbId: string | 'new' | null = null;
  private kbDraft: KbFormDraft | null = null;
  private chunkSizeChanged = false;
  private revealedKeys = new Set<string>();
  private searchTestResults: Record<string, { ok: boolean; msg: string; testing?: boolean }> = {};
  private draggingEngineId: WebSearchEngineId | null = null;
  private runtimeStatus: OnnxRuntimeStatus | null = null;
  private runtimeBusy = false;
  private activeDownloadCatalogId: string | null = null;
  private activeDownloadProgress: ModelDownloadProgress | null = null;
  private renderEpoch = 0;
  private pendingScrollRestore: {
    epoch: number;
    targets: Array<{ el: HTMLElement; scrollTop: number; scrollLeft: number }>;
    cleanup: () => void;
  } | null = null;

  constructor(app: App, plugin: SettingsHostPlugin) {
    // @ts-expect-error PluginSettingTab expects full Plugin at runtime; interface keeps test coupling slim.
    super(app, plugin);
    this.plugin = plugin;
  }

  private clearPendingScrollRestore(): void {
    this.pendingScrollRestore?.cleanup();
    this.pendingScrollRestore = null;
  }

  private captureScrollPositions(): Array<{ el: HTMLElement; scrollTop: number; scrollLeft: number }> {
    const targets: Array<{ el: HTMLElement; scrollTop: number; scrollLeft: number }> = [];
    const seen = new Set<HTMLElement>();
    let cur: HTMLElement | null = this.containerEl ?? null;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const isTabContent = Boolean(cur.classList?.contains?.('vertical-tab-content'));
      const scrollTop = typeof cur.scrollTop === 'number' ? cur.scrollTop : 0;
      const scrollLeft = typeof cur.scrollLeft === 'number' ? cur.scrollLeft : 0;
      if (cur === this.containerEl || isTabContent || scrollTop > 0 || scrollLeft > 0) {
        targets.push({ el: cur, scrollTop, scrollLeft });
      }
      cur = cur.parentElement ?? null;
    }
    return targets;
  }

  private restoreScrollPositions(targets: Array<{ el: HTMLElement; scrollTop: number; scrollLeft: number }>): void {
    for (const item of targets) {
      item.el.scrollTop = item.scrollTop;
      item.el.scrollLeft = item.scrollLeft;
    }
  }

  private beginLocalScrollPreservation(): () => void {
    const localScroll = !this.pendingScrollRestore ? this.captureScrollPositions() : null;
    if (!localScroll) return () => {};
    return () => {
      this.restoreScrollPositions(localScroll);
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          this.restoreScrollPositions(localScroll);
        });
      }
    };
  }

  private runWithLocalScrollPreserved(fn: () => void): void {
    const finishScroll = this.beginLocalScrollPreservation();
    try {
      fn();
    } finally {
      finishScroll();
    }
  }

  private reapplyPendingScroll(epoch: number, finalize = false): void {
    if (!this.pendingScrollRestore || this.pendingScrollRestore.epoch !== epoch) return;
    const targets = this.pendingScrollRestore.targets;
    this.restoreScrollPositions(targets);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (this.pendingScrollRestore?.epoch !== epoch) return;
        this.restoreScrollPositions(targets);
        if (finalize) this.clearPendingScrollRestore();
      });
    } else if (finalize) {
      this.clearPendingScrollRestore();
    }
  }

  rerenderPreservingScroll(): void {
    this.clearPendingScrollRestore();
    const targets = this.captureScrollPositions();
    const nextEpoch = this.renderEpoch + 1;
    const cancelOnUserScroll = () => {
      if (this.pendingScrollRestore?.epoch === nextEpoch) {
        this.clearPendingScrollRestore();
      }
    };
    const detachListeners: Array<() => void> = [];
    for (const item of targets) {
      if (typeof item.el.addEventListener === 'function') {
        item.el.addEventListener('wheel', cancelOnUserScroll, { once: true, passive: true });
        item.el.addEventListener('touchstart', cancelOnUserScroll, { once: true, passive: true });
        detachListeners.push(() => {
          item.el.removeEventListener('wheel', cancelOnUserScroll);
          item.el.removeEventListener('touchstart', cancelOnUserScroll);
        });
      }
    }
    this.pendingScrollRestore = {
      epoch: nextEpoch,
      targets,
      cleanup: () => {
        for (const detach of detachListeners) detach();
      },
    };

    this.display();
    this.restoreScrollPositions(targets);

    const hasAsyncHydration = Boolean(
      this.plugin.getKnowledge() ||
        (this.plugin.getSearchRouter() && this.plugin.settings.search.agentReach.enabled),
    );
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (this.pendingScrollRestore?.epoch !== nextEpoch) return;
        this.restoreScrollPositions(targets);
        if (!hasAsyncHydration) {
          this.clearPendingScrollRestore();
        }
      });
    } else if (!hasAsyncHydration) {
      this.clearPendingScrollRestore();
    }
  }

  private async persistSearch(next: SearchSettings): Promise<void> {
    this.plugin.settings.search = next;
    this.plugin.getSearchRouter()?.updateSettings(next);
    await this.plugin.saveSettings();
    this.plugin.notifyViewsVaultChanged();
  }

  display(): void {
    const epoch = ++this.renderEpoch;
    if (this.pendingScrollRestore && this.pendingScrollRestore.epoch !== epoch) {
      this.clearPendingScrollRestore();
    }
    const { containerEl } = this;
    containerEl.empty();
    const lang = detectObsidianLang();
    const L = LABELS[lang];

    this.renderBridgeSection(containerEl, L);
    const workbenchRefs = this.renderKnowledgeWorkbenchSection(containerEl, lang, L);
    this.renderPolicySection(containerEl, L);
    const searchRefs = this.renderSearchSection(containerEl, lang, L);

    const asyncTasks: Array<Promise<unknown>> = [];
    const km = this.plugin.getKnowledge();
    if (km) {
      asyncTasks.push(
        km.getStatus().then((status) => {
          if (!containerEl.isConnected) return;
          this.hydrateKnowledgeWorkbench(status, workbenchRefs, lang, L);
          this.reapplyPendingScroll(epoch);
        }),
      );
      asyncTasks.push(
        Promise.all([
          km.getLocalModels({ rescan: false }),
          km.getOnnxRuntimeStatus().catch(() => null),
        ]).then(([snap, rtStatus]) => {
          if (!containerEl.isConnected) return;
          if (rtStatus) this.runtimeStatus = rtStatus;
          this.renderLocalModelsPanel(workbenchRefs.localModelsEl, snap, lang, L);
          this.reapplyPendingScroll(epoch);
        }),
      );
    }

    const searchRouter = this.plugin.getSearchRouter();
    if (searchRouter && this.plugin.settings.search.agentReach.enabled) {
      asyncTasks.push(
        searchRouter.listAgentReachChannels(false).then((payload) => {
          if (!containerEl.isConnected) return;
          this.renderAgentReachStatus(searchRefs.agentReachStatusEl, payload, L);
          this.reapplyPendingScroll(epoch);
        }),
      );
    } else if (!this.plugin.settings.search.agentReach.enabled) {
      searchRefs.agentReachStatusEl.empty();
    }

    if (asyncTasks.length > 0) {
      void Promise.allSettled(asyncTasks).finally(() => {
        if (!containerEl.isConnected) {
          if (this.pendingScrollRestore?.epoch === epoch) this.clearPendingScrollRestore();
          return;
        }
        this.reapplyPendingScroll(epoch, true);
      });
    }
  }

  private renderBridgeSection(containerEl: HTMLElement, L: Record<keyof typeof EN_LABELS, string>): void {
    const ks = this.plugin.settings.knowledge;
    const currentPort = this.plugin.settings.port;
    this.draftPort = currentPort ? String(currentPort) : '';
    const info = this.plugin.getBridgeInfo();
    const error = this.plugin.getBridgeError();

    const s1 = containerEl.createDiv({ cls: 'thoughtdag-settings-section' });
    new Setting(s1).setName(L.s1Title).setDesc(L.s1Desc).setHeading();

    const quickSetting = new Setting(s1).setName(L.quickActionsName).setDesc(L.quickActionsDesc);
    quickSetting.addButton((btn) => {
      btn.setButtonText(L.openCanvasBtn).setCta();
      btn.buttonEl.dataset.tdagSetting = 'open-canvas';
      btn.onClick(async () => {
        closeObsidianSettingsIfOpen(this.app);
        await this.plugin.activateView();
      });
    });
    quickSetting.addButton((btn) => {
      btn.setButtonText(L.openKeysBtn);
      btn.buttonEl.dataset.tdagSetting = 'open-api-keys';
      btn.onClick(async () => {
        closeObsidianSettingsIfOpen(this.app);
        await this.plugin.openCanvasApiKeys();
      });
    });

    new Setting(s1).setName(L.bridgeStatusName).setDesc(
      info
        ? `${L.bridgeServing} ${info.url}`
        : error
          ? `${L.bridgeFailed} ${currentPort ?? '(unset)'}: ${error}`
          : L.bridgeStopped,
    );

    new Setting(s1)
      .setName(L.mountedName)
      .setDesc(L.mountedDesc)
      .addToggle((toggle) => {
        toggle.setValue(ks.mounted).onChange(async (val) => {
          ks.mounted = val;
          this.plugin.getKnowledge()?.updateSettings({ mounted: val });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
        });
      });

    new Setting(s1)
      .setName(L.portName)
      .setDesc(L.portDesc)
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
          .setButtonText(L.saveRestartBtn)
          .setCta()
          .onClick(async () => {
            const parsed = Number(this.draftPort);
            if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
              new Notice(L.portInvalidNotice);
              return;
            }
            if (parsed === this.plugin.settings.port && this.plugin.getBridgeInfo()) {
              new Notice(`${L.portAlreadyNotice} ${parsed}.`);
              return;
            }
            this.plugin.settings.port = parsed;
            await this.plugin.saveSettings();
            await this.plugin.restartBridge();
            this.rerenderPreservingScroll();
          }),
      );
  }

  private renderKnowledgeWorkbenchSection(
    containerEl: HTMLElement,
    lang: Lang,
    L: Record<keyof typeof EN_LABELS, string>,
  ): {
    warningBannerEl: HTMLElement;
    overviewEl: HTMLElement;
    kbGridEl: HTMLElement;
    kbFormHostEl: HTMLElement;
    yoloContainerEl: HTMLElement;
    yoloStatusSetting: Setting;
    localModelsEl: HTMLElement;
  } {
    const ks = this.plugin.settings.knowledge;
    const s2 = containerEl.createDiv({ cls: 'thoughtdag-settings-section' });
    new Setting(s2).setName(L.s2Title).setDesc(L.s2Desc).setHeading();

    const warningBannerEl = s2.createDiv();
    const overviewEl = s2.createDiv({ cls: 'thoughtdag-kb-overview' });
    overviewEl.dataset.tdagSetting = 'stats-summary';
    overviewEl.createSpan({ cls: 'thoughtdag-kb-muted', text: L.overviewLoading });

    // Action row: Auto-update + manual actions
    const autoRow = new Setting(s2)
      .setName(L.autoUpdateName)
      .setDesc(L.autoUpdateDesc)
      .addToggle((toggle) => {
        toggle.setValue(ks.retrieval.autoUpdateEnabled).onChange(async (val) => {
          const nextRetrieval = { ...ks.retrieval, autoUpdateEnabled: val };
          ks.retrieval = nextRetrieval;
          this.plugin.getKnowledge()?.updateSettings({ retrieval: nextRetrieval });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
          this.rerenderPreservingScroll();
        });
      });
    autoRow.addButton((btn) => {
      btn.setButtonText(L.updateNowBtn).setCta();
      btn.buttonEl.dataset.tdagSetting = 'sync-index';
      btn.onClick(async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        await km.reindex({ action: 'sync' });
        this.plugin.notifyViewsVaultChanged();
        new Notice(L.syncDoneNotice);
        this.rerenderPreservingScroll();
      });
    });
    autoRow.addButton((btn) => {
      btn.setButtonText(L.rebuildBtn);
      btn.buttonEl.dataset.tdagSetting = 'rebuild-index';
      btn.onClick(async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        this.chunkSizeChanged = false;
        await km.reindex({ action: 'rebuild' });
        this.plugin.notifyViewsVaultChanged();
        new Notice(L.rebuildDoneNotice);
        this.rerenderPreservingScroll();
      });
    });
    autoRow.addButton((btn) => {
      btn.setButtonText(L.clearIndexBtn);
      btn.buttonEl.dataset.tdagSetting = 'clear-index';
      btn.onClick(async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        await km.reindex({ action: 'clear' });
        this.plugin.notifyViewsVaultChanged();
        new Notice(L.clearDoneNotice);
        this.rerenderPreservingScroll();
      });
    });

    // Multi-KB Header + Quick Template buttons
    const kbHeader = s2.createDiv({ cls: 'thoughtdag-kb-header-row' });
    const kbTitleBox = kbHeader.createDiv();
    kbTitleBox.createEl('h4', { cls: 'thoughtdag-kb-subtitle', text: L.kbSectionTitle });
    kbTitleBox.createEl('p', { cls: 'thoughtdag-kb-muted', text: L.kbSectionDesc });

    const newBtn = kbHeader.createEl('button', {
      cls: 'mod-cta thoughtdag-btn-sm',
      text: L.kbNewBtn,
      attr: { type: 'button', 'data-tdag-setting': 'new-kb' },
    });
    newBtn.addEventListener('click', () => {
      this.editingKbId = 'new';
      this.kbDraft = {
        id: '',
        name: '',
        tierPreset: 'l1-only',
        sourceMode: 'builtin',
        yoloKbId: '',
        includeFolders: '',
        excludeFolders: '',
        writeWhitelistFolders: '',
      };
      this.rerenderPreservingScroll();
    });

    const presetRow = s2.createDiv({ cls: 'thoughtdag-preset-row' });
    presetRow.createSpan({ cls: 'thoughtdag-kb-muted', text: L.kbPresetPrefix });
    for (const tpl of KB_PRESET_TEMPLATES) {
      const tplBtn = presetRow.createEl('button', {
        cls: 'thoughtdag-btn-sm',
        text: lang === 'zh' ? tpl.nameZh : tpl.nameEn,
        attr: {
          type: 'button',
          title: lang === 'zh' ? tpl.descZh : tpl.descEn,
          'data-tdag-preset-tpl': tpl.templateId,
        },
      });
      tplBtn.addEventListener('click', async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        await km.createKnowledgeBase({
          name: lang === 'zh' ? tpl.nameZh : tpl.nameEn,
          tierPreset: tpl.tierPreset,
          sourceMode: tpl.sourceMode,
          includeFolders: [...tpl.includeFolders],
          excludeFolders: [...tpl.excludeFolders],
        });
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.plugin.notifyViewsVaultChanged();
        new Notice(L.kbSavedNotice);
        this.rerenderPreservingScroll();
      });
    }

    const kbGridEl = s2.createDiv({ cls: 'thoughtdag-kb-grid' });
    const kbFormHostEl = s2.createDiv();

    // Retrieval engine & YOLO block
    new Setting(s2).setName(L.lexicalName).setDesc(L.lexicalDesc);

    new Setting(s2)
      .setName(L.backendPrefName)
      .setDesc(L.backendPrefDesc)
      .addDropdown((dd) => {
        dd.addOption('auto', L.optAuto);
        dd.addOption('builtin', L.optBuiltin);
        dd.addOption('yolo', L.optYolo);
        dd.setValue(ks.backendPreference);
        dd.onChange(async (val) => {
          const pref = (val === 'builtin' || val === 'yolo' ? val : 'auto') as BackendPreference;
          ks.backendPreference = pref;
          this.plugin.getKnowledge()?.updateSettings({ backendPreference: pref });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
          this.rerenderPreservingScroll();
        });
      });

    const yoloContainerEl = s2.createDiv({ cls: 'thoughtdag-yolo-card' });
    yoloContainerEl.dataset.tdagSetting = 'yolo-card';
    const yoloStatusSetting = new Setting(yoloContainerEl).setName(L.yoloName).setDesc(L.yoloChecking);

    new Setting(s2)
      .setName(L.embEnableName)
      .setDesc(L.embEnableDesc)
      .addToggle((toggle) => {
        toggle.setValue(ks.embedding.enabled).onChange(async (val) => {
          ks.embedding.enabled = val;
          this.plugin.getKnowledge()?.updateSettings({ embedding: { ...ks.embedding, enabled: val } });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
          this.rerenderPreservingScroll();
        });
      });

    if (ks.embedding.enabled) {
      new Setting(s2).setName(L.embUrlName).addText((text) => {
        text
          .setPlaceholder('http://127.0.0.1:11434/v1')
          .setValue(ks.embedding.baseURL)
          .onChange(async (val) => {
            ks.embedding.baseURL = val.trim();
            this.plugin.getKnowledge()?.updateSettings({ embedding: { ...ks.embedding } });
            await this.plugin.saveSettings();
          });
      });

      new Setting(s2).setName(L.embModelName).addText((text) => {
        text
          .setPlaceholder('nomic-embed-text')
          .setValue(ks.embedding.model)
          .onChange(async (val) => {
            ks.embedding.model = val.trim();
            this.plugin.getKnowledge()?.updateSettings({ embedding: { ...ks.embedding } });
            await this.plugin.saveSettings();
          });
      });

      new Setting(s2).setName(L.embKeyName).addText((text) => {
        text.inputEl.type = 'password';
        text
          .setPlaceholder('sk-...')
          .setValue(ks.embedding.apiKey)
          .onChange(async (val) => {
            ks.embedding.apiKey = val.trim();
            this.plugin.getKnowledge()?.updateSettings({ embedding: { ...ks.embedding } });
            await this.plugin.saveSettings();
          });
      });
    }

    const localModelsEl = s2.createDiv({ cls: 'thoughtdag-model-section' });
    localModelsEl.dataset.tdagSetting = 'local-models';
    localModelsEl.createSpan({ cls: 'thoughtdag-kb-muted', text: L.lmScanning });

    // Collapsible Advanced Retrieval & Indexing Settings
    const advDetails = s2.createEl('details', { cls: 'thoughtdag-advanced-details' });
    advDetails.createEl('summary', { cls: 'thoughtdag-advanced-summary', text: L.advTitle });
    const advBody = advDetails.createDiv({ cls: 'thoughtdag-advanced-body' });

    let rebuildHintEl: HTMLElement | null = null;
    new Setting(advBody)
      .setName(L.advChunkSizeName)
      .setDesc(L.advChunkSizeDesc)
      .addText((text) => {
        text.inputEl.type = 'number';
        text.inputEl.min = '200';
        text.inputEl.max = '4000';
        text.setValue(String(ks.embedding.chunkSize)).onChange(async (val) => {
          const parsed = Number(val);
          if (!Number.isFinite(parsed) || parsed < 200 || parsed > 4000) return;
          const rounded = Math.round(parsed);
          if (rounded !== ks.embedding.chunkSize) {
            ks.embedding.chunkSize = rounded;
            this.chunkSizeChanged = true;
            this.plugin.getKnowledge()?.updateSettings({ embedding: { ...ks.embedding, chunkSize: rounded } });
            await this.plugin.saveSettings();
            if (rebuildHintEl) rebuildHintEl.style.display = 'block';
          }
        });
      });

    rebuildHintEl = advBody.createDiv({
      cls: 'thoughtdag-inline-warn',
      text: L.advChunkRebuildWarn,
    });
    rebuildHintEl.style.display = this.chunkSizeChanged ? 'block' : 'none';

    new Setting(advBody)
      .setName(L.advMinSimName)
      .setDesc(L.advMinSimDesc)
      .addText((text) => {
        text.inputEl.type = 'number';
        text.inputEl.min = '0';
        text.inputEl.max = '1';
        text.inputEl.step = '0.05';
        text.setValue(String(ks.retrieval.minSimilarity)).onChange(async (val) => {
          const parsed = Number(val);
          if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return;
          ks.retrieval.minSimilarity = parsed;
          this.plugin.getKnowledge()?.updateSettings({ retrieval: { ...ks.retrieval } });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
        });
      });

    new Setting(advBody)
      .setName(L.advTopKName)
      .setDesc(L.advTopKDesc)
      .addText((text) => {
        text.inputEl.type = 'number';
        text.inputEl.min = '1';
        text.inputEl.max = '50';
        text.setValue(String(ks.retrieval.topK)).onChange(async (val) => {
          const parsed = Number(val);
          if (!Number.isFinite(parsed) || parsed < 1 || parsed > 50) return;
          ks.retrieval.topK = Math.round(parsed);
          this.plugin.getKnowledge()?.updateSettings({ retrieval: { ...ks.retrieval } });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
        });
      });

    new Setting(advBody)
      .setName(L.advConcurrencyName)
      .setDesc(L.advConcurrencyDesc)
      .addText((text) => {
        text.inputEl.type = 'number';
        text.inputEl.min = '1';
        text.inputEl.max = '24';
        text.setValue(String(ks.retrieval.embeddingConcurrency)).onChange(async (val) => {
          const parsed = Number(val);
          if (!Number.isFinite(parsed) || parsed < 1 || parsed > 24) return;
          ks.retrieval.embeddingConcurrency = Math.round(parsed);
          this.plugin.getKnowledge()?.updateSettings({ retrieval: { ...ks.retrieval } });
          await this.plugin.saveSettings();
        });
      });

    new Setting(advBody)
      .setName(L.advYoloTimeoutName)
      .setDesc(L.advYoloTimeoutDesc)
      .addText((text) => {
        text.inputEl.type = 'number';
        text.inputEl.min = '5';
        text.inputEl.max = '120';
        text.setValue(String(Math.round(ks.retrieval.yoloQueryTimeoutMs / 1000))).onChange(async (val) => {
          const parsed = Number(val);
          if (!Number.isFinite(parsed) || parsed < 5 || parsed > 120) return;
          ks.retrieval.yoloQueryTimeoutMs = Math.round(parsed * 1000);
          this.plugin.getKnowledge()?.updateSettings({ retrieval: { ...ks.retrieval } });
          await this.plugin.saveSettings();
        });
      });

    new Setting(advBody)
      .setName(L.advIndexPdfName)
      .setDesc(L.advIndexPdfDesc)
      .addToggle((toggle) => {
        toggle.setValue(ks.retrieval.indexPdf).onChange(async (val) => {
          ks.retrieval.indexPdf = val;
          const km = this.plugin.getKnowledge();
          km?.updateSettings({ retrieval: { ...ks.retrieval, indexPdf: val } });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
          if (km) {
            void km.reindex({ action: 'sync' }).then(() => {
              this.plugin.notifyViewsVaultChanged();
            });
          }
        });
      });

    return {
      warningBannerEl,
      overviewEl,
      kbGridEl,
      kbFormHostEl,
      yoloContainerEl,
      yoloStatusSetting,
      localModelsEl,
    };
  }

  private renderLocalModelsPanel(
    hostEl: HTMLElement,
    snap: LocalModelsSnapshot,
    lang: Lang,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    const km = this.plugin.getKnowledge();
    const finishLocalScroll = this.beginLocalScrollPreservation();
    hostEl.empty();

    const headRow = hostEl.createDiv({ cls: 'thoughtdag-kb-header-row' });
    const headText = headRow.createDiv();
    headText.createEl('h4', { cls: 'thoughtdag-kb-subtitle', text: L.lmSectionTitle });
    headText.createEl('p', { cls: 'thoughtdag-kb-muted', text: L.lmSectionDesc });

    const rescanBtn = headRow.createEl('button', {
      cls: 'thoughtdag-btn-sm',
      text: L.lmRescanBtn,
      attr: { type: 'button', 'data-tdag-setting': 'rescan-local-models' },
    });
    rescanBtn.addEventListener('click', async () => {
      if (!km) return;
      rescanBtn.disabled = true;
      rescanBtn.setText(L.lmScanning);
      const [refreshed, rtStatus] = await Promise.all([
        km.scanLocalModels(),
        km.getOnnxRuntimeStatus().catch(() => null),
      ]);
      if (rtStatus) this.runtimeStatus = rtStatus;
      this.renderLocalModelsPanel(hostEl, refreshed, lang, L);
    });

    // Local ONNX Web Worker Runtime Status Bar
    const rt = this.runtimeStatus;
    const rtBar = hostEl.createDiv({ cls: 'thoughtdag-runtime-bar' });
    rtBar.dataset.tdagSetting = 'onnx-runtime-bar';
    const rtLeft = rtBar.createDiv({ cls: 'thoughtdag-runtime-meta' });
    const rtHead = rtLeft.createDiv({ cls: 'thoughtdag-kb-badges' });
    rtHead.createSpan({ cls: 'thoughtdag-kb-title', text: L.lmRuntimeTitle });
    if (rt?.ready) {
      rtHead.createSpan({
        cls: 'thoughtdag-badge thoughtdag-badge-ready',
        text: rt.source === 'yolo-reused' ? L.lmRuntimeYoloReused : L.lmRuntimeManagedReady,
      });
    } else if (rt?.installing || this.runtimeBusy) {
      rtHead.createSpan({ cls: 'thoughtdag-badge thoughtdag-badge-indexing', text: L.lmRuntimeInstalling });
    } else {
      rtHead.createSpan({ cls: 'thoughtdag-badge thoughtdag-badge-stale', text: L.lmRuntimeNotInstalled });
    }
    rtHead.createSpan({
      cls: `thoughtdag-badge ${rt?.webgpuSupported && rt?.shaderF16 ? 'thoughtdag-badge-ready' : ''}`,
      text: rt?.webgpuSupported && rt?.shaderF16 ? L.lmRuntimeWebGpuYes : L.lmRuntimeWebGpuNo,
    });
    if (rt?.runtimeDir) {
      rtLeft.createDiv({ cls: 'thoughtdag-kb-scope', text: rt.runtimeDir });
    }

    const rtActions = rtBar.createDiv({ cls: 'thoughtdag-kb-actions' });
    if (rt?.installing || this.runtimeBusy) {
      const cancelRtBtn = rtActions.createEl('button', {
        cls: 'thoughtdag-btn-sm',
        text: L.lmRuntimeCancelBtn,
        attr: { type: 'button', 'data-tdag-runtime-action': 'cancel' },
      });
      cancelRtBtn.addEventListener('click', () => {
        km?.cancelOnnxRuntimeInstall();
      });
    } else if (!rt?.ready) {
      const installRtBtn = rtActions.createEl('button', {
        cls: 'mod-cta thoughtdag-btn-sm',
        text: L.lmRuntimeInstallBtn,
        attr: { type: 'button', 'data-tdag-runtime-action': 'install' },
      });
      installRtBtn.addEventListener('click', async () => {
        if (!km) return;
        this.runtimeBusy = true;
        this.renderLocalModelsPanel(hostEl, snap, lang, L);
        try {
          this.runtimeStatus = await km.installOnnxRuntime();
          new Notice(L.lmRuntimeInstallOk);
        } catch (err) {
          new Notice(`${L.lmRuntimeErrNotice} ${err instanceof Error ? err.message : String(err)}`, 6000);
          this.runtimeStatus = await km.getOnnxRuntimeStatus().catch(() => null);
        } finally {
          this.runtimeBusy = false;
          const refreshed = await km.getLocalModels({ rescan: false });
          this.renderLocalModelsPanel(hostEl, refreshed, lang, L);
        }
      });
    } else if (rt.canUninstall) {
      const uninstallRtBtn = rtActions.createEl('button', {
        cls: 'thoughtdag-btn-sm thoughtdag-btn-danger',
        text: L.lmRuntimeUninstallBtn,
        attr: { type: 'button', 'data-tdag-runtime-action': 'uninstall' },
      });
      uninstallRtBtn.addEventListener('click', async () => {
        if (!km) return;
        try {
          const res = await km.uninstallOnnxRuntime();
          this.runtimeStatus = res.status;
          new Notice(L.lmRuntimeUninstallOk);
        } catch (err) {
          new Notice(`${L.lmRuntimeErrNotice} ${err instanceof Error ? err.message : String(err)}`, 6000);
        }
        const refreshed = await km.getLocalModels({ rescan: false });
        this.renderLocalModelsPanel(hostEl, refreshed, lang, L);
      });
    }

    const selectAndRefresh = async (modelId: string) => {
      if (!km) return;
      const result = await km.selectLocalModel(modelId);
      this.plugin.settings.knowledge = km.getSettings();
      await this.plugin.saveSettings();
      this.plugin.notifyViewsVaultChanged();
      new Notice(`${L.lmSelectedNotice} ${result.model.name} — ${result.guidance}`, 6000);
      this.rerenderPreservingScroll();
    };

    const deleteManagedAndRefresh = async (target: { modelId?: string; localDir?: string; name?: string }) => {
      if (!km) return;
      try {
        const res = await km.deleteDownloadedModel({ modelId: target.modelId, localDir: target.localDir });
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.plugin.notifyViewsVaultChanged();
        new Notice(`${L.lmDeleteDoneNotice} ${target.name || res.catalogId}`, 5000);
        this.renderLocalModelsPanel(hostEl, res.snapshot, lang, L);
      } catch (err) {
        new Notice(`${L.lmDownloadErrNotice} ${err instanceof Error ? err.message : String(err)}`, 6000);
      }
    };

    // Partition A: Discovered locally (direct reuse, 0 download)
    hostEl.createEl('h5', { cls: 'thoughtdag-model-part-title', text: L.lmPartATitle });
    if (snap.reusable.length === 0) {
      hostEl.createDiv({ cls: 'thoughtdag-kb-muted', text: L.lmPartAEmpty });
    } else {
      const gridA = hostEl.createDiv({ cls: 'thoughtdag-model-grid' });
      for (const m of snap.reusable) {
        this.renderDiscoveredReusableCard(
          gridA,
          m,
          snap.selectedModelId === m.id,
          selectAndRefresh,
          deleteManagedAndRefresh,
          L,
        );
      }
    }

    // Partition B: Curated model library & download settings
    hostEl.createEl('h5', { cls: 'thoughtdag-model-part-title', text: L.lmPartBTitle });

    const prefsBar = hostEl.createDiv({ cls: 'thoughtdag-model-prefs' });
    const deviceGroup = prefsBar.createDiv({ cls: 'thoughtdag-device-tabs' });
    deviceGroup.createSpan({ cls: 'thoughtdag-kb-muted', text: `${L.lmDeviceLabel}:` });
    (['cpu', 'gpu'] as const).forEach((dev: LocalModelDevice) => {
      const btn = deviceGroup.createEl('button', {
        cls: `thoughtdag-btn-sm ${snap.device === dev ? 'mod-cta' : ''}`,
        text: dev === 'cpu' ? L.lmDeviceCpu : L.lmDeviceGpu,
        attr: { type: 'button', 'data-tdag-device': dev },
      });
      btn.addEventListener('click', async () => {
        if (!km || snap.device === dev) return;
        const nextSnap = await km.updateLocalModelPreferences({ device: dev });
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.renderLocalModelsPanel(hostEl, nextSnap, lang, L);
      });
    });

    new Setting(prefsBar)
      .setName(L.lmMirrorLabel)
      .addDropdown((dd) => {
        dd.selectEl.setAttr('data-tdag-mirror-select', '1');
        dd.addOption('huggingface', L.lmMirrorHf);
        dd.addOption('hf-mirror', L.lmMirrorCn);
        dd.addOption('custom', L.lmMirrorCustom);
        dd.setValue(snap.downloadSource);
        dd.onChange(async (val) => {
          if (!km) return;
          const ds = (val === 'hf-mirror' || val === 'custom' ? val : 'huggingface') as LocalModelDownloadSource;
          const nextSnap = await km.updateLocalModelPreferences({ downloadSource: ds });
          this.plugin.settings.knowledge = km.getSettings();
          await this.plugin.saveSettings();
          this.renderLocalModelsPanel(hostEl, nextSnap, lang, L);
        });
      });

    if (snap.downloadSource === 'custom') {
      new Setting(prefsBar).setName(L.lmMirrorCustom).addText((t) => {
        t.inputEl.setAttr('data-tdag-custom-mirror-input', '1');
        t.setPlaceholder(L.lmMirrorCustomPlaceholder)
          .setValue(snap.customDownloadUrl)
          .onChange(async (val) => {
            if (!km) return;
            const trimmed = val.trim();
            snap.customDownloadUrl = trimmed;
            await km.updateLocalModelPreferences({ customDownloadUrl: trimmed });
            this.plugin.settings.knowledge = km.getSettings();
            await this.plugin.saveSettings();
          });
      });
    }

    new Setting(prefsBar)
      .setName(L.lmDownloadTargetLabel)
      .addDropdown((dd) => {
        dd.addOption('managed', L.lmDownloadTargetManaged);
        dd.addOption('shared-root', L.lmDownloadTargetShared);
        dd.setValue(snap.downloadTarget);
        dd.onChange(async (val) => {
          if (!km) return;
          const nextTarget: LocalModelDownloadTarget = val === 'shared-root' ? 'shared-root' : 'managed';
          const preferred =
            nextTarget === 'shared-root' && !snap.preferredSharedDownloadDir && snap.sharedModelDirs.length > 0
              ? snap.sharedModelDirs[0]
              : snap.preferredSharedDownloadDir;
          const nextSnap = await km.updateLocalModelPreferences({
            downloadTarget: nextTarget,
            preferredSharedDownloadDir: preferred,
          });
          this.plugin.settings.knowledge = km.getSettings();
          await this.plugin.saveSettings();
          this.renderLocalModelsPanel(hostEl, nextSnap, lang, L);
        });
      });

    if (snap.downloadTarget === 'shared-root') {
      if (snap.sharedModelDirs.length === 0) {
        prefsBar.createDiv({ cls: 'thoughtdag-inline-warn', text: L.lmDownloadSharedNone });
      } else {
        new Setting(prefsBar)
          .setName(L.lmDownloadSharedDirLabel)
          .addDropdown((dd) => {
            for (const dir of snap.sharedModelDirs) {
              dd.addOption(dir, dir);
            }
            const activeDir = snap.sharedModelDirs.includes(snap.preferredSharedDownloadDir)
              ? snap.preferredSharedDownloadDir
              : snap.sharedModelDirs[0];
            dd.setValue(activeDir);
            dd.onChange(async (val) => {
              if (!km) return;
              const nextSnap = await km.updateLocalModelPreferences({ preferredSharedDownloadDir: val });
              this.plugin.settings.knowledge = km.getSettings();
              await this.plugin.saveSettings();
              this.renderLocalModelsPanel(hostEl, nextSnap, lang, L);
            });
          });
      }
    }

    // Shared model root directories
    const sharedBox = hostEl.createDiv({ cls: 'thoughtdag-shared-dirs-box' });
    sharedBox.createDiv({ cls: 'thoughtdag-ar-subhead', text: L.lmSharedDirsTitle });
    sharedBox.createDiv({ cls: 'thoughtdag-kb-muted', text: L.lmSharedDirsDesc });
    const addRow = sharedBox.createDiv({ cls: 'thoughtdag-shared-dir-row' });
    const dirInput = addRow.createEl('input', {
      cls: 'thoughtdag-search-key-input',
      attr: { type: 'text', placeholder: L.lmSharedDirPlaceholder, 'data-tdag-shared-dir-input': '1' },
    });
    const addDirBtn = addRow.createEl('button', {
      cls: 'thoughtdag-btn-sm',
      text: L.lmSharedDirAdd,
      attr: { type: 'button' },
    });
    addDirBtn.addEventListener('click', async () => {
      const nextDir = dirInput.value.trim();
      if (!km || !nextDir) return;
      const merged = [...new Set([...snap.sharedModelDirs, nextDir])];
      const refreshed = await km.scanLocalModels({ sharedModelDirs: merged });
      this.plugin.settings.knowledge = km.getSettings();
      await this.plugin.saveSettings();
      this.renderLocalModelsPanel(hostEl, refreshed, lang, L);
    });

    if (snap.sharedModelDirs.length > 0) {
      const chips = sharedBox.createDiv({ cls: 'thoughtdag-channel-grid' });
      for (const dirPath of snap.sharedModelDirs) {
        const chip = chips.createSpan({ cls: 'thoughtdag-channel-pill' });
        chip.createSpan({ text: dirPath });
        const rmBtn = chip.createEl('button', {
          cls: 'thoughtdag-btn-inline-x',
          text: `× ${L.lmSharedDirRemove}`,
          attr: { type: 'button' },
        });
        rmBtn.addEventListener('click', async () => {
          if (!km) return;
          const remaining = snap.sharedModelDirs.filter((d) => d !== dirPath);
          const refreshed = await km.scanLocalModels({ sharedModelDirs: remaining });
          this.plugin.settings.knowledge = km.getSettings();
          await this.plugin.saveSettings();
          this.renderLocalModelsPanel(hostEl, refreshed, lang, L);
        });
      }
    }

    const startCuratedDownload = async (catalogId: string) => {
      if (!km || this.activeDownloadCatalogId) return;
      this.activeDownloadCatalogId = catalogId;
      this.activeDownloadProgress = null;
      this.renderLocalModelsPanel(hostEl, snap, lang, L);
      try {
        const latestLm = km.getSettings().localModels;
        const res = await km.downloadCuratedModel({
          catalogId,
          device: latestLm.device,
          downloadSource: latestLm.downloadSource,
          customDownloadUrl: latestLm.customDownloadUrl,
          targetMode: latestLm.downloadTarget,
          sharedRootDir: latestLm.preferredSharedDownloadDir,
          onProgress: (p) => {
            this.activeDownloadProgress = p;
            const progEl = hostEl.querySelector(`[data-tdag-dl-progress="${catalogId}"]`);
            if (progEl) {
              const labelEl = progEl.querySelector('.thoughtdag-progress-label');
              const fillEl = progEl.querySelector('.thoughtdag-progress-fill') as HTMLElement | null;
              if (labelEl) {
                labelEl.textContent = `${L.lmBtnDownloading} ${p.percent}% · ${p.currentFile || ''}`;
              }
              if (fillEl) {
                fillEl.style.width = `${Math.max(4, Math.min(100, p.percent))}%`;
              }
            }
          },
        });
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.plugin.notifyViewsVaultChanged();
        new Notice(`${L.lmDownloadDoneNotice} ${res.downloaded.name}`, 5000);
        this.activeDownloadCatalogId = null;
        this.activeDownloadProgress = null;
        this.renderLocalModelsPanel(hostEl, res.snapshot, lang, L);
      } catch (err) {
        const wasCancelled =
          err instanceof Error && (err.message.toLowerCase().includes('abort') || err.message.toLowerCase().includes('cancel'));
        new Notice(
          wasCancelled
            ? L.lmDownloadCancelledNotice
            : `${L.lmDownloadErrNotice} ${err instanceof Error ? err.message : String(err)}`,
          6000,
        );
        this.activeDownloadCatalogId = null;
        this.activeDownloadProgress = null;
        const refreshed = await km.scanLocalModels({ probeServices: false });
        this.renderLocalModelsPanel(hostEl, refreshed, lang, L);
      }
    };

    const gridB = hostEl.createDiv({ cls: 'thoughtdag-model-grid' });
    for (const item of snap.catalog) {
      this.renderCuratedModelCard(
        gridB,
        item,
        snap,
        selectAndRefresh,
        startCuratedDownload,
        () => {
          km?.cancelModelDownload(item.id);
        },
        deleteManagedAndRefresh,
        lang,
        L,
      );
    }

    // Partition C (Collapsible): Other format caches
    const details = hostEl.createEl('details', { cls: 'thoughtdag-incompatible-details' });
    details.createEl('summary', {
      cls: 'thoughtdag-advanced-summary',
      text: `${L.lmPartCTitle} (${snap.incompatible.length})`,
    });
    const bodyC = details.createDiv({ cls: 'thoughtdag-advanced-body' });
    if (snap.incompatible.length === 0) {
      bodyC.createDiv({ cls: 'thoughtdag-kb-muted', text: L.lmPartCEmpty });
    } else {
      for (const inc of snap.incompatible) {
        const row = bodyC.createDiv({ cls: 'thoughtdag-incompatible-row' });
        const head = row.createDiv({ cls: 'thoughtdag-kb-card-top' });
        head.createSpan({ cls: 'thoughtdag-kb-title', text: inc.name });
        const badges = head.createDiv({ cls: 'thoughtdag-kb-badges' });
        badges.createSpan({ cls: 'thoughtdag-badge', text: inc.formatLabel });
        badges.createSpan({ cls: 'thoughtdag-badge thoughtdag-source-badge', text: sourceBadgeLabel(inc.source, L) });
        badges.createSpan({ cls: 'thoughtdag-badge', text: formatBytesHuman(inc.sizeBytes, L.lmSizeUnknown) });
        if (inc.reason) {
          row.createDiv({ cls: 'thoughtdag-kb-muted', text: inc.reason });
        }
        row.createDiv({ cls: 'thoughtdag-kb-scope', text: inc.localDir });
      }
    }
    finishLocalScroll();
  }

  private renderDiscoveredReusableCard(
    gridEl: HTMLElement,
    model: DiscoveredLocalModel,
    isSelected: boolean,
    onSelect: (modelId: string) => Promise<void>,
    onDeleteManaged: (target: { modelId?: string; localDir?: string; name?: string }) => Promise<void>,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    const card = gridEl.createDiv({ cls: `thoughtdag-model-card ${isSelected ? 'is-active' : ''}` });
    card.dataset.tdagLocalModel = model.id;

    const top = card.createDiv({ cls: 'thoughtdag-kb-card-top' });
    top.createSpan({ cls: 'thoughtdag-kb-title', text: model.name });
    const badges = top.createDiv({ cls: 'thoughtdag-kb-badges' });
    badges.createSpan({ cls: 'thoughtdag-badge thoughtdag-source-badge', text: sourceBadgeLabel(model.source, L) });
    badges.createSpan({ cls: 'thoughtdag-badge', text: model.formatLabel });
    if (model.managedByThoughtdag) {
      badges.createSpan({ cls: 'thoughtdag-badge thoughtdag-badge-ready', text: L.lmBadgeManaged });
    }

    const dimText = model.dimension ? `${model.dimension}d` : L.lmDimUnknown;
    const sizeText = formatBytesHuman(model.sizeBytes, L.lmSizeUnknown);
    const statusText =
      model.category === 'onnx-reusable'
        ? L.lmStatusOnnxReady
        : model.serviceOnline
          ? L.lmStatusOnline
          : L.lmStatusOffline;

    card.createDiv({
      cls: 'thoughtdag-kb-muted',
      text: `${dimText} · ${sizeText} · ${statusText}`,
    });
    card.createDiv({ cls: 'thoughtdag-kb-scope', text: model.localDir });

    const actions = card.createDiv({ cls: 'thoughtdag-kb-actions' });
    const btn = actions.createEl('button', {
      cls: `thoughtdag-btn-sm ${isSelected ? '' : 'mod-cta'}`,
      text: isSelected ? L.lmBtnCurrent : L.lmBtnUseModel,
      attr: { type: 'button', 'data-tdag-select-model': model.id },
    });
    btn.disabled = isSelected;
    btn.addEventListener('click', () => {
      void onSelect(model.id);
    });

    if (model.managedByThoughtdag) {
      const delBtn = actions.createEl('button', {
        cls: 'thoughtdag-btn-sm thoughtdag-btn-danger',
        text: L.lmBtnDeleteModel,
        attr: { type: 'button', 'data-tdag-delete-model': model.id },
      });
      delBtn.addEventListener('click', () => {
        void onDeleteManaged({ modelId: model.id, localDir: model.localDir, name: model.name });
      });
    }
  }

  private renderCuratedModelCard(
    gridEl: HTMLElement,
    item: CuratedEmbeddingModel,
    snap: LocalModelsSnapshot,
    onSelectLocal: (modelId: string) => Promise<void>,
    onDownload: (catalogId: string) => Promise<void>,
    onCancelDownload: () => void,
    onDeleteManaged: (target: { modelId?: string; localDir?: string; name?: string }) => Promise<void>,
    lang: Lang,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    const device = snap.device;
    const card = gridEl.createDiv({ cls: 'thoughtdag-model-card' });
    card.dataset.tdagCuratedModel = item.id;

    const top = card.createDiv({ cls: 'thoughtdag-kb-card-top' });
    top.createSpan({ cls: 'thoughtdag-kb-title', text: item.name });
    const badges = top.createDiv({ cls: 'thoughtdag-kb-badges' });
    badges.createSpan({ cls: 'thoughtdag-badge', text: `${item.dimension}d` });
    const quant = device === 'gpu' ? item.gpuQuantization : item.cpuQuantization;
    const size = device === 'gpu' ? item.gpuSizeBytes : item.cpuSizeBytes;
    badges.createSpan({ cls: 'thoughtdag-badge', text: `${quant.toUpperCase()} · ${formatBytesHuman(size, L.lmSizeUnknown)}` });

    if (item.discoveredLocally) {
      badges.createSpan({ cls: 'thoughtdag-badge thoughtdag-badge-ready', text: L.lmBadgeLocalExists });
    }

    card.createDiv({
      cls: 'thoughtdag-kb-muted',
      text: `${item.id} · ${lang === 'zh' ? item.languagesZh : item.languages}`,
    });

    const isDownloadingThis = this.activeDownloadCatalogId === item.id;
    if (isDownloadingThis) {
      const progWrap = card.createDiv({ cls: 'thoughtdag-progress-wrap' });
      progWrap.dataset.tdagDlProgress = item.id;
      const pct = this.activeDownloadProgress?.percent ?? 5;
      progWrap.createDiv({
        cls: 'thoughtdag-progress-label thoughtdag-kb-muted',
        text: `${L.lmBtnDownloading} ${pct}% · ${this.activeDownloadProgress?.currentFile ?? ''}`,
      });
      const bar = progWrap.createDiv({ cls: 'thoughtdag-progress-bar' });
      const fill = bar.createDiv({ cls: 'thoughtdag-progress-fill' });
      fill.style.width = `${Math.max(4, Math.min(100, pct))}%`;
    }

    const actions = card.createDiv({ cls: 'thoughtdag-kb-actions' });
    if (isDownloadingThis) {
      const cancelBtn = actions.createEl('button', {
        cls: 'thoughtdag-btn-sm',
        text: L.lmBtnCancelDownload,
        attr: { type: 'button', 'data-tdag-cancel-download': item.id },
      });
      cancelBtn.addEventListener('click', () => {
        onCancelDownload();
      });
      return;
    }

    if (item.discoveredLocally && item.matchedLocalModelIds.length > 0) {
      const matchedId = item.matchedLocalModelIds[0];
      const matchedModel = snap.reusable.find((r) => r.id === matchedId);
      const isSelected = item.matchedLocalModelIds.includes(snap.selectedModelId);
      const reuseBtn = actions.createEl('button', {
        cls: `${isSelected ? '' : 'mod-cta'} thoughtdag-btn-sm`,
        text: isSelected ? L.lmBtnCurrent : L.lmBtnReuseLocal,
        attr: { type: 'button', 'data-tdag-curated-use': item.id },
      });
      reuseBtn.disabled = isSelected;
      reuseBtn.addEventListener('click', () => {
        void onSelectLocal(matchedId);
      });
      if (matchedModel?.managedByThoughtdag) {
        const delBtn = actions.createEl('button', {
          cls: 'thoughtdag-btn-sm thoughtdag-btn-danger',
          text: L.lmBtnDeleteModel,
          attr: { type: 'button', 'data-tdag-delete-model': matchedModel.id },
        });
        delBtn.addEventListener('click', () => {
          void onDeleteManaged({ modelId: matchedModel.id, localDir: matchedModel.localDir, name: item.name });
        });
      }
    } else {
      const dlBtn = actions.createEl('button', {
        cls: 'mod-cta thoughtdag-btn-sm',
        text: L.lmBtnDownload,
        attr: { type: 'button', 'data-tdag-download-model': item.id },
      });
      dlBtn.disabled = Boolean(this.activeDownloadCatalogId);
      dlBtn.addEventListener('click', () => {
        void onDownload(item.id);
      });
    }
  }

  private hydrateKnowledgeWorkbench(
    status: VaultStatusPayload,
    refs: {
      warningBannerEl: HTMLElement;
      overviewEl: HTMLElement;
      kbGridEl: HTMLElement;
      kbFormHostEl: HTMLElement;
      yoloContainerEl: HTMLElement;
      yoloStatusSetting: Setting;
    },
    lang: Lang,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    const km = this.plugin.getKnowledge();
    const ks = this.plugin.settings.knowledge;

    // 1. Policy unimported warning banner
    refs.warningBannerEl.empty();
    if (status.policyFileDetected && !status.policyLoaded) {
      const banner = refs.warningBannerEl.createDiv({ cls: 'thoughtdag-warning-banner' });
      const textCol = banner.createDiv();
      textCol.createEl('strong', { text: L.policyWarnTitle });
      textCol.createEl('p', { text: L.policyWarnDesc });
      const importBtn = banner.createEl('button', {
        cls: 'mod-cta thoughtdag-btn-sm',
        text: L.importPolicyBtn,
        attr: { type: 'button', 'data-tdag-setting': 'banner-import-policy' },
      });
      importBtn.addEventListener('click', async () => {
        if (!km) return;
        const res = await km.importVaultPolicy();
        if (!res.loaded) {
          new Notice(L.importPolicyMissing);
          return;
        }
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.plugin.notifyViewsVaultChanged();
        new Notice(`${L.importPolicyOk} (${res.ruleCount})`);
        this.rerenderPreservingScroll();
      });
    }

    // 2. Top Overview Bar
    refs.overviewEl.empty();
    const metricsWrap = refs.overviewEl.createDiv({ cls: 'thoughtdag-overview-metrics' });
    const addMetric = (label: string, val: string) => {
      const m = metricsWrap.createDiv({ cls: 'thoughtdag-overview-metric' });
      m.createSpan({ cls: 'thoughtdag-overview-label', text: label });
      m.createSpan({ cls: 'thoughtdag-overview-val', text: val });
    };
    addMetric(L.overviewDocs, String(status.indexedCount));
    addMetric(L.overviewModel, status.activeModelLabel);
    addMetric(L.overviewPending, String(status.pendingChanges));
    addMetric(L.overviewLastSync, formatLastUpdated(status.lastUpdatedAt, L.overviewNever));

    if (status.indexing && km) {
      const cancelBtn = refs.overviewEl.createEl('button', {
        cls: 'thoughtdag-btn-sm',
        text: L.cancelIndexBtn,
        attr: { type: 'button', 'data-tdag-setting': 'cancel-index' },
      });
      cancelBtn.addEventListener('click', () => {
        km.cancelIndex();
        new Notice(L.cancelDoneNotice);
        this.rerenderPreservingScroll();
      });
    }

    // 3. Multi-KB Card Grid
    refs.kbGridEl.empty();
    for (const kbInfo of status.knowledgeBases) {
      this.renderKbCard(refs.kbGridEl, kbInfo, status.knowledgeBases.length, L);
    }

    // 4. Inline Create/Edit KB Form
    refs.kbFormHostEl.empty();
    if (this.editingKbId && this.kbDraft) {
      this.renderKbForm(refs.kbFormHostEl, status, L);
    }

    // 5. YOLO card details & KB stats
    if (status.yoloDetected.present) {
      const kbList = status.yoloDetected.kbList ?? [];
      const ver = status.yoloDetected.version ? ` v${status.yoloDetected.version}` : '';
      const dimSuffix = status.yoloDetected.embeddingDimension ? ` (${status.yoloDetected.embeddingDimension}d)` : '';
      const modelNote = status.yoloDetected.embeddingModelId
        ? ` · ${status.yoloDetected.embeddingModelName || status.yoloDetected.embeddingModelId}${dimSuffix}`
        : '';
      refs.yoloStatusSetting.setDesc(`${L.yoloDetected}${ver} (${kbList.length} KB)${modelNote}`);

      if (kbList.some((k) => k.stats)) {
        const statsStrip = refs.yoloContainerEl.createDiv({ cls: 'thoughtdag-stats-summary' });
        statsStrip.setText(
          kbList
            .map((k) =>
              k.stats
                ? `${k.name}: ${k.stats.indexedDocs} ${L.kbDocsLabel} / ${k.stats.vectorChunks} ${L.kbChunksLabel} / ${k.stats.estimatedMb.toFixed(2)} MB`
                : k.name,
            )
            .join(' | '),
        );
      }

      if (km) {
        new Setting(refs.yoloContainerEl)
          .setName(L.yoloEnableName)
          .setDesc(L.yoloEnableDesc)
          .addToggle((toggle) => {
            toggle.setValue(ks.yoloEnabled).onChange(async (val) => {
              ks.yoloEnabled = val;
              km.updateSettings({ yoloEnabled: val });
              await this.plugin.saveSettings();
              this.plugin.notifyViewsVaultChanged();
              this.rerenderPreservingScroll();
            });
          });

        if (kbList.length > 0) {
          new Setting(refs.yoloContainerEl)
            .setName(L.yoloKbName)
            .setDesc(L.yoloKbDesc)
            .addDropdown((dd) => {
              dd.addOption('', L.yoloKbAuto);
              for (const ykb of kbList) {
                dd.addOption(ykb.id, ykb.model ? `${ykb.name} (${ykb.model})` : ykb.name);
              }
              dd.setValue(ks.yoloKbId);
              dd.onChange(async (val) => {
                ks.yoloKbId = val;
                km.updateSettings({ yoloKbId: val });
                await this.plugin.saveSettings();
                this.plugin.notifyViewsVaultChanged();
              });
            });
        }
      }
    } else {
      refs.yoloStatusSetting.setDesc(L.yoloNotDetected);
    }
    void lang;
  }

  private renderKbCard(
    gridEl: HTMLElement,
    kbInfo: KnowledgeBaseRuntimeInfo,
    totalCount: number,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    const cfg = kbInfo.config;
    const card = gridEl.createDiv({
      cls: `thoughtdag-kb-card ${kbInfo.active ? 'is-active' : ''}`,
    });
    card.dataset.tdagKbCard = cfg.id;

    const top = card.createDiv({ cls: 'thoughtdag-kb-card-top' });
    top.createSpan({ cls: 'thoughtdag-kb-title', text: cfg.name });

    const badges = top.createDiv({ cls: 'thoughtdag-kb-badges' });
    if (kbInfo.active) {
      badges.createSpan({ cls: 'thoughtdag-badge thoughtdag-badge-active', text: L.kbBadgeActive });
    }
    const statusLabelMap = {
      ready: L.kbStatusReady,
      indexing: L.kbStatusIndexing,
      stale: L.kbStatusStale,
      degraded: L.kbStatusDegraded,
    } as const;
    badges.createSpan({
      cls: `thoughtdag-badge thoughtdag-badge-${kbInfo.status}`,
      text: statusLabelMap[kbInfo.status],
    });

    const scopeParts: string[] = [
      cfg.sourceMode === 'yolo-mirror' ? L.kbModeYoloMirror : L.kbModeBuiltin,
      cfg.tierPreset,
    ];
    if (cfg.includeFolders.length > 0) {
      scopeParts.push(`+${cfg.includeFolders.join(', ')}`);
    } else {
      scopeParts.push(L.kbScopeAll);
    }
    if (cfg.excludeFolders.length > 0) {
      scopeParts.push(`-${cfg.excludeFolders.join(', ')}`);
    }
    card.createDiv({ cls: 'thoughtdag-kb-scope', text: scopeParts.join(' · ') });

    const metrics = card.createDiv({ cls: 'thoughtdag-kb-metrics' });
    const addCell = (label: string, value: string) => {
      const cell = metrics.createDiv();
      cell.createDiv({ cls: 'thoughtdag-kb-metric-val', text: value });
      cell.createDiv({ cls: 'thoughtdag-kb-metric-lbl', text: label });
    };
    addCell(L.kbDocsLabel, String(kbInfo.indexedDocs));
    addCell(L.kbChunksLabel, String(kbInfo.vectorChunks));
    addCell(L.kbMbLabel, `${kbInfo.estimatedMb.toFixed(2)} MB`);

    const metaLine = `${L.kbPendingLabel}: ${kbInfo.pendingChanges} · ${formatLastUpdated(kbInfo.lastUpdatedAt, L.overviewNever)}`;
    card.createDiv({ cls: 'thoughtdag-kb-muted', text: metaLine });

    const actions = card.createDiv({ cls: 'thoughtdag-kb-actions' });
    if (!kbInfo.active) {
      const actBtn = actions.createEl('button', {
        cls: 'mod-cta thoughtdag-btn-sm',
        text: L.kbSetActiveBtn,
        attr: { type: 'button' },
      });
      actBtn.addEventListener('click', async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        await km.setActiveKnowledgeBase(cfg.id);
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.plugin.notifyViewsVaultChanged();
        new Notice(L.kbActivatedNotice);
        this.rerenderPreservingScroll();
      });
    }

    const editBtn = actions.createEl('button', {
      cls: 'thoughtdag-btn-sm',
      text: L.kbEditBtn,
      attr: { type: 'button' },
    });
    editBtn.addEventListener('click', () => {
      this.editingKbId = cfg.id;
      this.kbDraft = {
        id: cfg.id,
        name: cfg.name,
        tierPreset: cfg.tierPreset,
        sourceMode: cfg.sourceMode,
        yoloKbId: cfg.yoloKbId ?? '',
        includeFolders: cfg.includeFolders.join(', '),
        excludeFolders: cfg.excludeFolders.join(', '),
        writeWhitelistFolders: (cfg.writeWhitelistFolders ?? []).join(', '),
      };
      this.rerenderPreservingScroll();
    });

    if (totalCount > 1) {
      const delBtn = actions.createEl('button', {
        cls: 'thoughtdag-btn-sm',
        text: L.kbDeleteBtn,
        attr: { type: 'button' },
      });
      delBtn.addEventListener('click', async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        await km.deleteKnowledgeBase(cfg.id);
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.plugin.notifyViewsVaultChanged();
        new Notice(L.kbDeletedNotice);
        this.rerenderPreservingScroll();
      });
    }
  }

  private renderKbForm(
    hostEl: HTMLElement,
    status: VaultStatusPayload,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    const draft = this.kbDraft;
    if (!draft) return;

    const formBox = hostEl.createDiv({ cls: 'thoughtdag-kb-form' });
    formBox.createEl('h4', {
      text: this.editingKbId === 'new' ? L.kbFormCreateTitle : L.kbFormEditTitle,
    });

    new Setting(formBox).setName(L.kbFormName).addText((t) => {
      t.setPlaceholder(L.kbFormNamePlaceholder).setValue(draft.name).onChange((v) => {
        draft.name = v;
      });
    });

    new Setting(formBox).setName(L.kbFormTier).addDropdown((dd) => {
      dd.addOption('l1-only', L.tierL1);
      dd.addOption('l1-l2', L.tierL1L2);
      dd.addOption('all', L.tierAll);
      dd.addOption('custom', L.tierCustom);
      dd.setValue(draft.tierPreset);
      dd.onChange((v) => {
        draft.tierPreset = (v === 'l1-l2' || v === 'all' || v === 'custom' ? v : 'l1-only') as TierPreset;
      });
    });

    new Setting(formBox).setName(L.kbFormMode).addDropdown((dd) => {
      dd.addOption('builtin', L.kbModeBuiltin);
      dd.addOption('yolo-mirror', L.kbModeYoloMirror);
      dd.setValue(draft.sourceMode);
      dd.onChange((v) => {
        draft.sourceMode = v === 'yolo-mirror' ? 'yolo-mirror' : 'builtin';
        this.rerenderPreservingScroll();
      });
    });

    if (draft.sourceMode === 'yolo-mirror') {
      new Setting(formBox).setName(L.kbFormYoloKb).addDropdown((dd) => {
        dd.addOption('', L.kbFormYoloAuto);
        for (const ykb of status.yoloDetected.kbList ?? []) {
          dd.addOption(ykb.id, ykb.model ? `${ykb.name} (${ykb.model})` : ykb.name);
        }
        dd.setValue(draft.yoloKbId);
        dd.onChange((v) => {
          draft.yoloKbId = v;
        });
      });
    }

    new Setting(formBox).setName(L.kbFormInclude).addText((t) => {
      t.setValue(draft.includeFolders).onChange((v) => {
        draft.includeFolders = v;
      });
    });

    new Setting(formBox).setName(L.kbFormExclude).addText((t) => {
      t.setValue(draft.excludeFolders).onChange((v) => {
        draft.excludeFolders = v;
      });
    });

    new Setting(formBox).setName(L.kbFormWriteWhitelist).addText((t) => {
      t.setValue(draft.writeWhitelistFolders).onChange((v) => {
        draft.writeWhitelistFolders = v;
      });
    });

    const footer = formBox.createDiv({ cls: 'thoughtdag-kb-actions' });
    const saveBtn = footer.createEl('button', {
      cls: 'mod-cta thoughtdag-btn-sm',
      text: L.kbFormSave,
      attr: { type: 'button' },
    });
    saveBtn.addEventListener('click', async () => {
      const km = this.plugin.getKnowledge();
      if (!km) return;
      if (!draft.name.trim()) {
        new Notice(L.kbNameRequired);
        return;
      }
      const payload: Partial<Omit<KnowledgeBaseConfig, 'id'>> & { name: string } = {
        name: draft.name.trim(),
        tierPreset: draft.tierPreset,
        sourceMode: draft.sourceMode,
        yoloKbId: draft.sourceMode === 'yolo-mirror' ? draft.yoloKbId.trim() : '',
        includeFolders: splitCsv(draft.includeFolders),
        excludeFolders: splitCsv(draft.excludeFolders),
        writeWhitelistFolders: splitCsv(draft.writeWhitelistFolders),
      };
      if (this.editingKbId === 'new') {
        await km.createKnowledgeBase(payload);
      } else if (this.editingKbId) {
        await km.updateKnowledgeBase(this.editingKbId, payload);
      }
      this.plugin.settings.knowledge = km.getSettings();
      await this.plugin.saveSettings();
      this.plugin.notifyViewsVaultChanged();
      this.editingKbId = null;
      this.kbDraft = null;
      new Notice(L.kbSavedNotice);
      this.rerenderPreservingScroll();
    });

    const cancelBtn = footer.createEl('button', {
      cls: 'thoughtdag-btn-sm',
      text: L.kbFormCancel,
      attr: { type: 'button' },
    });
    cancelBtn.addEventListener('click', () => {
      this.editingKbId = null;
      this.kbDraft = null;
      this.rerenderPreservingScroll();
    });
  }

  private renderPolicySection(containerEl: HTMLElement, L: Record<keyof typeof EN_LABELS, string>): void {
    const ks = this.plugin.settings.knowledge;
    const s3 = containerEl.createDiv({ cls: 'thoughtdag-settings-section' });
    new Setting(s3).setName(L.s3Title).setDesc(L.s3Desc).setHeading();

    new Setting(s3)
      .setName(L.tierPresetName)
      .setDesc(L.tierPresetDesc)
      .addDropdown((dd) => {
        dd.addOption('l1-only', L.tierL1);
        dd.addOption('l1-l2', L.tierL1L2);
        dd.addOption('all', L.tierAll);
        dd.addOption('custom', L.tierCustom);
        dd.setValue(ks.tierPreset);
        dd.onChange(async (val) => {
          const preset = (
            val === 'l1-l2' || val === 'all' || val === 'custom' ? val : 'l1-only'
          ) as TierPreset;
          ks.tierPreset = preset;
          this.plugin.getKnowledge()?.updateSettings({ tierPreset: preset });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
        });
      });

    const policySetting = new Setting(s3)
      .setName(L.importPolicyName)
      .setDesc(
        ks.policyLoaded
          ? `${L.importPolicyLoaded}: ${ks.policySourcePath ?? 'vault-policy.json'} (${Object.keys(ks.policy.directoryDefaults).length} rules)`
          : L.importPolicyNone,
      );
    policySetting.addButton((btn) => {
      btn.setButtonText(L.importPolicyBtn);
      btn.buttonEl.dataset.tdagSetting = 'import-policy';
      btn.onClick(async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        const res = await km.importVaultPolicy();
        if (!res.loaded) {
          new Notice(L.importPolicyMissing);
          return;
        }
        this.plugin.settings.knowledge = km.getSettings();
        await this.plugin.saveSettings();
        this.plugin.notifyViewsVaultChanged();
        new Notice(`${L.importPolicyOk} (${res.ruleCount})`);
        this.rerenderPreservingScroll();
      });
    });

    new Setting(s3)
      .setName(L.writeFolderName)
      .setDesc(L.writeFolderDesc)
      .addText((text) => {
        text
          .setPlaceholder('01_Inbox')
          .setValue(ks.defaultWriteFolder)
          .onChange(async (val) => {
            const clean = val.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || '01_Inbox';
            ks.defaultWriteFolder = clean;
            this.plugin.getKnowledge()?.updateSettings({ defaultWriteFolder: clean });
            await this.plugin.saveSettings();
            this.plugin.notifyViewsVaultChanged();
          });
      });

    new Setting(s3).setName(L.includeFoldersName).addText((text) => {
      text.setValue(ks.policy.includeFolders.join(', ')).onChange(async (val) => {
        ks.policy.includeFolders = splitCsv(val);
        this.plugin.getKnowledge()?.updateSettings({ policy: ks.policy });
        await this.plugin.saveSettings();
      });
    });

    new Setting(s3).setName(L.excludeFoldersName).addText((text) => {
      text.setValue(ks.policy.excludeFolders.join(', ')).onChange(async (val) => {
        ks.policy.excludeFolders = splitCsv(val);
        this.plugin.getKnowledge()?.updateSettings({ policy: ks.policy });
        await this.plugin.saveSettings();
      });
    });

    new Setting(s3).setName(L.includeTagsName).addText((text) => {
      text.setValue(ks.policy.includeTags.join(', ')).onChange(async (val) => {
        ks.policy.includeTags = splitCsv(val);
        this.plugin.getKnowledge()?.updateSettings({ policy: ks.policy });
        await this.plugin.saveSettings();
      });
    });

    new Setting(s3).setName(L.excludeTagsName).addText((text) => {
      text.setValue(ks.policy.excludeTags.join(', ')).onChange(async (val) => {
        ks.policy.excludeTags = splitCsv(val);
        this.plugin.getKnowledge()?.updateSettings({ policy: ks.policy });
        await this.plugin.saveSettings();
      });
    });
  }

  private renderSearchSection(
    containerEl: HTMLElement,
    lang: Lang,
    L: Record<keyof typeof EN_LABELS, string>,
  ): { agentReachStatusEl: HTMLElement } {
    const ss = this.plugin.settings.search;
    const s4 = containerEl.createDiv({ cls: 'thoughtdag-settings-section' });
    new Setting(s4).setName(L.s4Title).setDesc(L.s4Desc).setHeading();

    new Setting(s4)
      .setName(L.preferNativeName)
      .setDesc(L.preferNativeDesc)
      .addToggle((toggle) => {
        toggle.setValue(ss.preferNativeModelSearch).onChange(async (val) => {
          await this.persistSearch({ ...this.plugin.settings.search, preferNativeModelSearch: val });
        });
      });

    const sorted = [...ss.engines].sort((a, b) => a.priority - b.priority);
    const enabledEngines = sorted.filter((e) => e.enabled);
    const availableEngines = sorted.filter((e) => !e.enabled);

    s4.createEl('h4', { cls: 'thoughtdag-search-group-title', text: L.searchEnabledHeader });
    if (enabledEngines.length === 0) {
      s4.createDiv({ cls: 'thoughtdag-kb-muted', text: L.searchEnabledEmpty });
    } else {
      const enabledList = s4.createDiv({ cls: 'thoughtdag-search-list' });
      enabledEngines.forEach((cfg, idx) => {
        this.renderSearchEngineCard(enabledList, cfg, true, idx, enabledEngines, lang, L);
      });
    }

    s4.createEl('h4', { cls: 'thoughtdag-search-group-title', text: L.searchAvailHeader });
    if (availableEngines.length === 0) {
      s4.createDiv({ cls: 'thoughtdag-kb-muted', text: L.searchAvailEmpty });
    } else {
      const availList = s4.createDiv({ cls: 'thoughtdag-search-list' });
      availableEngines.forEach((cfg, idx) => {
        this.renderSearchEngineCard(availList, cfg, false, idx, enabledEngines, lang, L);
      });
    }

    // Academic Search block
    s4.createEl('h4', { cls: 'thoughtdag-search-group-title', text: L.acadTitle });
    new Setting(s4)
      .setName(L.arxivName)
      .setDesc(L.arxivDesc)
      .addToggle((toggle) => {
        toggle.setValue(ss.academic.arxivEnabled).onChange(async (val) => {
          const cur = this.plugin.settings.search;
          await this.persistSearch({ ...cur, academic: { ...cur.academic, arxivEnabled: val } });
        });
      });

    new Setting(s4)
      .setName(L.semScholarName)
      .setDesc(L.semScholarDesc)
      .addToggle((toggle) => {
        toggle.setValue(ss.academic.semanticScholarEnabled).onChange(async (val) => {
          const cur = this.plugin.settings.search;
          await this.persistSearch({ ...cur, academic: { ...cur.academic, semanticScholarEnabled: val } });
        });
      });

    // Local Agent Reach block
    s4.createEl('h4', { cls: 'thoughtdag-search-group-title', text: L.arTitle });
    s4.createDiv({ cls: 'thoughtdag-kb-muted', text: L.arDesc });

    new Setting(s4)
      .setName(L.arEnableName)
      .setDesc(L.arEnableDesc)
      .addToggle((toggle) => {
        toggle.setValue(ss.agentReach.enabled).onChange(async (val) => {
          const cur = this.plugin.settings.search;
          await this.persistSearch({ ...cur, agentReach: { ...cur.agentReach, enabled: val } });
          this.rerenderPreservingScroll();
        });
      });

    new Setting(s4)
      .setName(L.arFallbackName)
      .setDesc(L.arFallbackDesc)
      .addToggle((toggle) => {
        toggle.setValue(ss.agentReach.useAsWebFallback).onChange(async (val) => {
          const cur = this.plugin.settings.search;
          await this.persistSearch({ ...cur, agentReach: { ...cur.agentReach, useAsWebFallback: val } });
        });
      });

    new Setting(s4).setName(L.arCustomPathName).addText((t) => {
      t.setPlaceholder(L.arCustomPathPlaceholder).setValue(ss.agentReach.customPath).onChange(async (val) => {
        const cur = this.plugin.settings.search;
        await this.persistSearch({ ...cur, agentReach: { ...cur.agentReach, customPath: val.trim() } });
      });
    });

    const timeoutRow = new Setting(s4).setName(L.arTimeoutName);
    timeoutRow.addText((t) => {
      t.inputEl.type = 'number';
      t.inputEl.min = '5';
      t.inputEl.max = '60';
      t.setValue(String(Math.round(ss.agentReach.timeoutMs / 1000))).onChange(async (val) => {
        const sec = Number(val);
        if (!Number.isFinite(sec) || sec < 5 || sec > 60) return;
        const cur = this.plugin.settings.search;
        await this.persistSearch({ ...cur, agentReach: { ...cur.agentReach, timeoutMs: Math.round(sec * 1000) } });
      });
    });
    timeoutRow.addButton((btn) => {
      btn.setButtonText(L.arRefreshBtn);
      btn.buttonEl.dataset.tdagSetting = 'refresh-agent-reach';
      btn.onClick(async () => {
        const router = this.plugin.getSearchRouter();
        if (!router) return;
        this.runWithLocalScrollPreserved(() => {
          agentReachStatusEl.empty();
          agentReachStatusEl.createSpan({ cls: 'thoughtdag-kb-muted', text: L.arDetecting });
        });
        const payload = await router.listAgentReachChannels(true);
        this.renderAgentReachStatus(agentReachStatusEl, payload, L);
        this.plugin.notifyViewsVaultChanged();
      });
    });

    const agentReachStatusEl = s4.createDiv({ cls: 'thoughtdag-ar-status' });
    if (ss.agentReach.enabled) {
      agentReachStatusEl.createSpan({ cls: 'thoughtdag-kb-muted', text: L.arDetecting });
    }

    return { agentReachStatusEl };
  }

  private renderSearchEngineCard(
    listEl: HTMLElement,
    cfg: SearchEngineConfig,
    isEnabledGroup: boolean,
    idx: number,
    enabledEngines: SearchEngineConfig[],
    lang: Lang,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    const meta = WEB_SEARCH_ENGINE_META.find((m) => m.id === cfg.id);
    if (!meta) return;

    const card = listEl.createDiv({ cls: 'thoughtdag-search-card' });
    card.dataset.tdagSearchEngine = cfg.id;

    if (isEnabledGroup) {
      card.draggable = true;
      card.addEventListener('dragstart', () => {
        this.draggingEngineId = cfg.id;
        card.addClass('is-dragging');
      });
      card.addEventListener('dragend', () => {
        this.draggingEngineId = null;
        card.removeClass('is-dragging');
      });
      card.addEventListener('dragover', (e) => {
        e.preventDefault();
      });
      card.addEventListener('drop', async (e) => {
        e.preventDefault();
        const fromId = this.draggingEngineId;
        if (!fromId || fromId === cfg.id) return;
        const ids = enabledEngines.map((x) => x.id);
        const fromIdx = ids.indexOf(fromId);
        const toIdx = ids.indexOf(cfg.id);
        if (fromIdx < 0 || toIdx < 0) return;
        ids.splice(fromIdx, 1);
        ids.splice(toIdx, 0, fromId);
        const nextEngines = resequenceEngines(this.plugin.settings.search.engines, ids);
        await this.persistSearch({ ...this.plugin.settings.search, engines: nextEngines });
        this.rerenderPreservingScroll();
      });
    }

    const header = card.createDiv({ cls: 'thoughtdag-search-card-head' });
    const titleWrap = header.createDiv({ cls: 'thoughtdag-search-title-wrap' });
    if (isEnabledGroup) {
      const dragHandle = titleWrap.createSpan({
        cls: 'tdag-drag-handle',
        attr: { 'aria-hidden': 'true' },
      });
      const gripSvg = dragHandle.createSvg('svg', {
        attr: { viewBox: '0 0 10 14', width: '10', height: '14', fill: 'currentColor' },
      });
      for (const cy of [2.5, 7, 11.5]) {
        for (const cx of [2.5, 7.5]) {
          gripSvg.createSvg('circle', { attr: { cx: String(cx), cy: String(cy), r: '1.2' } });
        }
      }
      titleWrap.createSpan({
        cls: 'thoughtdag-search-rank-badge',
        text: String(idx + 1),
        attr: { 'data-tdag-search-rank': String(idx + 1) },
      });
    }
    titleWrap.createSpan({
      cls: 'thoughtdag-kb-title',
      text: lang === 'zh' ? meta.nameZh : meta.name,
    });
    const configuredBadge = titleWrap.createSpan({
      cls: 'thoughtdag-badge thoughtdag-badge-ready',
      text: L.searchKeyConfigured,
      attr: { 'data-tdag-key-badge': cfg.id },
    });
    configuredBadge.style.display = cfg.apiKey.trim() ? '' : 'none';

    const controls = header.createDiv({ cls: 'thoughtdag-kb-actions' });
    if (isEnabledGroup) {
      if (idx > 0) {
        const upBtn = controls.createEl('button', { cls: 'thoughtdag-btn-sm', text: L.searchMoveUp, attr: { type: 'button' } });
        upBtn.addEventListener('click', async () => {
          const ids = enabledEngines.map((x) => x.id);
          [ids[idx - 1], ids[idx]] = [ids[idx], ids[idx - 1]];
          const nextEngines = resequenceEngines(this.plugin.settings.search.engines, ids);
          await this.persistSearch({ ...this.plugin.settings.search, engines: nextEngines });
          this.rerenderPreservingScroll();
        });
      }
      if (idx < enabledEngines.length - 1) {
        const downBtn = controls.createEl('button', { cls: 'thoughtdag-btn-sm', text: L.searchMoveDown, attr: { type: 'button' } });
        downBtn.addEventListener('click', async () => {
          const ids = enabledEngines.map((x) => x.id);
          [ids[idx + 1], ids[idx]] = [ids[idx], ids[idx + 1]];
          const nextEngines = resequenceEngines(this.plugin.settings.search.engines, ids);
          await this.persistSearch({ ...this.plugin.settings.search, engines: nextEngines });
          this.rerenderPreservingScroll();
        });
      }
    }

    const toggleInput = controls.createEl('input', {
      attr: { type: 'checkbox', 'aria-label': meta.name },
    });
    toggleInput.checked = cfg.enabled;
    toggleInput.addEventListener('change', async () => {
      const checked = toggleInput.checked;
      const cur = this.plugin.settings.search.engines;
      const updated = cur.map((x) => (x.id === cfg.id ? { ...x, enabled: checked } : x));
      const enabledIds = updated
        .filter((x) => x.enabled)
        .sort((a, b) => a.priority - b.priority)
        .map((x) => x.id);
      const nextEngines = resequenceEngines(updated, enabledIds);
      await this.persistSearch({ ...this.plugin.settings.search, engines: nextEngines });
      this.rerenderPreservingScroll();
    });

    card.createDiv({ cls: 'thoughtdag-kb-muted', text: lang === 'zh' ? meta.descZh : meta.descEn });

    const keyRow = card.createDiv({ cls: 'thoughtdag-search-key-row' });
    const revealed = this.revealedKeys.has(cfg.id);
    const keyInput = keyRow.createEl('input', {
      cls: 'thoughtdag-search-key-input',
      attr: {
        type: revealed ? 'text' : 'password',
        placeholder: L.searchApiKeyPlaceholder,
      },
    });
    keyInput.value = cfg.apiKey;

    const eyeBtn = keyRow.createEl('button', {
      cls: 'thoughtdag-btn-sm',
      text: revealed ? L.searchHideKey : L.searchShowKey,
      attr: { type: 'button' },
    });
    eyeBtn.addEventListener('click', () => {
      let nowRevealed: boolean;
      if (this.revealedKeys.has(cfg.id)) {
        this.revealedKeys.delete(cfg.id);
        nowRevealed = false;
      } else {
        this.revealedKeys.add(cfg.id);
        nowRevealed = true;
      }
      keyInput.type = nowRevealed ? 'text' : 'password';
      eyeBtn.textContent = nowRevealed ? L.searchHideKey : L.searchShowKey;
    });

    keyRow.createEl('a', {
      cls: 'thoughtdag-btn-sm thoughtdag-link-btn',
      text: L.searchGetKey,
      attr: {
        href: meta.docsUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
      },
    });

    const initialTestState = this.searchTestResults[cfg.id];
    const testBtn = keyRow.createEl('button', {
      cls: 'thoughtdag-btn-sm',
      text: initialTestState?.testing ? L.searchTesting : L.searchTestBtn,
      attr: { type: 'button', 'data-tdag-test-engine': cfg.id },
    });
    testBtn.disabled = Boolean(initialTestState?.testing);

    const testResultEl = card.createDiv({
      cls: 'thoughtdag-test-result',
      attr: { 'data-tdag-test-result': cfg.id },
    });

    const applyTestStateToElements = (
      btnEl: HTMLButtonElement | null,
      resEl: HTMLElement | null,
      state: { ok: boolean; msg: string; testing?: boolean } | undefined,
    ) => {
      if (btnEl) {
        btnEl.disabled = Boolean(state?.testing);
        btnEl.textContent = state?.testing ? L.searchTesting : L.searchTestBtn;
      }
      if (!resEl) return;
      resEl.removeClass('is-ok');
      resEl.removeClass('is-fail');
      resEl.removeClass('is-testing');
      if (!state) {
        resEl.textContent = '';
        resEl.style.display = 'none';
        return;
      }
      resEl.style.display = '';
      resEl.textContent = state.msg;
      if (state.testing) resEl.addClass('is-testing');
      else resEl.addClass(state.ok ? 'is-ok' : 'is-fail');
    };
    applyTestStateToElements(testBtn, testResultEl, initialTestState);

    const commitApiKey = async (clearTestResult: boolean) => {
      const nextVal = keyInput.value.trim();
      configuredBadge.style.display = nextVal ? '' : 'none';
      const cur = this.plugin.settings.search;
      const existing = cur.engines.find((x) => x.id === cfg.id)?.apiKey ?? '';
      if (nextVal === existing) return;
      if (clearTestResult) {
        delete this.searchTestResults[cfg.id];
        applyTestStateToElements(testBtn, testResultEl, undefined);
      }
      const nextEngines = cur.engines.map((x) => (x.id === cfg.id ? { ...x, apiKey: nextVal } : x));
      await this.persistSearch({ ...cur, engines: nextEngines });
    };

    keyInput.addEventListener('input', () => {
      configuredBadge.style.display = keyInput.value.trim() ? '' : 'none';
    });
    keyInput.addEventListener('change', async () => {
      await commitApiKey(true);
    });

    testBtn.addEventListener('click', async () => {
      const router = this.plugin.getSearchRouter();
      if (!router) return;
      const pendingState = { ok: false, msg: L.searchTesting, testing: true };
      this.searchTestResults[cfg.id] = pendingState;
      applyTestStateToElements(testBtn, testResultEl, pendingState);
      try {
        await commitApiKey(false);
        const res = await router.testEngine(cfg.id);
        this.searchTestResults[cfg.id] = {
          ok: res.ok,
          msg: res.ok
            ? `${L.searchTestOk} (${res.count} hit, ${res.durationMs}ms)`
            : `${L.searchTestFail}: ${res.error ?? 'error'}`,
        };
      } catch (err) {
        this.searchTestResults[cfg.id] = {
          ok: false,
          msg: `${L.searchTestFail}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const finalState = this.searchTestResults[cfg.id];
      const liveBtn = testBtn.isConnected
        ? testBtn
        : (this.containerEl.querySelector(`button[data-tdag-test-engine="${cfg.id}"]`) as HTMLButtonElement | null);
      const liveResEl = testResultEl.isConnected
        ? testResultEl
        : (this.containerEl.querySelector(`[data-tdag-test-result="${cfg.id}"]`) as HTMLElement | null);
      applyTestStateToElements(liveBtn, liveResEl, finalState);
    });
  }

  private renderAgentReachStatus(
    hostEl: HTMLElement,
    payload: AgentReachChannelsPayload,
    L: Record<keyof typeof EN_LABELS, string>,
  ): void {
    this.runWithLocalScrollPreserved(() => {
      hostEl.empty();
      if (!payload.installed) {
        hostEl.createDiv({
          cls: 'thoughtdag-kb-muted',
          text: payload.error ? `${L.arNotInstalled} (${payload.error})` : L.arNotInstalled,
        });
        return;
      }

      const ver = payload.version ? ` ${payload.version}` : '';
      hostEl.createDiv({ cls: 'thoughtdag-ar-summary', text: `${L.arInstalled}${ver}` });

      const ready = payload.channels.filter((c) => c.available);
      const optional = payload.channels.filter((c) => !c.available);

      if (ready.length > 0) {
        hostEl.createDiv({ cls: 'thoughtdag-ar-subhead', text: L.arReadyChannels });
        const grid = hostEl.createDiv({ cls: 'thoughtdag-channel-grid' });
        for (const ch of ready) {
          grid.createSpan({
            cls: 'thoughtdag-channel-pill is-ready',
            text: `${ch.name} (${ch.actions.join('/')})`,
            attr: { title: ch.description },
          });
        }
      }

      if (optional.length > 0) {
        hostEl.createDiv({ cls: 'thoughtdag-ar-subhead', text: L.arOptionalChannels });
        const grid = hostEl.createDiv({ cls: 'thoughtdag-channel-grid' });
        for (const ch of optional) {
          grid.createSpan({
            cls: 'thoughtdag-channel-pill is-optional',
            text: `${ch.name} [${ch.status}]`,
            attr: { title: ch.hint || ch.description },
          });
        }
      }
    });
  }
}
