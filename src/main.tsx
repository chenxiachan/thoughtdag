import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter/index.css'
import '@fontsource-variable/jetbrains-mono/index.css'
import App from './App'
import { bootProjects } from './store/projects'
import { isViewerMode, bootViewer } from './lib/viewer'
import { initAppearance } from './lib/appearance'
import { installDshSessionsBridge } from './lib/atlas/dsh-bridge'
import { API_BASE } from './lib/constants'
import { IN_OBSIDIAN, consumeObsidianToken, getObsidianToken } from './lib/embedded'
import { t } from './i18n'

// In the Obsidian plugin, capture the per-session bridge token from the URL
// hash before anything mounts (or fetches /api/models), wipe it from the URL,
// and attach it exclusively to same-origin /api/* calls.
let obsToken: string | null = null
if (IN_OBSIDIAN) {
  obsToken = consumeObsidianToken()
  if (obsToken) {
    const origFetch = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const token = getObsidianToken()
      if (!token) return origFetch(input, init)
      try {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const url = new URL(rawUrl, window.location.href)
        if (url.origin === window.location.origin && url.pathname.startsWith('/api/')) {
          const headers = new Headers(input instanceof Request ? input.headers : undefined)
          if (init?.headers) new Headers(init.headers).forEach((v, k) => headers.set(k, v))
          headers.set('X-ThoughtDAG-Token', token)
          return origFetch(input, { ...init, headers })
        }
      } catch { /* pass non-URL inputs through untouched */ }
      return origFetch(input, init)
    }
  } else {
    showObsidianTokenMissingNotice()
  }
}

/** No bridge token (or the iframe reloaded without one): do not mount the canvas. */
function showObsidianTokenMissingNotice(): void {
  const root = document.getElementById('root')
  if (!root) return
  const box = document.createElement('div')
  box.className = 'thoughtdag-token-missing'
  box.textContent = t('obsidian.openFromTab')
  root.replaceChildren(box)
}

const canvasReady = !IN_OBSIDIAN || Boolean(obsToken)

// Theme attributes land on <html> before first paint — no wrong-theme flash
initAppearance()

// Embedded in DeepSeek Harness (the dsh-thoughtdag plugin builds with this
// set): the harness's own web server is the session bridge, so the atlas
// and the live mirror light up exactly as they do in the desktop shell.
const dshApi = import.meta.env.VITE_DSH_BRIDGE as string | undefined
if (dshApi && !window.desktopSessions) installDshSessionsBridge(dshApi)
if (dshApi) void import('./lib/plugin-update').then((mod) => mod.bootPluginUpdateCheck(dshApi))
// Agent runtimes over HTTP: the harness host serves them; a local server on
// this machine does too. The probe answers 404 everywhere else and nothing
// is installed — the picker simply has no agent group.
if (!IN_OBSIDIAN && !window.desktopAgents) {
  const agentsApi = dshApi ?? `${API_BASE}/api`
  void import('./lib/agents/http-bridge').then(async (m) => {
    const ok = await m.installAgentsHttpBridge(agentsApi)
    // a local server can also read the other agents' session files: the
    // same atlas bridge the harness gets, over its /roots endpoints
    if (ok && !dshApi && !window.desktopSessions) installDshSessionsBridge(agentsApi)
    if (ok) window.dispatchEvent(new CustomEvent('td:agents-ready'))
  })
}

// Resolve the active project and rehydrate the store before/while React
// mounts — App's hydration gate opens when this finishes. A #view= link
// boots read-only instead: graph from the URL, persistence silenced.
if (canvasReady) {
  if (isViewerMode) void bootViewer()
  else {
    void bootProjects()
    // Ask the browser to mark this origin's storage persistent — exempts the
    // IndexedDB canvases from best-effort eviction under disk pressure.
    // Browsers grant it silently based on engagement; a refusal is harmless.
    if (navigator.storage?.persist) void navigator.storage.persist()
    if (!IN_OBSIDIAN) void import('./lib/local-backup').then((m) => m.bootAutoBackup())
  }

  // A long-lived tab keeps running the bundle it loaded; nudge when a newer
  // deploy lands (viewer tabs included — a shared link can sit open for days).
  void import('./lib/update-check').then((m) => m.bootUpdateCheck())

  // Pasting a #view= link into an ALREADY-OPEN tab only changes the hash —
  // the browser won't reload, so the viewer/author decision above never
  // re-runs. Cross the boundary with an explicit reload (both directions).
  window.addEventListener('hashchange', () => {
    if (window.location.hash.startsWith('#view=') !== isViewerMode) window.location.reload()
  })

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}
