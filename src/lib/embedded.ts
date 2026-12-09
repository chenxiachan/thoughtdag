// Where this build runs. The harness build (dsh plugin) is compiled with
// VITE_DSH_BRIDGE pointing at the host's API; inside the harness the SPA is
// always an iframe of the harness page. Both are static facts of a build
// and a page, so they are constants, not state.

/** This bundle was built for the DeepSeek Harness plugin. */
export const IN_HARNESS = !!import.meta.env.VITE_DSH_BRIDGE;

/** …and is showing inside the harness page right now (an iframe). */
export const IN_HARNESS_FRAME = IN_HARNESS && typeof window !== 'undefined' && window.parent !== window;

/** This bundle was built for the Obsidian plugin (obsidian/). */
export const IN_OBSIDIAN = !!import.meta.env.VITE_OBSIDIAN_PLUGIN;

/** …and is showing inside the plugin's view iframe right now. */
export const IN_OBSIDIAN_FRAME = IN_OBSIDIAN && typeof window !== 'undefined' && window.parent !== window;

function readInitialObsidianHash(): { token: string | null; theme: 'light' | 'dark' | null } {
  if (!IN_OBSIDIAN || typeof window === 'undefined') return { token: null, theme: null };
  const raw = window.location.hash;
  if (!raw.startsWith('#obs-')) return { token: null, theme: null };
  const params = new URLSearchParams(raw.slice(1));
  const token = params.get('obs-token') || null;
  const rawTheme = params.get('obs-theme');
  const theme = rawTheme === 'light' || rawTheme === 'dark' ? rawTheme : null;
  return { token, theme };
}

/** sessionStorage key that carries the bridge token across an iframe reload. */
export const OBSIDIAN_TOKEN_STORAGE_KEY = 'thoughtdag.obsidian.token';

function readObsidianHashToken(): string | null {
  if (!IN_OBSIDIAN || typeof window === 'undefined') return null;
  const raw = window.location.hash;
  if (!raw.startsWith('#obs-')) return null;
  return new URLSearchParams(raw.slice(1)).get('obs-token') || null;
}

function obsidianStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) return window.sessionStorage;
    if (typeof sessionStorage !== 'undefined') return sessionStorage;
  } catch {
    /* storage disabled or cross-origin */
  }
  return null;
}

function readStoredObsidianToken(): string | null {
  try {
    return obsidianStorage()?.getItem(OBSIDIAN_TOKEN_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

function writeStoredObsidianToken(token: string | null): void {
  try {
    const storage = obsidianStorage();
    if (!storage) return;
    if (token) storage.setItem(OBSIDIAN_TOKEN_STORAGE_KEY, token);
    else storage.removeItem(OBSIDIAN_TOKEN_STORAGE_KEY);
  } catch {
    /* storage disabled or cross-origin */
  }
}

const initialObsidianHash = readInitialObsidianHash();
let activeObsidianToken: string | null = null;

/** Initial host theme captured before the hash is cleared, preventing a white flash on dark launch. */
export const OBSIDIAN_INITIAL_THEME: 'light' | 'dark' | null = initialObsidianHash.theme;

/** Read the bridge token, preferring a fresh `#obs-*` hash and falling back to sessionStorage. */
export function consumeObsidianToken(): string | null {
  if (!IN_OBSIDIAN || typeof window === 'undefined') return null;
  const hashToken = readObsidianHashToken();
  const token = hashToken ?? readStoredObsidianToken();
  activeObsidianToken = token;
  if (hashToken) writeStoredObsidianToken(hashToken);
  if (window.location.hash.startsWith('#obs-')) {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  }
  return token;
}

/** Current in-memory token, falling back to sessionStorage when not yet consumed. */
export function getObsidianToken(): string | null {
  if (!IN_OBSIDIAN) return null;
  return activeObsidianToken ?? readStoredObsidianToken();
}

/** Apply a rotated token (from a host postMessage) and keep sessionStorage in sync. */
export function setObsidianToken(token: string | null): void {
  if (!IN_OBSIDIAN) return;
  activeObsidianToken = token;
  writeStoredObsidianToken(token);
}

export const OBSIDIAN_HOST_ORIGIN = 'app://obsidian.md';

/** Whitelist check for the Obsidian host origin driving the embedded iframe. */
export function isAllowedObsidianOrigin(origin: string): boolean {
  return origin === OBSIDIAN_HOST_ORIGIN;
}

/** Resolve the verified parent Obsidian host origin when embedded inside an iframe. */
export function resolveObsidianHostOrigin(): string {
  if (typeof window === 'undefined') return OBSIDIAN_HOST_ORIGIN;
  const ancestorOrigin = (window.location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins?.[0];
  return ancestorOrigin && isAllowedObsidianOrigin(ancestorOrigin)
    ? ancestorOrigin
    : OBSIDIAN_HOST_ORIGIN;
}
