// Local images a response points at, read by the host that owns the disk.
// The desktop shell answers the same call over IPC (desktop/main.js local:image);
// the harness is a local Node process, so its SPA asks over HTTP instead.
//
// Images only, absolute paths only, bounded — an answer is untrusted text
// (a shared graph, an imported project, a model quoting a page) and this
// route must never become a read-any-file primitive.
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import os from 'node:os'

const MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
}

/** Bounded like the desktop shell: a bigger image is a file to open, not a page to fill. */
export const LOCAL_IMAGE_MAX = 20 * 1024 * 1024

/** The path the host should read: ~ expanded, everything else taken literally. */
export function localImagePath(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null
  const p = raw.startsWith('~/') ? join(os.homedir(), raw.slice(2)) : raw
  return isAbsolute(p) ? p : null
}

/** The media type of an image extension, or null for anything else. */
export function localImageMime(file) {
  const ext = (file.match(/\.(png|jpe?g|gif|webp|svg)$/i)?.[1] ?? '').toLowerCase()
  return MIME[ext] ?? null
}

/** A data URL for an image file, or the reason it cannot be served. */
export async function readLocalImage(raw) {
  const file = localImagePath(raw)
  if (!file) return { ok: false, status: 400, error: 'an absolute image path is required' }
  const mime = localImageMime(file)
  if (!mime) return { ok: false, status: 400, error: 'not an image' }
  const st = await stat(file).catch(() => null)
  if (!st || !st.isFile()) return { ok: false, status: 404, error: 'image not found' }
  if (st.size > LOCAL_IMAGE_MAX) return { ok: false, status: 413, error: 'image too large' }
  const buf = await readFile(file)
  return { ok: true, data: `data:${mime};base64,${buf.toString('base64')}` }
}
