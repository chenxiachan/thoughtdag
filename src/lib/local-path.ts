import { toast } from './ui-store';
import { t, fmt } from '../i18n';

// A response from a coding agent names files and folders on THIS machine
// ("wrote docs/x.md", "the poster is at /Users/…/poster.png"). Markdown
// turns those into root-relative links, and a browser would resolve them
// against the app's own origin — a web address for a file that lives on
// disk. Here they are recognized and kept local.

const decode = (s: string): string => { try { return decodeURIComponent(s); } catch { return s; } };
// A path can be written on Windows too: an absolute one starts with a drive
// ("D:\dir\file.png") or a UNC share ("\\server\share\file.png"), and a
// relative one resolves against a cwd written with backslash separators. A
// plain "d:" scheme test used to swallow the drive letter as a URL scheme,
// so every Windows image fell through to <img> and broke in the browser.
const WIN_ABS = /^[a-zA-Z]:[\\/]/;
const UNC = /^\\\\[^\\]/;

/** The local path an href/src denotes, or null for a real web resource.
 *  A RELATIVE path ("./fig1.png", "assets/1.png") is local only when the
 *  writer's working directory is known — the source session's cwd —
 *  and resolves against it. */
export function localPathOf(href: string | undefined | null, base?: string | null): string | null {
  if (!href) return null;
  if (href.startsWith('file://')) {
    try {
      const u = new URL(href);
      const p = decodeURIComponent(u.pathname);
      // a file URL of a Windows drive is "/D:/dir/file"; a UNC share keeps
      // the server in the URL host
      if (u.host && u.host !== 'localhost') return '\\\\' + u.host + p.replace(/\//g, '\\');
      return /^\/[a-zA-Z]:\//.test(p) ? p.slice(1) : p;
    } catch { return null; }
  }
  if (href.startsWith('~/')) return href;
  // Markdown URLs arrive percent-encoded ("D:%5Cdir%5Cfig.png"); decode
  // before the drive test or the drive letter reads as a URL scheme
  const plain = decode(href);
  if (WIN_ABS.test(href) || UNC.test(href)) return plain;
  if (WIN_ABS.test(plain) || UNC.test(plain)) return plain;
  if (href.startsWith('/')) return href.startsWith('//') ? null : plain;
  if (!base || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('#') || href.startsWith('?')) return null;
  // resolve with the base's own separator: a Windows cwd must stay Windows,
  // and splitting only on "/" left ".." and nested segments in one piece
  const win = WIN_ABS.test(base) || UNC.test(base);
  const parts = base.replace(/[\\/]+$/, '').split(/[\\/]/);
  for (const seg of decode(href).split(/[\\/]/)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (parts.length > 1) parts.pop(); continue; }
    parts.push(seg);
  }
  return parts.join(win ? '\\' : '/');
}

/** Open a local path on this machine through the desktop shell (folder or
 *  file in Finder, image/PDF in its viewer). In the browser there is no
 *  disk to reach: say so instead of navigating anywhere. */
export async function openLocalPath(path: string): Promise<void> {
  const bridge = window.desktopLocal;
  if (!bridge) { toast('info', fmt(t('local.desktopOnly'), { path }), 7000); return; }
  const r = await bridge.open(path).catch(() => ({ ok: false, reason: 'error' }));
  if (!r.ok) {
    // a host that can show images but has no OS opener (the harness) says so
    // rather than claiming the file is missing
    if (r.reason === 'unsupported') toast('info', fmt(t('local.desktopOnly'), { path }), 7000);
    else toast('error', fmt(t('local.missing'), { path }), 7000);
  }
}

export const basenameOf = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
