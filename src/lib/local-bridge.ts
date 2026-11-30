// Local files a response points at live on the machine that runs the
// canvas. In the desktop shell window.desktopLocal is IPC to the disk; inside
// the harness the SPA is a page on the harness's own web server, so the same
// call is served over HTTP by the plugin's host half. Without this bridge a
// local image can only be a chip: a relative "./fig.png" is resolved against
// the page origin, fails to load, and shows the browser's broken <img>.
//
// Images only and bounded on the host side, exactly like the desktop shell's
// local:image; this route never becomes a read-any-file primitive.
export function installDshLocalBridge(apiBase: string): void {
  if (window.desktopLocal) return;
  const api = apiBase.replace(/\/+$/, '');
  // one promise per path: a streaming answer re-renders the image often, and
  // a finished answer keeps re-rendering on unrelated store changes
  const images = new Map<string, Promise<string | null>>();
  const image = (path: string): Promise<string | null> => {
    let hit = images.get(path);
    if (!hit) {
      hit = fetch(`${api}/local/image?path=${encodeURIComponent(path)}`, { credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() as Promise<{ data?: unknown }> : null))
        .then((j) => (typeof j?.data === 'string' && j.data.startsWith('data:image/') ? j.data : null))
        .catch(() => null);
      images.set(path, hit);
    }
    return hit;
  };
  window.desktopLocal = {
    image,
    // the harness host does not hand paths to the OS yet; "unsupported" lets
    // the click say so instead of claiming the file is missing
    open: async () => ({ ok: false, reason: 'unsupported' }),
  };
}
