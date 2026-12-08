import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { TFile, TFolder, type App } from 'obsidian';
import { normalizeVaultRelPath } from './path-guard';
import { VaultSecurityError, type VaultFileMeta, type VaultHostPort, type YoloPluginLike } from './types';

function extractTagsFromCache(cache: ReturnType<App['metadataCache']['getFileCache']>): string[] {
  const tags = new Set<string>();
  if (!cache) return [];
  for (const tagItem of cache.tags ?? []) {
    if (tagItem?.tag) tags.add(tagItem.tag.replace(/^#/, '').toLowerCase());
  }
  const fmTags = cache.frontmatter?.tags;
  if (Array.isArray(fmTags)) {
    for (const t of fmTags) {
      if (typeof t === 'string' && t.trim()) tags.add(t.replace(/^#/, '').toLowerCase());
    }
  } else if (typeof fmTags === 'string' && fmTags.trim()) {
    for (const part of fmTags.split(/[\s,]+/)) {
      if (part.trim()) tags.add(part.replace(/^#/, '').toLowerCase());
    }
  }
  return [...tags];
}

function extractAliasesFromCache(cache: ReturnType<App['metadataCache']['getFileCache']>): string[] {
  const raw = cache?.frontmatter?.aliases ?? cache?.frontmatter?.alias;
  if (Array.isArray(raw)) {
    return raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return [raw.trim()];
  }
  return [];
}

function fileToMeta(app: App, file: TFile): VaultFileMeta {
  const cache = app.metadataCache?.getFileCache?.(file) ?? null;
  const fm =
    cache?.frontmatter && typeof cache.frontmatter === 'object'
      ? { ...(cache.frontmatter as Record<string, unknown>) }
      : {};
  const headings = (cache?.headings ?? [])
    .map((h) => h?.heading)
    .filter((h): h is string => typeof h === 'string' && h.trim().length > 0);

  return {
    path: file.path.replace(/\\/g, '/'),
    basename: file.basename,
    mtime: file.stat?.mtime ?? 0,
    size: file.stat?.size ?? 0,
    aliases: extractAliasesFromCache(cache),
    tags: extractTagsFromCache(cache),
    headings,
    frontmatter: fm,
  };
}

export class ObsidianVaultHost implements VaultHostPort {
  private app: App;
  private pluginId: string;

  constructor(app: App, pluginId = 'thoughtdag') {
    this.app = app;
    this.pluginId = pluginId;
  }

  getVaultId(): string {
    const withId = this.app as unknown as { appId?: string };
    return withId.appId || this.getVaultBasePath() || this.getVaultName() || 'default-vault';
  }

  getVaultName(): string {
    return this.app.vault?.getName?.() || 'Obsidian Vault';
  }

  getVaultBasePath(): string | null {
    const adapter = this.app.vault?.adapter as unknown as { basePath?: string } | undefined;
    return typeof adapter?.basePath === 'string' && adapter.basePath.trim() ? adapter.basePath : null;
  }

  getPluginCacheDir(): string | null {
    const base = this.getVaultBasePath();
    if (!base) return null;
    const configDir = (this.app.vault as unknown as { configDir?: string }).configDir || '.obsidian';
    const dir = path.join(base, configDir, 'plugins', this.pluginId, '.cache');
    if (!existsSync(dir)) {
      try {
        mkdirSync(dir, { recursive: true });
      } catch {
        return null;
      }
    }
    return dir;
  }

  getPluginRuntimeDir(): string | null {
    const base = this.getVaultBasePath();
    if (!base) return null;
    const configDir = (this.app.vault as unknown as { configDir?: string }).configDir || '.obsidian';
    return path.join(base, configDir, 'plugins', this.pluginId, 'runtime');
  }

  listMarkdownMeta(): VaultFileMeta[] {
    const files = this.app.vault?.getMarkdownFiles?.() ?? [];
    return files.map((f) => fileToMeta(this.app, f));
  }

  getMarkdownMeta(relPath: string): VaultFileMeta | null {
    const af = this.app.vault?.getAbstractFileByPath?.(relPath);
    if (!af || !(af instanceof TFile) || af.extension.toLowerCase() !== 'md') return null;
    return fileToMeta(this.app, af);
  }

  listPdfMeta(): VaultFileMeta[] {
    const files = this.app.vault?.getFiles?.() ?? [];
    return files
      .filter((f): f is TFile => f instanceof TFile && f.extension.toLowerCase() === 'pdf')
      .map((f) => fileToMeta(this.app, f));
  }

  getPdfMeta(relPath: string): VaultFileMeta | null {
    const af = this.app.vault?.getAbstractFileByPath?.(relPath);
    if (!af || !(af instanceof TFile) || af.extension.toLowerCase() !== 'pdf') return null;
    return fileToMeta(this.app, af);
  }

  async readNote(relPath: string): Promise<string | null> {
    const af = this.app.vault?.getAbstractFileByPath?.(relPath);
    if (!af || !(af instanceof TFile) || af.extension.toLowerCase() !== 'md') return null;
    return this.app.vault.cachedRead(af);
  }

  async readBinary(relPath: string): Promise<Uint8Array | null> {
    const af = this.app.vault?.getAbstractFileByPath?.(relPath);
    if (!af || !(af instanceof TFile) || af.extension.toLowerCase() !== 'pdf') return null;
    const buf = await this.app.vault.readBinary(af);
    return new Uint8Array(buf);
  }

  async fileExists(relPath: string): Promise<boolean> {
    const af = this.app.vault?.getAbstractFileByPath?.(relPath);
    if (af) return true;
    return (await this.app.vault?.adapter?.exists?.(relPath)) ?? false;
  }

  async getMtime(relPath: string): Promise<{ exists: boolean; mtime: number }> {
    const af = this.app.vault?.getAbstractFileByPath?.(relPath);
    if (af instanceof TFile) {
      return { exists: true, mtime: af.stat?.mtime ?? 0 };
    }
    const stat = await this.app.vault?.adapter?.stat?.(relPath);
    if (stat && stat.type === 'file') {
      return { exists: true, mtime: stat.mtime ?? 0 };
    }
    return { exists: false, mtime: 0 };
  }

  listFolders(): string[] {
    const files = this.app.vault?.getAllLoadedFiles?.() ?? [];
    const out = new Set<string>();
    for (const f of files) {
      if (!(f instanceof TFolder)) continue;
      if (!f.path || f.path === '/') continue;
      try {
        out.add(normalizeVaultRelPath(f.path));
      } catch {
        /* skip restricted folders like .obsidian and .trash */
      }
    }
    return [...out].sort();
  }

  getResolvedLinks(): Record<string, Record<string, number>> {
    return (this.app.metadataCache?.resolvedLinks ?? {}) as Record<string, Record<string, number>>;
  }

  async openNote(relPath: string, line?: number, page?: number): Promise<void> {
    if (relPath.toLowerCase().endsWith('.pdf')) {
      const linkTarget = typeof page === 'number' && page >= 1 ? `${relPath}#page=${Math.floor(page)}` : relPath;
      await this.app.workspace.openLinkText(linkTarget, '', false);
      return;
    }
    const eState = typeof line === 'number' && line >= 1 ? { eState: { line: line - 1 } } : undefined;
    await this.app.workspace.openLinkText(relPath, '', false, eState);
  }

  private async ensureFolderExists(folderRel: string): Promise<void> {
    if (!folderRel) return;
    const parts = folderRel.split('/');
    let cur = '';
    for (const seg of parts) {
      cur = cur ? `${cur}/${seg}` : seg;
      const existing = this.app.vault.getAbstractFileByPath(cur);
      if (!existing) {
        try {
          await this.app.vault.createFolder(cur);
        } catch {
          /* ignore race if created concurrently */
        }
      }
    }
  }

  async createFile(relPath: string, content: string): Promise<{ mtime: number }> {
    if (!relPath.toLowerCase().endsWith('.md')) {
      throw new VaultSecurityError(403, `Only Markdown (.md) notes can be created: ${relPath}`);
    }
    const idx = relPath.lastIndexOf('/');
    if (idx > 0) {
      await this.ensureFolderExists(relPath.slice(0, idx));
    }
    const created = await this.app.vault.create(relPath, content);
    return { mtime: created.stat?.mtime ?? Date.now() };
  }

  async appendFile(relPath: string, suffix: string): Promise<{ mtime: number }> {
    const af = this.app.vault.getAbstractFileByPath(relPath);
    if (!af || !(af instanceof TFile)) {
      throw new VaultSecurityError(404, `Target note not found: ${relPath}`);
    }
    if (af.extension.toLowerCase() !== 'md') {
      throw new VaultSecurityError(403, `Only Markdown (.md) notes can be appended: ${relPath}`);
    }
    await this.app.vault.append(af, suffix);
    const updated = this.app.vault.getAbstractFileByPath(relPath);
    const mtime = updated instanceof TFile ? (updated.stat?.mtime ?? Date.now()) : Date.now();
    return { mtime };
  }

  async readVaultPolicyFile(): Promise<{ path: string; raw: string } | null> {
    const candidates = ['vault-policy.json'];
    for (const rel of candidates) {
      try {
        const exists = await this.app.vault?.adapter?.exists?.(rel);
        if (exists) {
          const raw = await this.app.vault.adapter.read(rel);
          return { path: rel, raw };
        }
      } catch {
        /* ignore unreadable */
      }
    }
    return null;
  }

  getYoloPlugin(): YoloPluginLike | null {
    const withPlugins = this.app as unknown as {
      plugins?: { plugins?: Record<string, YoloPluginLike | undefined> };
    };
    return withPlugins.plugins?.plugins?.['yolo'] ?? null;
  }
}
