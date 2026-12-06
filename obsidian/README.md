# ThoughtDAG for Obsidian

Embeds the ThoughtDAG infinite canvas inside Obsidian Desktop via a self-contained, zero-dependency loopback bridge.

## Features

- **Infinite DAG Canvas inside Obsidian**: Open from the left ribbon (`git-branch` icon) or command palette (`Open ThoughtDAG canvas`). Reuses a single tab per vault so IndexedDB state never races.
- **Drag & Drop Notes**: Drag single or multiple `.md` notes from Obsidian's File Explorer directly onto the canvas. Leading YAML frontmatter is stripped, duplicate top headings are removed, and a provenance line links back to the vault path.
- **Theme Sync**: Follows Obsidian's light and dark theme automatically from first paint and on theme changes.
- **Zero-Dependency Local Bridge**: Serves the bundled SPA and forwards OpenAI-compatible API calls exclusively over `127.0.0.1` with a per-session 256-bit token, strict `Host`/`Origin` checks, `frame-ancestors app://obsidian.md` CSP, and per-vault fixed port persistence in `data.json`.

## Build

From the ThoughtDAG repository root:

```bash
npm --prefix obsidian install
npm run obsidian:build
```

The build outputs strictly three self-contained files in `obsidian/dist/`:

- `manifest.json`
- `main.js`
- `styles.css`

Copy those three files into `<Vault>/.obsidian/plugins/thoughtdag/` and enable **ThoughtDAG** in Obsidian Community Plugins.
