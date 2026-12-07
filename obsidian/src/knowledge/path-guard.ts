import { existsSync, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { VaultSecurityError } from './types';

const DRIVE_OR_SCHEME_RE = /^[a-zA-Z]:|^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const RESTRICTED_SEGMENTS = new Set(['.obsidian', '.trash']);

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function stripForbiddenFilenameChars(s: string): string {
  const forbidden = new Set(['<', '>', ':', '"', '/', '\\', '|', '?', '*']);
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) continue;
    const ch = s[i];
    if (!forbidden.has(ch)) out += ch;
  }
  return out;
}

/**
 * Normalize and validate a vault-relative path.
 * Blocks absolute paths, drive letters, UNC paths, traversal segments, and
 * restricted vault directories (.obsidian, .trash).
 */
export function normalizeVaultRelPath(raw: string): string {
  if (typeof raw !== 'string') {
    throw new VaultSecurityError(400, 'Invalid vault path');
  }
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    throw new VaultSecurityError(400, 'Invalid vault path');
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || DRIVE_OR_SCHEME_RE.test(trimmed)) {
    throw new VaultSecurityError(403, 'Invalid vault path: absolute paths are forbidden');
  }

  const slashNormalized = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/');
  const withoutTrailing = slashNormalized.length > 1 ? slashNormalized.replace(/\/+$/, '') : slashNormalized;
  if (!withoutTrailing) {
    throw new VaultSecurityError(400, 'Invalid vault path');
  }

  const parts = withoutTrailing.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') {
      throw new VaultSecurityError(403, 'Invalid vault path: traversal segments are forbidden');
    }
    if (RESTRICTED_SEGMENTS.has(seg.toLowerCase())) {
      throw new VaultSecurityError(403, `Restricted vault path: ${seg}`);
    }
  }
  return parts.join('/');
}

/**
 * Normalize an optional folder path inside the vault; empty/root maps to ''.
 */
export function normalizeVaultFolderPath(raw: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === '/' || trimmed === '.') return '';
  return normalizeVaultRelPath(trimmed);
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const cmpRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const cmpTarget = process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal;
  if (cmpTarget === cmpRoot) return true;
  const prefix = cmpRoot.endsWith(path.sep) ? cmpRoot : cmpRoot + path.sep;
  return cmpTarget.startsWith(prefix);
}

function assertRelativeNotRestricted(rootReal: string, resolvedReal: string): void {
  const rel = path.relative(rootReal, resolvedReal).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new VaultSecurityError(403, 'Symlink target escapes vault root');
  }
  for (const seg of rel.split('/')) {
    if (RESTRICTED_SEGMENTS.has(seg.toLowerCase())) {
      throw new VaultSecurityError(403, `Restricted vault path: ${seg}`);
    }
  }
}

/**
 * Enforce that a relative path stays strictly inside `vaultBasePath`,
 * resolving existing symlinks/junctions (and existing parent directories on writes).
 */
export function assertWithinVaultRoot(
  vaultBasePath: string | null,
  relPath: string,
): string {
  const normalized = normalizeVaultRelPath(relPath);
  if (!vaultBasePath) return normalized;

  const rootReal = realpathSync(vaultBasePath);
  const candidate = path.resolve(rootReal, normalized);
  if (!isInsideRoot(rootReal, candidate)) {
    throw new VaultSecurityError(403, 'Resolved path escapes vault root');
  }

  if (existsSync(candidate)) {
    const st = lstatSync(candidate);
    const targetReal = realpathSync(candidate);
    if (!isInsideRoot(rootReal, targetReal)) {
      throw new VaultSecurityError(403, 'Symlink target escapes vault root');
    }
    if (st.isSymbolicLink() && !isInsideRoot(rootReal, targetReal)) {
      throw new VaultSecurityError(403, 'Symlink target escapes vault root');
    }
    assertRelativeNotRestricted(rootReal, targetReal);
    return normalized;
  }

  // Walk up until the nearest existing ancestor and ensure no symlink/junction escapes root.
  let probe = path.dirname(candidate);
  while (probe && isInsideRoot(rootReal, probe)) {
    if (existsSync(probe)) {
      const ancestorReal = realpathSync(probe);
      if (!isInsideRoot(rootReal, ancestorReal)) {
        throw new VaultSecurityError(403, 'Symlink parent escapes vault root');
      }
      if (ancestorReal !== rootReal) {
        assertRelativeNotRestricted(rootReal, ancestorReal);
      }
      break;
    }
    const next = path.dirname(probe);
    if (next === probe) break;
    probe = next;
  }

  return normalized;
}

/**
 * Assert that a normalized vault path targets a Markdown (.md) note.
 */
export function assertMarkdownPath(normPath: string): string {
  if (!normPath.toLowerCase().endsWith('.md')) {
    throw new VaultSecurityError(403, `Only Markdown (.md) notes are allowed: ${normPath}`);
  }
  return normPath;
}

const EXPLICIT_NON_MD_EXT_RE =
  /\.(json|js|mjs|cjs|ts|tsx|jsx|css|html|htm|xml|yaml|yml|toml|ini|env|sh|bat|cmd|ps1|exe|dll|py|rb|php|svg|png|jpg|jpeg|gif|pdf|txt|csv)$/i;

/**
 * Reject filenames that explicitly carry a non-Markdown file extension (e.g. vault-policy.json).
 */
export function assertNoExplicitNonMdExtension(rawFileName: string): void {
  const trimmed = (rawFileName ?? '').trim();
  if (EXPLICIT_NON_MD_EXT_RE.test(trimmed)) {
    throw new VaultSecurityError(400, `Only Markdown (.md) filenames are allowed: ${trimmed}`);
  }
}

/**
 * Sanitize a note filename into a safe single Markdown filename without path separators.
 */
export function sanitizeNoteFileName(raw: string): string {
  const cleaned = stripForbiddenFilenameChars(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'thoughtdag-note.md';
  }
  return /\.md$/i.test(cleaned) ? cleaned : `${cleaned}.md`;
}
