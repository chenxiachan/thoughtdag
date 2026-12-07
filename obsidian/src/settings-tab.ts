import { Notice, PluginSettingTab, Setting, type App } from 'obsidian';
import type { VaultKnowledgeModule } from './knowledge/module';
import type { BackendPreference, KnowledgeSettings, TierPreset } from './knowledge/types';

export interface SettingsHostPlugin {
  settings: {
    port: number | null;
    knowledge: KnowledgeSettings;
  };
  getBridgeInfo(): { port: number; url: string; origin: string; token: string } | null;
  getBridgeError(): string | null;
  getKnowledge(): VaultKnowledgeModule | null;
  saveSettings(): Promise<void>;
  restartBridge(): Promise<void>;
  activateView(): Promise<void>;
  openCanvasApiKeys(): Promise<void>;
  notifyViewsVaultChanged(): void;
}

type Lang = 'zh' | 'en';

function detectObsidianLang(): Lang {
  try {
    const lsLang = typeof localStorage !== 'undefined' ? localStorage.getItem('language') : null;
    if (lsLang && lsLang.toLowerCase().startsWith('zh')) return 'zh';
    if (lsLang && lsLang.toLowerCase().startsWith('en')) return 'en';
  } catch {
    /* ignore storage restrictions */
  }
  const winMoment = (globalThis as { moment?: { locale?: () => string } }).moment?.locale?.();
  if (typeof winMoment === 'string' && winMoment.toLowerCase().startsWith('zh')) return 'zh';
  const navLang = typeof navigator !== 'undefined' ? navigator.language : '';
  return navLang.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

const LABELS = {
  en: {
    s1Title: '1. Quick Actions & Local Bridge',
    s1Desc: 'Jump straight into the canvas or model keys, and manage the loopback bridge port.',
    quickActionsName: 'Quick launch',
    quickActionsDesc: 'Open ThoughtDAG inside Obsidian or configure model provider API keys.',
    openCanvasBtn: 'Open ThoughtDAG Canvas',
    openKeysBtn: 'Open Model & API Key Settings',
    bridgeStatusName: 'Local bridge status',
    bridgeServing: 'Serving ThoughtDAG on',
    bridgeFailed: 'Failed to bind port',
    bridgeStopped: 'Bridge not running',
    mountedName: 'Mount vault knowledge base',
    mountedDesc: 'Expose read-only search, graph expansion, and previewed write-back inside the canvas.',
    portName: 'Fixed bridge port',
    portDesc:
      'Each vault keeps its own fixed loopback port so canvases and provider keys stay isolated in IndexedDB. Export a .thoughtdag.json backup before changing it.',
    saveRestartBtn: 'Save & restart',
    portInvalidNotice: 'Enter a valid TCP port between 1024 and 65535.',
    portAlreadyNotice: 'ThoughtDAG bridge is already running on port',

    s2Title: '2. Knowledge Retrieval Engine',
    s2Desc: 'Built-in CJK BM25 works zero-config. Optionally layer OpenAI/Ollama embeddings or reuse a local YOLO plugin.',
    lexicalName: 'Built-in keyword & CJK index',
    lexicalDesc: 'BM25 + CJK bigram tokenization with title/alias/tag weighting and incremental vault sync (always enabled).',
    backendPrefName: 'Preferred retrieval engine',
    backendPrefDesc: 'Auto uses YOLO semantic search fused with BM25 when detected, and silently falls back to built-in engines.',
    optAuto: 'Auto (YOLO hybrid if available, else built-in)',
    optBuiltin: 'Built-in engine only',
    optYolo: 'Prefer YOLO + BM25 hybrid',
    yoloName: 'YOLO plugin semantic reuse',
    yoloChecking: 'Probing local YOLO plugin...',
    yoloDetected: 'Detected YOLO',
    yoloNotDetected: 'YOLO plugin not detected (optional). ThoughtDAG built-in retrieval remains active.',
    yoloEnableName: 'Reuse YOLO vector index',
    yoloEnableDesc: 'Read-only duck-typed reuse via getRagAccess() fused with built-in BM25 (RRF k=60). Never touches YOLO IndexedDB.',
    yoloKbName: 'YOLO target knowledge base',
    yoloKbDesc: 'Choose which knowledge base to query when multiple exist.',
    yoloKbAuto: 'Auto (first available)',
    embEnableName: 'Built-in vector embeddings (optional)',
    embEnableDesc: 'Index Markdown chunks via Ollama or an OpenAI-compatible /v1/embeddings endpoint into isolated IndexedDB.',
    embUrlName: 'Embeddings Base URL',
    embModelName: 'Embeddings Model ID',
    embKeyName: 'Embeddings API Key (optional)',

    s3Title: '3. Anti-Pollution & Write-Back Rules',
    s3Desc: 'Fail-closed source-tier boundaries prevent external clippings or unverified drafts from polluting user context.',
    tierPresetName: 'Default source-tier preset',
    tierPresetDesc: 'Controls which notes are eligible for canvas search, graph expand, and evidence retrieval.',
    tierL1: 'Original L1 only (strict)',
    tierL1L2: 'Original + Annotated (L1 + L2)',
    tierAll: 'Full vault incl. external refs (L1-L3, excludes ignore)',
    tierCustom: 'Custom folder / tag rules',
    importPolicyName: 'Vault policy file (vault-policy.json)',
    importPolicyLoaded: 'Policy active from',
    importPolicyNone: 'No vault-policy.json imported yet. Built-in fail-closed defaults apply.',
    importPolicyBtn: 'Import vault-policy.json',
    importPolicyOk: 'Imported vault-policy.json',
    importPolicyMissing: 'vault-policy.json not found in vault root.',
    writeFolderName: 'Default save-back directory',
    writeFolderDesc: 'Target folder when saving canvas conclusions back to Obsidian (changeable per save in preview modal).',
    includeFoldersName: 'Include folders (comma-separated)',
    excludeFoldersName: 'Exclude folders (comma-separated)',
    includeTagsName: 'Include tags (comma-separated)',
    excludeTagsName: 'Exclude tags (comma-separated)',

    s4Title: '4. Index Status & Maintenance',
    s4Desc: 'Inspect indexed document counts, cache size, active backend, and run incremental sync or full rebuild.',
    statusCardLoading: 'Loading index status...',
    syncBtn: 'Incremental Sync',
    rebuildBtn: 'Full Rebuild',
    syncDoneNotice: 'Vault index synced.',
    rebuildDoneNotice: 'Vault index rebuilt.',
  },
  zh: {
    s1Title: '1. 快捷入口与本地通道',
    s1Desc: '一键直达 ThoughtDAG 画布或模型 API Key 设置弹窗，并管理当前库的固定回环端口。',
    quickActionsName: '快捷操作',
    quickActionsDesc: '在 Obsidian 中打开画布，或直接打开模型与 API Key 配置弹窗。',
    openCanvasBtn: '打开 ThoughtDAG 画布',
    openKeysBtn: '打开模型与 API Key 设置',
    bridgeStatusName: '本地通道状态',
    bridgeServing: '正在运行于',
    bridgeFailed: '端口监听失败',
    bridgeStopped: '本地通道未运行',
    mountedName: '挂载当前 Vault 知识库',
    mountedDesc: '在画布内启用全库检索、双链展开关联、按需找证据与沉淀回 Obsidian。',
    portName: '固定回环端口',
    portDesc: '每个 Vault 保持独立固定端口以隔离 IndexedDB 画布与密钥；改端口前请先导出 .thoughtdag.json 备份。',
    saveRestartBtn: '保存并重启通道',
    portInvalidNotice: '请输入 1024 到 65535 之间的合法 TCP 端口。',
    portAlreadyNotice: 'ThoughtDAG 本地通道已在监听端口',

    s2Title: '2. 知识库检索引擎',
    s2Desc: '内置中文分词 BM25 开箱即用；可按需配置本地/API 向量模型，或一键复用本机 YOLO 语义索引。',
    lexicalName: '内置中文关键词索引',
    lexicalDesc: 'BM25 + 中文二元分词 + 标题/路径/别名/标签加权，随笔记编辑毫秒级增量同步（始终开启）。',
    backendPrefName: '检索引擎偏好',
    backendPrefDesc: '自动模式检测到本机 YOLO 时融合语义与 BM25；若不可用则无感降级至内置引擎。',
    optAuto: '自动（优先融合 YOLO，无感降级内置）',
    optBuiltin: '仅使用内置引擎',
    optYolo: '优先复用 YOLO + BM25 混合',
    yoloName: '本机 YOLO 语义索引自动探测',
    yoloChecking: '正在探测本机 YOLO 插件...',
    yoloDetected: '已检测到本机 YOLO',
    yoloNotDetected: '未检测到本机 YOLO（可选），当前由内置检索独立工作。',
    yoloEnableName: '一键复用 YOLO 语义索引',
    yoloEnableDesc: '仅只读调用 getRagAccess() 与内置 BM25 做 RRF（k=60）混合融合；绝不直开 YOLO 数据库或密钥。',
    yoloKbName: 'YOLO 目标知识库',
    yoloKbDesc: '存在多个知识库时指定默认查询目标。',
    yoloKbAuto: '自动选择默认知识库',
    embEnableName: '内置语义向量（可选）',
    embEnableDesc: '连接 Ollama 或 OpenAI 兼容 /v1/embeddings，在独立 IndexedDB 内做 Int8 粗排 + Float32 精排。',
    embUrlName: 'Embeddings 接口地址',
    embModelName: 'Embeddings 模型 ID',
    embKeyName: 'Embeddings API Key（可选）',

    s3Title: '3. 防污染与写回规则',
    s3Desc: 'Fail-closed 分层门禁确保外部剪藏与未标定草稿绝不会静默污染个人观点与上下文。',
    tierPresetName: '默认防污染档位',
    tierPresetDesc: '控制画布搜索、展开关联与找证据时允许召回的笔记层级。',
    tierL1: '仅原创 L1（严格防污染）',
    tierL1L2: '原创 + 批注（L1 + L2）',
    tierAll: '全库含外部参考（L1-L3，排除归档）',
    tierCustom: '自定义目录与标签规则',
    importPolicyName: '治理策略文件（vault-policy.json）',
    importPolicyLoaded: '已导入策略文件',
    importPolicyNone: '尚未导入 vault-policy.json，当前执行内置 fail-closed 默认策略。',
    importPolicyBtn: '一键导入 vault-policy.json',
    importPolicyOk: '已导入 vault-policy.json',
    importPolicyMissing: 'Vault 根目录未找到 vault-policy.json。',
    writeFolderName: '默认沉淀保存目录',
    writeFolderDesc: '从画布「沉淀回 Obsidian」时的默认目标目录（每次保存均可在预览弹窗自由切换）。',
    includeFoldersName: '仅包含目录（逗号分隔）',
    excludeFoldersName: '排除目录（逗号分隔）',
    includeTagsName: '仅包含标签（逗号分隔）',
    excludeTagsName: '排除标签（逗号分隔）',

    s4Title: '4. 索引状态与维护',
    s4Desc: '查看已索引文档数、缓存体积、当前活跃引擎及降级状态，并手动执行增量同步或全量重建。',
    statusCardLoading: '正在读取索引状态...',
    syncBtn: '增量同步',
    rebuildBtn: '全量重建',
    syncDoneNotice: '知识库索引已完成增量同步。',
    rebuildDoneNotice: '知识库索引已全量重建。',
  },
} as const;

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

export class ThoughtDAGSettingTab extends PluginSettingTab {
  private plugin: SettingsHostPlugin;
  private draftPort = '';

  constructor(app: App, plugin: SettingsHostPlugin) {
    // @ts-expect-error PluginSettingTab expects full Plugin at runtime; interface keeps test coupling slim.
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const lang = detectObsidianLang();
    const L = LABELS[lang];
    const ks = this.plugin.settings.knowledge;

    const currentPort = this.plugin.settings.port;
    this.draftPort = currentPort ? String(currentPort) : '';
    const info = this.plugin.getBridgeInfo();
    const error = this.plugin.getBridgeError();

    // ── Section 1: Quick Actions & Bridge ──
    const s1 = containerEl.createDiv({ cls: 'thoughtdag-settings-section' });
    new Setting(s1).setName(L.s1Title).setDesc(L.s1Desc).setHeading();

    const quickSetting = new Setting(s1)
      .setName(L.quickActionsName)
      .setDesc(L.quickActionsDesc);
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

    new Setting(s1)
      .setName(L.bridgeStatusName)
      .setDesc(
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
            this.display();
          }),
      );

    // ── Section 2: Knowledge Retrieval Engine ──
    const s2 = containerEl.createDiv({ cls: 'thoughtdag-settings-section' });
    new Setting(s2).setName(L.s2Title).setDesc(L.s2Desc).setHeading();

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
          this.display();
        });
      });

    const yoloContainer = s2.createDiv({ cls: 'thoughtdag-yolo-card' });
    yoloContainer.dataset.tdagSetting = 'yolo-card';
    const yoloStatusSetting = new Setting(yoloContainer)
      .setName(L.yoloName)
      .setDesc(L.yoloChecking);

    new Setting(s2)
      .setName(L.embEnableName)
      .setDesc(L.embEnableDesc)
      .addToggle((toggle) => {
        toggle.setValue(ks.embedding.enabled).onChange(async (val) => {
          ks.embedding.enabled = val;
          this.plugin.getKnowledge()?.updateSettings({ embedding: { ...ks.embedding, enabled: val } });
          await this.plugin.saveSettings();
          this.plugin.notifyViewsVaultChanged();
          this.display();
        });
      });

    if (ks.embedding.enabled) {
      new Setting(s2)
        .setName(L.embUrlName)
        .addText((text) => {
          text
            .setPlaceholder('http://127.0.0.1:11434/v1')
            .setValue(ks.embedding.baseURL)
            .onChange(async (val) => {
              ks.embedding.baseURL = val.trim();
              this.plugin.getKnowledge()?.updateSettings({ embedding: { ...ks.embedding } });
              await this.plugin.saveSettings();
            });
        });

      new Setting(s2)
        .setName(L.embModelName)
        .addText((text) => {
          text
            .setPlaceholder('nomic-embed-text')
            .setValue(ks.embedding.model)
            .onChange(async (val) => {
              ks.embedding.model = val.trim();
              this.plugin.getKnowledge()?.updateSettings({ embedding: { ...ks.embedding } });
              await this.plugin.saveSettings();
            });
        });

      new Setting(s2)
        .setName(L.embKeyName)
        .addText((text) => {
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

    // ── Section 3: Anti-Pollution & Write-Back Rules ──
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
        this.display();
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

    new Setting(s3)
      .setName(L.includeFoldersName)
      .addText((text) => {
        text.setValue(ks.policy.includeFolders.join(', ')).onChange(async (val) => {
          ks.policy.includeFolders = splitCsv(val);
          this.plugin.getKnowledge()?.updateSettings({ policy: ks.policy });
          await this.plugin.saveSettings();
        });
      });

    new Setting(s3)
      .setName(L.excludeFoldersName)
      .addText((text) => {
        text.setValue(ks.policy.excludeFolders.join(', ')).onChange(async (val) => {
          ks.policy.excludeFolders = splitCsv(val);
          this.plugin.getKnowledge()?.updateSettings({ policy: ks.policy });
          await this.plugin.saveSettings();
        });
      });

    new Setting(s3)
      .setName(L.includeTagsName)
      .addText((text) => {
        text.setValue(ks.policy.includeTags.join(', ')).onChange(async (val) => {
          ks.policy.includeTags = splitCsv(val);
          this.plugin.getKnowledge()?.updateSettings({ policy: ks.policy });
          await this.plugin.saveSettings();
        });
      });

    new Setting(s3)
      .setName(L.excludeTagsName)
      .addText((text) => {
        text.setValue(ks.policy.excludeTags.join(', ')).onChange(async (val) => {
          ks.policy.excludeTags = splitCsv(val);
          this.plugin.getKnowledge()?.updateSettings({ policy: ks.policy });
          await this.plugin.saveSettings();
        });
      });

    // ── Section 4: Index Status & Maintenance ──
    const s4 = containerEl.createDiv({ cls: 'thoughtdag-settings-section' });
    new Setting(s4).setName(L.s4Title).setDesc(L.s4Desc).setHeading();

    const statsEl = s4.createDiv({ cls: 'thoughtdag-stats-summary', text: L.statusCardLoading });
    statsEl.dataset.tdagSetting = 'stats-summary';

    const maint = new Setting(s4).setName(lang === 'zh' ? '索引维护' : 'Maintenance');
    maint.addButton((btn) => {
      btn.setButtonText(L.syncBtn);
      btn.buttonEl.dataset.tdagSetting = 'sync-index';
      btn.onClick(async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        await km.reindex({ full: false });
        this.plugin.notifyViewsVaultChanged();
        new Notice(L.syncDoneNotice);
        this.display();
      });
    });
    maint.addButton((btn) => {
      btn.setButtonText(L.rebuildBtn);
      btn.buttonEl.dataset.tdagSetting = 'rebuild-index';
      btn.onClick(async () => {
        const km = this.plugin.getKnowledge();
        if (!km) return;
        await km.reindex({ full: true });
        this.plugin.notifyViewsVaultChanged();
        new Notice(L.rebuildDoneNotice);
        this.display();
      });
    });

    // Async refresh of YOLO detection and index stats
    const km = this.plugin.getKnowledge();
    if (km) {
      void km.getStatus().then((status) => {
        if (!containerEl.isConnected) return;
        if (status.yoloDetected.present) {
          const kbCount = status.yoloDetected.kbList?.length ?? 0;
          const ver = status.yoloDetected.version ? ` v${status.yoloDetected.version}` : '';
          yoloStatusSetting.setDesc(
            `${L.yoloDetected}${ver} (${kbCount} KB${kbCount === 1 ? '' : 's'}).`,
          );
          new Setting(yoloContainer)
            .setName(L.yoloEnableName)
            .setDesc(L.yoloEnableDesc)
            .addToggle((toggle) => {
              toggle.setValue(ks.yoloEnabled).onChange(async (val) => {
                ks.yoloEnabled = val;
                km.updateSettings({ yoloEnabled: val });
                await this.plugin.saveSettings();
                this.plugin.notifyViewsVaultChanged();
              });
            });
          const kbs = status.yoloDetected.kbList ?? [];
          if (kbs.length > 0) {
            new Setting(yoloContainer)
              .setName(L.yoloKbName)
              .setDesc(L.yoloKbDesc)
              .addDropdown((dd) => {
                dd.addOption('', L.yoloKbAuto);
                for (const kb of kbs) {
                  dd.addOption(kb.id, kb.model ? `${kb.name} (${kb.model})` : kb.name);
                }
                dd.setValue(ks.yoloKbId);
                dd.onChange(async (val) => {
                  ks.yoloKbId = val;
                  km.updateSettings({ yoloKbId: val });
                  await this.plugin.saveSettings();
                });
              });
          }
        } else {
          yoloStatusSetting.setDesc(L.yoloNotDetected);
        }

        const kbSize =
          status.cacheBytes >= 1024 * 1024
            ? `${(status.cacheBytes / (1024 * 1024)).toFixed(2)} MB`
            : `${(status.cacheBytes / 1024).toFixed(1)} KB`;
        const parts =
          lang === 'zh'
            ? [
                `Vault：${status.vaultName}`,
                `引擎：${status.activeBackend}`,
                `已索引笔记：${status.indexedCount} 篇`,
                `向量切片：${status.vectorIndexedCount}`,
                `词法缓存：${kbSize}`,
                `策略：${status.policyLoaded ? '已导入' : '默认 fail-closed'}`,
              ]
            : [
                `Vault: ${status.vaultName}`,
                `Backend: ${status.activeBackend}`,
                `Indexed docs: ${status.indexedCount}`,
                `Vector chunks: ${status.vectorIndexedCount}`,
                `Lexical cache: ${kbSize}`,
                `Policy: ${status.policyLoaded ? 'Loaded' : 'Default fail-closed'}`,
              ];
        if (status.degradedReason) {
          parts.push(lang === 'zh' ? `降级原因：${status.degradedReason}` : `Degraded: ${status.degradedReason}`);
        }
        statsEl.setText(parts.join(' · '));
      });
    }
  }
}
