import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '../../..');

export function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed');
}

export function assertClose(actual, expected, tol = 2, msg = '') {
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > tol) {
    throw new Error(`${msg ? msg + ': ' : ''}expected ${expected} ± ${tol}, got ${actual}`);
  }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function makeTempDir(prefix = 'tdag-e2e-') {
  const base = process.env.E2E_TMPDIR || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
}

export function removeDirSafe(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

export function findChromeExecutable() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (fs.existsSync(macChrome)) return macChrome;
  try {
    const pw = chromium.executablePath();
    if (pw && fs.existsSync(pw)) return pw;
  } catch { /* fallback to ms-playwright cache scan */ }
  const cacheDir = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  if (fs.existsSync(cacheDir)) {
    const entries = fs.readdirSync(cacheDir).filter((d) => d.startsWith('chromium-')).sort().reverse();
    for (const dir of entries) {
      const candidates = [
        path.join(cacheDir, dir, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(cacheDir, dir, 'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
    }
  }
  return undefined;
}

export async function launchBrowser() {
  const executablePath = findChromeExecutable();
  return chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
}

const activeChildPids = new Set();
process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
});

export async function killProcessTree(child) {
  if (!child) return;
  const pid = child.pid;
  if (pid) activeChildPids.delete(pid);
  if (pid && child.exitCode === null && child.signalCode === null) {
    const send = (sig) => {
      try { process.kill(-pid, sig); } catch { /* not group leader or already gone */ }
      try { process.kill(pid, sig); } catch { /* already gone */ }
    };
    send('SIGTERM');
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      await sleep(50);
    }
    if (child.exitCode === null && child.signalCode === null) {
      send('SIGKILL');
      await sleep(100);
    }
  }
  try { child.stdout?.destroy(); } catch { /* ignore */ }
  try { child.stderr?.destroy(); } catch { /* ignore */ }
}

async function waitForHttp(url, timeoutMs = 15000, getErrText = () => '') {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
      lastErr = `HTTP ${res.status}`;
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
    await sleep(120);
  }
  throw new Error(`Timed out waiting for ${url} (${lastErr}). Logs:\n${getErrText()}`);
}

export function resolveDefaultMode() {
  const distIndex = path.join(ROOT, 'dist', 'index.html');
  return fs.existsSync(distIndex) ? 'dist' : 'dev';
}

export async function startAppServer({
  mode = resolveDefaultMode(),
  env = {},
  mockBinDir = null,
  isolateHome = true,
  extraPath = '',
} = {}) {
  const tmpRoot = makeTempDir('tdag-srv-');
  const homeDir = isolateHome ? path.join(tmpRoot, 'home') : os.homedir();
  if (isolateHome) fs.mkdirSync(homeDir, { recursive: true });

  const pathParts = [];
  if (mockBinDir) pathParts.push(mockBinDir);
  if (extraPath) pathParts.push(extraPath);
  pathParts.push(path.dirname(process.execPath), '/usr/bin', '/bin');
  const controlledPath = pathParts.filter(Boolean).join(':');

  // Override any repo .env API keys so tests never leak local credentials unless explicitly passed.
  const baseEnv = {
    ...process.env,
    HOME: homeDir,
    PATH: controlledPath,
    SHELL: '/bin/sh',
    HOST: '127.0.0.1',
    DASHSCOPE_API_KEY: '',
    OPENROUTER_API_KEY: '',
    ZHIPU_API_KEY: '',
    DEEPSEEK_API_KEY: '',
    OPENAI_API_KEY: '',
    ANTHROPIC_API_KEY: '',
    GOOGLE_GENERATIVE_AI_API_KEY: '',
    ...env,
  };

  const serverPort = await getFreePort();
  const children = [];
  const logs = [];
  const appendLog = (tag, chunk) => {
    logs.push(`[${tag}] ${String(chunk)}`);
    if (logs.length > 200) logs.shift();
  };

  try {
    const useDist = mode === 'dist' && fs.existsSync(path.join(ROOT, 'dist', 'index.html'));
    const srvEnv = {
      ...baseEnv,
      PORT: String(serverPort),
      ...(useDist ? { SERVE_DIST: path.join(ROOT, 'dist') } : {}),
    };
    const srv = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
      cwd: ROOT,
      env: srvEnv,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (srv.pid) activeChildPids.add(srv.pid);
    children.push(srv);
    srv.stdout.on('data', (d) => appendLog('server:out', d));
    srv.stderr.on('data', (d) => appendLog('server:err', d));

    await waitForHttp(`http://127.0.0.1:${serverPort}/api/agents/available`, 15000, () => logs.join(''));

    let appUrl = `http://127.0.0.1:${serverPort}`;
    let vitePort = null;

    if (!useDist) {
      vitePort = await getFreePort();
      const viteBin = path.join(ROOT, 'node_modules/.bin/vite');
      const vite = spawn(viteBin, ['--port', String(vitePort), '--strictPort', '--host', '127.0.0.1'], {
        cwd: ROOT,
        env: {
          ...baseEnv,
          VITE_API_BASE: `http://127.0.0.1:${serverPort}`,
        },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (vite.pid) activeChildPids.add(vite.pid);
      children.push(vite);
      vite.stdout.on('data', (d) => appendLog('vite:out', d));
      vite.stderr.on('data', (d) => appendLog('vite:err', d));
      appUrl = `http://127.0.0.1:${vitePort}`;
      await waitForHttp(appUrl, 20000, () => logs.join(''));
    } else {
      await waitForHttp(appUrl, 10000, () => logs.join(''));
    }

    return {
      mode: useDist ? 'dist' : 'dev',
      serverPort,
      vitePort,
      appUrl,
      apiUrl: `http://127.0.0.1:${serverPort}`,
      homeDir,
      tmpRoot,
      getLogs: () => logs.join(''),
      cleanup: async () => {
        for (const c of children.reverse()) {
          await killProcessTree(c);
        }
        removeDirSafe(tmpRoot);
      },
    };
  } catch (err) {
    for (const c of children.reverse()) {
      await killProcessTree(c);
    }
    removeDirSafe(tmpRoot);
    throw err;
  }
}

export async function openAppContext(browser, appServer, {
  locale = 'en-US',
  lang = 'en',
  initLocalStorage = {},
  viewport = { width: 1440, height: 900 },
} = {}) {
  const context = await browser.newContext({ locale, viewport });
  const initItems = {
    'thoughtdag.tutorialDone': '1',
    'thoughtdag.seeded': 'yes',
    ...(lang ? { 'thoughtdag.lang': lang } : {}),
    ...initLocalStorage,
  };
  await context.addInitScript((entries) => {
    for (const [k, v] of Object.entries(entries)) {
      if (v === null) localStorage.removeItem(k);
      else localStorage.setItem(k, String(v));
    }
  }, initItems);

  const page = await context.newPage();
  // Prevent live external GitHub API rate-limit 403s (stars/release check) from polluting offline E2E runs
  await context.route('https://api.github.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }),
  );
  const errors = [];
  const consoleLogs = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (msg) => {
    consoleLogs.push({ type: msg.type(), text: msg.text() });
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  try {
    const targetUrl = lang ? `${appServer.appUrl}/?lang=${encodeURIComponent(lang)}` : appServer.appUrl;
    await page.goto(targetUrl, { waitUntil: 'networkidle' });
    await page.waitForSelector('.react-flow', { timeout: 15000 });
    await sleep(300);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const details = [msg];
    if (errors.length > 0) details.push(`Browser errors: ${errors.join(' | ')}`);
    const srvLogs = appServer.getLogs().slice(-2000);
    if (srvLogs) details.push(`Server logs tail:\n${srvLogs}`);
    await Promise.race([context.close().catch(() => {}), sleep(3000)]);
    throw new Error(details.join('\n'));
  }

  return {
    context,
    page,
    errors,
    consoleLogs,
    cleanup: async () => {
      await Promise.race([context.close().catch(() => {}), sleep(3000)]);
    },
  };
}

export async function getZoomInfo(page) {
  return page.evaluate(() => {
    const rf = document.querySelector('.react-flow');
    const vp = document.querySelector('.react-flow__viewport');
    const tier = rf?.getAttribute('data-zoom-tier') ?? null;
    const tr = vp ? getComputedStyle(vp).transform : '';
    let scale = 1;
    let tx = 0;
    let ty = 0;
    if (tr && tr !== 'none') {
      const m = tr.match(/matrix\(([^)]+)\)/);
      if (m) {
        const parts = m[1].split(',').map((x) => Number(x.trim()));
        scale = parts[0] || 1;
        tx = parts[4] || 0;
        ty = parts[5] || 0;
      }
    }
    const cssZoom = Number(rf ? getComputedStyle(rf).getPropertyValue('--tdag-zoom') : NaN);
    return { tier, scale: Number.isFinite(cssZoom) && cssZoom > 0 ? cssZoom : scale, tx, ty };
  });
}

async function findSafeWheelPoint(page, preferNearNodes = false) {
  return page.evaluate((nearNodes) => {
    const rf = document.querySelector('.react-flow');
    if (!rf) return { x: 500, y: 400 };
    const r = rf.getBoundingClientRect();
    const isSafe = (px, py) => {
      const el = document.elementFromPoint(px, py);
      if (!el) return false;
      if (el.closest('.nowheel, .react-flow__node, .react-flow__controls, .react-flow__panel, [data-focus-panel], [data-top-toolbar], .absolute.top-4.left-4, button, input, textarea, a')) {
        return false;
      }
      return el.classList.contains('react-flow__pane') || el.classList.contains('react-flow__renderer') || !!el.closest('.react-flow__pane');
    };

    let targetX = r.left + r.width * 0.45;
    let targetY = r.top + r.height * 0.45;
    if (nearNodes) {
      const rects = Array.from(document.querySelectorAll('.react-flow__node'))
        .map((n) => n.getBoundingClientRect())
        .filter((nr) => nr.width > 0 && nr.height > 0 && nr.right > r.left && nr.left < r.right && nr.bottom > r.top && nr.top < r.bottom);
      if (rects.length > 0) {
        targetX = rects.reduce((s, nr) => s + nr.left + nr.width * 0.5, 0) / rects.length;
        targetY = rects.reduce((s, nr) => s + nr.top + nr.height * 0.5, 0) / rects.length;
      }
    }

    let best = null;
    let bestDist = Infinity;
    const cols = 13;
    const rows = 9;
    for (let row = 0; row < rows; row++) {
      const py = r.top + 72 + ((r.height - 100) * row) / (rows - 1);
      for (let col = 0; col < cols; col++) {
        const px = r.left + 24 + ((r.width - 48) * col) / (cols - 1);
        if (!isSafe(px, py)) continue;
        const d = Math.hypot(px - targetX, py - targetY);
        if (d < bestDist) {
          bestDist = d;
          best = { x: px, y: py };
        }
      }
    }
    return best ?? { x: r.left + 28, y: r.top + r.height * 0.5 };
  }, preferNearNodes);
}

export async function zoomToTier(page, targetTier, { settleMs = 350 } = {}) {
  const targetScale = targetTier === 'work' ? 1.0 : targetTier === 'map' ? 0.55 : 0.25;
  const pt = await findSafeWheelPoint(page, targetTier === 'work');
  await page.mouse.move(pt.x, pt.y);

  for (let i = 0; i < 60; i++) {
    const cur = await getZoomInfo(page);
    if (cur.tier === targetTier && Math.abs(cur.scale - targetScale) < 0.16) break;
    const needZoomOut = cur.scale > targetScale;
    const deltaY = needZoomOut ? 140 : -140;
    await page.mouse.wheel(0, deltaY);
    await sleep(40);
  }
  await page.waitForFunction(
    (t) => document.querySelector('.react-flow')?.getAttribute('data-zoom-tier') === t,
    targetTier,
    { timeout: 6000 },
  );
  await sleep(settleMs);
  return getZoomInfo(page);
}

export async function getNodeBoxes(page) {
  return page.evaluate(() => {
    const vp = document.querySelector('.react-flow__viewport');
    const tr = vp ? getComputedStyle(vp).transform : '';
    let scale = 1;
    let tx = 0;
    let ty = 0;
    const m = tr.match(/matrix\(([^)]+)\)/);
    if (m) {
      const parts = m[1].split(',').map((x) => Number(x.trim()));
      scale = parts[0] || 1;
      tx = parts[4] || 0;
      ty = parts[5] || 0;
    }
    const rfRect = document.querySelector('.react-flow')?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const toWorld = (r) => ({
      left: (r.left - rfRect.left - tx) / scale,
      top: (r.top - rfRect.top - ty) / scale,
      right: (r.right - rfRect.left - tx) / scale,
      bottom: (r.bottom - rfRect.top - ty) / scale,
      width: r.width / scale,
      height: r.height / scale,
    });
    const nodes = Array.from(document.querySelectorAll('.react-flow__node'));
    return nodes.map((el) => {
      const id = el.getAttribute('data-id') ?? '';
      const r = el.getBoundingClientRect();
      const visualEl = el.querySelector('.thought-node, [data-glyph-node]') || el;
      const vr = visualEl.getBoundingClientRect();
      const topH = el.querySelector('[data-handleid="top"], .react-flow__handle-top')?.getBoundingClientRect() ?? null;
      const botH = el.querySelector('[data-handleid="continue"], .react-flow__handle-bottom')?.getBoundingClientRect() ?? null;
      const thoughtCard = el.querySelector('.thought-node');
      const glyph = el.querySelector('[data-glyph-node]');
      const hasTextarea = !!el.querySelector('textarea');
      const isCollapsed = !!el.querySelector('[data-folded-abstract]') || /h-7/.test(el.innerHTML) && !el.querySelector('.question-md');
      return {
        id,
        world: toWorld(r),
        visualWorld: toWorld(vr),
        screen: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
        topHandleWorld: topH ? toWorld(topH) : null,
        bottomHandleWorld: botH ? toWorld(botH) : null,
        hasThoughtCard: !!thoughtCard,
        hasGlyph: !!glyph,
        hasTextarea,
        isCollapsed,
      };
    });
  });
}

async function findSafePaneDragStart(page, stepDx, stepDy) {
  return page.evaluate(({ dx, dy }) => {
    const rf = document.querySelector('.react-flow');
    if (!rf) return null;
    const rfRect = rf.getBoundingClientRect();
    const W = window.innerWidth;
    const H = window.innerHeight;
    const margin = 20;
    const xMin = Math.max(rfRect.left + margin, margin - dx);
    const xMax = Math.min(rfRect.right - margin, W - margin - dx);
    const yMin = Math.max(rfRect.top + 72, margin - dy);
    const yMax = Math.min(rfRect.bottom - margin, H - margin - dy);
    if (xMin > xMax || yMin > yMax) return null;

    const isSafePanePoint = (px, py) => {
      const el = document.elementFromPoint(px, py);
      if (!el) return false;
      if (el.closest('.react-flow__node, .react-flow__controls, .react-flow__panel, [data-focus-panel], [data-top-toolbar], button, input, textarea, a')) {
        return false;
      }
      return el.classList.contains('react-flow__pane') || el.classList.contains('react-flow__renderer') || !!el.closest('.react-flow__pane');
    };

    const cols = 9;
    const rows = 7;
    for (let r = 0; r < rows; r++) {
      const py = rows === 1 ? (yMin + yMax) / 2 : yMin + ((yMax - yMin) * r) / (rows - 1);
      for (let c = 0; c < cols; c++) {
        const px = cols === 1 ? (xMin + xMax) / 2 : xMin + ((xMax - xMin) * c) / (cols - 1);
        if (isSafePanePoint(px, py)) return { x: px, y: py };
      }
    }
    return null;
  }, { dx: stepDx, dy: stepDy });
}

export async function panCanvasBy(page, dx, dy, { settleMs = 80 } = {}) {
  if (Math.hypot(dx, dy) <= 4) return;
  const start = await getZoomInfo(page);
  const targetTx = start.tx + dx;
  const targetTy = start.ty + dy;

  for (let step = 0; step < 24; step++) {
    const cur = await getZoomInfo(page);
    const rx = targetTx - cur.tx;
    const ry = targetTy - cur.ty;
    if (Math.hypot(rx, ry) <= 8) break;

    let stepDx = Math.max(-680, Math.min(680, rx));
    let stepDy = Math.max(-460, Math.min(460, ry));
    let pt = await findSafePaneDragStart(page, stepDx, stepDy);
    if (!pt) {
      stepDx = Math.round(stepDx / 2);
      stepDy = Math.round(stepDy / 2);
      pt = await findSafePaneDragStart(page, stepDx, stepDy);
    }
    if (!pt) break;

    await page.mouse.move(pt.x, pt.y);
    await page.mouse.down({ button: 'middle' });
    await page.mouse.move(pt.x + stepDx, pt.y + stepDy, { steps: 3 });
    await page.mouse.up({ button: 'middle' });
    await sleep(25);

    const after = await getZoomInfo(page);
    if (Math.hypot(after.tx - cur.tx, after.ty - cur.ty) < 2) break;
  }
  if (settleMs > 0) await sleep(settleMs);
}

export async function collectNodeBoxesAcrossViewport(page, expectedIds = [], { maxTiles = 50, settleMs = 85 } = {}) {
  const init = await getZoomInfo(page);
  const vp = page.viewportSize() ?? { width: 1440, height: 900 };
  const byId = new Map();
  const hasAll = () => expectedIds.length > 0 && expectedIds.every((id) => byId.has(id));

  for (const b of await getNodeBoxes(page)) byId.set(b.id, b);
  if (hasAll()) return Array.from(byId.values());

  const tileStepX = Math.round(vp.width * 0.72);
  const tileStepY = Math.round(vp.height * 0.65);
  const visited = new Set(['0,0']);
  const queue = [[0, 1], [0, -1], [1, 0], [-1, 0]];
  for (const [c, r] of queue) visited.add(`${c},${r}`);

  let visits = 0;
  while (queue.length > 0 && visits < maxTiles) {
    if (hasAll()) break;
    const [col, row] = queue.shift();
    visits++;

    const cur = await getZoomInfo(page);
    const desiredTx = init.tx - col * tileStepX;
    const desiredTy = init.ty - row * tileStepY;
    await panCanvasBy(page, desiredTx - cur.tx, desiredTy - cur.ty, { settleMs });

    const visibleHere = await getNodeBoxes(page);
    for (const b of visibleHere) byId.set(b.id, b);
    if (hasAll()) break;

    const withinEmptyFallback = byId.size === 0 && Math.abs(col) <= 2 && Math.abs(row) <= 2;
    if (visibleHere.length > 0 || withinEmptyFallback) {
      const neighbors = [[col, row + 1], [col, row - 1], [col + 1, row], [col - 1, row]];
      for (const [nc, nr] of neighbors) {
        if (Math.abs(nc) > 4 || Math.abs(nr) > 15) continue;
        const key = `${nc},${nr}`;
        if (!visited.has(key)) {
          visited.add(key);
          queue.push([nc, nr]);
        }
      }
    }
  }

  // Fallback sweep across world columns if an L-shaped / sparse multi-branch DAG left disconnected tiles
  if (expectedIds.length > 0 && !hasAll()) {
    const worldStepX = (vp.width * 0.75) / init.scale;
    const worldStepY = (vp.height * 0.65) / init.scale;
    const foundBoxes = Array.from(byId.values());
    const minWorldX = foundBoxes.length ? Math.min(0, ...foundBoxes.map((b) => b.world.left)) : -100;
    const maxWorldX = Math.max(2200, ...(foundBoxes.length ? foundBoxes.map((b) => b.world.right) : [2200]));
    const minWorldY = foundBoxes.length ? Math.min(0, ...foundBoxes.map((b) => b.world.top)) : -100;
    const maxWorldY = Math.max(13500, ...(foundBoxes.length ? foundBoxes.map((b) => b.world.bottom + 2500) : [13500]));

    for (let wx = minWorldX; wx <= maxWorldX && !hasAll(); wx += worldStepX) {
      let emptyRows = 0;
      let sawInCol = false;
      for (let wy = minWorldY; wy <= maxWorldY && !hasAll(); wy += worldStepY) {
        if (!sawInCol && wy > 3500) break;
        const cur = await getZoomInfo(page);
        const desiredTx = 80 - wx * init.scale;
        const desiredTy = 80 - wy * init.scale;
        await panCanvasBy(page, desiredTx - cur.tx, desiredTy - cur.ty, { settleMs });
        const visibleHere = await getNodeBoxes(page);
        for (const b of visibleHere) byId.set(b.id, b);
        if (visibleHere.length > 0) {
          sawInCol = true;
          emptyRows = 0;
        } else if (sawInCol) {
          emptyRows++;
          if (emptyRows >= 2) break;
        }
      }
    }
  }

  const endInfo = await getZoomInfo(page);
  const restoreDx = init.tx - endInfo.tx;
  const restoreDy = init.ty - endInfo.ty;
  if (Math.hypot(restoreDx, restoreDy) > 8) {
    await panCanvasBy(page, restoreDx, restoreDy, { settleMs });
  }
  return Array.from(byId.values());
}

export async function panNodeIntoView(page, nodeId, { settleMs = 150 } = {}) {
  const vp = page.viewportSize() ?? { width: 1440, height: 900 };
  const panelBox = await page.locator('[data-focus-panel]').first().boundingBox().catch(() => null);
  const safeMaxX = panelBox ? panelBox.x - 24 : vp.width - 40;

  const currentVisible = await getNodeBoxes(page);
  const visibleNode = currentVisible.find((b) => b.id === nodeId);
  if (visibleNode) {
    const cx = visibleNode.screen.left + visibleNode.screen.width * 0.5;
    const cy = visibleNode.screen.top + Math.min(80, visibleNode.screen.height * 0.5);
    if (cx >= 60 && cx <= safeMaxX && cy >= 80 && cy <= vp.height - 60) {
      return;
    }
  }

  const boxes = await collectNodeBoxesAcrossViewport(page, [nodeId]);
  const target = boxes.find((b) => b.id === nodeId);
  if (!target) return;
  const info = await getZoomInfo(page);
  const curScreenX = info.tx + (target.world.left + target.world.width * 0.5) * info.scale;
  const curScreenY = info.ty + (target.world.top + Math.min(80, target.world.height * 0.4)) * info.scale;
  const desiredX = Math.min(safeMaxX * 0.5, vp.width * 0.35);
  const desiredY = vp.height * 0.35;
  await panCanvasBy(page, desiredX - curScreenX, desiredY - curScreenY, { settleMs });
}

export function assertNoOverlaps(boxes, label = '') {
  const tol = 2;
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i].world;
      const b = boxes[j].world;
      const xOverlap = a.left + tol < b.right && b.left + tol < a.right;
      const yOverlap = a.top + tol < b.bottom && b.top + tol < a.bottom;
      if (xOverlap && yOverlap) {
        throw new Error(`${label ? label + ': ' : ''}Overlap between ${boxes[i].id} (${JSON.stringify(a)}) and ${boxes[j].id} (${JSON.stringify(b)})`);
      }
    }
  }
}

export function assertVerticalChain(boxes, orderedIds, { maxGap = 180, minGap = 12, label = '' } = {}) {
  const byId = new Map(boxes.map((b) => [b.id, b]));
  for (let i = 0; i < orderedIds.length - 1; i++) {
    const parent = byId.get(orderedIds[i]);
    const child = byId.get(orderedIds[i + 1]);
    assert(parent && child, `${label ? label + ': ' : ''}Missing node in chain (${orderedIds[i]} -> ${orderedIds[i + 1]})`);
    const xDiff = Math.abs(parent.world.left - child.world.left);
    assert(xDiff <= 10, `${label ? label + ': ' : ''}Vertical alignment broken between ${parent.id} (x=${parent.world.left}) and ${child.id} (x=${child.world.left})`);
    const gap = child.world.top - parent.world.bottom;
    assert(gap >= minGap, `${label ? label + ': ' : ''}Gap too small / overlapping between ${parent.id} and ${child.id}: gap=${gap.toFixed(1)}`);
    assert(gap <= maxGap, `${label ? label + ': ' : ''}Abnormal vertical void between ${parent.id} and ${child.id}: gap=${gap.toFixed(1)} > ${maxGap}`);
  }
}
