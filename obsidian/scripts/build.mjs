#!/usr/bin/env node
// Build the self-contained Obsidian desktop plugin in obsidian/dist/ (strictly 3 files:
// manifest.json, main.js, styles.css) with the pruned ThoughtDAG SPA gzipped inline.
// Usage:
//   node obsidian/scripts/build.mjs [thoughtdag-repo] [outDir]
//   npm run obsidian:build

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const obsidianDir = resolve(__dirname, '..');
const repo = resolve(process.argv[2] ?? process.env.THOUGHTDAG_REPO ?? resolve(obsidianDir, '..'));
const outDir = resolve(process.argv[3] ?? resolve(obsidianDir, 'dist'));
const tmpDir = resolve(obsidianDir, '.dist-tmp');
const spaDir = resolve(tmpDir, 'spa');

if (!existsSync(resolve(repo, 'package.json'))) {
  console.error('thoughtdag repo not found at', repo);
  process.exit(1);
}

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

function mimeFor(filePath) {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function collectFiles(rootDir) {
  const results = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = resolve(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) results.push(full);
    }
  };
  walk(rootDir);
  return results.sort();
}

console.log('1/4 Building ThoughtDAG SPA for Obsidian from', repo);
rmSync(tmpDir, { recursive: true, force: true });
mkdirSync(tmpDir, { recursive: true });

execFileSync(process.execPath, [resolve(repo, 'node_modules/typescript/bin/tsc'), '-b'], {
  cwd: repo,
  stdio: 'inherit',
});

execFileSync(
  process.execPath,
  [resolve(repo, 'node_modules/vite/bin/vite.js'), 'build', '--base=/', `--outDir=${spaDir}`],
  {
    cwd: repo,
    stdio: 'inherit',
    env: {
      ...process.env,
      VITE_OBSIDIAN_PLUGIN: '1',
      VITE_API_BASE: '',
    },
  },
);

console.log('2/4 Pruning unneeded public assets and legacy font formats');
for (const rel of ['covers', 'tutorial', 'whats-new', 'og.jpg', 'og-twitter.jpg', 'logo-social.png', 'logo-social.svg', '_headers', 'robots.txt', 'sitemap.xml']) {
  rmSync(resolve(spaDir, rel), { recursive: true, force: true });
}
const assetsDir = resolve(spaDir, 'assets');
if (existsSync(assetsDir)) {
  for (const name of readdirSync(assetsDir)) {
    if (name.endsWith('.ttf') || name.endsWith('.woff')) {
      rmSync(resolve(assetsDir, name), { force: true });
    }
  }
}

const files = collectFiles(spaDir);
let rawBytes = 0;
let gzBytes = 0;
const assetEntries = {};
for (const file of files) {
  const raw = readFileSync(file);
  const gz = gzipSync(raw, { level: 9 });
  rawBytes += raw.length;
  gzBytes += gz.length;
  const relPosix = '/' + relative(spaDir, file).split('\\').join('/');
  assetEntries[relPosix] = {
    mime: mimeFor(file),
    data: gz.toString('base64'),
  };
}
const generatedAssetsPath = resolve(tmpDir, 'assets.generated.mjs');
writeFileSync(
  generatedAssetsPath,
  `export const BUNDLED_ASSETS = ${JSON.stringify(assetEntries)};\n`,
  'utf8',
);
console.log(
  `   Inline assets: ${files.length} files, ${(rawBytes / 1024 / 1024).toFixed(2)} MiB raw -> ${(gzBytes / 1024 / 1024).toFixed(2)} MiB gzip`,
);

console.log('3/4 Bundling obsidian/src/main.ts into obsidian/dist/main.js');
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const esbuild = createRequire(resolve(repo, 'package.json'))('esbuild');
await esbuild.build({
  entryPoints: [resolve(obsidianDir, 'src/main.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  minify: true,
  outfile: resolve(outDir, 'main.js'),
  logLevel: 'warning',
  external: ['obsidian', 'electron', 'node:*'],
  plugins: [
    {
      name: 'virtual-thoughtdag-assets',
      setup(build) {
        build.onResolve({ filter: /^virtual:thoughtdag-assets$/ }, () => ({
          path: generatedAssetsPath,
        }));
      },
    },
  ],
});

cpSync(resolve(obsidianDir, 'manifest.json'), resolve(outDir, 'manifest.json'));
cpSync(resolve(obsidianDir, 'styles.css'), resolve(outDir, 'styles.css'));
rmSync(tmpDir, { recursive: true, force: true });

console.log('4/4 Verifying 3-file dist output');
const distFiles = readdirSync(outDir).sort();
const expected = ['main.js', 'manifest.json', 'styles.css'];
if (JSON.stringify(distFiles) !== JSON.stringify(expected)) {
  console.error('Unexpected obsidian/dist contents:', distFiles);
  process.exit(1);
}

for (const name of distFiles) {
  const buf = readFileSync(resolve(outDir, name));
  const sha = createHash('sha256').update(buf).digest('hex');
  console.log(`   ${name.padEnd(14)} ${String(buf.length).padStart(10)} bytes  sha256=${sha}`);
}
