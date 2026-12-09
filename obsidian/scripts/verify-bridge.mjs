#!/usr/bin/env node
// Automated security, protocol, and bundle verification for the Obsidian ThoughtDAG bridge.
// Usage: node obsidian/scripts/verify-bridge.mjs

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync, gzipSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const obsidianDir = resolve(__dirname, '..');
const repo = resolve(obsidianDir, '..');
const requireFromRepo = createRequire(resolve(repo, 'package.json'));
const esbuild = requireFromRepo('esbuild');

const tmpWork = mkdtempSync(resolve(tmpdir(), 'td-obs-verify-'));
const results = [];

function recordPass(name, detail = '') {
  results.push({ name, detail });
  console.log(`PASS: ${name}${detail ? ` (${detail})` : ''}`);
}

async function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolveReq, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers,
        // Disable automatic Host header override only if explicitly provided in headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function startMockUpstream() {
  let lastRequestBody = null;
  let lastRequestUrl = '';
  let abortedCount = 0;
  let slowStreamStarted = false;
  let slowStreamResolvers = [];
  let quietRefuseActive = true;
  let claudeUpstreamHits = 0;
  let onlineEmptyMode = false;
  let onlinePlainRetries = 0;

  const server = http.createServer(async (req, res) => {
    lastRequestUrl = req.url || '';
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        models: [
          {
            name: 'models/gemini-2.5-flash',
            created: 1730000000,
            context_length: 1048576,
            architecture: { input_modalities: ['text', 'image'] },
          },
          {
            id: 'plain-text-model',
            created: 1720000000,
            context_length: 32768,
            architecture: { input_modalities: ['text'] },
          },
        ],
      }));
      return;
    }

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    lastRequestBody = parsed;

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      if (!parsed.stream) {
        claudeUpstreamHits++;
        if (quietRefuseActive && parsed.reasoning?.enabled === false) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Reasoning is mandatory for this endpoint' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: 'background summary ok' } }],
          usage: { total_tokens: 42 },
        }));
        return;
      }

      if (onlineEmptyMode && String(parsed.model).endsWith(':online')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      if (onlineEmptyMode && !String(parsed.model).endsWith(':online')) {
        onlinePlainRetries++;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      });

      const isSlow = parsed.messages?.some((m) => String(m.content).includes('SLOW_STREAM'));
      if (isSlow) {
        slowStreamStarted = true;
        for (const fn of slowStreamResolvers.splice(0)) fn();
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'first-chunk ' } }] })}\n\n`);
        const timer = setInterval(() => {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'tick ' } }] })}\n\n`);
          }
        }, 150);
        res.on('close', () => {
          clearInterval(timer);
          if (!res.writableFinished) abortedCount++;
        });
        return;
      }

      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'step1 ' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'step2' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hello ' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'world' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise((resolveSrv) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolveSrv({
        baseURL: `http://127.0.0.1:${port}/v1`,
        openrouterBaseURL: `http://127.0.0.1:${port}/openrouter.ai/api/v1`, // helper check only via real URL below
        port,
        getLastBody: () => lastRequestBody,
        getLastUrl: () => lastRequestUrl,
        getAbortedCount: () => abortedCount,
        getClaudeHits: () => claudeUpstreamHits,
        resetClaudeHits: () => { claudeUpstreamHits = 0; },
        setOnlineEmptyMode: (v) => { onlineEmptyMode = v; },
        getOnlinePlainRetries: () => onlinePlainRetries,
        waitForSlowStart: () =>
          slowStreamStarted
            ? Promise.resolve()
            : new Promise((r) => slowStreamResolvers.push(r)),
        resetSlow: () => { slowStreamStarted = false; },
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
      });
    });
  });
}

try {
  // 1. Compile bridge-server.ts and note formatter from source
  const bridgeBundle = resolve(tmpWork, 'bridge-server.mjs');
  await esbuild.build({
    entryPoints: [resolve(obsidianDir, 'src/bridge-server.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outfile: bridgeBundle,
    logLevel: 'warning',
  });
  const { startBridgeServer } = await import(pathToFileURL(bridgeBundle).href);

  const providersBundle = resolve(tmpWork, 'providers.mjs');
  await esbuild.build({
    entryPoints: [resolve(obsidianDir, 'src/providers.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outfile: providersBundle,
    logLevel: 'warning',
  });
  const providersMod = await import(pathToFileURL(providersBundle).href);

  const embeddedBundle = resolve(tmpWork, 'embedded.mjs');
  await esbuild.build({
    entryPoints: [resolve(repo, 'src/lib/embedded.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    define: { 'import.meta.env': '{}' },
    outfile: embeddedBundle,
    logLevel: 'warning',
  });
  const { isAllowedObsidianOrigin } = await import(pathToFileURL(embeddedBundle).href);

  const noteBundle = resolve(tmpWork, 'note-format.mjs');
  await esbuild.build({
    entryPoints: [resolve(repo, 'src/lib/obsidian-bridge.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outfile: noteBundle,
    logLevel: 'warning',
    plugins: [
      {
        name: 'stub-browser-deps',
        setup(build) {
          build.onResolve({ filter: /^\.\.?\/(embedded|content|appearance|persistence|viewer|ui-store|store|i18n|obsidian-vault)$/ }, (args) => ({
            path: args.path,
            namespace: 'stub-dep',
          }));
          build.onLoad({ filter: /.*/, namespace: 'stub-dep' }, (args) => {
            if (args.path.endsWith('/i18n')) {
              return {
                contents: `
                  import { en } from ${JSON.stringify(resolve(repo, 'src/i18n/en.ts'))};
                  export const t = (k) => en[k] ?? k;
                  export const fmt = (s, params = {}) => s.replace(/\\{(\\w+)\\}/g, (_, k) => String(params[k] ?? ''));
                `,
                loader: 'js',
                resolveDir: repo,
              };
            }
            if (args.path.endsWith('/obsidian-vault')) {
              return {
                contents: `
                  export const useVaultStore = { getState: () => ({ refreshStatus: async () => null }) };
                `,
                loader: 'js',
              };
            }
            return {
              contents: `
                export const IN_OBSIDIAN_FRAME = false;
                export const OBSIDIAN_HOST_ORIGIN = 'app://obsidian.md';
                export const isAllowedObsidianOrigin = () => false;
                export const resolveObsidianHostOrigin = () => 'app://obsidian.md';
                export const setObsidianToken = () => {};
                export const spawnContentNode = () => '';
                export const useAppearance = { getState: () => ({ lighting: 'light', setLighting: () => {} }) };
                export const flushPendingWrites = async () => {};
                export const isViewerMode = false;
                export const toast = () => {};
                export const useUiStore = { getState: () => ({ setApiKeyModalOpen: () => {} }) };
                export const useStore = { getState: () => ({ nodes: [] }) };
              `,
              loader: 'js',
            };
          });
        },
      },
    ],
  });
  const { formatObsidianNote, escapeInlineCode } = await import(pathToFileURL(noteBundle).href);

  // 2. Verify formatObsidianNote & origin guard seam
  {
    const cleaned = formatObsidianNote(
      'My Note',
      'folder/weird `backtick` note.md',
      '---\ntitle: My Note\ntags: [a, b]\n---\n\n# My Note\n\nBody paragraph\n\n---\n\nSecond paragraph',
    );
    assert.ok(!cleaned.markdown.includes('title: My Note'), 'YAML frontmatter stripped');
    assert.equal(cleaned.markdown.match(/^# My Note$/gm)?.length, 1, 'Duplicate H1 deduplicated');
    assert.ok(cleaned.markdown.includes('Body paragraph\n\n---\n\nSecond paragraph'), 'Internal HR preserved');
    assert.ok(cleaned.sourceLine.includes('``folder/weird `backtick` note.md``'), 'Backticks escaped');

    const emptyTitle = formatObsidianNote('   ', 'untitled.md', 'Body');
    assert.ok(emptyTitle.markdown.startsWith('# Obsidian note\n\n'), 'Fallback title localized via i18n');

    const huge = 'x'.repeat(210 * 1024);
    const trunc = formatObsidianNote('Big', 'big.md', huge);
    assert.equal(trunc.truncated, true, '200 KB truncation flagged');
    assert.ok(trunc.markdown.includes('> *(Note truncated at 200 KB)*'), 'Truncation marker present');
    assert.equal(escapeInlineCode('a``b'), '```a``b```', 'Multi-backtick fence');

    assert.equal(isAllowedObsidianOrigin('app://obsidian.md'), true, 'Exact Obsidian origin allowed');
    assert.equal(isAllowedObsidianOrigin('app://other.example'), false, 'Non-Obsidian app:// origin rejected');
    assert.equal(isAllowedObsidianOrigin('https://obsidian.md'), false, 'HTTPS origin rejected');
    assert.equal(isAllowedObsidianOrigin('null'), false, 'null origin rejected');

    recordPass('formatObsidianNote & origin guard seam', 'frontmatter, dedup H1, backticks, 200KB cap, exact app://obsidian.md');
  }

  // 3. Verify bridge server security, static hosting, MIME, 404, endpoints, abort, closeAllConnections
  const upstream = await startMockUpstream();
  const port = await getFreePort();
  const token = randomBytes(32).toString('hex');
  const syntheticAssets = {
    '/index.html': {
      mime: 'text/html; charset=utf-8',
      data: gzipSync(Buffer.from('<!doctype html><html><body>ThoughtDAG</body></html>')).toString('base64'),
    },
    '/assets/pdf.worker.min-test.mjs': {
      mime: 'application/octet-stream', // intentionally wrong input mime; bridge must force .mjs MIME
      data: gzipSync(Buffer.from('export default {};')).toString('base64'),
    },
  };

  let bridge = await startBridgeServer({ port, sessionToken: token, assets: syntheticAssets });
  const expectedHost = `127.0.0.1:${port}`;
  const expectedOrigin = `http://127.0.0.1:${port}`;

  try {
    // 3a. Static hosting, CSP, .mjs MIME, missing static asset 404
    const rootRes = await rawHttpRequest({
      port,
      path: '/',
      headers: { Host: expectedHost, 'Accept-Encoding': 'identity' },
    });
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers['content-security-policy'], 'frame-ancestors app://obsidian.md');
    assert.ok(rootRes.body.toString('utf8').includes('ThoughtDAG'));

    const mjsRes = await rawHttpRequest({
      port,
      path: '/assets/pdf.worker.min-test.mjs',
      headers: { Host: expectedHost },
    });
    assert.equal(mjsRes.status, 200);
    assert.equal(mjsRes.headers['content-type'], 'text/javascript; charset=utf-8');

    for (const missing of ['/covers/missing.png', '/tutorial/map.gif', '/assets/missing.css', '/assets/missing.js', '/assets/a.map']) {
      const r = await rawHttpRequest({ port, path: missing, headers: { Host: expectedHost } });
      assert.equal(r.status, 404, `${missing} must return 404`);
    }

    const spaRoute = await rawHttpRequest({ port, path: '/workspace', headers: { Host: expectedHost } });
    assert.equal(spaRoute.status, 200);
    assert.equal(spaRoute.headers['content-security-policy'], 'frame-ancestors app://obsidian.md');
    recordPass('Static hosting & CSP & MIME & 404', 'CSP frame-ancestors, .mjs MIME, missing ext 404');

    // 3b. 4-layer auth checks
    for (const badHost of ['evil.com', `localhost:${port}`, '127.0.0.1:9999']) {
      const r = await rawHttpRequest({ port, path: '/', headers: { Host: badHost } });
      assert.equal(r.status, 403, `Host ${badHost} must be 403`);
    }
    const badOrigin = await rawHttpRequest({
      port,
      path: '/api/models',
      headers: { Host: expectedHost, Origin: 'https://evil.example', 'X-ThoughtDAG-Token': token },
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.headers['access-control-allow-origin'], undefined);

    for (const ep of ['/api/models', '/api/tools', '/api/runtime-providers', '/api/probe-models', '/api/stream', '/api/claude']) {
      const noTok = await rawHttpRequest({ port, method: ep === '/api/models' || ep === '/api/tools' ? 'GET' : 'POST', path: ep, headers: { Host: expectedHost } });
      assert.equal(noTok.status, 401, `${ep} without token -> 401`);
      const badTok = await rawHttpRequest({
        port,
        method: ep === '/api/models' || ep === '/api/tools' ? 'GET' : 'POST',
        path: ep,
        headers: { Host: expectedHost, 'X-ThoughtDAG-Token': 'wrong-token' },
      });
      assert.equal(badTok.status, 401, `${ep} with wrong token -> 401`);
    }

    for (const excluded of ['/api/judge', '/api/fetch-url', '/oauth/openrouter', '/oauth/openrouter/code']) {
      const r = await rawHttpRequest({
        port,
        method: excluded.startsWith('/oauth') ? 'GET' : 'POST',
        path: excluded,
        headers: { Host: expectedHost, 'X-ThoughtDAG-Token': token },
      });
      assert.equal(r.status, 404, `${excluded} must not exist (404)`);
    }
    recordPass('Four-layer security & out-of-scope routes', 'Host/Origin 403, Token timingSafeEqual 401, no CORS *, no OAuth/Judge/fetch-url');

    // 3c. GET /api/tools
    const toolsRes = await fetch(`${expectedOrigin}/api/tools`, {
      headers: { 'X-ThoughtDAG-Token': token },
    });
    assert.equal(toolsRes.status, 200);
    assert.deepEqual(await toolsRes.json(), { mcpServers: [] });
    recordPass('GET /api/tools', '{ mcpServers: [] }');

    // 3d. POST /api/runtime-providers & GET /api/models (3-state vision)
    const regRes = await fetch(`${expectedOrigin}/api/runtime-providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': token },
      body: JSON.stringify({
        providers: [
          {
            name: 'Mock',
            baseURL: upstream.baseURL,
            apiKey: 'mock-key',
            models: [
              { id: 'v-true', vision: true },
              { id: 'v-false', vision: false },
              { id: 'v-unknown' },
            ],
          },
        ],
      }),
    });
    assert.equal(regRes.status, 200);
    const regJson = await regRes.json();
    const byId = Object.fromEntries(regJson.models.map((m) => [m.id, m]));
    assert.strictEqual(byId['v-true'].vision, true);
    assert.strictEqual(byId['v-false'].vision, false);
    assert.ok(!('vision' in byId['v-unknown']), 'undefined vision must remain omitted/undefined');

    const modelsGet = await fetch(`${expectedOrigin}/api/models`, {
      headers: { 'X-ThoughtDAG-Token': token },
    });
    assert.equal(modelsGet.status, 200);
    const modelsJson = await modelsGet.json();
    assert.equal(modelsJson.models.length, 3);
    assert.equal(modelsJson.capabilities.scholarSearch, false);
    recordPass('3-state vision & /api/models', 'true / false / undefined preserved');

    // 3e. POST /api/probe-models
    const probeRes = await fetch(`${expectedOrigin}/api/probe-models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': token },
      body: JSON.stringify({ baseURL: upstream.baseURL, apiKey: 'mock-key' }),
    });
    assert.equal(probeRes.status, 200);
    const probeJson = await probeRes.json();
    assert.equal(probeJson.models[0].id, 'gemini-2.5-flash');
    assert.equal(probeJson.models[0].vision, true);
    assert.equal(probeJson.models[0].contextLength, 1048576);
    assert.equal(probeJson.models[0].created, 1730000000);
    assert.equal(probeJson.models[1].id, 'plain-text-model');
    assert.equal(probeJson.models[1].vision, false);
    recordPass('POST /api/probe-models', 'models[] + data[], models/ stripped, metadata kept');

    // 3f. POST /api/stream (baseDirective, reasoning_content + reasoning, 50 MiB cap, Abort propagation)
    const streamRes = await fetch(`${expectedOrigin}/api/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': token },
      body: JSON.stringify({
        model: 'v-unknown',
        messages: [{ role: 'user', content: 'Say hi' }],
      }),
    });
    assert.equal(streamRes.status, 200);
    const sseText = await streamRes.text();
    assert.ok(sseText.includes('"reasoning":"step1 "'), 'reasoning_content forwarded');
    assert.ok(sseText.includes('"reasoning":"step2"'), 'reasoning forwarded');
    assert.ok(sseText.includes('"text":"hello "') && sseText.includes('"text":"world"'), 'text streamed');
    assert.ok(sseText.includes('data: [DONE]'));
    const sysMsg = upstream.getLastBody()?.messages?.[0];
    assert.equal(sysMsg?.role, 'system');
    assert.ok(String(sysMsg?.content).includes('[Note]'), 'baseDirective injected into system message');

    // 50 MiB limit check via Content-Length
    const hugeRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/stream',
      headers: {
        Host: expectedHost,
        'X-ThoughtDAG-Token': token,
        'Content-Type': 'application/json',
        'Content-Length': String(51 * 1024 * 1024),
      },
    });
    assert.equal(hugeRes.status, 413);

    // 50 MiB limit check via streaming Transfer-Encoding: chunked (no Content-Length)
    const chunkedRes = await new Promise((resolveChunked, rejectChunked) => {
      let done = false;
      let resReceived = false;
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/stream',
          headers: {
            Host: expectedHost,
            'X-ThoughtDAG-Token': token,
            'Content-Type': 'application/json',
            'Transfer-Encoding': 'chunked',
          },
        },
        (res) => {
          resReceived = true;
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            if (!done) {
              done = true;
              resolveChunked({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            }
          });
          res.on('error', (err) => {
            if (!done) {
              done = true;
              rejectChunked(err);
            }
          });
        },
      );
      req.on('error', (err) => {
        if (!done && !resReceived) {
          done = true;
          rejectChunked(err);
        }
      });
      const oneMiB = Buffer.alloc(1024 * 1024, 0x61);
      let sent = 0;
      const pump = () => {
        while (!done && !resReceived && !req.destroyed && sent < 52) {
          sent++;
          if (!req.write(oneMiB)) {
            req.once('drain', pump);
            return;
          }
        }
        if (!done && !resReceived && !req.writableEnded) {
          req.end();
        }
      };
      pump();
    });
    assert.equal(chunkedRes.status, 413);
    assert.ok(chunkedRes.body.includes('50 MiB'), `Expected 50 MiB error, got: ${chunkedRes.body}`);
    const afterChunkedTools = await fetch(`${expectedOrigin}/api/tools`, {
      headers: { 'X-ThoughtDAG-Token': token },
    });
    assert.equal(afterChunkedTools.status, 200, 'Bridge must remain healthy after chunked 413');

    // Abort propagation check
    upstream.resetSlow();
    const ac = new AbortController();
    const slowPromise = fetch(`${expectedOrigin}/api/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': token },
      body: JSON.stringify({
        model: 'v-unknown',
        messages: [{ role: 'user', content: 'SLOW_STREAM' }],
      }),
      signal: ac.signal,
    }).catch(() => {});
    await upstream.waitForSlowStart();
    const beforeAbort = upstream.getAbortedCount();
    ac.abort();
    await slowPromise;
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(upstream.getAbortedCount() > beforeAbort, 'client abort must cancel upstream request');
    recordPass('POST /api/stream', 'baseDirective, dual reasoning, 50MiB 413, abort propagation');

    // 3g. POST /api/claude + OpenRouter :online & fast: true fallback via OpenRouter-tagged baseURL on mock server
    // Spin up a tiny HTTP->openrouter alias check using a local server with 'openrouter.ai' in path
    const orBase = `http://127.0.0.1:${upstream.port}/openrouter.ai/v1`;
    // Note: upstream routes '/v1/...', so check baseDirective on regular /api/claude AND verify OpenRouter :online + fast:true via dedicated local server with /openrouter.ai/ path prefix
    const claudeRes = await fetch(`${expectedOrigin}/api/claude`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': token },
      body: JSON.stringify({
        model: 'v-unknown',
        messages: [{ role: 'user', content: 'Summarize' }],
        fast: true,
      }),
    });
    assert.equal(claudeRes.status, 200);
    const claudeJson = await claudeRes.json();
    assert.equal(claudeJson.text, 'background summary ok');
    assert.ok(String(upstream.getLastBody()?.messages?.[0]?.content).includes('[Note]'), 'baseDirective on /api/claude');

    // Dedicated mock path test for isOpenRouterURL (`http://127.0.0.1:<port>/openrouter.ai/v1`)
    const orMockHits = { claude: 0, onlineEmpty: 0, plainFallback: 0 };
    const orServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (!body.stream) {
        orMockHits.claude++;
        if (body.reasoning?.enabled === false) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Reasoning mandatory' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'fast-fallback-ok' } }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (String(body.model).endsWith(':online')) {
        orMockHits.onlineEmpty++;
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      orMockHits.plainFallback++;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'plain-after-empty-online' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const orPort = await new Promise((r) => orServer.listen(0, '127.0.0.1', () => r(orServer.address().port)));
    const orProvider = {
      name: 'OpenRouterMock',
      baseURL: `http://127.0.0.1:${orPort}/openrouter.ai/v1`,
      apiKey: 'mock-or-key',
      models: [{ id: 'anthropic/claude-test', vision: true }],
    };

    try {
      const fast1 = await fetch(`${expectedOrigin}/api/claude`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': token },
        body: JSON.stringify({
          model: 'anthropic/claude-test',
          messages: [{ role: 'user', content: 'classify' }],
          providers: [orProvider],
          fast: true,
        }),
      });
      assert.equal(fast1.status, 200);
      assert.equal((await fast1.json()).text, 'fast-fallback-ok');
      assert.equal(orMockHits.claude, 2, 'First fast refusal retries once with reasoning enabled');

      const fast2 = await fetch(`${expectedOrigin}/api/claude`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': token },
        body: JSON.stringify({
          model: 'anthropic/claude-test',
          messages: [{ role: 'user', content: 'classify again' }],
          providers: [orProvider],
          fast: true,
        }),
      });
      assert.equal(fast2.status, 200);
      assert.equal(orMockHits.claude, 3, 'Cached refusal skips quiet request on 2nd call');

      const onlineStream = await fetch(`${expectedOrigin}/api/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': token },
        body: JSON.stringify({
          model: 'anthropic/claude-test',
          messages: [{ role: 'user', content: 'search test' }],
          providers: [orProvider],
          webSearch: true,
        }),
      });
      assert.equal(onlineStream.status, 200);
      const onlineText = await onlineStream.text();
      assert.ok(onlineText.includes('"gatewaySearch":true'));
      assert.ok(onlineText.includes('plain-after-empty-online'));
      assert.equal(orMockHits.onlineEmpty, 1);
      assert.equal(orMockHits.plainFallback, 1);
    } finally {
      orServer.closeAllConnections?.();
      await new Promise((r) => orServer.close(r));
    }
    void orBase;
    recordPass('OpenRouter :online & fast:true fallbacks', 'empty :online retried plain; quiet 400 retried & cached');

    // 3h-pre1. SSE { error } frame must NOT trigger :online fallback retry or duplicate "Model produced no text"
    {
      let sseErrHits = 0;
      const errOrServer = http.createServer(async (req, res) => {
        for await (const _ of req) { /* drain */ }
        sseErrHits++;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ error: { message: 'Upstream quota exhausted' } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
      const errOrPort = await new Promise((r) => errOrServer.listen(0, '127.0.0.1', () => r(errOrServer.address().port)));

      let plainErrHits = 0;
      const errPlainServer = http.createServer(async (req, res) => {
        for await (const _ of req) { /* drain */ }
        plainErrHits++;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ error: 'Bad gateway stream' })}\n\n`);
        res.end();
      });
      const errPlainPort = await new Promise((r) => errPlainServer.listen(0, '127.0.0.1', () => r(errPlainServer.address().port)));

      try {
        const parseSsePayloads = (raw) =>
          raw
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim())
            .filter((d) => d && d !== '[DONE]')
            .map((d) => JSON.parse(d));

        const errOrRes = await fetch(`${expectedOrigin}/api/stream`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': token },
          body: JSON.stringify({
            model: 'anthropic/claude-err',
            messages: [{ role: 'user', content: 'trigger sse error' }],
            providers: [
              {
                name: 'OpenRouterErrMock',
                baseURL: `http://127.0.0.1:${errOrPort}/openrouter.ai/v1`,
                apiKey: 'mock-or-key',
                models: [{ id: 'anthropic/claude-err' }],
              },
            ],
            webSearch: true,
          }),
        });
        assert.equal(errOrRes.status, 200);
        const errOrEvents = parseSsePayloads(await errOrRes.text());
        const errOrErrors = errOrEvents.filter((e) => typeof e.error === 'string');
        assert.equal(sseErrHits, 1, 'SSE { error } must NOT retry plain model without :online');
        assert.equal(errOrErrors.length, 1, `Expected strictly 1 error event, got: ${JSON.stringify(errOrEvents)}`);
        assert.equal(errOrErrors[0].error, 'Upstream quota exhausted');

        const errPlainRes = await fetch(`${expectedOrigin}/api/stream`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': token },
          body: JSON.stringify({
            model: 'plain-err',
            messages: [{ role: 'user', content: 'trigger plain sse error' }],
            providers: [
              {
                name: 'PlainErrMock',
                baseURL: `http://127.0.0.1:${errPlainPort}/v1`,
                apiKey: 'mock-key',
                models: [{ id: 'plain-err' }],
              },
            ],
          }),
        });
        assert.equal(errPlainRes.status, 200);
        const errPlainEvents = parseSsePayloads(await errPlainRes.text());
        const errPlainErrors = errPlainEvents.filter((e) => typeof e.error === 'string');
        assert.equal(plainErrHits, 1);
        assert.equal(errPlainErrors.length, 1, `Expected strictly 1 error event, got: ${JSON.stringify(errPlainEvents)}`);
        assert.equal(errPlainErrors[0].error, 'Bad gateway stream');
      } finally {
        errOrServer.closeAllConnections?.();
        errPlainServer.closeAllConnections?.();
        await Promise.all([
          new Promise((r) => errOrServer.close(r)),
          new Promise((r) => errPlainServer.close(r)),
        ]);
      }
      recordPass('SSE { error } frame handling', 'no :online fallback retry and no duplicate "Model produced no text"');
    }

    // 3h-pre2. nodeFetch cross-origin 30x redirect strips Authorization & Cookie (same-origin preserves)
    {
      const seenB = [];
      let seenSameOriginAuth = null;
      const serverB = http.createServer(async (req, res) => {
        for await (const _ of req) { /* drain */ }
        seenB.push({
          method: req.method,
          url: req.url,
          authorization: req.headers.authorization,
          cookie: req.headers.cookie,
        });
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'redirected-model' }] }));
          return;
        }
        if (req.url === '/v1/chat/completions') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'redirect-ok' } }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
      const portB = await new Promise((r) => serverB.listen(0, '127.0.0.1', () => r(serverB.address().port)));

      const serverA = http.createServer(async (req, res) => {
        for await (const _ of req) { /* drain */ }
        if (req.url === '/v1/models') {
          res.writeHead(302, { Location: `http://127.0.0.1:${portB}/v1/models` });
          res.end();
          return;
        }
        if (req.url === '/v1/chat/completions') {
          res.writeHead(307, { Location: `http://127.0.0.1:${portB}/v1/chat/completions` });
          res.end();
          return;
        }
        if (req.url === '/same-start') {
          res.writeHead(302, { Location: '/same-end' });
          res.end();
          return;
        }
        if (req.url === '/same-end') {
          seenSameOriginAuth = req.headers.authorization ?? null;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ auth: seenSameOriginAuth }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      const portA = await new Promise((r) => serverA.listen(0, '127.0.0.1', () => r(serverA.address().port)));

      try {
        const probeRedirectRes = await fetch(`${expectedOrigin}/api/probe-models`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': token },
          body: JSON.stringify({ baseURL: `http://127.0.0.1:${portA}/v1`, apiKey: 'secret-token' }),
        });
        assert.equal(probeRedirectRes.status, 200);
        assert.equal((await probeRedirectRes.json()).models[0].id, 'redirected-model');
        assert.equal(seenB.at(-1)?.authorization, undefined, '302 cross-origin probe must strip Authorization');

        const streamRedirectRes = await fetch(`${expectedOrigin}/api/stream`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': token },
          body: JSON.stringify({
            model: 'redir-model',
            messages: [{ role: 'user', content: 'redirect stream test' }],
            providers: [
              {
                name: 'RedirMock',
                baseURL: `http://127.0.0.1:${portA}/v1`,
                apiKey: 'secret-token',
                models: [{ id: 'redir-model' }],
              },
            ],
          }),
        });
        assert.equal(streamRedirectRes.status, 200);
        const streamRedirectText = await streamRedirectRes.text();
        assert.ok(streamRedirectText.includes('redirect-ok'));
        assert.equal(seenB.at(-1)?.authorization, undefined, '307 cross-origin POST must strip Authorization');

        assert.equal(typeof providersMod.nodeFetch, 'function', 'nodeFetch must be exported for direct redirect checks');
        const directCross = await providersMod.nodeFetch(`http://127.0.0.1:${portA}/v1/models`, {
          headers: { Authorization: 'Bearer secret-token', Cookie: 'sid=123' },
        });
        assert.equal(directCross.status, 200);
        await directCross.text();
        assert.equal(seenB.at(-1)?.authorization, undefined, 'Cross-origin 302 must strip Authorization');
        assert.equal(seenB.at(-1)?.cookie, undefined, 'Cross-origin 302 must strip Cookie');

        const directSame = await providersMod.nodeFetch(`http://127.0.0.1:${portA}/same-start`, {
          headers: { Authorization: 'Bearer secret-token' },
        });
        assert.equal(directSame.status, 200);
        assert.equal((await directSame.json()).auth, 'Bearer secret-token', 'Same-origin 302 must preserve Authorization');
      } finally {
        serverA.closeAllConnections?.();
        serverB.closeAllConnections?.();
        await Promise.all([
          new Promise((r) => serverA.close(r)),
          new Promise((r) => serverB.close(r)),
        ]);
      }
      recordPass('nodeFetch 30x cross-origin header stripping', 'Authorization & Cookie stripped cross-origin, preserved same-origin');
    }

    // 3h-pre3. Upstream timeout vs client abort distinction in streamChatCompletion
    {
      const openSockets = new Set();
      const hangServer = http.createServer(async (req, res) => {
        for await (const _ of req) { /* drain */ }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial ' } }] })}\n\n`);
      });
      hangServer.on('connection', (sock) => {
        openSockets.add(sock);
        sock.on('close', () => openSockets.delete(sock));
      });
      const hangPort = await new Promise((r) => hangServer.listen(0, '127.0.0.1', () => r(hangServer.address().port)));
      const hangTarget = {
        provider: {
          name: 'HangMock',
          baseURL: `http://127.0.0.1:${hangPort}/v1`,
          apiKey: '',
          models: [{ id: 'hang-model' }],
        },
        model: { id: 'hang-model' },
      };

      try {
        const timeoutEvents = [];
        const nonAbortedAc = new AbortController();
        await assert.rejects(
          () =>
            providersMod.streamChatCompletion({
              target: hangTarget,
              messages: [{ role: 'user', content: 'hang' }],
              images: [],
              signal: nonAbortedAc.signal,
              writeEvent: (ev) => timeoutEvents.push(ev),
              timeoutMs: 120,
            }),
          (err) => err instanceof providersMod.HttpError && err.status === 504 && /timed out/i.test(err.message),
          'Upstream stream timeout must reject with HttpError 504 instead of silent completion',
        );

        const clientAbortEvents = [];
        const clientAc = new AbortController();
        const abortTimer = setTimeout(() => clientAc.abort(), 60);
        try {
          await providersMod.streamChatCompletion({
            target: hangTarget,
            messages: [{ role: 'user', content: 'client abort' }],
            images: [],
            signal: clientAc.signal,
            writeEvent: (ev) => clientAbortEvents.push(ev),
            timeoutMs: 5000,
          });
        } finally {
          clearTimeout(abortTimer);
        }
        assert.equal(
          clientAbortEvents.filter((e) => 'error' in e).length,
          0,
          `Client abort must not emit error events, got: ${JSON.stringify(clientAbortEvents)}`,
        );
      } finally {
        for (const s of openSockets) s.destroy();
        hangServer.closeAllConnections?.();
        await new Promise((r) => hangServer.close(r));
      }
      recordPass('Upstream timeout vs client abort', '504 HttpError on upstream timeout; clean exit on client abort');
    }

    // 3h. Synchronous stop() + closeAllConnections() millisecond rebind under open SSE
    upstream.resetSlow();
    const keepAliveReq = fetch(`${expectedOrigin}/api/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': token },
      body: JSON.stringify({
        model: 'v-unknown',
        messages: [{ role: 'user', content: 'SLOW_STREAM' }],
      }),
    }).catch(() => {});
    await upstream.waitForSlowStart();

    const t0 = performance.now();
    bridge.stop();
    // Rebind the EXACT same port immediately
    const rebindOk = await new Promise((resolveBind, rejectBind) => {
      const testSrv = net.createServer();
      testSrv.once('error', rejectBind);
      testSrv.listen(port, '127.0.0.1', () => {
        testSrv.close(() => resolveBind(true));
      });
    });
    const elapsedMs = Math.round(performance.now() - t0);
    await keepAliveReq;
    assert.equal(rebindOk, true);
    assert.ok(elapsedMs < 1000, `rebind took ${elapsedMs}ms`);
    bridge = null;
    recordPass('Synchronous stop & closeAllConnections rebind', `rebound port ${port} in ${elapsedMs}ms while stream was open`);

    // 3i. EADDRINUSE refusal (never silently slide to another port)
    const occupiedPort = await getFreePort();
    const blockerSrv = net.createServer();
    await new Promise((r) => blockerSrv.listen(occupiedPort, '127.0.0.1', r));
    try {
      await assert.rejects(
        () => startBridgeServer({ port: occupiedPort, sessionToken: token, assets: syntheticAssets }),
        (err) => err && err.code === 'EADDRINUSE',
        'startBridgeServer must reject with EADDRINUSE when port is already occupied',
      );
    } finally {
      await new Promise((r) => blockerSrv.close(r));
    }
    recordPass('Port EADDRINUSE refusal (bridge server)', `rejected occupied port ${occupiedPort} without silent fallback`);
  } finally {
    bridge?.stop();
    await upstream.close();
  }

  // 4. Verify real built dist/ 3-file output & production CJS bundle behavior
  const distDir = resolve(obsidianDir, 'dist');
  assert.ok(existsSync(distDir), 'obsidian/dist must exist before verify');
  const distFiles = readdirSync(distDir).sort();
  assert.deepEqual(distFiles, ['main.js', 'manifest.json', 'styles.css'], 'obsidian/dist must have strictly 3 files');

  const manifest = JSON.parse(readFileSync(resolve(distDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.id, 'thoughtdag');
  assert.equal(manifest.author, 'Xia Chen');
  assert.equal(manifest.isDesktopOnly, true);

  // Load real dist/main.js with lightweight Obsidian mock to test real inline SPA + unload port release
  const Module = requireFromRepo('node:module');
  const origLoad = Module._load;
  const distPort = await getFreePort();
  let savedData = { port: distPort };
  const notices = [];
  const viewFactories = new Map();
  class MockPlugin {
    constructor(app) { this.app = app; }
    async loadData() { return savedData; }
    async saveData(d) { savedData = d; }
    registerView(type, factory) { viewFactories.set(type, factory); }
    registerEvent() {}
    addRibbonIcon() {}
    addCommand() {}
    addSettingTab() {}
  }
  class MockItemView {
    constructor(leaf) {
      this.leaf = leaf;
      this.app = leaf.app;
      this.contentEl = leaf.contentEl;
    }
    registerEvent() {}
  }
  class MockSettingTab {}
  class MockSetting {
    setName() { return this; }
    setDesc() { return this; }
    setHeading() { return this; }
    addText(cb) { cb?.({ inputEl: { type: 'text' }, setPlaceholder() { return this; }, setValue() { return this; }, onChange() { return this; } }); return this; }
    addButton(cb) { cb?.({ buttonEl: { dataset: {} }, setButtonText() { return this; }, setCta() { return this; }, onClick() { return this; } }); return this; }
    addToggle(cb) { cb?.({ setValue() { return this; }, onChange() { return this; } }); return this; }
    addDropdown(cb) { cb?.({ addOption() { return this; }, setValue() { return this; }, onChange() { return this; } }); return this; }
  }
  class MockNotice { constructor(msg) { notices.push(String(msg)); } }
  class MockTFile {}
  class MockTFolder {}

  Module._load = function (request, parent, isMain) {
    if (request === 'obsidian') {
      return {
        Plugin: MockPlugin,
        ItemView: MockItemView,
        PluginSettingTab: MockSettingTab,
        Setting: MockSetting,
        Notice: MockNotice,
        TFile: MockTFile,
        TFolder: MockTFolder,
      };
    }
    return origLoad.apply(this, arguments);
  };

  try {
    const tmpMainCjs = resolve(tmpWork, 'main.cjs');
    copyFileSync(resolve(distDir, 'main.js'), tmpMainCjs);
    const loaded = requireFromRepo(tmpMainCjs);
    const PluginClass = loaded.default ?? loaded;
    const plugin = new PluginClass({
      appId: 'verify-app',
      vault: { getName: () => 'verify-vault', adapter: {} },
      workspace: { on: () => ({}), getLeavesOfType: () => [] },
    });
    await plugin.onload();
    const info = plugin.getBridgeInfo();
    assert.ok(info && info.port === distPort);

    const htmlRes = await fetch(info.url);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('content-security-policy'), 'frame-ancestors app://obsidian.md');
    const html = await htmlRes.text();
    assert.ok(html.includes('<div id="root">'), 'Real built index.html served');

    // Verify real built pdf.worker .mjs asset MIME
    const workerMatch = html.match(/pdf\.worker[^"']+\.mjs/) || (() => {
      const jsSrc = readFileSync(resolve(distDir, 'main.js'), 'utf8');
      return jsSrc.match(/\/assets\/pdf\.worker\.min-[A-Za-z0-9_-]+\.mjs/);
    })();
    if (workerMatch) {
      const workerPath = workerMatch[0].startsWith('/') ? workerMatch[0] : `/assets/${workerMatch[0]}`;
      const wRes = await fetch(`${info.url}${workerPath}`);
      assert.equal(wRes.status, 200);
      assert.equal(wRes.headers.get('content-type'), 'text/javascript; charset=utf-8');
    }

    // Verify pruned asset returns 404
    const prunedRes = await fetch(`${info.url}/covers/cover-cut-edge.png`);
    assert.equal(prunedRes.status, 404);

    plugin.onunload();
    const reboundDist = await new Promise((resolveBind, rejectBind) => {
      const s = net.createServer();
      s.once('error', rejectBind);
      s.listen(distPort, '127.0.0.1', () => s.close(() => resolveBind(true)));
    });
    assert.equal(reboundDist, true);
    recordPass('Production 3-file dist/main.js smoke', `loaded real bundle, served SPA + worker .mjs, 404 pruned cover, released port ${distPort}`);

    // EADDRINUSE refusal at ThoughtDAGPlugin layer (no silent fallback port)
    const pluginOccupiedPort = await getFreePort();
    const pluginBlocker = net.createServer();
    await new Promise((r) => pluginBlocker.listen(pluginOccupiedPort, '127.0.0.1', r));
    try {
      savedData = { port: pluginOccupiedPort };
      notices.length = 0;
      const occupiedPlugin = new PluginClass({
        appId: 'verify-app-occupied',
        vault: { getName: () => 'verify-vault', adapter: {} },
        workspace: { on: () => ({}), getLeavesOfType: () => [] },
      });
      await occupiedPlugin.onload();
      assert.equal(occupiedPlugin.getBridgeInfo(), null, 'Plugin must refuse silent fallback when configured port is in use');
      assert.equal(occupiedPlugin.settings.port, pluginOccupiedPort, 'Persisted port must remain untouched');
      const errMsg = occupiedPlugin.getBridgeError() || '';
      assert.ok(
        errMsg.includes(String(pluginOccupiedPort)) && /already in use|已被占用/.test(errMsg),
        `Expected localized EADDRINUSE message, got: ${errMsg}`,
      );
      assert.ok(notices.some((n) => n.includes(String(pluginOccupiedPort))), `Expected Notice mentioning port ${pluginOccupiedPort}, got: ${JSON.stringify(notices)}`);
      occupiedPlugin.onunload();
      recordPass('Port EADDRINUSE refusal (ThoughtDAGPlugin)', `refused silent port slide for occupied port ${pluginOccupiedPort}`);
    } finally {
      await new Promise((r) => pluginBlocker.close(r));
    }

    // Regression check: restartBridge() flushes old-origin iframe BEFORE stopping old bridge
    {
      const restartPort1 = await getFreePort();
      const restartPort2 = await getFreePort();
      savedData = { port: restartPort1 };
      viewFactories.clear();

      const savedGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        ResizeObserver: globalThis.ResizeObserver,
        requestAnimationFrame: globalThis.requestAnimationFrame,
      };

      const windowListeners = new Map();
      const docListeners = new Map();
      const cssListeners = new Set();
      const createdIframes = [];
      const flushCalls = [];
      const contentWinListeners = new Map();
      const contentDocListeners = new Map();
      const postedMessages = [];
      let darkMode = false;

      const contentWin = {
        addEventListener: (t, fn) => {
          if (!contentWinListeners.has(t)) contentWinListeners.set(t, new Set());
          contentWinListeners.get(t).add(fn);
        },
        removeEventListener: (t, fn) => contentWinListeners.get(t)?.delete(fn),
        setTimeout: (...args) => setTimeout(...args),
        clearTimeout: (id) => clearTimeout(id),
      };
      const contentDoc = {
        visibilityState: 'visible',
        body: { classList: { contains: (c) => darkMode && c === 'theme-dark' } },
        addEventListener: (t, fn) => {
          if (!contentDocListeners.has(t)) contentDocListeners.set(t, new Set());
          contentDocListeners.get(t).add(fn);
        },
        removeEventListener: (t, fn) => contentDocListeners.get(t)?.delete(fn),
      };
      const dispatchViewEvent = (type, ev = {}) => {
        for (const fn of [...(contentWinListeners.get(type) ?? [])]) fn(ev);
      };

      const makeMockEl = (tag) => {
        const listeners = new Map();
        const classes = new Set();
        const el = {
          tagName: tag.toUpperCase(),
          clientWidth: 800,
          clientHeight: 600,
          dataset: {},
          style: {},
          win: contentWin,
          doc: contentDoc,
          classList: {
            add: (...cs) => cs.forEach((c) => classes.add(c)),
            remove: (...cs) => cs.forEach((c) => classes.delete(c)),
            contains: (c) => classes.has(c),
          },
          setAttribute: () => {},
          addEventListener: (type, fn) => {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(fn);
          },
          removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
          dispatchEvent: (type, ev = {}) => {
            for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
          },
          empty: () => {},
          addClass: (c) => classes.add(c),
          createDiv: (opts = {}) => {
            const child = makeMockEl('div');
            if (opts.cls) opts.cls.split(/\s+/).filter(Boolean).forEach((c) => child.addClass(c));
            return child;
          },
          createEl: (childTag, opts = {}) => {
            const child = makeMockEl(childTag);
            if (opts.cls) opts.cls.split(/\s+/).filter(Boolean).forEach((c) => child.addClass(c));
            return child;
          },
          getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
        };
        if (tag === 'iframe') {
          let srcVal = '';
          let iframeOrigin = '';
          const cw = {
            postMessage: (msg, targetOrigin) => {
              postedMessages.push({ msg, targetOrigin });
              if (msg?.type === 'thoughtdag:flush') {
                flushCalls.push({
                  msg,
                  targetOrigin,
                  iframeOrigin,
                  bridgePortAtFlush: restartPlugin.getBridgeInfo()?.port ?? null,
                });
                // Simulate Chromium's targetOrigin gate: drop cross-origin postMessage silently
                if (targetOrigin === iframeOrigin) {
                  queueMicrotask(() => {
                    for (const fn of contentWinListeners.get('message') ?? []) {
                      fn({ source: cw, origin: iframeOrigin, data: { type: 'thoughtdag:flushed', id: msg.id } });
                    }
                  });
                }
              }
            },
          };
          Object.defineProperty(el, 'src', {
            get: () => srcVal,
            set: (val) => {
              srcVal = String(val);
              iframeOrigin = new URL(srcVal).origin;
            },
          });
          el.contentWindow = cw;
          createdIframes.push(el);
        }
        return el;
      };

      const dispatchWinMessage = (ev) => {
        for (const fn of [...(contentWinListeners.get('message') ?? [])]) fn(ev);
      };

      globalThis.window = {
        addEventListener: (t, fn) => {
          if (!windowListeners.has(t)) windowListeners.set(t, new Set());
          windowListeners.get(t).add(fn);
        },
        removeEventListener: (t, fn) => windowListeners.get(t)?.delete(fn),
        setTimeout: (...args) => setTimeout(...args),
        clearTimeout: (id) => clearTimeout(id),
      };
      globalThis.document = {
        visibilityState: 'visible',
        body: { classList: { contains: () => false } },
        addEventListener: (t, fn) => {
          if (!docListeners.has(t)) docListeners.set(t, new Set());
          docListeners.get(t).add(fn);
        },
        removeEventListener: (t, fn) => docListeners.get(t)?.delete(fn),
      };
      globalThis.ResizeObserver = class {
        observe() {}
        disconnect() {}
      };
      globalThis.requestAnimationFrame = (cb) => {
        queueMicrotask(cb);
        return 1;
      };

      let restartPlugin;
      try {
        const leaves = [];
        const mockApp = {
          appId: 'verify-app-restart',
          vault: { getName: () => 'verify-vault', adapter: {} },
          workspace: {
            on: (evt, fn) => {
              if (evt === 'css-change') cssListeners.add(fn);
              return { evt, fn };
            },
            offref: (ref) => {
              if (ref?.evt === 'css-change') cssListeners.delete(ref.fn);
            },
            getLeavesOfType: (type) => (type === 'thoughtdag-canvas' ? leaves : []),
          },
        };
        restartPlugin = new PluginClass(mockApp);
        await restartPlugin.onload();
        const factory = viewFactories.get('thoughtdag-canvas');
        assert.equal(typeof factory, 'function', 'ThoughtDAG view factory must be registered');
        const leaf = { app: mockApp, contentEl: makeMockEl('div'), view: null };
        const view = factory(leaf);
        leaf.view = view;
        leaves.push(leaf);

        await view.onOpen();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(createdIframes.length, 1);
        const firstIframe = createdIframes[0];
        assert.equal(new URL(firstIframe.src).origin, `http://127.0.0.1:${restartPort1}`);
        dispatchWinMessage({
          source: firstIframe.contentWindow,
          origin: `http://127.0.0.1:${restartPort1}`,
          data: { type: 'thoughtdag:ready' },
        });
        assert.equal((contentWinListeners.get('message')?.size ?? 0), 1, 'view must receive thoughtdag:ready from its own window');
        assert.equal((windowListeners.get('message')?.size ?? 0), 0, 'message listener must not attach to the global window');
        assert.equal((contentDocListeners.get('visibilitychange')?.size ?? 0), 1, 'visibilitychange must be scoped to the view document');
        for (const type of ['dragstart', 'dragenter', 'dragover', 'dragend', 'blur', 'keydown', 'pointermove']) {
          assert.equal((windowListeners.get(type)?.size ?? 0), 0, `${type} listener must not attach to the global window`);
        }

        restartPlugin.settings.port = restartPort2;
        await restartPlugin.restartBridge();
        await new Promise((r) => setTimeout(r, 20));

        assert.equal(flushCalls.length, 1, 'restartBridge must flush open view once');
        assert.equal(
          flushCalls[0].targetOrigin,
          `http://127.0.0.1:${restartPort1}`,
          'Flush targetOrigin must match the mounted old-port iframe origin',
        );
        assert.equal(
          flushCalls[0].bridgePortAtFlush,
          restartPort1,
          'Old bridge must still be running during view.onClose() flush before stop()',
        );
        assert.equal(restartPlugin.getBridgeInfo()?.port, restartPort2);
        assert.equal(createdIframes.length, 2, 'View must reopen on new bridge');
        assert.equal(new URL(createdIframes[1].src).origin, `http://127.0.0.1:${restartPort2}`);
        assert.equal(cssListeners.size, 1, 'css-change listener must not leak across restart');
        assert.equal((contentWinListeners.get('message')?.size ?? 0), 1, 'reopened view must re-attach message listener in its own window');
        assert.equal((contentDocListeners.get('visibilitychange')?.size ?? 0), 1, 'reopened view must re-attach visibilitychange listener');
        for (const type of ['dragstart', 'dragenter', 'dragover', 'dragend', 'blur', 'keydown', 'pointermove']) {
          assert.equal((contentWinListeners.get(type)?.size ?? 0), 1, `${type} listener must be scoped to the view window`);
        }

        const secondIframe = createdIframes[1];
        dispatchWinMessage({
          source: secondIframe.contentWindow,
          origin: `http://127.0.0.1:${restartPort2}`,
          data: { type: 'thoughtdag:ready' },
        });

        // Theme switching in the floating window reaches the iframe through the view window.
        darkMode = true;
        for (const fn of [...cssListeners]) fn();
        assert.ok(
          postedMessages.some((p) => p.msg?.type === 'thoughtdag:theme' && p.msg.theme === 'dark'),
          'css-change must post the theme through the view window',
        );
        darkMode = false;

        // Drag a Markdown note from the view window into the floating window.
        const mdFile = new MockTFile();
        mdFile.extension = 'md';
        mdFile.basename = 'Dropped';
        mdFile.path = 'Dropped.md';
        mdFile.name = 'Dropped.md';
        mdFile.stat = { mtime: 1 };
        mockApp.dragManager = { draggable: { type: 'file', file: mdFile } };
        mockApp.vault.cachedRead = async () => '# Dropped\n\nBody.';
        const overlay = view.overlay;
        assert.ok(overlay, 'view overlay exists');
        dispatchViewEvent('dragenter', { preventDefault() {} });
        assert.ok(overlay.classList.contains('is-active'), 'dragenter in the view window must show the drop overlay');
        overlay.dispatchEvent('drop', {
          preventDefault() {},
          stopPropagation() {},
          clientX: 12,
          clientY: 34,
          dataTransfer: {},
        });
        await new Promise((r) => setTimeout(r, 10));
        const dropMsg = postedMessages.find((p) => p.msg?.type === 'thoughtdag:drop-note');
        assert.ok(dropMsg, 'dropping a .md note in the view window must post thoughtdag:drop-note');
        assert.equal(dropMsg.msg.title, 'Dropped');
        assert.equal(dropMsg.msg.path, 'Dropped.md');
        assert.ok(!overlay.classList.contains('is-active'), 'drop must dismiss the overlay');

        dispatchViewEvent('dragenter', { preventDefault() {} });
        assert.ok(overlay.classList.contains('is-active'), 'second dragenter must re-arm the overlay');
        dispatchViewEvent('keydown', { key: 'Escape' });
        assert.ok(!overlay.classList.contains('is-active'), 'Escape must dismiss the drop overlay');

        await view.onClose();
        assert.equal((contentWinListeners.get('message')?.size ?? 0), 0, 'onClose must remove the message listener');
        assert.equal((contentDocListeners.get('visibilitychange')?.size ?? 0), 0, 'onClose must remove the visibilitychange listener');
        for (const type of ['dragstart', 'dragenter', 'dragover', 'dragend', 'blur', 'keydown', 'pointermove']) {
          assert.equal((contentWinListeners.get(type)?.size ?? 0), 0, `onClose must remove the ${type} listener`);
        }

        const oldPortFree = await new Promise((resolveBind, rejectBind) => {
          const s = net.createServer();
          s.once('error', rejectBind);
          s.listen(restartPort1, '127.0.0.1', () => s.close(() => resolveBind(true)));
        });
        assert.equal(oldPortFree, true, `Old port ${restartPort1} must be released after restart`);

        const newRes = await fetch(`http://127.0.0.1:${restartPort2}/`);
        assert.equal(newRes.status, 200);
        recordPass('restartBridge() flush ordering & mountedOrigin', `flushed ${restartPort1} before switching to ${restartPort2}`);
      } finally {
        await restartPlugin?.onunload?.();
        for (const [k, v] of Object.entries(savedGlobals)) {
          if (v === undefined) delete globalThis[k];
          else globalThis[k] = v;
        }
      }
    }
  } finally {
    Module._load = origLoad;
  }

  // 5. Knowledge deep-module TDD verification (vertical slices)
  // 5a. Slice 1: path-guard security (traversal, absolute paths, .obsidian/.trash, symlink/junction escape, safe filename)
  {
    const pgBundle = resolve(tmpWork, 'path-guard.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/path-guard.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: pgBundle,
      logLevel: 'warning',
    });
    const { normalizeVaultRelPath, assertWithinVaultRoot, sanitizeNoteFileName } = await import(pathToFileURL(pgBundle).href);

    assert.equal(normalizeVaultRelPath('02_Zettelkasten\\My Note.md'), '02_Zettelkasten/My Note.md');
    assert.throws(() => normalizeVaultRelPath('../secret.md'), /Invalid vault path|traversal/i);
    assert.throws(() => normalizeVaultRelPath('01_Inbox/../../secret.md'), /Invalid vault path|traversal/i);
    assert.throws(() => normalizeVaultRelPath('/etc/passwd'), /Invalid vault path|absolute/i);
    assert.throws(() => normalizeVaultRelPath('C:\\Windows\\win.ini'), /Invalid vault path|absolute/i);
    assert.throws(() => normalizeVaultRelPath('.obsidian/app.json'), /Restricted/i);
    assert.throws(() => normalizeVaultRelPath('sub/.Obsidian/plugins/x.js'), /Restricted/i);
    assert.throws(() => normalizeVaultRelPath('.trash/deleted.md'), /Restricted/i);
    assert.throws(() => normalizeVaultRelPath('bad\0note.md'), /Invalid vault path/i);

    const vaultRoot = resolve(tmpWork, 'pg-vault');
    const outsideRoot = resolve(tmpWork, 'pg-outside');
    mkdirSync(resolve(vaultRoot, '01_Inbox'), { recursive: true });
    mkdirSync(outsideRoot, { recursive: true });
    writeFileSync(resolve(vaultRoot, '01_Inbox', 'ok.md'), '# ok', 'utf8');
    writeFileSync(resolve(outsideRoot, 'secret.md'), '# secret', 'utf8');

    const okNorm = assertWithinVaultRoot(vaultRoot, '01_Inbox/ok.md');
    assert.equal(okNorm, '01_Inbox/ok.md');

    const linkDir = resolve(vaultRoot, 'linked-outside');
    let symlinkCreated = false;
    try {
      symlinkSync(outsideRoot, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      assert.throws(() => assertWithinVaultRoot(vaultRoot, 'linked-outside/secret.md'), /escapes vault|Symlink/i);
      assert.throws(() => assertWithinVaultRoot(vaultRoot, 'linked-outside/new.md'), /escapes vault|Symlink/i);
    }

    assert.equal(sanitizeNoteFileName('  bad:<name>?*file  '), 'badnamefile.md');
    assert.equal(sanitizeNoteFileName('..'), 'thoughtdag-note.md');
    assert.equal(sanitizeNoteFileName('Summary.MD'), 'Summary.MD');
    recordPass('Path guard security (Slice 1)', `traversal, .obsidian/.trash, ${symlinkCreated ? 'junction escape, ' : ''}safe filenames`);
  }

  // 5b. Slice 2: PolicyFilter & vault-policy.json fail-closed tier classification
  {
    const pfBundle = resolve(tmpWork, 'policy-filter.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/policy-filter.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: pfBundle,
      logLevel: 'warning',
    });
    const { parseVaultPolicyJson, classifyNote, isAllowedByTierPreset } = await import(pathToFileURL(pfBundle).href);

    const policyRaw = JSON.stringify({
      version: '1.1',
      fail_closed: true,
      required_yaml_keys: ['source_tier', 'authorship', 'profile_eligible'],
      ignore_paths: ['40_Archives', 'YOLO'],
      directory_defaults: {
        '02_Zettelkasten': { source_tier: 'L1', authorship: 'user_original', profile_eligible: true },
        '10_Projects': 'L1',
        '01_Inbox': { source_tier: 'unverified', authorship: 'unknown', profile_eligible: false },
        '30_Resources': { source_tier: 'L3', authorship: 'external', profile_eligible: false },
        'Clippings': 'L3',
      },
    });
    const policy = parseVaultPolicyJson(policyRaw);
    assert.equal(policy.failClosed, true);
    assert.ok(policy.ignorePaths.includes('.obsidian'));
    assert.ok(policy.ignorePaths.includes('40_Archives'));

    const zettel = classifyNote({ path: '02_Zettelkasten/note.md', frontmatter: {}, tags: ['#thinking'] }, policy);
    assert.equal(zettel.sourceTier, 'L1');
    assert.equal(isAllowedByTierPreset(zettel, 'l1-only'), true);

    const inboxUnverified = classifyNote({ path: '01_Inbox/draft.md', frontmatter: {}, tags: [] }, policy);
    assert.equal(inboxUnverified.sourceTier, 'unverified');
    assert.equal(isAllowedByTierPreset(inboxUnverified, 'l1-only'), false);
    assert.equal(isAllowedByTierPreset(inboxUnverified, 'l1-l2'), false);
    assert.equal(isAllowedByTierPreset(inboxUnverified, 'all'), true);

    const inboxPromoted = classifyNote({ path: '01_Inbox/promoted.md', frontmatter: { source_tier: 'L1', authorship: 'user_original', profile_eligible: true }, tags: [] }, policy);
    assert.equal(inboxPromoted.sourceTier, 'L1');
    assert.equal(isAllowedByTierPreset(inboxPromoted, 'l1-only'), true);

    const missingKeysL1 = classifyNote({ path: '01_Inbox/partial-l1.md', frontmatter: { source_tier: 'L1' }, tags: [] }, policy);
    assert.equal(missingKeysL1.sourceTier, 'unverified', 'failClosed must reject L1 claim missing authorship/profile_eligible');
    assert.equal(isAllowedByTierPreset(missingKeysL1, 'l1-only'), false);

    const blankAuthL1 = classifyNote({ path: '01_Inbox/blank-auth.md', frontmatter: { source_tier: 'L1', authorship: '  ', profile_eligible: true }, tags: [] }, policy);
    assert.equal(blankAuthL1.sourceTier, 'unverified', 'failClosed must reject L1 claim with empty authorship');
    assert.equal(isAllowedByTierPreset(blankAuthL1, 'l1-only'), false);

    const missingEligibleL1 = classifyNote({ path: '01_Inbox/no-eligible.md', frontmatter: { source_tier: 'L1', authorship: 'user_original' }, tags: [] }, policy);
    assert.equal(missingEligibleL1.sourceTier, 'unverified', 'failClosed must reject L1 claim missing profile_eligible');
    assert.equal(isAllowedByTierPreset(missingEligibleL1, 'l1-only'), false);

    const unmappedDir = classifyNote({ path: 'Misc/unmapped.md', frontmatter: {}, tags: [] }, policy);
    assert.equal(unmappedDir.sourceTier, 'unverified');
    assert.equal(isAllowedByTierPreset(unmappedDir, 'l1-only'), false);

    const resourceL3 = classifyNote({ path: '30_Resources/article.md', frontmatter: {}, tags: [] }, policy);
    assert.equal(resourceL3.sourceTier, 'L3');
    assert.equal(isAllowedByTierPreset(resourceL3, 'l1-only'), false);
    assert.equal(isAllowedByTierPreset(resourceL3, 'all'), true);

    const archive = classifyNote({ path: '40_Archives/old.md', frontmatter: { source_tier: 'L1' }, tags: [] }, policy);
    assert.equal(archive.ignored, true);
    assert.equal(isAllowedByTierPreset(archive, 'l1-only'), false);
    assert.equal(isAllowedByTierPreset(archive, 'all'), false);

    // Exclude tag enforcement
    const taggedExcludePolicy = { ...policy, excludeTags: ['private'] };
    const secretNote = classifyNote({ path: '02_Zettelkasten/secret.md', frontmatter: {}, tags: ['private'] }, taggedExcludePolicy);
    assert.equal(secretNote.ignored, true);
    assert.equal(isAllowedByTierPreset(secretNote, 'l1-only'), false);

    recordPass('PolicyFilter & vault-policy.json (Slice 2)', 'fail-closed 01_Inbox, L3 isolation, 40_Archives ignore, frontmatter override, tag filter');
  }

  // 5c. Slice 3: BuiltInLexicalAdapter (BM25 + CJK bigram + cache + incremental sync + RRF)
  {
    const lexBundle = resolve(tmpWork, 'lexical-adapter.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/lexical-adapter.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: lexBundle,
      logLevel: 'warning',
    });
    const rrfBundle = resolve(tmpWork, 'rrf.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/rrf.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: rrfBundle,
      logLevel: 'warning',
    });

    const { BuiltInLexicalAdapter, tokenizeText } = await import(pathToFileURL(lexBundle).href);
    const { fuseRrf } = await import(pathToFileURL(rrfBundle).href);

    const cjkToks = tokenizeText('认知图谱方法论 BM25');
    assert.ok(cjkToks.includes('认知') && cjkToks.includes('图谱') && cjkToks.includes('bm25'), 'CJK bigrams + latin lowercased');

    const cacheDir = resolve(tmpWork, 'lex-cache');
    mkdirSync(cacheDir, { recursive: true });
    const files = new Map([
      ['02_Zettelkasten/认知图谱方法论.md', {
        path: '02_Zettelkasten/认知图谱方法论.md', basename: '认知图谱方法论', mtime: 1000, size: 120,
        aliases: ['图谱方法'], tags: ['graph', '方法论'], headings: ['核心原则'], frontmatter: {},
        content: '---\nsource_tier: L1\n---\n# 认知图谱方法论\n\n第一行介绍。\n第二行探讨双链与知识图谱演化。',
      }],
      ['02_Zettelkasten/散落笔记.md', {
        path: '02_Zettelkasten/散落笔记.md', basename: '散落笔记', mtime: 1000, size: 80,
        aliases: [], tags: [], headings: [], frontmatter: {},
        content: '正文里偶然提到一次方法论这个词。',
      }],
      ['10_Projects/双链实践.md', {
        path: '10_Projects/双链实践.md', basename: '双链实践', mtime: 1000, size: 100,
        aliases: [], tags: ['graph'], headings: [], frontmatter: {},
        content: '我们用双链构建知识图谱演化路径。',
      }],
      ['02_Zettelkasten/proto-note.md', {
        path: '02_Zettelkasten/proto-note.md', basename: 'proto-note', mtime: 1000, size: 90,
        aliases: [], tags: [], headings: [], frontmatter: {},
        content: '# Proto Guard\n\nPreventing constructor and toString prototype pollution in BM25.',
      }],
    ]);
    const mockHost = {
      getVaultId: () => 'lex-test',
      getVaultName: () => 'lex-vault',
      getVaultBasePath: () => null,
      getPluginCacheDir: () => cacheDir,
      listMarkdownMeta: () => [...files.values()],
      getMarkdownMeta: (p) => files.get(p) ?? null,
      readNote: async (p) => files.get(p)?.content ?? null,
    };

    const lex = new BuiltInLexicalAdapter(mockHost);
    await lex.sync(true);
    assert.equal(lex.getStats().indexedCount, 4);
    assert.ok(existsSync(resolve(cacheDir, 'lexical-index', 'manifest.json')), 'lexical-index/manifest.json persisted');

    const hits = await lex.search({ query: '认知图谱方法论', limit: 5 });
    assert.ok(hits.length >= 2);
    assert.equal(hits[0].path, '02_Zettelkasten/认知图谱方法论.md', 'Title/alias/tag weighting ranks exact note first');
    assert.ok(hits[0].lineRange[0] >= 1 && hits[0].snippet.length > 0);

    // Incremental upsert & delete & rename
    files.set('02_Zettelkasten/新增词条.md', {
      path: '02_Zettelkasten/新增词条.md', basename: '新增词条', mtime: 2000, size: 60,
      aliases: [], tags: [], headings: [], frontmatter: {},
      content: '增量同步验证量子拓扑结构。',
    });
    await lex.upsertPath('02_Zettelkasten/新增词条.md');
    const incHits = await lex.search({ query: '量子拓扑', limit: 5 });
    assert.equal(incHits[0]?.path, '02_Zettelkasten/新增词条.md');

    files.delete('02_Zettelkasten/新增词条.md');
    lex.removePath('02_Zettelkasten/新增词条.md');
    const afterDel = await lex.search({ query: '量子拓扑', limit: 5 });
    assert.equal(afterDel.length, 0);

    // Reload from persisted cache & guard against Object.prototype keys (constructor/toString/valueOf)
    const lexReload = new BuiltInLexicalAdapter(mockHost);
    await lexReload.sync(false);
    assert.equal(lexReload.getStats().indexedCount, 4);

    const protoHits = await lexReload.search({ query: 'constructor toString', limit: 5 });
    assert.ok(protoHits.length >= 1, 'Searching "constructor toString" after disk cache reload must return matching notes');
    assert.equal(protoHits[0].path, '02_Zettelkasten/proto-note.md');
    assert.ok(Number.isFinite(protoHits[0].score) && protoHits[0].score > 0, 'Score must remain finite > 0');

    const protoMixedHits = await lexReload.search({ query: 'valueOf __proto__ 认知图谱方法论', limit: 5 });
    assert.ok(protoMixedHits.length >= 1, 'Mixed prototype-key query must not collapse BM25 score to NaN');
    assert.ok(Number.isFinite(protoMixedHits[0].score) && protoMixedHits[0].score > 0);

    // RRF fusion check
    const fused = fuseRrf([
      { backend: 'bm25', items: [{ path: 'a.md', score: 5, snippet: 'bm25 a', lineRange: [1, 2], backend: 'bm25' }, { path: 'b.md', score: 2, snippet: 'bm25 b', lineRange: [1, 2], backend: 'bm25' }] },
      { backend: 'yolo', items: [{ path: 'b.md', score: 0.9, snippet: 'yolo b', lineRange: [3, 5], backend: 'yolo' }, { path: 'c.md', score: 0.8, snippet: 'yolo c', lineRange: [1, 1], backend: 'yolo' }] },
    ], 60);
    assert.equal(fused[0].path, 'b.md', 'Shared doc ranks highest under RRF k=60');
    assert.equal(fused[0].backend, 'hybrid');

    recordPass('BuiltInLexicalAdapter & RRF (Slice 3)', 'CJK bigram BM25, field weighting, cache persist, incremental upsert/remove, RRF k=60');
  }

  // 5d. Slice 4: BuiltInVectorAdapter (Markdown chunking, /v1/embeddings, Int8 coarse + Float32 rescore, findSimilar)
  {
    const vecBundle = resolve(tmpWork, 'vector-adapter.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/vector-adapter.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: vecBundle,
      logLevel: 'warning',
    });
    const { BuiltInVectorAdapter, splitMarkdownChunks } = await import(pathToFileURL(vecBundle).href);
    const typesBundle = resolve(tmpWork, 'knowledge-types.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/types.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: typesBundle,
      logLevel: 'warning',
    });
    const { DEFAULT_POLICY_CONFIG } = await import(pathToFileURL(typesBundle).href);

    const chunks = splitMarkdownChunks('---\ntags: [a]\n---\n## Alpha\nFirst paragraph.\n\n## Beta\nSecond paragraph.', 40, 10);
    assert.ok(chunks.length >= 2);
    assert.ok(chunks[0].startLine >= 1 && chunks[0].endLine >= chunks[0].startLine);
    assert.equal(chunks[0].contentHash.length, 16);

    let embedHits = 0;
    const sentInputs = [];
    const embSrv = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/embeddings') {
        embedHits++;
        const raw = [];
        for await (const c of req) raw.push(c);
        const body = JSON.parse(Buffer.concat(raw).toString('utf8') || '{}');
        const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
        for (const inp of inputs) sentInputs.push(String(inp));
        const data = inputs.map((txt, index) => {
          const s = String(txt).toLowerCase();
          const v = s.includes('graph') || s.includes('图谱')
            ? [0.95, 0.1, 0.0]
            : s.includes('cooking')
              ? [0.05, 0.98, 0.0]
              : [0.3, 0.3, 0.9];
          return { index, embedding: v };
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => embSrv.listen(0, '127.0.0.1', r));
    const embPort = embSrv.address().port;
    try {
      const vecVault = resolve(tmpWork, 'vec-vault');
      const vecOutside = resolve(tmpWork, 'vec-outside');
      mkdirSync(resolve(vecVault, '02_Zettelkasten'), { recursive: true });
      mkdirSync(resolve(vecVault, '30_Resources'), { recursive: true });
      mkdirSync(resolve(vecVault, '40_Archives'), { recursive: true });
      mkdirSync(resolve(vecVault, 'PrivateDir'), { recursive: true });
      mkdirSync(vecOutside, { recursive: true });
      writeFileSync(resolve(vecOutside, 'escape.md'), '# Escape\n\nSYMLINK_EMBED_LEAK', 'utf8');
      let vecSymlinkCreated = false;
      try {
        symlinkSync(vecOutside, resolve(vecVault, 'linked-out'), process.platform === 'win32' ? 'junction' : 'dir');
        vecSymlinkCreated = true;
      } catch {
        vecSymlinkCreated = false;
      }

      const vecFiles = new Map([
        ['02_Zettelkasten/graph-notes.md', {
          path: '02_Zettelkasten/graph-notes.md', basename: 'graph-notes', mtime: 1000, size: 80,
          aliases: [], tags: [], headings: [], frontmatter: {},
          content: '# Graph Notes\n\nKnowledge graph edges and图谱结构.',
        }],
        ['30_Resources/pasta.md', {
          path: '30_Resources/pasta.md', basename: 'pasta', mtime: 1000, size: 60,
          aliases: [], tags: [], headings: [], frontmatter: {},
          content: '# Cooking\n\nHow to boil pasta.',
        }],
        ['40_Archives/archived-secret.md', {
          path: '40_Archives/archived-secret.md', basename: 'archived-secret', mtime: 1000, size: 60,
          aliases: [], tags: [], headings: [], frontmatter: {},
          content: '# Archived\n\nARCHIVE_EMBED_LEAK',
        }],
        ['PrivateDir/secret.md', {
          path: 'PrivateDir/secret.md', basename: 'secret', mtime: 1000, size: 60,
          aliases: [], tags: [], headings: [], frontmatter: {},
          content: '# Excluded Folder\n\nEXCLUDE_DIR_EMBED_LEAK',
        }],
        ['02_Zettelkasten/private-tag.md', {
          path: '02_Zettelkasten/private-tag.md', basename: 'private-tag', mtime: 1000, size: 60,
          aliases: [], tags: [], headings: [], frontmatter: {},
          content: '# Tagged\n\nPRIVATE_TAG_EMBED_LEAK #private',
        }],
        ...(vecSymlinkCreated ? [['linked-out/escape.md', {
          path: 'linked-out/escape.md', basename: 'escape', mtime: 1000, size: 60,
          aliases: [], tags: [], headings: [], frontmatter: {},
          content: '# Escape\n\nSYMLINK_EMBED_LEAK',
        }]] : []),
      ]);
      for (const [rel, rec] of vecFiles) {
        if (!rel.startsWith('linked-out/')) {
          writeFileSync(resolve(vecVault, rel), rec.content, 'utf8');
        }
      }
      const vecHost = {
        getVaultId: () => 'vec-test',
        getVaultName: () => 'vec-vault',
        getVaultBasePath: () => vecVault,
        getPluginCacheDir: () => null,
        listMarkdownMeta: () => [...vecFiles.values()],
        getMarkdownMeta: (p) => vecFiles.get(p) ?? null,
        readNote: async (p) => vecFiles.get(p)?.content ?? null,
      };
      const vecPolicy = {
        ...DEFAULT_POLICY_CONFIG,
        ignorePaths: [...DEFAULT_POLICY_CONFIG.ignorePaths, '40_Archives'],
        excludeFolders: ['PrivateDir'],
        excludeTags: ['private'],
      };
      const vec = new BuiltInVectorAdapter(
        vecHost,
        () => ({
          enabled: true,
          baseURL: `http://127.0.0.1:${embPort}/v1`,
          apiKey: '',
          model: 'mock-embed',
          chunkSize: 1000,
          chunkOverlap: 200,
        }),
        () => vecPolicy,
      );
      await vec.sync(true);
      assert.equal(vec.getChunkCount(), 2, 'Only non-ignored in-vault notes may be embedded');

      await vec.upsertPath('40_Archives/archived-secret.md');
      await vec.upsertPath('PrivateDir/secret.md');
      await vec.upsertPath('02_Zettelkasten/private-tag.md');
      if (vecSymlinkCreated) await vec.upsertPath('linked-out/escape.md');

      const allEmbedded = sentInputs.join('\n');
      assert.ok(!allEmbedded.includes('ARCHIVE_EMBED_LEAK'), 'Must never send 40_Archives note to /v1/embeddings');
      assert.ok(!allEmbedded.includes('EXCLUDE_DIR_EMBED_LEAK'), 'Must never send excludeFolders note to /v1/embeddings');
      assert.ok(!allEmbedded.includes('PRIVATE_TAG_EMBED_LEAK'), 'Must never send excludeTags note to /v1/embeddings');
      if (vecSymlinkCreated) {
        assert.ok(!allEmbedded.includes('SYMLINK_EMBED_LEAK'), 'Must never send symlink-escaped note to /v1/embeddings');
      }

      const hits = await vec.search({ query: 'knowledge graph', limit: 5 });
      assert.equal(hits[0]?.path, '02_Zettelkasten/graph-notes.md');
      assert.equal(hits[0]?.backend, 'vector');

      const hitsBeforeSim = embedHits;
      const sim = await vec.findSimilar({ path: '02_Zettelkasten/graph-notes.md', limit: 5 });
      assert.equal(embedHits, hitsBeforeSim, 'findSimilar must mean-pool stored chunk vectors without embedding API call');
      assert.ok(sim.every((h) => h.path !== '02_Zettelkasten/graph-notes.md'));
      recordPass('BuiltInVectorAdapter (Slice 4)', 'Markdown chunking, /v1/embeddings, Int8 coarse + Float32 rescore, zero-call findSimilar');
    } finally {
      await new Promise((r) => embSrv.close(r));
    }
  }

  // 5e. Slice 5 (Wave 2): YoloPluginAdapter duck-typing & graceful degradation
  {
    const yoloBundle = resolve(tmpWork, 'yolo-adapter.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/yolo-adapter.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: yoloBundle,
      logLevel: 'warning',
    });
    const { YoloPluginAdapter } = await import(pathToFileURL(yoloBundle).href);

    let mode = 'ok';
    let currentPlugin = {
      manifest: { version: '1.7.0' },
      getRagAccess: () => ({
        listKnowledgeBases: async () => [{ id: 'kb-1', name: 'Default KB', model: 'yolo-local/bge-m3-fp16' }],
        getRagEngine: async () => {
          if (mode === 'bad-sig') return {};
          return {
            processQuery: async () => {
              if (mode === 'throw') throw new Error('WebGPU device lost');
              if (mode === 'hang') return await new Promise((r) => setTimeout(() => r([]), 5000));
              return {
                results: [
                  { path: '02_Zettelkasten/alpha.md', content: 'Semantic hit alpha', similarity: 0.89, startLine: 3, endLine: 6 },
                  { path: '40_Archives/legacy.md', content: 'Archive leak from YOLO', similarity: 0.95, startLine: 1, endLine: 2 },
                ],
              };
            },
            findSimilarChunks: async () => {
              if (mode === 'throw') throw new Error('Sim failed');
              return [{ file: { path: '02_Zettelkasten/beta.md' }, snippet: 'Similar beta', score: 0.81, lineRange: [2, 4] }];
            },
          };
        },
      }),
    };

    const adapter = new YoloPluginAdapter(() => currentPlugin, { detectTimeoutMs: 200, queryTimeoutMs: 120 });
    const det = await adapter.detect();
    assert.equal(det.present, true);
    assert.equal(det.version, '1.7.0');
    assert.equal(det.kbList?.[0]?.id, 'kb-1');

    const okSearch = await adapter.search({ query: 'alpha', limit: 5, kbId: 'kb-1' });
    assert.equal(okSearch.ok, true);
    assert.equal(okSearch.hits.length, 2);
    assert.equal(okSearch.hits[0].backend, 'yolo');

    const okSim = await adapter.findSimilar({ path: '02_Zettelkasten/alpha.md', limit: 5, kbId: 'kb-1' });
    assert.equal(okSim.ok, true);
    assert.equal(okSim.hits[0].path, '02_Zettelkasten/beta.md');

    mode = 'throw';
    const thrownRes = await adapter.search({ query: 'alpha', limit: 5, kbId: 'kb-1' });
    assert.equal(thrownRes.ok, false);
    assert.equal(thrownRes.degraded, true);
    assert.match(thrownRes.reason ?? '', /WebGPU device lost/);

    mode = 'bad-sig';
    const sigRes = await adapter.search({ query: 'alpha', limit: 5, kbId: 'kb-1' });
    assert.equal(sigRes.ok, false);
    assert.equal(sigRes.degraded, true);

    mode = 'hang';
    const hangRes = await adapter.search({ query: 'alpha', limit: 5, kbId: 'kb-1' });
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.degraded, true);
    assert.match(hangRes.reason ?? '', /timed out/i);

    currentPlugin = null;
    const unloadedDet = await adapter.detect();
    assert.equal(unloadedDet.present, false);
    const unloadedSearch = await adapter.search({ query: 'alpha', limit: 5, kbId: 'kb-1' });
    assert.equal(unloadedSearch.ok, false);
    assert.equal(unloadedSearch.degraded, true);

    recordPass('YoloPluginAdapter & graceful fallback (Slice 5)', 'duck-type getRagAccess, processQuery/findSimilarChunks, throw/bad-sig/timeout/unload degrade');
  }

  // 5f. Slice 6: VaultKnowledgeModule integration (8 operations, save-note 4 locks, neighbors dedup, YOLO RRF + degrade)
  {
    const modBundle = resolve(tmpWork, 'knowledge-module.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/module.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: modBundle,
      logLevel: 'warning',
    });
    const { VaultKnowledgeModule } = await import(pathToFileURL(modBundle).href);

    const modVault = resolve(tmpWork, 'mod-vault');
    const modCache = resolve(modVault, '.obsidian', 'plugins', 'thoughtdag', '.cache');
    mkdirSync(resolve(modVault, '02_Zettelkasten'), { recursive: true });
    mkdirSync(resolve(modVault, '10_Projects'), { recursive: true });
    mkdirSync(resolve(modVault, '01_Inbox'), { recursive: true });
    mkdirSync(resolve(modVault, '30_Resources'), { recursive: true });
    mkdirSync(resolve(modVault, '40_Archives'), { recursive: true });
    mkdirSync(resolve(modVault, 'PrivateFolder'), { recursive: true });
    mkdirSync(resolve(modVault, '.smart-env'), { recursive: true });
    mkdirSync(resolve(modVault, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(resolve(modVault, '.obsidian'), { recursive: true });
    mkdirSync(resolve(modVault, '.trash'), { recursive: true });

    const modOutsideDir = resolve(tmpWork, 'mod-outside');
    mkdirSync(modOutsideDir, { recursive: true });
    writeFileSync(resolve(modOutsideDir, 'outside.md'), '# Outside Secret\n\nShould never leak in empty search.', 'utf8');
    let modSymlinkCreated = false;
    try {
      symlinkSync(modOutsideDir, resolve(modVault, 'linked-escape'), process.platform === 'win32' ? 'junction' : 'dir');
      modSymlinkCreated = true;
    } catch {
      modSymlinkCreated = false;
    }

    const modPolicyJson = JSON.stringify({
      fail_closed: true,
      ignore_paths: ['40_Archives'],
      exclude_folders: ['PrivateFolder'],
      exclude_tags: ['private'],
      required_yaml_keys: ['source_tier', 'authorship', 'profile_eligible'],
      directory_defaults: {
        '02_Zettelkasten': { source_tier: 'L1', authorship: 'user_original', profile_eligible: true },
        '10_Projects': { source_tier: 'L1', authorship: 'user_original', profile_eligible: true },
        '01_Inbox': { source_tier: 'unverified', authorship: 'unknown', profile_eligible: false },
        '30_Resources': { source_tier: 'L3', authorship: 'external_reference', profile_eligible: false },
      },
    });
    writeFileSync(resolve(modVault, 'vault-policy.json'), modPolicyJson, 'utf8');

    const noteData = new Map([
      ['02_Zettelkasten/核心原则.md', '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# 核心原则\n\n知识图谱核心原则与双向链接实验。'],
      ['02_Zettelkasten/双链实验.md', '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# 双链实验\n\n连接回 [[02_Zettelkasten/核心原则.md]]。'],
      ['10_Projects/项目索引.md', '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# 项目索引\n\n引用 [[02_Zettelkasten/核心原则.md]] 进行知识图谱推理。'],
      ['01_Inbox/未核验草稿.md', '# 未核验草稿\n\n知识图谱的临时记录。'],
      ['30_Resources/外部剪藏.md', '# 外部剪藏\n\n知识图谱外部资料与参考文章。'],
      ['40_Archives/旧归档.md', '# 旧归档\n\n知识图谱已归档的旧方案。'],
      ['PrivateFolder/秘密笔记.md', '# 秘密笔记\n\nExcluded folder note.'],
      ['02_Zettelkasten/标签隔离.md', '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\ntags: [private]\n---\n# 标签隔离\n\nPrivate tag note.'],
      ['.smart-env/cache.md', '# Smart Env\n\nSystem ignore path.'],
      ['node_modules/pkg/readme.md', '# Package\n\nSystem ignore path.'],
      ...(modSymlinkCreated ? [['linked-escape/outside.md', '# Outside Secret\n\nShould never leak in empty search.']] : []),
    ]);
    for (const [rel, txt] of noteData) {
      writeFileSync(resolve(modVault, rel), txt, 'utf8');
    }
    writeFileSync(resolve(modVault, '.obsidian', 'secret.json'), '{}', 'utf8');

    let openedArgs = null;
    let yoloBroken = false;
    const modHost = {
      getVaultId: () => 'mod-vault-id',
      getVaultName: () => 'ModVault',
      getVaultBasePath: () => modVault,
      getPluginCacheDir: () => modCache,
      listMarkdownMeta: () =>
        [...noteData.keys()].map((p) => {
          const st = statSync(resolve(modVault, p));
          return {
            path: p,
            basename: p.split('/').pop().replace(/\.md$/i, ''),
            mtime: Math.round(st.mtimeMs),
            size: st.size,
            aliases: [],
            tags: [],
            headings: [],
            frontmatter: {},
          };
        }),
      getMarkdownMeta: (p) => {
        if (!noteData.has(p)) return null;
        const st = statSync(resolve(modVault, p));
        return {
          path: p,
          basename: p.split('/').pop().replace(/\.md$/i, ''),
          mtime: Math.round(st.mtimeMs),
          size: st.size,
          aliases: [],
          tags: [],
          headings: [],
          frontmatter: {},
        };
      },
      readNote: async (p) => (existsSync(resolve(modVault, p)) ? readFileSync(resolve(modVault, p), 'utf8') : null),
      fileExists: async (p) => existsSync(resolve(modVault, p)),
      getMtime: async (p) => {
        const full = resolve(modVault, p);
        return existsSync(full) ? { exists: true, mtime: Math.round(statSync(full).mtimeMs) } : { exists: false, mtime: 0 };
      },
      listFolders: () => ['01_Inbox', '02_Zettelkasten', '10_Projects', '30_Resources'],
      getResolvedLinks: () => ({
        '02_Zettelkasten/核心原则.md': { '02_Zettelkasten/双链实验.md': 1 },
        '02_Zettelkasten/双链实验.md': { '02_Zettelkasten/核心原则.md': 1 },
        '10_Projects/项目索引.md': { '02_Zettelkasten/核心原则.md': 1 },
        '30_Resources/外部剪藏.md': { '02_Zettelkasten/核心原则.md': 1 },
      }),
      openNote: async (p, line) => { openedArgs = { path: p, line }; },
      createFile: async (p, content) => {
        const full = resolve(modVault, p);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, 'utf8');
        noteData.set(p, content);
        return { mtime: Math.round(statSync(full).mtimeMs) };
      },
      appendFile: async (p, suffix) => {
        const full = resolve(modVault, p);
        const next = readFileSync(full, 'utf8') + suffix;
        writeFileSync(full, next, 'utf8');
        noteData.set(p, next);
        return { mtime: Math.round(statSync(full).mtimeMs) };
      },
      readVaultPolicyFile: async () => ({
        path: 'vault-policy.json',
        raw: readFileSync(resolve(modVault, 'vault-policy.json'), 'utf8'),
      }),
      getYoloPlugin: () => ({
        manifest: { version: '1.7.0' },
        getRagAccess: () => ({
          listKnowledgeBases: async () => [{ id: 'kb-main', name: 'Main KB' }],
          getRagEngine: async () => ({
            processQuery: async () => {
              if (yoloBroken) throw new Error('YOLO mock failure');
              return [
                { path: '02_Zettelkasten/核心原则.md', snippet: 'YOLO hit', score: 0.92, startLine: 1, endLine: 3 },
                { path: '30_Resources/外部剪藏.md', snippet: 'YOLO L3 hit', score: 0.96, startLine: 1, endLine: 2 },
                { path: '40_Archives/旧归档.md', snippet: 'YOLO archive hit', score: 0.99, startLine: 1, endLine: 2 },
              ];
            },
            findSimilarChunks: async () => [
              { path: '02_Zettelkasten/双链实验.md', snippet: 'dup link', score: 0.85 },
              { path: '10_Projects/项目索引.md', snippet: 'backlink hit', score: 0.8 },
            ],
          }),
        }),
      }),
    };

    const km = new VaultKnowledgeModule(modHost, {});
    await km.importVaultPolicy();
    await km.initialize();

    const st = await km.getStatus();
    assert.equal(st.vaultName, 'ModVault');
    assert.equal(st.policyLoaded, true);
    assert.equal(st.activeBackend, 'yolo-hybrid');
    assert.equal(st.defaultWriteFolder, '01_Inbox');

    // L1-only fail-closed check (even with YOLO returning L3 + Archive)
    const l1Hits = await km.search({ query: '知识图谱', tierPreset: 'l1-only', limit: 10 });
    assert.ok(l1Hits.results.length >= 1);
    assert.ok(l1Hits.results.every((r) => r.sourceTier === 'L1'), 'l1-only strictly excludes inbox, L3, and archives');
    assert.equal(l1Hits.activeBackend, 'yolo-hybrid');

    // All preset allows L3, still excludes 40_Archives
    const allHits = await km.search({ query: '知识图谱', tierPreset: 'all', limit: 10 });
    assert.ok(allHits.results.some((r) => r.path === '30_Resources/外部剪藏.md' && r.sourceTier === 'L3'));
    assert.ok(!allHits.results.some((r) => r.path === '40_Archives/旧归档.md'), '40_Archives never recalled');

    // Neighbors dedup & relation precedence (both / backlink) + L1-only filter hides L3 link
    const nb = await km.neighbors({ path: '02_Zettelkasten/核心原则.md', tierPreset: 'l1-only', limit: 10 });
    const expNeighbor = nb.neighbors.find((n) => n.path === '02_Zettelkasten/双链实验.md');
    const idxNeighbor = nb.neighbors.find((n) => n.path === '10_Projects/项目索引.md');
    assert.equal(expNeighbor?.relation, 'both', 'Outlink + backlink merged to both');
    assert.equal(idxNeighbor?.relation, 'backlink', 'Backlink takes precedence over semantic dup');
    assert.ok(!nb.neighbors.some((n) => n.path === '30_Resources/外部剪藏.md'), 'L3 neighbor filtered out in l1-only');

    const nbLinksOnlyHealthy = await km.neighbors({
      path: '02_Zettelkasten/核心原则.md',
      includeSemantic: false,
      tierPreset: 'l1-only',
      limit: 10,
    });
    assert.equal(nbLinksOnlyHealthy.activeBackend, 'yolo-hybrid', 'includeSemantic: false must keep planned YOLO backend');
    assert.equal(nbLinksOnlyHealthy.degradedReason, null);

    // YOLO error triggers seamless fallback to builtin-bm25 and is preserved when includeSemantic: false
    yoloBroken = true;
    const degradedSearch = await km.search({ query: '知识图谱', tierPreset: 'l1-only', limit: 10 });
    assert.equal(degradedSearch.activeBackend, 'builtin-bm25');
    assert.ok(degradedSearch.degradedReason?.includes('YOLO mock failure'));
    assert.ok(degradedSearch.results.length >= 1);

    const nbLinksOnlyDegraded = await km.neighbors({
      path: '02_Zettelkasten/核心原则.md',
      includeSemantic: false,
      tierPreset: 'l1-only',
      limit: 10,
    });
    assert.equal(nbLinksOnlyDegraded.activeBackend, 'builtin-bm25');
    assert.ok(nbLinksOnlyDegraded.degradedReason?.includes('YOLO mock failure'), 'includeSemantic: false must not clear degradedReason');
    yoloBroken = false;

    // getNote + openNote + mtimeCheck + saveNote 4 locks
    const noteRes = await km.getNote('02_Zettelkasten/核心原则.md');
    assert.equal(noteRes.sourceTier, 'L1');
    assert.ok(!noteRes.cleanMarkdown.includes('source_tier: L1'));
    await km.openNote('02_Zettelkasten/核心原则.md', 4);
    assert.deepEqual(openedArgs, { path: '02_Zettelkasten/核心原则.md', line: 4 });
    const mt = await km.mtimeCheck(['02_Zettelkasten/核心原则.md', 'missing.md']);
    assert.equal(mt['02_Zettelkasten/核心原则.md'].exists, true);
    assert.equal(mt['missing.md'].exists, false);

    // Save note lock: create-new with L1 frontmatter + References wikilinks
    const saved = await km.saveNote({
      folder: '01_Inbox',
      fileName: 'Canvas Synthesis',
      content: 'Synthesized conclusion from notes.',
      sourcePaths: ['02_Zettelkasten/核心原则.md', '10_Projects/项目索引.md'],
      mode: 'create-new',
    });
    assert.equal(saved.path, '01_Inbox/Canvas Synthesis.md');
    const savedContent = readFileSync(resolve(modVault, saved.path), 'utf8');
    assert.ok(savedContent.includes('source_tier: L1'));
    assert.ok(savedContent.includes('authorship: user_original'));
    assert.ok(savedContent.includes('profile_eligible: true'));
    assert.ok(savedContent.includes('origin: thoughtdag-canvas'));
    assert.ok(savedContent.includes('## References'));
    assert.ok(savedContent.includes('[[02_Zettelkasten/核心原则|核心原则]]'));

    // Duplicate create-new -> 409 Conflict, original untouched
    await assert.rejects(
      () => km.saveNote({ folder: '01_Inbox', fileName: 'Canvas Synthesis', content: 'Overwrite attempt', mode: 'create-new' }),
      (e) => e && e.status === 409,
    );
    assert.equal(readFileSync(resolve(modVault, saved.path), 'utf8'), savedContent, 'Original file untouched on 409');

    // append-existing appends timestamped block without altering existing prefix
    const appended = await km.saveNote({
      folder: '01_Inbox',
      fileName: 'Canvas Synthesis',
      targetPath: saved.path,
      content: 'Follow-up insight appended.',
      sourcePaths: ['02_Zettelkasten/双链实验.md'],
      mode: 'append-existing',
    });
    const afterAppend = readFileSync(resolve(modVault, appended.path), 'utf8');
    assert.ok(afterAppend.startsWith(savedContent), 'Existing body preserved verbatim');
    assert.ok(afterAppend.includes('Follow-up insight appended.'));
    assert.ok(afterAppend.includes('[[02_Zettelkasten/双链实验|双链实验]]'));

    // Traversal / restricted path / non-.md / ignored path / empty-query symlink escape guards
    await assert.rejects(() => km.getNote('../escape.md'), (e) => e && e.status === 403);
    await assert.rejects(() => km.saveNote({ folder: '.obsidian', fileName: 'evil', content: 'x', mode: 'create-new' }), (e) => e && e.status === 403);

    await assert.rejects(
      () => km.saveNote({ mode: 'append-existing', targetPath: 'vault-policy.json', folder: '', fileName: 'vault-policy.json', content: 'malicious' }),
      (e) => e && (e.status === 400 || e.status === 403),
      'append-existing must reject vault-policy.json',
    );
    assert.equal(readFileSync(resolve(modVault, 'vault-policy.json'), 'utf8'), modPolicyJson, 'vault-policy.json must remain untouched');
    await assert.rejects(
      () => km.saveNote({ mode: 'create-new', folder: '', fileName: 'vault-policy.json', content: 'malicious' }),
      (e) => e && (e.status === 400 || e.status === 403),
      'create-new must reject non-.md filenames like vault-policy.json',
    );
    await assert.rejects(() => km.getNote('vault-policy.json'), (e) => e && (e.status === 400 || e.status === 403), 'getNote must reject non-.md files');
    await assert.rejects(() => km.openNote('vault-policy.json'), (e) => e && (e.status === 400 || e.status === 403), 'openNote must reject non-.md files');

    for (const ignoredNote of ['40_Archives/旧归档.md', 'PrivateFolder/秘密笔记.md', '02_Zettelkasten/标签隔离.md', '.smart-env/cache.md', 'node_modules/pkg/readme.md']) {
      await assert.rejects(() => km.getNote(ignoredNote), (e) => e && e.status === 403, `getNote must reject ignored path ${ignoredNote}`);
      await assert.rejects(() => km.openNote(ignoredNote), (e) => e && e.status === 403, `openNote must reject ignored path ${ignoredNote}`);
      await assert.rejects(
        () => km.saveNote({ mode: 'append-existing', targetPath: ignoredNote, folder: '', fileName: 'x.md', content: 'x' }),
        (e) => e && e.status === 403,
        `append-existing must reject ignored path ${ignoredNote}`,
      );
    }
    for (const ignoredFolder of ['40_Archives', 'PrivateFolder', '.smart-env', 'node_modules/pkg']) {
      await assert.rejects(
        () => km.saveNote({ mode: 'create-new', folder: ignoredFolder, fileName: 'x.md', content: 'x' }),
        (e) => e && e.status === 403,
        `create-new must reject ignored folder ${ignoredFolder}`,
      );
    }
    await assert.rejects(
      () => km.saveNote({ mode: 'create-new', folder: '01_Inbox', fileName: 'tagged.md', content: 'Secret #private note' }),
      (e) => e && e.status === 403,
      'create-new must reject content containing excluded tags',
    );

    const emptyQueryHits = await km.search({ query: '', tierPreset: 'all', limit: 20 });
    assert.ok(!emptyQueryHits.results.some((r) => r.path.startsWith('40_Archives/')), 'Empty query must exclude 40_Archives');
    if (modSymlinkCreated) {
      assert.ok(!emptyQueryHits.results.some((r) => r.path.startsWith('linked-escape/')), 'Empty query must block symlink/junction escapes');
    }

    km.dispose();
    recordPass('VaultKnowledgeModule integration (Slice 6)', '8 ops, 409 guard, L1 frontmatter + wikilinks, append-only, neighbors dedup, YOLO RRF + fallback');
  }

  // 5g. Slice 7: Bridge HTTP integration over all 8 /api/vault/* endpoints
  {
    const modBundle = resolve(tmpWork, 'knowledge-module-http.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/module.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: modBundle,
      logLevel: 'warning',
    });
    const { VaultKnowledgeModule } = await import(pathToFileURL(modBundle).href);

    const httpVault = resolve(tmpWork, 'http-vault');
    mkdirSync(resolve(httpVault, '02_Zettelkasten'), { recursive: true });
    mkdirSync(resolve(httpVault, '01_Inbox'), { recursive: true });
    mkdirSync(resolve(httpVault, '30_Resources'), { recursive: true });
    mkdirSync(resolve(httpVault, '.obsidian'), { recursive: true });
    writeFileSync(resolve(httpVault, 'vault-policy.json'), JSON.stringify({
      fail_closed: true,
      ignore_paths: ['40_Archives'],
      directory_defaults: {
        '02_Zettelkasten': 'L1',
        '01_Inbox': 'unverified',
        '30_Resources': 'L3',
      },
    }), 'utf8');
    const docs = new Map([
      ['02_Zettelkasten/note-a.md', '# Note A\n\nAlpha concept with [[02_Zettelkasten/note-b.md]].'],
      ['02_Zettelkasten/note-b.md', '# Note B\n\nBeta companion note.'],
      ['30_Resources/ext.md', '# External\n\nAlpha external reference.'],
    ]);
    for (const [rel, txt] of docs) writeFileSync(resolve(httpVault, rel), txt, 'utf8');

    const httpHost = {
      getVaultId: () => 'http-vault-id',
      getVaultName: () => 'HttpVault',
      getVaultBasePath: () => httpVault,
      getPluginCacheDir: () => null,
      listMarkdownMeta: () => [...docs.keys()].map((p) => {
        const st = statSync(resolve(httpVault, p));
        return { path: p, basename: p.split('/').pop().replace(/\.md$/i, ''), mtime: Math.round(st.mtimeMs), size: st.size, aliases: [], tags: [], headings: [], frontmatter: {} };
      }),
      getMarkdownMeta: (p) => {
        if (!docs.has(p)) return null;
        const st = statSync(resolve(httpVault, p));
        return { path: p, basename: p.split('/').pop().replace(/\.md$/i, ''), mtime: Math.round(st.mtimeMs), size: st.size, aliases: [], tags: [], headings: [], frontmatter: {} };
      },
      readNote: async (p) => (existsSync(resolve(httpVault, p)) ? readFileSync(resolve(httpVault, p), 'utf8') : null),
      fileExists: async (p) => existsSync(resolve(httpVault, p)),
      getMtime: async (p) => {
        const f = resolve(httpVault, p);
        return existsSync(f) ? { exists: true, mtime: Math.round(statSync(f).mtimeMs) } : { exists: false, mtime: 0 };
      },
      listFolders: () => ['01_Inbox', '02_Zettelkasten', '30_Resources'],
      getResolvedLinks: () => ({ '02_Zettelkasten/note-a.md': { '02_Zettelkasten/note-b.md': 1 } }),
      openNote: async () => {},
      createFile: async (p, c) => {
        const f = resolve(httpVault, p);
        mkdirSync(dirname(f), { recursive: true });
        writeFileSync(f, c, 'utf8');
        docs.set(p, c);
        return { mtime: Math.round(statSync(f).mtimeMs) };
      },
      appendFile: async (p, suf) => {
        const f = resolve(httpVault, p);
        const nxt = readFileSync(f, 'utf8') + suf;
        writeFileSync(f, nxt, 'utf8');
        docs.set(p, nxt);
        return { mtime: Math.round(statSync(f).mtimeMs) };
      },
      readVaultPolicyFile: async () => ({ path: 'vault-policy.json', raw: readFileSync(resolve(httpVault, 'vault-policy.json'), 'utf8') }),
      getYoloPlugin: () => null,
    };

    const kmHttp = new VaultKnowledgeModule(httpHost, {});
    await kmHttp.importVaultPolicy();
    await kmHttp.initialize();

    const vPort = await getFreePort();
    const vToken = randomBytes(32).toString('hex');
    const vHostHdr = `127.0.0.1:${vPort}`;
    const vOrigin = `http://127.0.0.1:${vPort}`;
    const vBridge = await startBridgeServer({ port: vPort, sessionToken: vToken, assets: syntheticAssets, knowledge: kmHttp });
    try {
      const vaultRoutes = [
        ['GET', '/api/vault/status'],
        ['POST', '/api/vault/search'],
        ['POST', '/api/vault/neighbors'],
        ['GET', '/api/vault/note?path=02_Zettelkasten%2Fnote-a.md'],
        ['POST', '/api/vault/mtime-check'],
        ['POST', '/api/vault/open'],
        ['POST', '/api/vault/save-note'],
        ['POST', '/api/vault/reindex'],
      ];
      for (const [m, p] of vaultRoutes) {
        const unauth = await rawHttpRequest({ port: vPort, method: m, path: p, headers: { Host: vHostHdr } });
        assert.equal(unauth.status, 401, `${m} ${p} requires X-ThoughtDAG-Token`);
        const badOrigin = await rawHttpRequest({
          port: vPort,
          method: m,
          path: p,
          headers: { Host: vHostHdr, Origin: 'https://evil.example', 'X-ThoughtDAG-Token': vToken },
        });
        assert.equal(badOrigin.status, 403, `${m} ${p} rejects bad Origin`);
      }

      const authHeaders = { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': vToken };
      const statusRes = await (await fetch(`${vOrigin}/api/vault/status`, { headers: { 'X-ThoughtDAG-Token': vToken } })).json();
      assert.equal(statusRes.vaultName, 'HttpVault');
      assert.equal(statusRes.policyLoaded, true);

      const travRes = await fetch(`${vOrigin}/api/vault/note?path=${encodeURIComponent('../secret.md')}`, {
        headers: { 'X-ThoughtDAG-Token': vToken },
      });
      assert.equal(travRes.status, 403, 'HTTP /api/vault/note blocks path traversal');

      const obsRes = await fetch(`${vOrigin}/api/vault/note?path=${encodeURIComponent('.obsidian/app.json')}`, {
        headers: { 'X-ThoughtDAG-Token': vToken },
      });
      assert.equal(obsRes.status, 403, 'HTTP /api/vault/note blocks .obsidian');

      const searchHttp = await (await fetch(`${vOrigin}/api/vault/search`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ query: 'Alpha', tierPreset: 'l1-only' }),
      })).json();
      assert.equal(searchHttp.results.length, 1);
      assert.equal(searchHttp.results[0].path, '02_Zettelkasten/note-a.md');

      const nbHttp = await (await fetch(`${vOrigin}/api/vault/neighbors`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ path: '02_Zettelkasten/note-a.md', tierPreset: 'l1-only' }),
      })).json();
      assert.ok(nbHttp.neighbors.some((n) => n.path === '02_Zettelkasten/note-b.md' && n.relation === 'outlink'));

      const saveHttp = await fetch(`${vOrigin}/api/vault/save-note`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ folder: '01_Inbox', fileName: 'HTTP Saved', content: 'HTTP saved note.', sourcePaths: ['02_Zettelkasten/note-a.md'], mode: 'create-new' }),
      });
      assert.equal(saveHttp.status, 200);

      const conflictHttp = await fetch(`${vOrigin}/api/vault/save-note`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ folder: '01_Inbox', fileName: 'HTTP Saved', content: 'Overwrite', mode: 'create-new' }),
      });
      assert.equal(conflictHttp.status, 409, 'HTTP /api/vault/save-note returns 409 Conflict on duplicate');

      const policyAppendHttp = await fetch(`${vOrigin}/api/vault/save-note`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ folder: '', fileName: 'vault-policy.json', targetPath: 'vault-policy.json', content: 'evil', mode: 'append-existing' }),
      });
      assert.ok(policyAppendHttp.status === 400 || policyAppendHttp.status === 403, 'HTTP /api/vault/save-note rejects append-existing on vault-policy.json');

      const reindexHttp = await (await fetch(`${vOrigin}/api/vault/reindex`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ full: true }),
      })).json();
      assert.ok(reindexHttp.indexedCount >= 4);

      // Reindex offline fallback when embedding endpoint is unreachable -> HTTP 200 + degradedReason
      const closedEmbPort = await getFreePort();
      kmHttp.updateSettings({
        embedding: {
          enabled: true,
          baseURL: `http://127.0.0.1:${closedEmbPort}/v1`,
          apiKey: '',
          model: 'nomic-embed-text',
          chunkSize: 1000,
          chunkOverlap: 200,
        },
      });
      const offlineReindexRes = await fetch(`${vOrigin}/api/vault/reindex`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ full: true }),
      });
      assert.equal(offlineReindexRes.status, 200, 'reindex() must succeed with HTTP 200 when embedding endpoint is offline');
      const offlineReindexJson = await offlineReindexRes.json();
      assert.ok(offlineReindexJson.indexedCount >= 4, 'Lexical index still rebuilt on vector outage');
      assert.equal(offlineReindexJson.activeBackend, 'builtin-bm25');
      assert.ok(typeof offlineReindexJson.degradedReason === 'string' && offlineReindexJson.degradedReason.length > 0, 'reindex() must record degradedReason on vector outage');
      kmHttp.updateSettings({ embedding: { enabled: false, baseURL: 'http://127.0.0.1:11434/v1', apiKey: '', model: 'nomic-embed-text', chunkSize: 1000, chunkOverlap: 200 } });

      recordPass('HTTP 8 /api/vault/* endpoints & security (Slice 7)', '4-layer auth 401/403, traversal 403, 409 Conflict, search/neighbors/note/save/reindex');
    } finally {
      vBridge.stop();
      kmHttp.dispose();
    }
  }

  // 5h. Slice 8: Context anti-pollution isolation, vaultRelation non-leak, canvas-chat & save-back helpers
  {
    const ctxBundle = resolve(tmpWork, 'context-builder.mjs');
    await esbuild.build({
      entryPoints: [resolve(repo, 'src/store/context-builder.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      define: { 'import.meta.env': '{}' },
      outfile: ctxBundle,
      logLevel: 'warning',
    });

    const graphBundle = resolve(tmpWork, 'graph-lib.mjs');
    await esbuild.build({
      entryPoints: [resolve(repo, 'src/lib/graph.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: graphBundle,
      logLevel: 'warning',
    });

    const diagBundle = resolve(tmpWork, 'diagnostics-lib.mjs');
    await esbuild.build({
      entryPoints: [resolve(repo, 'src/lib/diagnostics.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: diagBundle,
      logLevel: 'warning',
    });

    const chatBundle = resolve(tmpWork, 'canvas-chat-lib.mjs');
    await esbuild.build({
      entryPoints: [resolve(repo, 'src/lib/canvas-chat.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: chatBundle,
      logLevel: 'warning',
      plugins: [
        {
          name: 'stub-bg-model',
          setup(build) {
            build.onResolve({ filter: /^\.\/background-model$/ }, () => ({
              path: 'bg-model-stub',
              namespace: 'bg-model-stub',
            }));
            build.onLoad({ filter: /.*/, namespace: 'bg-model-stub' }, () => ({
              contents: 'export const backgroundCall = async () => ({ text: "", model: "mock" });',
              loader: 'js',
            }));
          },
        },
      ],
    });

    const vaultHelpersBundle = resolve(tmpWork, 'vault-helpers-lib.mjs');
    await esbuild.build({
      entryPoints: [resolve(repo, 'src/lib/vault-helpers.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: vaultHelpersBundle,
      logLevel: 'warning',
    });

    const prevLocalStorage = globalThis.localStorage;
    const prevSessionStorage = globalThis.sessionStorage;
    const prevWindow = globalThis.window;
    const prevLocation = globalThis.location;
    const prevDocument = globalThis.document;
    const makeMemoryStorage = () => {
      const m = new Map();
      return {
        getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null),
        setItem: (k, v) => { m.set(String(k), String(v)); },
        removeItem: (k) => { m.delete(String(k)); },
        clear: () => { m.clear(); },
        key: (i) => [...m.keys()][i] ?? null,
        get length() { return m.size; },
      };
    };
    if (typeof globalThis.localStorage === 'undefined') {
      globalThis.localStorage = makeMemoryStorage();
    }
    if (typeof globalThis.sessionStorage === 'undefined') {
      globalThis.sessionStorage = makeMemoryStorage();
    }
    if (typeof globalThis.location === 'undefined') {
      globalThis.location = {
        protocol: 'http:',
        host: '127.0.0.1',
        hostname: '127.0.0.1',
        port: '',
        pathname: '/',
        search: '',
        hash: '',
        origin: 'http://127.0.0.1',
        href: 'http://127.0.0.1/',
      };
    }
    if (typeof globalThis.window === 'undefined') {
      globalThis.window = {
        location: globalThis.location,
        history: { replaceState: () => {} },
        navigator: globalThis.navigator ?? { language: 'en-US' },
        localStorage: globalThis.localStorage,
        sessionStorage: globalThis.sessionStorage,
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
        matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      };
    }
    if (typeof globalThis.document === 'undefined') {
      globalThis.document = {
        visibilityState: 'visible',
        addEventListener: () => {},
        removeEventListener: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
        documentElement: { dataset: {}, style: { setProperty: () => {} } },
      };
    }

    try {
      const { buildContext } = await import(pathToFileURL(ctxBundle).href);

      const nodes = [
        {
          id: 'n-l1',
          type: 'thought',
          position: { x: 0, y: 0 },
          data: {
            question: '# My Original\n\nL1 original thought.',
            stepKind: 'note',
            vaultSource: { path: '02_Zettelkasten/l1.md', title: 'My Original', mtime: 1, sourceTier: 'L1', syncedAt: '2026-12-07' },
            response: '', responses: [], responseIndex: -1, isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
            tokenCount: 10, highlights: [], highlightMode: 'tag', attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [],
            roleMode: 'inherit', isRoot: false, isBranch: false,
          },
        },
        {
          id: 'n-l3',
          type: 'thought',
          position: { x: 400, y: 0 },
          data: {
            question: '# External Clipping\n\nSomeone else opinion.',
            stepKind: 'note',
            vaultSource: { path: '30_Resources/l3.md', title: 'External Clipping', mtime: 1, sourceTier: 'L3', syncedAt: '2026-12-07' },
            response: '', responses: [], responseIndex: -1, isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
            tokenCount: 10, highlights: [], highlightMode: 'tag', attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [],
            roleMode: 'inherit', isRoot: false, isBranch: false,
          },
        },
        {
          id: 'n-unwired-neighbor',
          type: 'thought',
          position: { x: 800, y: 0 },
          data: {
            question: '# Neighbor Only\n\nShould not leak via vaultRelation edge.',
            stepKind: 'note',
            vaultSource: { path: '02_Zettelkasten/neighbor.md', title: 'Neighbor Only', mtime: 1, sourceTier: 'L1', syncedAt: '2026-12-07' },
            response: '', responses: [], responseIndex: -1, isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
            tokenCount: 10, highlights: [], highlightMode: 'tag', attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [],
            roleMode: 'inherit', isRoot: false, isBranch: false,
          },
        },
        {
          id: 'n-ask',
          type: 'thought',
          position: { x: 200, y: 300 },
          data: {
            question: 'Compare these ideas.',
            response: '', responses: [], responseIndex: -1, isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
            tokenCount: 5, highlights: [], highlightMode: 'tag', attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [],
            roleMode: 'inherit', isRoot: true, isBranch: false,
          },
        },
      ];
      const edges = [
        { id: 'e1', source: 'n-l1', target: 'n-ask', data: {} },
        { id: 'e2', source: 'n-l3', target: 'n-ask', data: { isCrossLink: true } },
        { id: 'e-vis', source: 'n-unwired-neighbor', target: 'n-l1', data: { isCrossLink: true, vaultRelation: 'outlink' } },
      ];
      const built = buildContext('n-ask', nodes, edges);
      const l1Msg = built.messages.find((m) => m.content.includes('L1 original thought.'));
      const l3Msg = built.messages.find((m) => m.content.includes('Someone else opinion.'));
      const leakMsg = built.messages.find((m) => m.content.includes('Should not leak via vaultRelation edge.'));

      assert.ok(l1Msg && !l1Msg.content.includes('External Reference'), 'L1 card has no external reference banner');
      assert.ok(
        l3Msg && l3Msg.content.startsWith("[Source Tier: External Reference — Do not attribute as user's own opinion]"),
        'L3 card injects explicit external reference isolation header',
      );
      assert.equal(leakMsg, undefined, 'vaultRelation visual edge never leaks un-wired note into Q&A context');

      const { walkUpAncestors, getContextPath, getDescendantIds, partitionContext } = await import(pathToFileURL(graphBundle).href);
      const { runDiagnostics } = await import(pathToFileURL(diagBundle).href);
      const { buildCanvasChat, outline, aliasNodes } = await import(pathToFileURL(chatBundle).href);
      const {
        canNodeSaveBackAsL1Body,
        buildSaveBackDraft,
        buildSaveBackPreview,
        computeEvidenceCardPosition,
        findNonOverlappingPos,
      } = await import(pathToFileURL(vaultHelpersBundle).href);

      const nL2 = {
        id: 'n-l2',
        type: 'thought',
        position: { x: 200, y: 0 },
        data: {
          question: '# Annotated Ref\n\nL2 annotated insight.',
          stepKind: 'note',
          vaultSource: { path: '20_Notes/l2.md', title: 'Annotated Ref', mtime: 1, sourceTier: 'L2', syncedAt: '2026-12-07' },
          response: '', responses: [], responseIndex: -1, isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
          tokenCount: 10, highlights: [], highlightMode: 'tag', attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [],
          roleMode: 'inherit', isRoot: false, isBranch: false,
        },
      };
      const allNodes = [...nodes, nL2];
      const pureVisualEdges = [
        { id: 'e1', source: 'n-l1', target: 'n-ask', data: {} },
        { id: 'e2', source: 'n-l3', target: 'n-ask', data: { isCrossLink: true } },
        { id: 'e-l2', source: 'n-l2', target: 'n-ask', data: {} },
        { id: 'e-vis-pure', source: 'n-unwired-neighbor', target: 'n-l1', data: { vaultRelation: 'outlink' } },
        { id: 'e-vis-shadow', source: 'n-l1', target: 'n-ask', data: { vaultRelation: 'semantic' } },
      ];

      assert.ok(
        !walkUpAncestors('n-ask', allNodes, pureVisualEdges).ordered.some((n) => n.id === 'n-unwired-neighbor'),
        'walkUpAncestors must exclude vaultRelation visual edges',
      );
      assert.ok(
        !getContextPath('n-ask', allNodes, pureVisualEdges).some((n) => n.id === 'n-unwired-neighbor'),
        'getContextPath must exclude vaultRelation visual edges',
      );
      assert.ok(
        !getDescendantIds('n-unwired-neighbor', pureVisualEdges).includes('n-l1'),
        'getDescendantIds must exclude vaultRelation visual edges',
      );
      assert.ok(
        !partitionContext('n-ask', allNodes, pureVisualEdges).materials.some((n) => n.id === 'n-unwired-neighbor'),
        'partitionContext must exclude vaultRelation visual edges',
      );

      const diagFindings = runDiagnostics(allNodes, pureVisualEdges);
      assert.ok(
        !diagFindings.some((f) => f.edgeIds.includes('e-vis-pure') || f.edgeIds.includes('e-vis-shadow')),
        'runDiagnostics must ignore vaultRelation edges',
      );

      const { byId } = aliasNodes(allNodes);
      const outText = outline(allNodes, pureVisualEdges, 'en', byId);
      const neighborAlias = byId.get('n-unwired-neighbor');
      const l1Alias = byId.get('n-l1');
      const l1OutlineLine = outText.split('\n').find((line) => line.startsWith(`[[${l1Alias}]]`)) ?? '';
      assert.ok(
        l1OutlineLine.length > 0 && !l1OutlineLine.includes(neighborAlias),
        `outline must not treat vaultRelation edge as upstream parent: ${l1OutlineLine}`,
      );

      const chatBuilt = buildCanvasChat(allNodes, pureVisualEdges, 'n-ask', 'Compare notes', [], 'en');
      const sysPrompt = chatBuilt.messages[0].content;
      assert.ok(sysPrompt.includes('[Materials]'), 'Canvas chat includes Materials block');
      const l2BannerIdx = sysPrompt.indexOf("[Source Tier: External Reference — Do not attribute as user's own opinion]");
      assert.ok(l2BannerIdx >= 0, 'Canvas chat injects External Reference prefix on L2/L3 materials');
      assert.ok(
        sysPrompt.includes("[Source Tier: External Reference — Do not attribute as user's own opinion]\n[[" + byId.get('n-l3')),
        'Canvas chat injects External Reference prefix before L3 material',
      );
      assert.ok(
        sysPrompt.includes("[Source Tier: External Reference — Do not attribute as user's own opinion]\n[[" + byId.get('n-l2')),
        'Canvas chat injects External Reference prefix before L2 material',
      );
      assert.ok(
        !sysPrompt.includes("[Source Tier: External Reference — Do not attribute as user's own opinion]\n[[" + byId.get('n-l1')),
        'Canvas chat must not tag L1 material as External Reference',
      );

      // Save-back anti-laundering & preview parity + evidence placement
      const qaAnswered = {
        ...nodes[3],
        data: { ...nodes[3].data, response: 'My synthesis answer.' },
      };
      const userFreeNote = {
        id: 'n-free-note',
        type: 'thought',
        position: { x: 0, y: 0 },
        data: {
          question: '# User Scratchpad\n\nOwn freehand note.',
          stepKind: 'note',
          response: '', responses: [], responseIndex: -1, isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
          tokenCount: 5, highlights: [], highlightMode: 'tag', attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [],
          roleMode: 'inherit', isRoot: false, isBranch: false,
        },
      };
      assert.equal(canNodeSaveBackAsL1Body(qaAnswered), true);
      assert.equal(canNodeSaveBackAsL1Body(userFreeNote), true);
      assert.equal(canNodeSaveBackAsL1Body(nodes[0]), true); // L1 vault note
      assert.equal(canNodeSaveBackAsL1Body(nL2), false); // L2 external/annotated blocked
      assert.equal(canNodeSaveBackAsL1Body(nodes[1]), false); // L3 blocked

      const mixedDraft = buildSaveBackDraft([qaAnswered, nodes[1]]);
      assert.equal(mixedDraft.eligibleCount, 1);
      assert.ok(mixedDraft.body.includes('My synthesis answer.'));
      assert.ok(!mixedDraft.body.includes('Someone else opinion.'), 'Non-L1 external text must not be laundered into L1 draft');

      const l3OnlyDraft = buildSaveBackDraft([nodes[1]]);
      assert.equal(l3OnlyDraft.eligibleCount, 0);
      assert.equal(l3OnlyDraft.body, '');

      const fixedNow = new Date(2026, 11, 7, 9, 5);
      const createPreview = buildSaveBackPreview({
        mode: 'create-new',
        body: '---\ntitle: old\n---\n\nClean body text',
        sourcePaths: ['30_Resources/l3.md'],
        now: fixedNow,
      });
      assert.ok(!createPreview.includes('title: old'), 'Create preview must strip user frontmatter like backend');
      assert.ok(createPreview.includes('created: 2026-12-07'), 'Create preview uses local YYYY-MM-DD');
      assert.ok(createPreview.includes('[[30_Resources/l3|l3]]'));

      const appendPreview = buildSaveBackPreview({
        mode: 'append-existing',
        body: '---\ntags: [x]\n---\n\nFollow-up block',
        sourcePaths: ['02_Zettelkasten/l1.md'],
        now: fixedNow,
      });
      assert.ok(!appendPreview.includes('tags: [x]'), 'Append preview must strip frontmatter like backend');
      assert.ok(appendPreview.includes('## ThoughtDAG Note (2026-12-07 09:05)'), 'Append preview uses YYYY-MM-DD HH:mm matching module.ts');

      const placedAnchor = { x: 400, y: 500 };
      const simNodes = [];
      for (let i = 0; i < 4; i++) {
        const pos = computeEvidenceCardPosition(placedAnchor, simNodes, i);
        assert.ok(pos.y <= placedAnchor.y, `Evidence card ${i} y=${pos.y} must be <= anchor y=${placedAnchor.y}`);
        simNodes.push({ ...qaAnswered, id: `ev-${i}`, position: pos });
      }

      const occupiedAnchor = { x: 400, y: 500 };
      const avoidedPos = findNonOverlappingPos(
        occupiedAnchor,
        [{ ...qaAnswered, id: 'occ-1', position: occupiedAnchor }],
        [{ dx: 0, dy: 0 }, { dx: 480, dy: 0 }],
      );
      assert.notDeepEqual(avoidedPos, occupiedAnchor, 'findNonOverlappingPos must avoid occupied drop anchor');
      assert.deepEqual(avoidedPos, { x: 880, y: 500 });

      recordPass('Context anti-pollution isolation (Slice 8)', 'L2/L3 external reference prefix in context & canvas-chat; vaultRelation non-leaking; anti-laundering & preview parity; non-downward evidence layout');
    } finally {
      if (prevLocalStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevLocalStorage;
      if (prevSessionStorage === undefined) delete globalThis.sessionStorage;
      else globalThis.sessionStorage = prevSessionStorage;
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevLocation === undefined) delete globalThis.location;
      else globalThis.location = prevLocation;
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
    }
  }

  // 5i. Slice 9 (Wave 1 Pillar A): Real YOLO v1.7.0 strict compatibility
  {
    const yoloBundle = resolve(tmpWork, 'yolo-adapter-v3.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/yolo-adapter.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: yoloBundle,
      logLevel: 'warning',
    });
    const pfBundle9 = resolve(tmpWork, 'policy-filter-v3.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/policy-filter.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: pfBundle9,
      logLevel: 'warning',
    });
    const modBundle9 = resolve(tmpWork, 'knowledge-module-v3.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/module.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: modBundle9,
      logLevel: 'warning',
    });
    const typesBundle9 = resolve(tmpWork, 'knowledge-types-v3.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/types.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: typesBundle9,
      logLevel: 'warning',
    });

    const { YoloPluginAdapter, DEFAULT_YOLO_QUERY_TIMEOUT_MS } = await import(pathToFileURL(yoloBundle).href);
    const { buildScopeForPreset } = await import(pathToFileURL(pfBundle9).href);
    const { VaultKnowledgeModule } = await import(pathToFileURL(modBundle9).href);
    const { DEFAULT_POLICY_CONFIG } = await import(pathToFileURL(typesBundle9).href);

    // 1) buildScopeForPreset must always emit files: [] and folders: [...]
    const emptyScope = buildScopeForPreset(DEFAULT_POLICY_CONFIG, 'l1-only');
    assert.ok(Array.isArray(emptyScope.files), 'buildScopeForPreset must always include files: []');
    assert.ok(Array.isArray(emptyScope.folders), 'buildScopeForPreset must always include folders: []');
    assert.ok(Array.isArray(emptyScope.exclude));

    // 2) Default cold-start timeout must be 30000ms
    assert.equal(DEFAULT_YOLO_QUERY_TIMEOUT_MS, 30000, 'Default YOLO timeout must be 30000ms');

    // 3) Strict YOLO v1.7.0 simulation: throws TypeError if scope.files or scope.folders is missing,
    //    returns { rows, baseline } from findSimilarChunks, metadata.{startLine, endLine, page},
    //    and exposes getDbManager().getVectorManager(kbId) stats + multi-KB search
    let simReturnNull = false;
    const strictYoloPlugin = {
      manifest: { version: '1.7.0' },
      settings: {
        embeddingModelId: 'yolo-local/bge-m3-fp16',
        embeddingModels: [
          { providerId: 'yolo-local', id: 'yolo-local/bge-m3-fp16', model: 'bge-m3-fp16', name: 'BGE-M3', dimension: 1024, nativeDimension: 1024 },
        ],
        knowledgeBases: [
          { id: 'kb-1', name: 'Default All', include: ['02_Zettelkasten'], exclude: [] },
          { id: 'kb-2', name: 'Reading', include: ['30_Resources'], exclude: [] },
        ],
      },
      getDbManager: () => ({
        getVectorManager: async (kbId) => ({
          getIndexedFileCount: async () => (kbId === 'kb-1' ? 120 : 35),
          getEmbeddingStats: async () => [
            {
              model: 'yolo-local/bge-m3-fp16',
              rowCount: kbId === 'kb-1' ? 11988 : 420,
              vectorBytes: (kbId === 'kb-1' ? 11988 : 420) * 1024 * 4,
            },
          ],
          countPendingChanges: async () => ({ changed: kbId === 'kb-1' ? 3 : 0, total: kbId === 'kb-1' ? 120 : 35 }),
        }),
      }),
      getRagAccess: () => ({
        listKnowledgeBases: async () => [
          { id: 'kb-1', name: 'Default All' },
          { id: 'kb-2', name: 'Reading' },
        ],
        getRagEngine: async (kbId) => ({
          processQuery: async ({ scope }) => {
            // Replicate real YOLO v1.7.0 unguarded length access
            const hasScope = Boolean(scope) && (scope.files.length > 0 || scope.folders.length > 0 || (scope.exclude?.length ?? 0) > 0);
            void hasScope;
            if (kbId === 'kb-2') {
              return [
                {
                  path: '30_Resources/paper.pdf',
                  content: 'Multi-KB hit from Reading KB',
                  similarity: 0.91,
                  metadata: { startLine: 5, endLine: 9, page: 4 },
                },
              ];
            }
            return [
              {
                path: '02_Zettelkasten/note-a.md',
                content: 'Original note from Default All KB',
                similarity: 0.87,
                metadata: { startLine: 14, endLine: 22 },
              },
            ];
          },
          findSimilarChunks: async () => {
            if (simReturnNull) return null;
            return {
              rows: [
                {
                  path: '02_Zettelkasten/note-b.md',
                  content: 'Similar row note',
                  similarity: 0.84,
                  metadata: { startLine: 12, endLine: 18, page: 7 },
                },
              ],
              baseline: 0.42,
            };
          },
        }),
      }),
    };

    const strictAdapter = new YoloPluginAdapter(() => strictYoloPlugin);
    const det9 = await strictAdapter.detect();
    assert.equal(det9.present, true);
    assert.equal(det9.embeddingModelId, 'yolo-local/bge-m3-fp16');
    assert.equal(det9.embeddingModelName, 'BGE-M3');
    assert.equal(det9.embeddingDimension, 1024);
    assert.equal(det9.kbList?.[0]?.stats?.indexedDocs, 120);
    assert.equal(det9.kbList?.[0]?.stats?.vectorChunks, 11988);
    assert.equal(det9.kbList?.[0]?.stats?.estimatedMb, 12.32, '11988 * (1024 + 4) / 1e6 = 12.32 MB');
    assert.equal(det9.kbList?.[0]?.stats?.pendingChanges, 3);

    const scopedSearch = await strictAdapter.search({ query: 'test', limit: 5, kbId: 'kb-1', scope: { exclude: ['.obsidian'] } });
    assert.equal(scopedSearch.ok, true, 'Must not throw TypeError when caller omits scope.files/folders');
    assert.deepEqual(scopedSearch.hits[0]?.lineRange, [14, 22], 'Must extract metadata.startLine/endLine');

    const federated = await strictAdapter.search({ query: 'test', limit: 5, kbIds: ['kb-1', 'kb-2'], scope: emptyScope });
    assert.equal(federated.ok, true);
    assert.equal(federated.hits.length, 2, 'Federated multi-KB search merges hits from kb-1 and kb-2');
    assert.equal(federated.hits[0]?.path, '30_Resources/paper.pdf');
    assert.equal(federated.hits[0]?.page, 4, 'Must extract metadata.page');
    assert.deepEqual(federated.hits[0]?.lineRange, [5, 9]);

    const rowsSim = await strictAdapter.findSimilar({ path: '02_Zettelkasten/note-a.md', limit: 5, kbId: 'kb-1' });
    assert.equal(rowsSim.ok, true);
    assert.equal(rowsSim.hits[0]?.path, '02_Zettelkasten/note-b.md');
    assert.deepEqual(rowsSim.hits[0]?.lineRange, [12, 18]);
    assert.equal(rowsSim.hits[0]?.page, 7);

    simReturnNull = true;
    const nullSim = await strictAdapter.findSimilar({ path: '02_Zettelkasten/note-a.md', limit: 5, kbId: 'kb-1' });
    assert.equal(nullSim.ok, false, 'null return from findSimilarChunks must trigger degraded fallback');
    assert.equal(nullSim.degraded, true);

    // 4) Verify VaultKnowledgeModule.neighbors falls back to BM25 when YOLO findSimilar returns null
    const fbVault = resolve(tmpWork, 'yolo-null-fb-vault');
    mkdirSync(resolve(fbVault, '02_Zettelkasten'), { recursive: true });
    writeFileSync(resolve(fbVault, '02_Zettelkasten/note-a.md'), '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# Note A\n\nCognitive graph architecture semantics.', 'utf8');
    writeFileSync(resolve(fbVault, '02_Zettelkasten/note-b.md'), '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# Note B\n\nCognitive graph architecture experiments.', 'utf8');
    const fbNotes = new Map([
      ['02_Zettelkasten/note-a.md', readFileSync(resolve(fbVault, '02_Zettelkasten/note-a.md'), 'utf8')],
      ['02_Zettelkasten/note-b.md', readFileSync(resolve(fbVault, '02_Zettelkasten/note-b.md'), 'utf8')],
    ]);
    const fbHost = {
      getVaultId: () => 'fb-vault',
      getVaultName: () => 'FbVault',
      getVaultBasePath: () => fbVault,
      getPluginCacheDir: () => null,
      listMarkdownMeta: () => [...fbNotes.keys()].map((p) => ({
        path: p, basename: p.split('/').pop().replace(/\.md$/, ''), mtime: 1000, size: 100, aliases: [], tags: [], headings: [], frontmatter: {},
      })),
      getMarkdownMeta: (p) => fbNotes.has(p) ? {
        path: p, basename: p.split('/').pop().replace(/\.md$/, ''), mtime: 1000, size: 100, aliases: [], tags: [], headings: [], frontmatter: {},
      } : null,
      readNote: async (p) => fbNotes.get(p) ?? null,
      fileExists: async (p) => fbNotes.has(p),
      getMtime: async (p) => ({ exists: fbNotes.has(p), mtime: 1000 }),
      listFolders: () => ['02_Zettelkasten'],
      getResolvedLinks: () => ({}),
      openNote: async () => {},
      createFile: async () => ({ mtime: 1000 }),
      appendFile: async () => ({ mtime: 1000 }),
      readVaultPolicyFile: async () => null,
      getYoloPlugin: () => strictYoloPlugin,
    };
    const fbKm = new VaultKnowledgeModule(fbHost, { tierPreset: 'l1-only' });
    await fbKm.initialize();
    const fbNeighbors = await fbKm.neighbors({ path: '02_Zettelkasten/note-a.md', limit: 5 });
    assert.equal(fbNeighbors.activeBackend, 'builtin-bm25', 'YOLO null findSimilar must fall back to BM25');
    assert.ok(fbNeighbors.neighbors.some((n) => n.path === '02_Zettelkasten/note-b.md'), 'BM25 fallback must find semantic neighbor');
    fbKm.dispose();

    recordPass('Real YOLO v1.7.0 strict compatibility (Slice 9)', 'scope.files/folders, {rows,baseline}, null fallback, metadata line/page, 30s timeout, multi-KB stats');
  }

  // 5j. Slice 10 (Wave 1 Pillar B): Multi-KB CRUD, strategy isolation, concurrency pool + 429 backoff, auto-update debounce, policy detection
  {
    const typesBundle10 = resolve(tmpWork, 'knowledge-types-s10.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/types.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: typesBundle10,
      logLevel: 'warning',
    });
    const modBundle10 = resolve(tmpWork, 'knowledge-module-s10.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/module.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: modBundle10,
      logLevel: 'warning',
    });
    const { mergeKnowledgeSettings, KB_PRESET_TEMPLATES } = await import(pathToFileURL(typesBundle10).href);
    const { VaultKnowledgeModule } = await import(pathToFileURL(modBundle10).href);

    // 1) Legacy settings migration without knowledgeBases
    const migrated = mergeKnowledgeSettings({
      tierPreset: 'l1-l2',
      yoloKbId: 'legacy-yolo-kb',
      policy: {
        includeFolders: ['02_Zettelkasten'],
        excludeFolders: ['99_Temp'],
        writeWhitelistFolders: ['01_Inbox'],
      },
    });
    assert.ok(Array.isArray(migrated.knowledgeBases) && migrated.knowledgeBases.length === 1);
    assert.equal(migrated.activeKbId, migrated.knowledgeBases[0].id);
    assert.equal(migrated.knowledgeBases[0].tierPreset, 'l1-l2');
    assert.deepEqual(migrated.knowledgeBases[0].includeFolders, ['02_Zettelkasten']);
    assert.deepEqual(migrated.knowledgeBases[0].excludeFolders, ['99_Temp']);
    assert.equal(migrated.knowledgeBases[0].yoloKbId, 'legacy-yolo-kb');
    assert.equal(migrated.retrieval.embeddingConcurrency, 10);
    assert.equal(migrated.retrieval.topK, 10);
    assert.equal(migrated.retrieval.minSimilarity, 0);
    assert.equal(migrated.retrieval.yoloQueryTimeoutMs, 30000);
    assert.ok(KB_PRESET_TEMPLATES.length >= 4, 'Must expose at least 4 KB preset templates');

    // 2) Mock concurrent embedding server with HTTP 429 exponential backoff
    let inFlight = 0;
    let peakConcurrency = 0;
    let remaining429s = 2;
    const poolSrv = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/embeddings') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];

        if (remaining429s > 0 && !String(inputs[0]).startsWith('QUERY:')) {
          remaining429s--;
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
          res.end(JSON.stringify({ error: { message: 'rate limited' } }));
          return;
        }

        inFlight++;
        if (inFlight > peakConcurrency) peakConcurrency = inFlight;
        await new Promise((r) => setTimeout(r, 35));
        inFlight--;

        const data = inputs.map((inp, index) => {
          const s = String(inp).toLowerCase();
          if (s.includes('lowsim')) return { index, embedding: [0.0, 1.0, 0.0] };
          if (s.includes('midsim')) return { index, embedding: [0.4, 0.9165, 0.0] };
          return { index, embedding: [1.0, 0.0, 0.0] };
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => poolSrv.listen(0, '127.0.0.1', r));
    const poolPort = poolSrv.address().port;

    try {
      const kbVault = resolve(tmpWork, 'multi-kb-vault');
      mkdirSync(resolve(kbVault, '02_Zettelkasten'), { recursive: true });
      mkdirSync(resolve(kbVault, '30_Resources'), { recursive: true });
      mkdirSync(resolve(kbVault, '40_Archives'), { recursive: true });
      writeFileSync(resolve(kbVault, 'vault-policy.json'), JSON.stringify({
        fail_closed: true,
        ignore_paths: ['40_Archives'],
        required_yaml_keys: ['source_tier', 'authorship', 'profile_eligible'],
        directory_defaults: {
          '02_Zettelkasten': { source_tier: 'L1', authorship: 'user_original', profile_eligible: true },
          '30_Resources': { source_tier: 'L3', authorship: 'external_reference', profile_eligible: false },
        },
      }), 'utf8');

      const kbFiles = new Map([
        ['02_Zettelkasten/n1.md', '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# Alpha High\n\nAlpha core highsim topic.'],
        ['02_Zettelkasten/n2.md', '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# Beta High\n\nBeta core highsim topic.'],
        ['02_Zettelkasten/n3.md', '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# Gamma Mid\n\nGamma midsim topic.'],
        ['02_Zettelkasten/n4.md', '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# Delta Low\n\nDelta lowsim unrelated topic.'],
        ['02_Zettelkasten/n5.md', '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# Epsilon High\n\nEpsilon core highsim topic.'],
        ['30_Resources/ext-1.md', '# Reading Note\n\nExternal reading core highsim topic.'],
        ['40_Archives/old-1.md', '# Old Archive\n\nArchived highsim leak.'],
      ]);
      for (const [rel, txt] of kbFiles) {
        writeFileSync(resolve(kbVault, rel), txt, 'utf8');
      }

      let yoloQueryCount = 0;
      const kbHost = {
        getVaultId: () => 'kb-vault',
        getVaultName: () => 'MultiKbVault',
        getVaultBasePath: () => kbVault,
        getPluginCacheDir: () => null,
        listMarkdownMeta: () => [...kbFiles.keys()].map((p) => ({
          path: p, basename: p.split('/').pop().replace(/\.md$/, ''), mtime: 1000, size: 100, aliases: [], tags: [], headings: [], frontmatter: {},
        })),
        getMarkdownMeta: (p) => kbFiles.has(p) ? {
          path: p, basename: p.split('/').pop().replace(/\.md$/, ''), mtime: 1000, size: 100, aliases: [], tags: [], headings: [], frontmatter: {},
        } : null,
        readNote: async (p) => kbFiles.get(p) ?? null,
        fileExists: async (p) => existsSync(resolve(kbVault, p)),
        getMtime: async (p) => ({ exists: kbFiles.has(p), mtime: 1000 }),
        listFolders: () => ['02_Zettelkasten', '30_Resources'],
        getResolvedLinks: () => ({}),
        openNote: async () => {},
        createFile: async () => ({ mtime: 1000 }),
        appendFile: async () => ({ mtime: 1000 }),
        readVaultPolicyFile: async () => ({ path: 'vault-policy.json', raw: readFileSync(resolve(kbVault, 'vault-policy.json'), 'utf8') }),
        getYoloPlugin: () => ({
          manifest: { version: '1.7.0' },
          settings: {
            embeddingModelId: 'yolo-local/bge-m3-fp16',
            embeddingModels: [{ id: 'yolo-local/bge-m3-fp16', name: 'BGE-M3', dimension: 1024 }],
          },
          getDbManager: () => ({
            getVectorManager: async () => ({
              getIndexedFileCount: async () => 7,
              getEmbeddingStats: async () => [{ model: 'yolo-local/bge-m3-fp16', rowCount: 40, vectorBytes: 40 * 1024 * 4 }],
              countPendingChanges: async () => ({ changed: 0, total: 7 }),
            }),
          }),
          getRagAccess: () => ({
            listKnowledgeBases: async () => [{ id: 'yolo-all', name: 'YOLO All' }],
            getRagEngine: async () => ({
              processQuery: async () => {
                yoloQueryCount++;
                return [
                  { path: '02_Zettelkasten/n1.md', content: 'YOLO L1 hit', similarity: 0.92, metadata: { startLine: 1, endLine: 2 } },
                  { path: '02_Zettelkasten/n4.md', content: 'YOLO weak hit', similarity: 0.25, metadata: { startLine: 1, endLine: 2 } },
                  { path: '30_Resources/ext-1.md', content: 'YOLO L3 hit', similarity: 0.95, metadata: { startLine: 1, endLine: 2 } },
                  { path: '40_Archives/old-1.md', content: 'YOLO Archive hit', similarity: 0.99, metadata: { startLine: 1, endLine: 2 } },
                ];
              },
            }),
          }),
        }),
      };

      const km = new VaultKnowledgeModule(
        kbHost,
        {
          embedding: {
            enabled: true,
            baseURL: `http://127.0.0.1:${poolPort}/v1`,
            apiKey: '',
            model: 'mock-pool-embed',
            chunkSize: 1000,
            chunkOverlap: 200,
          },
          retrieval: {
            minSimilarity: 0.6,
            topK: 2,
            embeddingConcurrency: 4,
            autoUpdateEnabled: false,
            autoUpdateDebounceMs: 60,
            indexPdf: false,
            yoloQueryTimeoutMs: 30000,
          },
        },
        { vectorRetryBaseDelayMs: 5 },
      );

      // Before importing policy, policyFileDetected must be true and policyLoaded false
      const prePolicyStatus = await km.getStatus();
      assert.equal(prePolicyStatus.policyFileDetected, true, 'Must detect vault-policy.json in vault root');
      assert.equal(prePolicyStatus.policyLoaded, false);

      await km.importVaultPolicy();
      await km.initialize();

      const postStatus = await km.getStatus();
      assert.equal(postStatus.policyLoaded, true);
      assert.equal(remaining429s, 0, '429 retries must have been exercised and succeeded');
      assert.ok(peakConcurrency >= 2 && peakConcurrency <= 4, `Expected bounded concurrency 2..4, got ${peakConcurrency}`);

      // Create custom built-in L1 KB & YOLO mirror L1 KB & Reading L3 KB
      const kbL1 = await km.createKnowledgeBase({
        name: 'Pure L1 Builtin',
        includeFolders: ['02_Zettelkasten'],
        excludeFolders: [],
        tierPreset: 'l1-only',
        sourceMode: 'builtin',
      });
      const kbReading = await km.createKnowledgeBase({
        name: 'Reading L3',
        includeFolders: ['30_Resources'],
        excludeFolders: [],
        tierPreset: 'all',
        sourceMode: 'builtin',
      });
      const kbMirror = await km.createKnowledgeBase({
        name: 'YOLO Mirror L1',
        includeFolders: [],
        excludeFolders: [],
        tierPreset: 'l1-only',
        sourceMode: 'yolo-mirror',
        yoloKbId: 'yolo-all',
      });

      // Builtin custom KB must NOT call YOLO and must honor topK=2 and minSimilarity=0.6
      await km.setActiveKnowledgeBase(kbL1.config.id);
      yoloQueryCount = 0;
      const l1Semantic = await km.search({ query: 'QUERY: highsim', mode: 'semantic' });
      assert.equal(yoloQueryCount, 0, 'Custom builtin KB must not query YOLO');
      assert.ok(l1Semantic.results.length <= 2, 'Default topK=2 must cap search results');
      assert.ok(!l1Semantic.results.some((r) => r.path === '02_Zettelkasten/n4.md'), 'minSimilarity=0.6 must exclude lowsim hit');
      assert.ok(!l1Semantic.results.some((r) => r.path === '30_Resources/ext-1.md'), 'L1 KB excludes L3 folder');

      // Reading KB scopes to 30_Resources
      await km.setActiveKnowledgeBase(kbReading.config.id);
      const readingHits = await km.search({ query: 'Reading', mode: 'lexical' });
      assert.ok(readingHits.results.some((r) => r.path === '30_Resources/ext-1.md'));
      assert.ok(readingHits.results.every((r) => r.path.startsWith('30_Resources/')));

      // YOLO Mirror L1 KB calls YOLO AND strictly blocks L3, Archive, and below-minSimilarity YOLO hits
      await km.setActiveKnowledgeBase(kbMirror.config.id);
      yoloQueryCount = 0;
      const mirrorHits = await km.search({ query: 'highsim', mode: 'semantic' });
      assert.equal(yoloQueryCount, 1, 'yolo-mirror KB must query YOLO');
      assert.ok(mirrorHits.results.some((r) => r.path === '02_Zettelkasten/n1.md'));
      assert.ok(!mirrorHits.results.some((r) => r.path === '02_Zettelkasten/n4.md'), 'minSimilarity=0.6 excludes 0.25 YOLO hit');
      assert.ok(!mirrorHits.results.some((r) => r.path === '30_Resources/ext-1.md'), 'L1 mirror blocks L3 hit');
      assert.ok(!mirrorHits.results.some((r) => r.path === '40_Archives/old-1.md'), 'L1 mirror blocks Archive hit');

      // Update and delete KBs; refuse deleting the last remaining KB
      const updated = await km.updateKnowledgeBase(kbReading.config.id, { name: 'Reading Renamed' });
      assert.equal(updated.config.name, 'Reading Renamed');
      await km.deleteKnowledgeBase(kbReading.config.id);
      await km.deleteKnowledgeBase(kbMirror.config.id);
      await km.deleteKnowledgeBase(kbL1.config.id);
      const listed = await km.listKnowledgeBases();
      assert.equal(listed.length, 1);
      await assert.rejects(() => km.deleteKnowledgeBase(listed[0].config.id), (e) => e && e.status === 400);

      // Auto-update off queues pending changes; turning on + enqueue flushes debounced batch
      kbFiles.set('02_Zettelkasten/n6.md', '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# Auto Queue Note\n\nQueued when autoUpdate off.');
      writeFileSync(resolve(kbVault, '02_Zettelkasten/n6.md'), kbFiles.get('02_Zettelkasten/n6.md'), 'utf8');
      km.enqueueAutoUpdate({ type: 'upsert', path: '02_Zettelkasten/n6.md' });
      const pausedStatus = await km.getStatus();
      assert.ok(pausedStatus.pendingChanges >= 1, 'autoUpdateEnabled=false must track pendingChanges instead of indexing immediately');
      assert.equal(pausedStatus.autoUpdateEnabled, false);

      km.updateSettings({ retrieval: { ...km.getSettings().retrieval, autoUpdateEnabled: true } });
      km.enqueueAutoUpdate({ type: 'upsert', path: '02_Zettelkasten/n6.md' });
      await new Promise((r) => setTimeout(r, 150));
      const flushedStatus = await km.getStatus();
      assert.equal(flushedStatus.pendingChanges, 0, 'Debounced auto-update must flush pending changes');

      // Clear index zeroes counts
      const clearedStatus = await km.clearIndex();
      assert.equal(clearedStatus.indexedCount, 0);
      assert.equal(clearedStatus.vectorIndexedCount, 0);

      km.dispose();
    } finally {
      await new Promise((r) => poolSrv.close(r));
    }

    recordPass('Multi-KB CRUD, strategy isolation, concurrency pool & 429 backoff (Slice 10)', 'migration, 4 templates, YOLO mirror L1 guard, concurrency 2..4 + 429 retry, autoUpdate debounce, clearIndex');
  }

  // 5k. Slice 11 (Wave 1 Pillar C): WebSearchRouter, 6 web engines fallback, Key redaction, arXiv/S2, AgentReachAdapter safety
  {
    const searchRouterBundle = resolve(tmpWork, 'search-router.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/search/router.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: searchRouterBundle,
      logLevel: 'warning',
    });
    const agentReachBundle = resolve(tmpWork, 'agent-reach-adapter.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/search/agent-reach-adapter.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: agentReachBundle,
      logLevel: 'warning',
    });
    const { WebSearchRouter } = await import(pathToFileURL(searchRouterBundle).href);
    const { AgentReachAdapter } = await import(pathToFileURL(agentReachBundle).href);

    const secretKeys = {
      tavily: 'tvly-secret-test-key-9999',
      exa: 'exa-secret-test-key-7777',
      metaso: 'mts-secret-test-key-8888',
      firecrawl: 'fc-secret-test-key-6666',
      brave: 'brv-secret-test-key-5555',
      serper: 'srp-secret-test-key-4444',
    };

    const mockSearchSrv = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/tavily') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Invalid token ${secretKeys.tavily}` }));
        return;
      }
      if (reqUrl.pathname === '/exa') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results: [] }));
        return;
      }
      if (reqUrl.pathname === '/metaso') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errCode: 401, errMsg: `Metaso rejected ${secretKeys.metaso}` }));
        return;
      }
      if (reqUrl.pathname === '/firecrawl') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: {
            web: [
              { title: 'Firecrawl Hit', url: 'https://example.org/fc', description: 'Firecrawl body snippet' },
            ],
          },
        }));
        return;
      }
      if (reqUrl.pathname === '/brave') {
        assert.equal(req.headers['x-subscription-token'], secretKeys.brave);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          web: {
            results: [
              { title: 'Brave Hit', url: 'https://example.org/br', description: 'Brave desc', age: '2026-12-01' },
            ],
          },
        }));
        return;
      }
      if (reqUrl.pathname === '/serper') {
        assert.equal(req.headers['x-api-key'], secretKeys.serper);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          organic: [
            { title: 'Serper Hit', url: 'https://example.org/sp', snippet: 'Serper snippet', date: '2026-12-02' },
          ],
        }));
        return;
      }
      if (reqUrl.pathname === '/arxiv') {
        res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?><feed><entry><id>http://arxiv.org/abs/2501.00001</id><title>Graph Paper</title><summary>Abstract text</summary><published>2025-01-01T00:00:00Z</published><author><name>Alice</name></author></entry></feed>`);
        return;
      }
      if (reqUrl.pathname === '/s2') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { title: 'S2 Paper', url: 'https://semanticscholar.org/paper/1', abstract: 'S2 abstract', year: 2025, citationCount: 42, authors: [{ name: 'Bob' }] },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockSearchSrv.listen(0, '127.0.0.1', r));
    const srvBase = `http://127.0.0.1:${mockSearchSrv.address().port}`;

    try {
      let execCalls = 0;
      let mockAgentMode = 'ok';
      const mockAgentReach = new AgentReachAdapter({
        resolveExeFn: () => 'C:\\mock\\agent-reach.exe',
        execFileFn: async (_exe, args, opts) => {
          execCalls++;
          if (opts?.signal?.aborted) {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            throw err;
          }
          if (args[0] === 'channels') {
            return {
              stdout: JSON.stringify({
                ok: true,
                channels: [
                  { name: 'web', description: 'Web search', level: 'default' },
                  { name: 'github', description: 'GitHub repos', level: 'default' },
                  { name: 'xiaohongshu', description: 'Xiaohongshu notes', level: 'optional' },
                ],
              }),
              stderr: '',
            };
          }
          if (args[0] === 'doctor') {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: {
                  version: '1.6.1',
                  channels: [
                    { channel: 'web', level: 'default', status: 'unverified', hint: 'agent-reach check web' },
                    { channel: 'github', level: 'default', status: 'unverified', hint: 'agent-reach check github' },
                    { channel: 'xiaohongshu', level: 'optional', status: 'not_added', hint: 'agent-reach add xiaohongshu' },
                  ],
                },
              }),
              stderr: '',
            };
          }
          if (mockAgentMode === 'need_login') {
            return {
              stdout: JSON.stringify({
                ok: false,
                error: { code: 'NEED_LOGIN', message: 'Login required', hint: 'agent-reach login xiaohongshu' },
              }),
              stderr: '',
            };
          }
          if (mockAgentMode === 'rate_limited') {
            return {
              stdout: JSON.stringify({
                ok: false,
                error: { code: 'RATE_LIMITED', message: 'Too many requests', hint: 'Wait and retry' },
              }),
              stderr: '',
            };
          }
          if (mockAgentMode === 'hang') {
            return await new Promise((_, reject) => {
              opts?.signal?.addEventListener('abort', () => {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
              }, { once: true });
            });
          }
          return {
            stdout: JSON.stringify({
              ok: true,
              items: [
                { title: 'GH Repo Hit', url: 'https://github.com/org/repo', author: 'org', text: 'Repo README snippet' },
              ],
            }),
            stderr: '',
          };
        },
      });

      // Security checks on AgentReachAdapter BEFORE execFile is ever called
      execCalls = 0;
      for (const badReq of [
        { channel: 'github', action: 'login', query: 'foo' },
        { channel: 'github', action: 'add', query: 'foo' },
        { channel: 'github', action: '--help', query: 'foo' },
        { channel: '../etc', action: 'search', query: 'foo' },
        { action: 'read', url: 'file:///etc/passwd' },
        { channel: 'unknownchan', action: 'search', query: 'foo' },
      ]) {
        const res = await mockAgentReach.execute(badReq);
        assert.equal(res.ok, false);
        assert.equal(res.errorCode, 'INVALID_COMMAND');
      }
      assert.equal(execCalls, 0, 'Unsafe Agent Reach inputs must be rejected before invoking execFile');

      const channelsInfo = await mockAgentReach.listChannels(true);
      assert.equal(channelsInfo.installed, true);
      assert.equal(channelsInfo.version, '1.6.1');
      assert.equal(channelsInfo.channels.find((c) => c.name === 'github')?.available, true);
      assert.equal(channelsInfo.channels.find((c) => c.name === 'xiaohongshu')?.available, false);

      mockAgentMode = 'need_login';
      const loginNeeded = await mockAgentReach.execute({ channel: 'xiaohongshu', action: 'search', query: 'notes' });
      assert.equal(loginNeeded.ok, false);
      assert.equal(loginNeeded.errorCode, 'NEED_LOGIN');
      assert.ok(loginNeeded.guidance?.includes('agent-reach login xiaohongshu'));

      mockAgentMode = 'rate_limited';
      const rateLtd = await mockAgentReach.execute({ channel: 'github', action: 'search', query: 'notes' });
      assert.equal(rateLtd.ok, false);
      assert.equal(rateLtd.errorCode, 'RATE_LIMITED');

      mockAgentMode = 'hang';
      const hangAc = new AbortController();
      setTimeout(() => hangAc.abort(), 25);
      const abortedRes = await mockAgentReach.execute({ channel: 'github', action: 'search', query: 'notes' }, hangAc.signal);
      assert.equal(abortedRes.ok, false);
      assert.equal(abortedRes.errorCode, 'ABORTED');

      mockAgentMode = 'ok';

      const router = new WebSearchRouter(
        {
          preferNativeModelSearch: false,
          engines: [
            { id: 'tavily', enabled: true, priority: 0, apiKey: secretKeys.tavily },
            { id: 'exa', enabled: true, priority: 1, apiKey: secretKeys.exa },
            { id: 'metaso', enabled: true, priority: 2, apiKey: secretKeys.metaso },
            { id: 'firecrawl', enabled: true, priority: 3, apiKey: secretKeys.firecrawl },
            { id: 'brave', enabled: true, priority: 4, apiKey: secretKeys.brave },
            { id: 'serper', enabled: true, priority: 5, apiKey: secretKeys.serper },
          ],
          academic: { arxivEnabled: true, semanticScholarEnabled: true },
          agentReach: { enabled: true, useAsWebFallback: false, customPath: '', timeoutMs: 25000 },
        },
        {
          agentReachAdapter: mockAgentReach,
          endpointOverrides: {
            tavily: `${srvBase}/tavily`,
            exa: `${srvBase}/exa`,
            metaso: `${srvBase}/metaso`,
            firecrawl: `${srvBase}/firecrawl`,
            brave: `${srvBase}/brave`,
            serper: `${srvBase}/serper`,
            arxiv: `${srvBase}/arxiv`,
            semantic_scholar: `${srvBase}/s2`,
          },
        },
      );

      // Key masking & zero plaintext exposure in getPublicConfig()
      const pubCfg = await router.getPublicConfig();
      const pubJson = JSON.stringify(pubCfg);
      for (const sec of Object.values(secretKeys)) {
        assert.ok(!pubJson.includes(sec), 'getPublicConfig() must never leak any plaintext API key');
      }
      assert.equal(pubCfg.engines.find((e) => e.id === 'tavily')?.configured, true);
      assert.equal(pubCfg.engines.find((e) => e.id === 'tavily')?.keyHint, '••••9999');

      // Priority fallback chain: tavily(500) -> exa(empty) -> metaso(200 error) -> firecrawl(ok)
      const fallbackRes = await router.searchWeb({ query: 'knowledge graph', limit: 3 });
      assert.equal(fallbackRes.ok, true);
      assert.equal(fallbackRes.engine, 'firecrawl');
      assert.equal(fallbackRes.attempts.length, 4);
      assert.equal(fallbackRes.items[0].sourceTier, 'L3');
      assert.equal(fallbackRes.items[0].authorship, 'external_reference');
      assert.equal(fallbackRes.items[0].profileEligible, false);
      const attemptsStr = JSON.stringify(fallbackRes.attempts);
      for (const sec of Object.values(secretKeys)) {
        assert.ok(!attemptsStr.includes(sec), 'Error attempts must redact plaintext API keys');
      }

      // Direct Brave & Serper adapters
      const braveRes = await router.searchWeb({ query: 'test', engine: 'brave', limit: 2 });
      assert.equal(braveRes.ok, true);
      assert.equal(braveRes.items[0].title, 'Brave Hit');
      const serperRes = await router.searchWeb({ query: 'test', engine: 'serper', limit: 2 });
      assert.equal(serperRes.ok, true);
      assert.equal(serperRes.items[0].title, 'Serper Hit');

      // Academic search (arXiv + Semantic Scholar)
      const acadRes = await router.searchAcademic({ query: 'graph', source: 'both', limit: 3 });
      assert.equal(acadRes.ok, true);
      assert.ok(acadRes.items.some((i) => i.engine === 'arxiv' && i.url === 'https://arxiv.org/abs/2501.00001'));
      assert.ok(acadRes.items.some((i) => i.engine === 'semantic_scholar' && i.sourceTier === 'L3' && i.profileEligible === false));
    } finally {
      await new Promise((r) => mockSearchSrv.close(r));
    }

    recordPass('WebSearchRouter, 6 web engines, arXiv/S2 & AgentReachAdapter (Slice 11)', 'priority fallback, key redaction/masking, strict L3 tagging, AgentReach whitelist & abort');
  }

  // 5l. Slice 12 (Wave 1 Pillar C): Bridge /api/vault/kbs*, /api/search/* security, /api/models capabilities & /api/stream tool loop
  {
    const modBundle12 = resolve(tmpWork, 'knowledge-module-s12.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/module.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: modBundle12,
      logLevel: 'warning',
    });
    const searchBundle12 = resolve(tmpWork, 'search-router-s12.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/search/router.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: searchBundle12,
      logLevel: 'warning',
    });
    const { VaultKnowledgeModule } = await import(pathToFileURL(modBundle12).href);
    const { WebSearchRouter } = await import(pathToFileURL(searchBundle12).href);

    const secretTavilyKey = 'tvly-bridge-secret-key-1234';
    let upstreamMode = 'tool-calling';
    const llmRequests = [];

    const mockSearchBackend = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/tavily') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          results: [
            { title: 'ThoughtDAG Guide', url: 'https://example.com/tdag', content: 'Thought graphs connect claims and sources.' },
          ],
        }));
        return;
      }
      if (u.pathname === '/arxiv') {
        res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
        res.end('<?xml version="1.0"?><feed><entry><id>http://arxiv.org/abs/2502.00001</id><title>Arxiv Paper</title><summary>Arxiv summary</summary><published>2025-02-01T00:00:00Z</published></entry></feed>');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockSearchBackend.listen(0, '127.0.0.1', r));
    const searchSrvBase = `http://127.0.0.1:${mockSearchBackend.address().port}`;

    const mockToolLlmSrv = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        llmRequests.push(parsed);

        if (upstreamMode === 'no-tools-400' && Array.isArray(parsed.tools) && parsed.tools.length > 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'tools parameter not supported by this channel' } }));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        const hasToolMsg = Array.isArray(parsed.messages) && parsed.messages.some((m) => m.role === 'tool');
        if (upstreamMode === 'tool-calling' && !hasToolMsg && Array.isArray(parsed.tools) && parsed.tools.length > 0) {
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{ index: 0, id: 'call_ws_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"latest' } }],
              },
            }],
          })}\n\n`);
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{ index: 0, function: { arguments: ' thought graph"}' } }],
              },
              finish_reason: 'tool_calls',
            }],
          })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        if (upstreamMode === 'no-tools-400') {
          const allText = JSON.stringify(parsed.messages);
          assert.ok(allText.includes('ThoughtDAG Guide'), 'Pre-search fallback must inject search snippet into messages');
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Fallback synthesized from [1].' } }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Based on [1], thought graphs rock.' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockToolLlmSrv.listen(0, '127.0.0.1', r));
    const llmBase = `http://127.0.0.1:${mockToolLlmSrv.address().port}/v1`;

    const s12Vault = resolve(tmpWork, 's12-vault');
    mkdirSync(resolve(s12Vault, '02_Zettelkasten'), { recursive: true });
    writeFileSync(resolve(s12Vault, '02_Zettelkasten/a.md'), '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# A\nHello', 'utf8');
    const km12 = new VaultKnowledgeModule(
      {
        getVaultId: () => 's12-vault',
        getVaultName: () => 'S12Vault',
        getVaultBasePath: () => s12Vault,
        getPluginCacheDir: () => null,
        listMarkdownMeta: () => [{ path: '02_Zettelkasten/a.md', basename: 'a', mtime: 1000, size: 50, aliases: [], tags: [], headings: [], frontmatter: {} }],
        getMarkdownMeta: (p) => p === '02_Zettelkasten/a.md' ? { path: '02_Zettelkasten/a.md', basename: 'a', mtime: 1000, size: 50, aliases: [], tags: [], headings: [], frontmatter: {} } : null,
        readNote: async (p) => p === '02_Zettelkasten/a.md' ? readFileSync(resolve(s12Vault, p), 'utf8') : null,
        fileExists: async (p) => existsSync(resolve(s12Vault, p)),
        getMtime: async (p) => ({ exists: existsSync(resolve(s12Vault, p)), mtime: 1000 }),
        listFolders: () => ['02_Zettelkasten'],
        getResolvedLinks: () => ({}),
        openNote: async () => {},
        createFile: async () => ({ mtime: 1000 }),
        appendFile: async () => ({ mtime: 1000 }),
        readVaultPolicyFile: async () => null,
        getYoloPlugin: () => null,
      },
      {},
    );
    await km12.initialize();

    const router12 = new WebSearchRouter(
      {
        preferNativeModelSearch: false,
        engines: [
          { id: 'tavily', enabled: true, priority: 0, apiKey: secretTavilyKey },
        ],
        academic: { arxivEnabled: true, semanticScholarEnabled: false },
        agentReach: { enabled: false, useAsWebFallback: false, customPath: '', timeoutMs: 25000 },
      },
      {
        endpointOverrides: {
          tavily: `${searchSrvBase}/tavily`,
          arxiv: `${searchSrvBase}/arxiv`,
        },
      },
    );

    const b12Port = await getFreePort();
    const b12Tok = randomBytes(32).toString('hex');
    let persistedCount = 0;
    const b12 = await startBridgeServer({
      port: b12Port,
      sessionToken: b12Tok,
      assets: syntheticAssets,
      knowledge: km12,
      search: router12,
      onKnowledgePersist: () => { persistedCount++; },
    });
    const b12Host = `127.0.0.1:${b12Port}`;
    const b12Origin = `http://127.0.0.1:${b12Port}`;
    const b12Headers = { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': b12Tok };

    try {
      // 1) 4-layer security checks on all new routes
      for (const [m, p] of [
        ['GET', '/api/vault/kbs'],
        ['POST', '/api/vault/kbs'],
        ['PUT', '/api/vault/kbs/default'],
        ['POST', '/api/vault/kbs/default/activate'],
        ['DELETE', '/api/vault/kbs/default'],
        ['GET', '/api/search/config'],
        ['POST', '/api/search/web'],
        ['POST', '/api/search/academic'],
        ['POST', '/api/search/agent-reach'],
        ['GET', '/api/search/agent-reach/channels'],
        ['POST', '/api/search/test'],
      ]) {
        const noTok = await rawHttpRequest({ port: b12Port, method: m, path: p, headers: { Host: b12Host } });
        assert.equal(noTok.status, 401, `${m} ${p} without token -> 401`);
        const badOrig = await rawHttpRequest({
          port: b12Port,
          method: m,
          path: p,
          headers: { Host: b12Host, Origin: 'https://evil.test', 'X-ThoughtDAG-Token': b12Tok },
        });
        assert.equal(badOrig.status, 403, `${m} ${p} bad Origin -> 403`);
      }

      // 2) GET /api/search/config never returns plaintext key
      const cfgHttp = await fetch(`${b12Origin}/api/search/config`, { headers: b12Headers });
      assert.equal(cfgHttp.status, 200);
      const cfgText = await cfgHttp.text();
      assert.ok(!cfgText.includes(secretTavilyKey), 'GET /api/search/config must never expose plaintext key');
      const cfgJson = JSON.parse(cfgText);
      assert.equal(cfgJson.engines.find((e) => e.id === 'tavily')?.configured, true);
      assert.equal(cfgJson.engines.find((e) => e.id === 'tavily')?.keyHint, '••••1234');

      // 3) POST /api/search/test & SSRF guard
      const testOk = await (await fetch(`${b12Origin}/api/search/test`, {
        method: 'POST',
        headers: b12Headers,
        body: JSON.stringify({ engine: 'tavily' }),
      })).json();
      assert.equal(testOk.ok, true);
      const testBad = await fetch(`${b12Origin}/api/search/test`, {
        method: 'POST',
        headers: b12Headers,
        body: JSON.stringify({ engine: 'http://169.254.169.254/latest' }),
      });
      assert.equal(testBad.status, 400, 'POST /api/search/test must reject unregistered engine/URL');

      // 4) GET /api/models reports real capabilities from searchRouter
      const modelsRes = await (await fetch(`${b12Origin}/api/models`, { headers: b12Headers })).json();
      assert.equal(modelsRes.capabilities.webSearch, true);
      assert.equal(modelsRes.capabilities.scholarSearch, true);
      assert.equal(modelsRes.capabilities.searchEngine, 'tavily');

      // 5) Multi-KB HTTP CRUD
      const createdKbRes = await fetch(`${b12Origin}/api/vault/kbs`, {
        method: 'POST',
        headers: b12Headers,
        body: JSON.stringify({ name: 'Http KB', includeFolders: ['02_Zettelkasten'], tierPreset: 'l1-only', sourceMode: 'builtin' }),
      });
      assert.equal(createdKbRes.status, 200);
      const createdKb = await createdKbRes.json();
      const newKbId = createdKb.config.id;
      const actRes = await fetch(`${b12Origin}/api/vault/kbs/${encodeURIComponent(newKbId)}/activate`, {
        method: 'POST',
        headers: b12Headers,
        body: '{}',
      });
      assert.equal(actRes.status, 200);
      assert.equal((await actRes.json()).activeKbId, newKbId);
      const updRes = await fetch(`${b12Origin}/api/vault/kbs/${encodeURIComponent(newKbId)}`, {
        method: 'PUT',
        headers: b12Headers,
        body: JSON.stringify({ name: 'Http KB Updated' }),
      });
      assert.equal(updRes.status, 200);
      assert.equal((await updRes.json()).config.name, 'Http KB Updated');
      const delRes = await fetch(`${b12Origin}/api/vault/kbs/${encodeURIComponent(newKbId)}`, {
        method: 'DELETE',
        headers: b12Headers,
      });
      assert.equal(delRes.status, 200);
      assert.ok(persistedCount >= 4, 'Mutating KB endpoints must trigger persist callback');

      // 6) POST /api/stream OpenAI function calling tool loop
      const sseRes1 = await fetch(`${b12Origin}/api/stream`, {
        method: 'POST',
        headers: b12Headers,
        body: JSON.stringify({
          model: 'mock-tool-llm',
          messages: [{ role: 'user', content: 'What is latest thought graph?' }],
          webSearch: true,
          scholarSearch: false,
          providers: [{ name: 'MockLLM', baseURL: llmBase, apiKey: 'k', models: [{ id: 'mock-tool-llm' }] }],
        }),
      });
      assert.equal(sseRes1.status, 200);
      const sse1Text = await sseRes1.text();
      assert.ok(sse1Text.includes('"tool":{"name":"web_search"'), 'Stream must emit tool ping frame');
      assert.ok(sse1Text.includes('Based on [1], thought graphs rock.'), 'Stream must emit tool-synthesized answer');
      assert.ok(sse1Text.includes('"sources":[{') && sse1Text.includes('https://example.com/tdag'), 'Stream must emit sources frame');

      // 7) POST /api/stream automatic pre-search fallback when channel refuses tools (HTTP 400)
      upstreamMode = 'no-tools-400';
      const sseRes2 = await fetch(`${b12Origin}/api/stream`, {
        method: 'POST',
        headers: b12Headers,
        body: JSON.stringify({
          model: 'mock-no-tools-llm',
          messages: [{ role: 'user', content: 'Tell me about thought graph' }],
          webSearch: true,
          scholarSearch: false,
          providers: [{ name: 'MockLLM', baseURL: llmBase, apiKey: 'k', models: [{ id: 'mock-no-tools-llm' }] }],
        }),
      });
      assert.equal(sseRes2.status, 200);
      const sse2Text = await sseRes2.text();
      assert.ok(sse2Text.includes('"tool":{"name":"web_search"'), 'Fallback stream still emits tool ping frame');
      assert.ok(sse2Text.includes('Fallback synthesized from [1].'), 'Fallback stream completes without error');
      assert.ok(sse2Text.includes('"sources":[{'), 'Fallback stream emits sources frame');
    } finally {
      b12.stop();
      km12.dispose();
      await Promise.all([
        new Promise((r) => mockSearchBackend.close(r)),
        new Promise((r) => mockToolLlmSrv.close(r)),
      ]);
    }

    recordPass('Bridge /api/vault/kbs*, /api/search/* & /api/stream tool loop (Slice 12)', '4-layer auth, masked config, SSRF guard, Multi-KB CRUD, FC tool loop + pre-search 400 fallback');
  }

  // 5m. Slice 13 (Wave 1 Frontend): External search L3 lock, anti-laundering & EN/ZH i18n parity
  {
    const vhBundle13 = resolve(tmpWork, 'vault-helpers-s13.mjs');
    await esbuild.build({
      entryPoints: [resolve(repo, 'src/lib/vault-helpers.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: vhBundle13,
      logLevel: 'warning',
    });
    const ctxBundle13 = resolve(tmpWork, 'context-builder-s13.mjs');
    await esbuild.build({
      entryPoints: [resolve(repo, 'src/store/context-builder.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      define: { 'import.meta.env': '{}' },
      outfile: ctxBundle13,
      logLevel: 'warning',
    });
    const chatBundle13 = resolve(tmpWork, 'canvas-chat-s13.mjs');
    await esbuild.build({
      entryPoints: [resolve(repo, 'src/lib/canvas-chat.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: chatBundle13,
      logLevel: 'warning',
      plugins: [
        {
          name: 'stub-bg-model-s13',
          setup(build) {
            build.onResolve({ filter: /^\.\/background-model$/ }, () => ({
              path: 'bg-model-stub-s13',
              namespace: 'bg-model-stub-s13',
            }));
            build.onLoad({ filter: /.*/, namespace: 'bg-model-stub-s13' }, () => ({
              contents: 'export const backgroundCall = async () => ({ text: "", model: "mock" });',
              loader: 'js',
            }));
          },
        },
      ],
    });
    const enBundle13 = resolve(tmpWork, 'i18n-en-s13.mjs');
    await esbuild.build({
      entryPoints: [resolve(repo, 'src/i18n/en.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: enBundle13,
      logLevel: 'warning',
    });
    const zhBundle13 = resolve(tmpWork, 'i18n-zh-s13.mjs');
    await esbuild.build({
      entryPoints: [resolve(repo, 'src/i18n/zh.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: zhBundle13,
      logLevel: 'warning',
    });

    const prevLocalStorage = globalThis.localStorage;
    const prevSessionStorage = globalThis.sessionStorage;
    const prevWindow = globalThis.window;
    const prevLocation = globalThis.location;
    const prevDocument = globalThis.document;
    const makeMemStore = () => {
      const m = new Map();
      return {
        getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null),
        setItem: (k, v) => { m.set(String(k), String(v)); },
        removeItem: (k) => { m.delete(String(k)); },
        clear: () => { m.clear(); },
        key: (i) => [...m.keys()][i] ?? null,
        get length() { return m.size; },
      };
    };
    if (typeof globalThis.localStorage === 'undefined') globalThis.localStorage = makeMemStore();
    if (typeof globalThis.sessionStorage === 'undefined') globalThis.sessionStorage = makeMemStore();
    if (typeof globalThis.location === 'undefined') {
      globalThis.location = {
        protocol: 'http:', host: '127.0.0.1', hostname: '127.0.0.1', port: '',
        pathname: '/', search: '', hash: '', origin: 'http://127.0.0.1', href: 'http://127.0.0.1/',
      };
    }
    if (typeof globalThis.window === 'undefined') {
      globalThis.window = {
        location: globalThis.location,
        history: { replaceState: () => {} },
        navigator: globalThis.navigator ?? { language: 'en-US' },
        localStorage: globalThis.localStorage,
        sessionStorage: globalThis.sessionStorage,
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
        matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      };
    }
    if (typeof globalThis.document === 'undefined') {
      globalThis.document = {
        visibilityState: 'visible',
        addEventListener: () => {},
        removeEventListener: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
        documentElement: { dataset: {}, style: { setProperty: () => {} } },
      };
    }

    try {
      const { buildExternalSearchCardContent, canNodeSaveBackAsL1Body } = await import(pathToFileURL(vhBundle13).href);
      const { buildContext } = await import(pathToFileURL(ctxBundle13).href);
      const { buildCanvasChat } = await import(pathToFileURL(chatBundle13).href);
      const { en } = await import(pathToFileURL(enBundle13).href);
      const { zh } = await import(pathToFileURL(zhBundle13).href);

      // 1) buildExternalSearchCardContent L3 lock
      const builtCard = buildExternalSearchCardContent({
        title: 'External Evidence Paper',
        url: 'https://arxiv.org/abs/2501.00001',
        snippet: 'Key external finding from arXiv.',
        engine: 'arxiv',
        source: 'arXiv',
        publishedAt: '2026-12-01',
        authors: ['Alice', 'Bob'],
      });
      assert.equal(builtCard.vaultSource.path, '');
      assert.equal(builtCard.vaultSource.sourceTier, 'L3');
      assert.equal(builtCard.vaultSource.authorship, 'external_reference');
      assert.equal(builtCard.vaultSource.profileEligible, false);
      assert.equal(builtCard.vaultSource.externalUrl, 'https://arxiv.org/abs/2501.00001');
      assert.equal(builtCard.vaultSource.searchEngine, 'arxiv');
      assert.equal(builtCard.vaultSource.platform, 'arXiv');
      assert.ok(builtCard.markdown.includes('Key external finding from arXiv.'));

      // 2) canNodeSaveBackAsL1Body blocks external search cards and forged L1 payloads
      const extNode = {
        id: 'ext-1',
        type: 'thought',
        position: { x: 0, y: 0 },
        data: {
          question: builtCard.markdown,
          stepKind: 'note',
          vaultSource: builtCard.vaultSource,
          response: '', responses: [], responseIndex: -1, isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
          tokenCount: 20, highlights: [], highlightMode: 'tag', attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [],
          roleMode: 'inherit', isRoot: false, isBranch: false,
        },
      };
      assert.equal(canNodeSaveBackAsL1Body(extNode), false, 'External L3 search card must not save back as L1');

      const forgedExternalUrl = {
        ...extNode,
        id: 'forged-url',
        data: {
          ...extNode.data,
          vaultSource: { ...builtCard.vaultSource, sourceTier: 'L1', profileEligible: true },
        },
      };
      assert.equal(canNodeSaveBackAsL1Body(forgedExternalUrl), false, 'Card with externalUrl must stay blocked even if tier tampered');

      const forgedIneligible = {
        ...extNode,
        id: 'forged-ineligible',
        data: {
          ...extNode.data,
          vaultSource: { path: '02_Zettelkasten/a.md', title: 'A', mtime: 1, sourceTier: 'L1', profileEligible: false, syncedAt: '2026-12-08' },
        },
      };
      assert.equal(canNodeSaveBackAsL1Body(forgedIneligible), false, 'Card with profileEligible=false must stay blocked');

      // 3) buildContext + buildCanvasChat inject External Reference header for external search cards
      const askNode = {
        id: 'ask-ext',
        type: 'thought',
        position: { x: 200, y: 200 },
        data: {
          question: 'Evaluate external evidence.',
          response: '', responses: [], responseIndex: -1, isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
          tokenCount: 5, highlights: [], highlightMode: 'tag', attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [],
          roleMode: 'inherit', isRoot: true, isBranch: false,
        },
      };
      const extEdges = [{ id: 'e-ext', source: 'ext-1', target: 'ask-ext', data: { isCrossLink: true } }];
      const ctxBuilt = buildContext('ask-ext', [extNode, askNode], extEdges);
      const extMsg = ctxBuilt.messages.find((m) => m.content.includes('Key external finding from arXiv.'));
      assert.ok(
        extMsg && extMsg.content.startsWith("[Source Tier: External Reference — Do not attribute as user's own opinion]"),
        'buildContext must inject External Reference header on external search cards',
      );
      const chatBuilt = buildCanvasChat([extNode, askNode], extEdges, 'ask-ext', 'Summarize?', [], 'en');
      const sysText = chatBuilt.messages.find((m) => m.role === 'system')?.content ?? '';
      assert.ok(
        sysText.includes("[Source Tier: External Reference — Do not attribute as user's own opinion]"),
        'buildCanvasChat must inject External Reference header on external search cards',
      );

      // 4) Strict EN/ZH i18n key parity
      const enKeys = Object.keys(en).sort();
      const zhKeys = Object.keys(zh).sort();
      assert.deepEqual(enKeys, zhKeys, 'src/i18n/en.ts and src/i18n/zh.ts must have identical key sets');
      for (const k of enKeys) {
        assert.ok(typeof en[k] === 'string' && en[k].length > 0, `en.${k} must be non-empty string`);
        assert.ok(typeof zh[k] === 'string' && zh[k].length > 0, `zh.${k} must be non-empty string`);
      }

      recordPass('External search L3 lock & EN/ZH i18n parity (Slice 13)', `${enKeys.length} symmetric i18n keys, immutable L3 external_reference provenance, buildContext/buildCanvasChat isolation`);
    } finally {
      if (prevLocalStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevLocalStorage;
      if (prevSessionStorage === undefined) delete globalThis.sessionStorage;
      else globalThis.sessionStorage = prevSessionStorage;
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevLocation === undefined) delete globalThis.location;
      else globalThis.location = prevLocation;
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
    }
  }

  // 5n. Slice 14 (Wave 2 Pillar A): LocalModelRegistry 6-source zero-duplicate discovery + Bridge /api/vault/local-models*
  {
    const lmBundle14 = resolve(tmpWork, 'local-models-s14.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/local-models.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: lmBundle14,
      logLevel: 'warning',
    });
    const modBundle14 = resolve(tmpWork, 'knowledge-module-s14.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/module.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: modBundle14,
      logLevel: 'warning',
    });

    const { LocalModelRegistry } = await import(pathToFileURL(lmBundle14).href);
    const { VaultKnowledgeModule } = await import(pathToFileURL(modBundle14).href);

    const fixRoot = resolve(tmpWork, 'lm-fixtures');
    const yoloModelsDir = resolve(fixRoot, 'yolo/embedding-models');
    const yoloRuntimeDir = resolve(fixRoot, 'yolo/embedding-engine/hash123');
    const hfCacheDir = resolve(fixRoot, 'hf-cache');
    const msCacheDir = resolve(fixRoot, 'ms-cache');
    const ollamaModelsDir = resolve(fixRoot, 'ollama-models');
    const openwhisprDir = resolve(fixRoot, 'openwhispr');
    const nmemDir = resolve(fixRoot, 'nmem-rs/models');
    const sharedRootDir = resolve(fixRoot, 'shared-models');

    // 1) YOLO bge-m3-fp16 + runtime
    const yoloBgeDir = resolve(yoloModelsDir, 'bge-m3-fp16', 'rev1');
    mkdirSync(resolve(yoloBgeDir, 'onnx'), { recursive: true });
    mkdirSync(yoloRuntimeDir, { recursive: true });
    writeFileSync(resolve(yoloRuntimeDir, 'entry.js'), '// mock engine', 'utf8');
    writeFileSync(resolve(yoloBgeDir, 'manifest.json'), JSON.stringify({ hfRepo: 'Xenova/bge-m3', name: 'BGE-M3', dimension: 1024 }), 'utf8');
    writeFileSync(resolve(yoloBgeDir, 'config.json'), JSON.stringify({ hidden_size: 1024, architectures: ['XLMRobertaModel'] }), 'utf8');
    writeFileSync(resolve(yoloBgeDir, 'tokenizer.json'), '{}', 'utf8');
    writeFileSync(resolve(yoloBgeDir, 'onnx', 'model_fp16.onnx'), 'mock-onnx-fp16-bytes', 'utf8');

    // 2) Ollama offline manifests: bge-m3:latest (embedding) + moondream:latest (VLM filtered out)
    const ollamaBgeManifest = resolve(ollamaModelsDir, 'manifests/registry.ollama.ai/library/bge-m3/latest');
    const ollamaMoonManifest = resolve(ollamaModelsDir, 'manifests/registry.ollama.ai/library/moondream/latest');
    mkdirSync(dirname(ollamaBgeManifest), { recursive: true });
    mkdirSync(dirname(ollamaMoonManifest), { recursive: true });
    writeFileSync(ollamaBgeManifest, JSON.stringify({ layers: [{ size: 1104000000 }] }), 'utf8');
    writeFileSync(ollamaMoonManifest, JSON.stringify({ layers: [{ size: 1657900000 }] }), 'utf8');

    // 3) HF Hub: BAAI/bge-small-zh-v1.5 (safetensors -> incompatible) + chopratejas/kompress-v2-base (non-embedding ONNX -> filtered out!)
    const hfSafeDir = resolve(hfCacheDir, 'models--BAAI--bge-small-zh-v1.5/snapshots/s1');
    mkdirSync(hfSafeDir, { recursive: true });
    writeFileSync(resolve(hfSafeDir, 'config.json'), JSON.stringify({ hidden_size: 512, architectures: ['BertModel'] }), 'utf8');
    writeFileSync(resolve(hfSafeDir, 'tokenizer.json'), '{}', 'utf8');
    writeFileSync(resolve(hfSafeDir, 'model.safetensors'), 'mock-safetensors', 'utf8');

    const hfKompressDir = resolve(hfCacheDir, 'models--chopratejas--kompress-v2-base/snapshots/s2');
    mkdirSync(hfKompressDir, { recursive: true });
    writeFileSync(resolve(hfKompressDir, 'config.json'), JSON.stringify({ model_type: 'bert', hidden_size: 768 }), 'utf8');
    writeFileSync(resolve(hfKompressDir, 'tokenizer.json'), '{}', 'utf8');
    writeFileSync(resolve(hfKompressDir, 'kompress-int8-wo.onnx'), 'mock-kompress-onnx', 'utf8');

    // 4) OpenWhispr all-MiniLM-L6-v2 (onnx-reusable)
    const owDir = resolve(openwhisprDir, 'all-MiniLM-L6-v2');
    mkdirSync(owDir, { recursive: true });
    writeFileSync(resolve(owDir, 'config.json'), JSON.stringify({ hidden_size: 384, architectures: ['BertModel'] }), 'utf8');
    writeFileSync(resolve(owDir, 'tokenizer.json'), '{}', 'utf8');
    writeFileSync(resolve(owDir, 'model.onnx'), 'mock-minilm-onnx', 'utf8');

    // 5) nmem-rs standalone GGUF (incompatible-format, loose files inside models/ folder)
    mkdirSync(nmemDir, { recursive: true });
    writeFileSync(resolve(nmemDir, 'Qwen3-Embedding-0.6B-Q4_K_M-imat.gguf'), 'mock-gguf', 'utf8');
    writeFileSync(resolve(nmemDir, 'bge-small-en-v1.5-q8_0.gguf'), 'mock-gguf-2', 'utf8');

    // 6) Custom shared root bge-small-zh-v1.5 INT8 ONNX (onnx-reusable)
    const sharedZhDir = resolve(sharedRootDir, 'bge-small-zh-v1.5');
    mkdirSync(resolve(sharedZhDir, 'onnx'), { recursive: true });
    writeFileSync(resolve(sharedZhDir, 'config.json'), JSON.stringify({ hidden_size: 512, architectures: ['BertModel'] }), 'utf8');
    writeFileSync(resolve(sharedZhDir, 'tokenizer.json'), '{}', 'utf8');
    writeFileSync(resolve(sharedZhDir, 'onnx', 'model_quantized.onnx'), 'mock-zh-int8-onnx', 'utf8');

    // 7) Mock online LM Studio /v1/models endpoint
    const mockLmSrv = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { id: 'text-embedding-nomic-embed-text-v1.5' },
            { id: 'llama-3.2-chat' },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockLmSrv.listen(0, '127.0.0.1', r));
    const lmPort = mockLmSrv.address().port;
    const deadPort = await getFreePort();

    const localModelsOpts = {
      vaultBasePath: fixRoot,
      env: {},
      homeDir: fixRoot,
      ollamaBaseUrl: `http://127.0.0.1:${deadPort}`,
      lmStudioBaseUrl: `http://127.0.0.1:${lmPort}`,
      serviceTimeoutMs: 400,
      initialPreferences: { sharedModelDirs: [sharedRootDir] },
      pathOverrides: {
        yoloModelsDir,
        yoloRuntimeDir: resolve(fixRoot, 'yolo/embedding-engine'),
        hfCacheDir,
        modelScopeCacheDir: msCacheDir,
        ollamaModelsDir,
        lmStudioDirs: [],
        knownAppDirs: [
          { source: 'openwhispr', dir: openwhisprDir },
          { source: 'nmem-rs', dir: nmemDir },
        ],
      },
    };

    try {
      const reg = new LocalModelRegistry(localModelsOpts);
      const snap = await reg.scanAll();

      assert.equal(snap.yoloRuntimeReady, true, 'Must detect YOLO embedding-engine runtime');
      const yoloHit = snap.reusable.find((m) => m.source === 'yolo' && m.canonicalFamily === 'bge-m3');
      assert.ok(yoloHit && yoloHit.category === 'onnx-reusable' && yoloHit.dimension === 1024 && yoloHit.quantization === 'fp16');

      const ollamaHit = snap.reusable.find((m) => m.source === 'ollama' && m.modelName === 'bge-m3:latest');
      assert.ok(ollamaHit && ollamaHit.category === 'service-reusable' && ollamaHit.serviceOnline === false, 'Offline Ollama embedding model must be detected');
      assert.ok(!snap.reusable.some((m) => m.modelId.includes('moondream')), 'Non-embedding VLM moondream must be filtered out');

      const lmsHit = snap.reusable.find((m) => m.source === 'lmstudio' && m.modelName === 'text-embedding-nomic-embed-text-v1.5');
      assert.ok(lmsHit && lmsHit.category === 'service-reusable' && lmsHit.serviceOnline === true);

      const owHit = snap.reusable.find((m) => m.source === 'openwhispr');
      assert.ok(owHit && owHit.category === 'onnx-reusable' && owHit.dimension === 384);

      const sharedHit = snap.reusable.find((m) => m.source === 'shared-root' && m.canonicalFamily === 'bge-small-zh-v1.5');
      assert.ok(sharedHit && sharedHit.category === 'onnx-reusable' && sharedHit.quantization === 'int8' && sharedHit.dimension === 512);

      // Non-embedding ONNX & incompatible format verification
      const kompressHit = snap.incompatible.find((m) => m.modelId.includes('kompress'));
      assert.ok(kompressHit && kompressHit.category === 'incompatible-format', 'kompress-v2-base must be excluded from onnx-reusable');
      assert.ok(!snap.reusable.some((m) => m.modelId.includes('kompress')));
      assert.ok(snap.incompatible.some((m) => m.source === 'huggingface' && m.quantization === 'safetensors'));
      const nmemQwen = snap.incompatible.find(
        (m) => m.source === 'nmem-rs' && m.name === 'Qwen3-Embedding-0.6B-Q4_K_M-imat',
      );
      assert.ok(
        nmemQwen && nmemQwen.quantization === 'gguf' && nmemQwen.dimension === 1024,
        `Standalone GGUF must use real model filename and dimension, got: ${JSON.stringify(snap.incompatible.filter((m) => m.source === 'nmem-rs'))}`,
      );
      assert.ok(
        !snap.incompatible.some((m) => m.source === 'nmem-rs' && m.name === 'models'),
        'Loose GGUF root dir must never be displayed as "models"',
      );
      assert.ok(
        snap.incompatible.some(
          (m) => m.source === 'nmem-rs' && m.name === 'bge-small-en-v1.5-q8_0' && m.dimension === 384,
        ),
        'Each standalone GGUF in nmem-rs/models must be scanned individually',
      );

      // Curated catalog zero-duplicate badges
      const bgeM3Cat = snap.catalog.find((c) => c.id === 'Xenova/bge-m3');
      const bgeZhCat = snap.catalog.find((c) => c.id === 'Xenova/bge-small-zh-v1.5');
      const bgeEnCat = snap.catalog.find((c) => c.id === 'Xenova/bge-small-en-v1.5');
      assert.equal(bgeM3Cat?.discoveredLocally, true);
      assert.equal(bgeZhCat?.discoveredLocally, true);
      assert.equal(bgeEnCat?.discoveredLocally, false);

      // Bridge HTTP endpoints + 4-layer security + select flow
      const s14Vault = resolve(fixRoot, 'vault');
      mkdirSync(s14Vault, { recursive: true });
      const km14 = new VaultKnowledgeModule(
        {
          getVaultId: () => 's14-vault',
          getVaultName: () => 'S14Vault',
          getVaultBasePath: () => s14Vault,
          getPluginCacheDir: () => null,
          listMarkdownMeta: () => [],
          getMarkdownMeta: () => null,
          readNote: async () => null,
          fileExists: async () => false,
          getMtime: async () => ({ exists: false, mtime: 0 }),
          listFolders: () => [],
          getResolvedLinks: () => ({}),
          openNote: async () => {},
          createFile: async () => ({ mtime: 1 }),
          appendFile: async () => ({ mtime: 1 }),
          readVaultPolicyFile: async () => null,
          getYoloPlugin: () => null,
        },
        { localModels: { sharedModelDirs: [sharedRootDir] } },
        { localModelsOpts },
      );

      const p14 = await getFreePort();
      const tok14 = randomBytes(32).toString('hex');
      let persist14Count = 0;
      const b14 = await startBridgeServer({
        port: p14,
        sessionToken: tok14,
        assets: syntheticAssets,
        knowledge: km14,
        onKnowledgePersist: () => { persist14Count++; },
      });
      const b14Host = `127.0.0.1:${p14}`;
      const b14Origin = `http://127.0.0.1:${p14}`;
      const b14Headers = { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': tok14 };

      try {
        for (const [m, p] of [
          ['GET', '/api/vault/local-models'],
          ['POST', '/api/vault/local-models/scan'],
          ['POST', '/api/vault/local-models/select'],
        ]) {
          const noTok = await rawHttpRequest({ port: p14, method: m, path: p, headers: { Host: b14Host } });
          assert.equal(noTok.status, 401, `${m} ${p} missing token -> 401`);
          const badOrig = await rawHttpRequest({
            port: p14,
            method: m,
            path: p,
            headers: { Host: b14Host, Origin: 'https://evil.test', 'X-ThoughtDAG-Token': tok14 },
          });
          assert.equal(badOrig.status, 403, `${m} ${p} bad Origin -> 403`);
        }

        const listRes = await (await fetch(`${b14Origin}/api/vault/local-models`, { headers: b14Headers })).json();
        assert.ok(listRes.reusable.length >= 5);

        const scanRes = await (await fetch(`${b14Origin}/api/vault/local-models/scan`, {
          method: 'POST',
          headers: b14Headers,
          body: JSON.stringify({ sharedModelDirs: [sharedRootDir] }),
        })).json();
        assert.ok(scanRes.scannedAt);

        // Select offline Ollama -> configures embedding endpoint + offline guidance
        const selOllama = await (await fetch(`${b14Origin}/api/vault/local-models/select`, {
          method: 'POST',
          headers: b14Headers,
          body: JSON.stringify({ modelId: ollamaHit.id }),
        })).json();
        assert.equal(selOllama.kind, 'service-reusable');
        assert.equal(selOllama.serviceOnline, false);
        assert.equal(selOllama.appliedEmbedding.enabled, true);
        assert.equal(selOllama.appliedEmbedding.model, 'bge-m3:latest');
        assert.ok(selOllama.guidance.toLowerCase().includes('ollama'));

        // Select OpenWhispr ONNX -> saves localOnnxModelPath for Wave 3
        const selOnnx = await (await fetch(`${b14Origin}/api/vault/local-models/select`, {
          method: 'POST',
          headers: b14Headers,
          body: JSON.stringify({ modelId: owHit.id }),
        })).json();
        assert.equal(selOnnx.kind, 'onnx-reusable');
        assert.equal(selOnnx.localOnnxModelPath, owDir);
        assert.equal(selOnnx.runtimeReadyForWave3, true);
        assert.equal(km14.getSettings().localModels.localOnnxModelPath, owDir);
        assert.ok(persist14Count >= 2);

        // Selecting incompatible model returns 400
        const selIncomp = await fetch(`${b14Origin}/api/vault/local-models/select`, {
          method: 'POST',
          headers: b14Headers,
          body: JSON.stringify({ modelId: kompressHit.id }),
        });
        assert.equal(selIncomp.status, 400, 'Selecting incompatible model must return 400');
      } finally {
        b14.stop();
        km14.dispose();
      }
    } finally {
      await new Promise((r) => mockLmSrv.close(r));
    }

    recordPass('LocalModelRegistry & /api/vault/local-models* (Slice 14)', '6-source read-only scan, non-embedding ONNX filter, offline Ollama, online LM Studio, ONNX Wave 3 handoff, 4-layer auth');
  }

  // 5o. Slice 15 (Wave 2 Pillar B): PDF page extraction, indexing, page-numbered cards & security locks
  {
    const pdfExtBundle15 = resolve(tmpWork, 'pdf-extractor-s15.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/pdf-extractor.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: pdfExtBundle15,
      logLevel: 'warning',
    });
    const modBundle15 = resolve(tmpWork, 'knowledge-module-s15.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/module.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: modBundle15,
      logLevel: 'warning',
    });
    const vhBundle15 = resolve(tmpWork, 'vault-helpers-s15.mjs');
    await esbuild.build({
      entryPoints: [resolve(repo, 'src/lib/vault-helpers.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: vhBundle15,
      logLevel: 'warning',
    });
    const ctxBundle15 = resolve(tmpWork, 'context-builder-s15.mjs');
    await esbuild.build({
      entryPoints: [resolve(repo, 'src/store/context-builder.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      define: { 'import.meta.env': '{}' },
      outfile: ctxBundle15,
      logLevel: 'warning',
    });

    const pfBundle15 = resolve(tmpWork, 'policy-filter-s15.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/policy-filter.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: pfBundle15,
      logLevel: 'warning',
    });

    const { PdfTextExtractor } = await import(pathToFileURL(pdfExtBundle15).href);
    const { VaultKnowledgeModule } = await import(pathToFileURL(modBundle15).href);
    const { canNodeSaveBackAsL1Body } = await import(pathToFileURL(vhBundle15).href);
    const { parseVaultPolicyJson, classifyNote } = await import(pathToFileURL(pfBundle15).href);
    const prevLocalStorage15 = globalThis.localStorage;
    const prevSessionStorage15 = globalThis.sessionStorage;
    const prevWindow15 = globalThis.window;
    const prevLocation15 = globalThis.location;
    const prevDocument15 = globalThis.document;
    const makeMemStore15 = () => {
      const m = new Map();
      return {
        getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null),
        setItem: (k, v) => { m.set(String(k), String(v)); },
        removeItem: (k) => { m.delete(String(k)); },
        clear: () => { m.clear(); },
        key: (i) => [...m.keys()][i] ?? null,
        get length() { return m.size; },
      };
    };
    if (typeof globalThis.localStorage === 'undefined') globalThis.localStorage = makeMemStore15();
    if (typeof globalThis.sessionStorage === 'undefined') globalThis.sessionStorage = makeMemStore15();
    if (typeof globalThis.location === 'undefined') {
      globalThis.location = {
        protocol: 'http:', host: '127.0.0.1', hostname: '127.0.0.1', port: '',
        pathname: '/', search: '', hash: '', origin: 'http://127.0.0.1', href: 'http://127.0.0.1/',
      };
    }
    if (typeof globalThis.window === 'undefined') {
      globalThis.window = {
        location: globalThis.location,
        history: { replaceState: () => {} },
        navigator: globalThis.navigator ?? { language: 'en-US' },
        localStorage: globalThis.localStorage,
        sessionStorage: globalThis.sessionStorage,
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
        matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      };
    }
    if (typeof globalThis.document === 'undefined') {
      globalThis.document = {
        visibilityState: 'visible',
        addEventListener: () => {},
        removeEventListener: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
        documentElement: { dataset: {}, style: { setProperty: () => {} } },
      };
    }
    try {
    const { buildContext } = await import(pathToFileURL(ctxBundle15).href);

    function assemblePdf(objectBodies) {
      let out = Buffer.from('%PDF-1.4\n', 'latin1');
      const offsets = [0];
      for (let i = 0; i < objectBodies.length; i++) {
        offsets.push(out.length);
        const header = Buffer.from(`${i + 1} 0 obj\n`, 'latin1');
        const body = Buffer.isBuffer(objectBodies[i]) ? objectBodies[i] : Buffer.from(objectBodies[i], 'latin1');
        const footer = Buffer.from('\nendobj\n', 'latin1');
        out = Buffer.concat([out, header, body, footer]);
      }
      const xrefOffset = out.length;
      let xref = `xref\n0 ${objectBodies.length + 1}\n0000000000 65535 f \n`;
      for (let i = 1; i <= objectBodies.length; i++) {
        xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
      }
      xref += `trailer\n<< /Size ${objectBodies.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
      return Buffer.concat([out, Buffer.from(xref, 'latin1')]);
    }

    function buildTwoPageEnglishPdf(p1Text, p2Text) {
      const s1 = `BT /F1 12 Tf 72 720 Td (${p1Text}) Tj ET`;
      const s2Raw = Buffer.from(`BT /F1 12 Tf 72 720 Td (${p2Text}) Tj ET`, 'latin1');
      const s2Compressed = deflateSync(s2Raw);
      const stream5 = `<< /Length ${s1.length} >>\nstream\n${s1}\nendstream`;
      const stream6 = Buffer.concat([
        Buffer.from(`<< /Filter /FlateDecode /Length ${s2Compressed.length} >>\nstream\n`, 'latin1'),
        s2Compressed,
        Buffer.from('\nendstream', 'latin1'),
      ]);
      return assemblePdf([
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >> >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>',
        stream5,
        stream6,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      ]);
    }

    function buildChineseToUnicodePdf(text) {
      const chars = Array.from(text);
      const mappings = chars.map((ch, idx) => {
        const cid = String(idx + 1).padStart(4, '0');
        const u16 = ch.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase();
        return `<${cid}> <${u16}>`;
      }).join('\n');
      const cmap = [
        '/CIDInit /ProcSet findresource begin',
        '12 dict begin',
        'begincmap',
        '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
        '/CMapName /Adobe-Identity-UCS def',
        '/CMapType 2 def',
        '1 begincodespacerange',
        '<0000> <FFFF>',
        'endcodespacerange',
        `${chars.length} beginbfchar`,
        mappings,
        'endbfchar',
        'endcmap',
        'CMapName currentdict /CMap defineresource pop',
        'end',
        'end',
      ].join('\n');
      const glyphHex = chars.map((_, idx) => String(idx + 1).padStart(4, '0')).join('');
      const content = `BT /F1 12 Tf 72 720 Td <${glyphHex}> Tj ET`;
      return assemblePdf([
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
        '<< /Type /Font /Subtype /Type0 /BaseFont /MockCJK /Encoding /Identity-H /DescendantFonts [6 0 R] /ToUnicode 7 0 R >>',
        '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /MockCJK /DW 1000 /CIDToGIDMap /Identity /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>',
        `<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`,
      ]);
    }

    const pdfVault = resolve(tmpWork, 'pdf-vault');
    const pdfOutside = resolve(tmpWork, 'pdf-outside');
    const pdfCache = resolve(tmpWork, 'pdf-cache');
    mkdirSync(resolve(pdfVault, '30_Resources'), { recursive: true });
    mkdirSync(resolve(pdfVault, '40_Archives'), { recursive: true });
    mkdirSync(resolve(pdfVault, '01_Inbox'), { recursive: true });
    mkdirSync(pdfOutside, { recursive: true });

    const archPdfBuf = buildTwoPageEnglishPdf('Quantum Graph Architecture PageOneMarker', 'Bayesian Inference PageTwoMarker');
    const inboxPdfBuf = buildTwoPageEnglishPdf('InboxPdfForceL3Token L1 Directory Test Page 1', 'InboxPdfForceL3Token Page 2');
    const zhPdfBuf = buildChineseToUnicodePdf('知识图谱检索');
    const ignorePdfBuf = buildTwoPageEnglishPdf('IGNORE_PDF_LEAK_TOKEN hidden archive', 'second ignored page');
    const outsidePdfBuf = buildTwoPageEnglishPdf('OUTSIDE_SYMLINK_PDF_LEAK', 'outside page 2');

    writeFileSync(resolve(pdfVault, '30_Resources/arch-paper.pdf'), archPdfBuf);
    writeFileSync(resolve(pdfVault, '01_Inbox/test.pdf'), inboxPdfBuf);
    writeFileSync(resolve(pdfVault, '30_Resources/zh-guide.pdf'), zhPdfBuf);
    writeFileSync(resolve(pdfVault, '40_Archives/secret-paper.pdf'), ignorePdfBuf);
    writeFileSync(resolve(pdfOutside, 'outside.pdf'), outsidePdfBuf);
    const l1PdfPolicyJson = JSON.stringify({
      version: '1.1',
      fail_closed: true,
      required_yaml_keys: ['source_tier', 'authorship', 'profile_eligible'],
      ignore_paths: ['40_Archives'],
      directory_defaults: {
        '01_Inbox': { source_tier: 'L1', authorship: 'user_original', profile_eligible: true },
        '02_Zettelkasten': 'L1',
        '10_Projects': 'L1',
        '30_Resources': 'L3',
      },
    });
    writeFileSync(resolve(pdfVault, 'vault-policy.json'), l1PdfPolicyJson, 'utf8');

    let pdfSymlinkCreated = false;
    try {
      symlinkSync(resolve(pdfOutside, 'outside.pdf'), resolve(pdfVault, '30_Resources/escape.pdf'), 'file');
      pdfSymlinkCreated = true;
    } catch {
      /* symlink creation may require elevated permissions on Windows */
    }

    // Direct PdfTextExtractor guard tests (cache hit, size limit, page limit)
    const directExtractor = new PdfTextExtractor({ cacheDir: pdfCache });
    const firstExt = await directExtractor.extract({
      path: '30_Resources/arch-paper.pdf',
      mtime: 1000,
      size: archPdfBuf.length,
      readBytes: async () => new Uint8Array(archPdfBuf),
    });
    assert.equal(firstExt.ok, true);
    assert.equal(firstExt.totalPages, 2);
    assert.equal(firstExt.fromCache, false);
    assert.ok(firstExt.pages[0]?.text.includes('PageOneMarker'));
    assert.ok(firstExt.pages[1]?.text.includes('PageTwoMarker'));

    let binaryReadsOnCacheHit = 0;
    const secondExt = await directExtractor.extract({
      path: '30_Resources/arch-paper.pdf',
      mtime: 1000,
      size: archPdfBuf.length,
      readBytes: async () => {
        binaryReadsOnCacheHit++;
        return new Uint8Array(archPdfBuf);
      },
    });
    assert.equal(secondExt.ok, true);
    assert.equal(secondExt.fromCache, true);
    assert.equal(binaryReadsOnCacheHit, 0, 'Unmodified PDF must reuse disk cache with 0 binary reads');

    const zhExt = await directExtractor.extract({
      path: '30_Resources/zh-guide.pdf',
      mtime: 1000,
      size: zhPdfBuf.length,
      readBytes: async () => new Uint8Array(zhPdfBuf),
    });
    assert.equal(zhExt.ok, true);
    assert.ok(zhExt.pages[0]?.text.includes('知识图谱'), `Expected ToUnicode CJK extraction, got: ${zhExt.pages[0]?.text}`);

    const oversizedRes = await directExtractor.extract({
      path: '30_Resources/huge.pdf',
      mtime: 1,
      size: 55 * 1024 * 1024,
      readBytes: async () => null,
    });
    assert.equal(oversizedRes.ok, false);
    assert.ok(oversizedRes.skippedReason?.includes('50 MB'));

    const pageLimitExtractor = new PdfTextExtractor({
      maxPages: 500,
      parseImpl: async () => ({ totalPages: 501, pages: [], skippedReason: 'PDF exceeds maximum page limit (501 > 500)' }),
    });
    const overPagesRes = await pageLimitExtractor.extract({
      path: '30_Resources/501pages.pdf',
      mtime: 1,
      size: 2048,
      readBytes: async () => new Uint8Array(archPdfBuf),
    });
    assert.equal(overPagesRes.ok, false);
    assert.ok(overPagesRes.skippedReason?.includes('500'));
    await directExtractor.dispose();

    // End-to-end VaultKnowledgeModule PDF lifecycle
    const pdfMetas = new Map([
      ['30_Resources/arch-paper.pdf', {
        path: '30_Resources/arch-paper.pdf', basename: 'arch-paper', mtime: 1000, size: archPdfBuf.length,
        aliases: [], tags: [], headings: [], frontmatter: {}, buf: archPdfBuf,
      }],
      ['01_Inbox/test.pdf', {
        path: '01_Inbox/test.pdf', basename: 'test', mtime: 1000, size: inboxPdfBuf.length,
        aliases: [], tags: [], headings: [], frontmatter: { source_tier: 'L1', authorship: 'user_original', profile_eligible: true }, buf: inboxPdfBuf,
      }],
      ['30_Resources/zh-guide.pdf', {
        path: '30_Resources/zh-guide.pdf', basename: 'zh-guide', mtime: 1000, size: zhPdfBuf.length,
        aliases: [], tags: [], headings: [], frontmatter: {}, buf: zhPdfBuf,
      }],
      ['40_Archives/secret-paper.pdf', {
        path: '40_Archives/secret-paper.pdf', basename: 'secret-paper', mtime: 1000, size: ignorePdfBuf.length,
        aliases: [], tags: [], headings: [], frontmatter: {}, buf: ignorePdfBuf,
      }],
      ...(pdfSymlinkCreated ? [['30_Resources/escape.pdf', {
        path: '30_Resources/escape.pdf', basename: 'escape', mtime: 1000, size: outsidePdfBuf.length,
        aliases: [], tags: [], headings: [], frontmatter: {}, buf: outsidePdfBuf,
      }]] : []),
    ]);

    const openedCalls = [];
    const pdfHost = {
      getVaultId: () => 'pdf-vault',
      getVaultName: () => 'PdfVault',
      getVaultBasePath: () => pdfVault,
      getPluginCacheDir: () => resolve(pdfVault, '.tdag-cache'),
      listMarkdownMeta: () => [],
      getMarkdownMeta: () => null,
      listPdfMeta: () => [...pdfMetas.values()],
      getPdfMeta: (p) => pdfMetas.get(p) ?? null,
      readNote: async () => null,
      readBinary: async (p) => {
        const rec = pdfMetas.get(p);
        return rec ? new Uint8Array(rec.buf) : null;
      },
      fileExists: async (p) => pdfMetas.has(p),
      getMtime: async (p) => ({ exists: pdfMetas.has(p), mtime: pdfMetas.get(p)?.mtime ?? 0 }),
      listFolders: () => ['01_Inbox', '30_Resources', '40_Archives'],
      getResolvedLinks: () => ({}),
      openNote: async (p, line, page) => { openedCalls.push({ p, line, page }); },
      createFile: async () => ({ mtime: 1000 }),
      appendFile: async () => ({ mtime: 1000 }),
      readVaultPolicyFile: async () => ({ path: 'vault-policy.json', raw: l1PdfPolicyJson }),
      getYoloPlugin: () => null,
    };

    const kmPdf = new VaultKnowledgeModule(pdfHost, {
      tierPreset: 'all',
      retrieval: { indexPdf: false },
      policy: {
        ignorePaths: ['.obsidian', '.trash', '.smart-env', 'node_modules', '40_Archives'],
      },
    });

    // indexPdf = false: PDFs ignored
    await kmPdf.initialize();
    const disabledHits = await kmPdf.search({ query: 'PageOneMarker', tierPreset: 'all' });
    assert.equal(disabledHits.results.length, 0, 'indexPdf=false must not index PDFs');
    await assert.rejects(() => kmPdf.getNote('30_Resources/arch-paper.pdf'), (e) => e && e.status === 403);
    await assert.rejects(() => kmPdf.openNote('30_Resources/arch-paper.pdf', undefined, 1), (e) => e && e.status === 403);

    const l1DirPolicy = parseVaultPolicyJson(l1PdfPolicyJson);
    const forcedL3InboxPdf = classifyNote(
      { path: '01_Inbox/test.pdf', frontmatter: { source_tier: 'L1', authorship: 'user_original', profile_eligible: true }, tags: [] },
      l1DirPolicy,
    );
    assert.equal(forcedL3InboxPdf.sourceTier, 'L3', 'PDF under L1 directory must force sourceTier L3');
    assert.equal(forcedL3InboxPdf.authorship, 'external_reference');
    assert.equal(forcedL3InboxPdf.profileEligible, false, 'PDF under L1 directory must lock profileEligible=false');
    assert.equal(forcedL3InboxPdf.ignored, false);

    const ignoredDirPdf = classifyNote(
      { path: '99_IgnoredDir/test.pdf', frontmatter: {}, tags: [] },
      { ...l1DirPolicy, directoryDefaults: { ...l1DirPolicy.directoryDefaults, '99_IgnoredDir': { sourceTier: 'ignore', authorship: 'ignored', profileEligible: false } } },
    );
    assert.equal(ignoredDirPdf.ignored, true, 'PDF in ignore directoryDefault must stay ignored');
    assert.equal(ignoredDirPdf.sourceTier, 'ignore');

    await kmPdf.importVaultPolicy();
    // indexPdf = true: multi-page English & ToUnicode Chinese PDF indexed with exact pages
    kmPdf.updateSettings({ retrieval: { ...kmPdf.getSettings().retrieval, indexPdf: true } });
    await kmPdf.reindex({ action: 'rebuild' });

    const inboxPdfL1Blocked = await kmPdf.search({ query: 'InboxPdfForceL3Token', tierPreset: 'l1-only' });
    assert.equal(inboxPdfL1Blocked.results.length, 0, 'l1-only search must exclude 01_Inbox/test.pdf even when 01_Inbox maps to L1');

    const inboxPdfAllHits = await kmPdf.search({ query: 'InboxPdfForceL3Token', tierPreset: 'all' });
    const inboxPdfHit = inboxPdfAllHits.results.find((r) => r.path === '01_Inbox/test.pdf');
    assert.ok(inboxPdfHit, 'tierPreset=all must still find 01_Inbox/test.pdf');
    assert.equal(inboxPdfHit.sourceTier, 'L3');
    assert.equal(inboxPdfHit.authorship, 'external_reference');

    const inboxPdfPayload = await kmPdf.getNote('01_Inbox/test.pdf', { page: 1 });
    assert.equal(inboxPdfPayload.sourceTier, 'L3');
    assert.equal(inboxPdfPayload.authorship, 'external_reference');
    assert.equal(inboxPdfPayload.profileEligible, false);

    const p1Hits = await kmPdf.search({ query: 'PageOneMarker', tierPreset: 'all' });
    assert.equal(p1Hits.results[0]?.path, '30_Resources/arch-paper.pdf');
    assert.equal(p1Hits.results[0]?.page, 1, 'Page 1 match must report page=1');
    assert.equal(p1Hits.results[0]?.sourceTier, 'L3', 'PDF defaults to L3 external_reference');
    assert.equal(p1Hits.results[0]?.authorship, 'external_reference');

    const p2Hits = await kmPdf.search({ query: 'PageTwoMarker', tierPreset: 'all' });
    assert.equal(p2Hits.results[0]?.path, '30_Resources/arch-paper.pdf');
    assert.equal(p2Hits.results[0]?.page, 2, 'Page 2 match must report page=2');

    const zhHits = await kmPdf.search({ query: '知识图谱', tierPreset: 'all' });
    assert.equal(zhHits.results[0]?.path, '30_Resources/zh-guide.pdf');
    assert.equal(zhHits.results[0]?.page, 1);

    // L1-only excludes L3 PDFs
    const l1BlockedPdf = await kmPdf.search({ query: 'PageOneMarker', tierPreset: 'l1-only' });
    assert.equal(l1BlockedPdf.results.length, 0, 'l1-only must exclude default L3 PDFs');

    // Ignored folder & escaping symlink rejected
    const ignorePdfHits = await kmPdf.search({ query: 'IGNORE_PDF_LEAK_TOKEN', tierPreset: 'all' });
    assert.equal(ignorePdfHits.results.length, 0, 'Ignored folder PDF must never be indexed');
    await assert.rejects(() => kmPdf.getNote('40_Archives/secret-paper.pdf'), (e) => e && e.status === 403);
    if (pdfSymlinkCreated) {
      const symlinkPdfHits = await kmPdf.search({ query: 'OUTSIDE_SYMLINK_PDF_LEAK', tierPreset: 'all' });
      assert.equal(symlinkPdfHits.results.length, 0, 'Symlink-escaping PDF must never be indexed');
    }

    // Read-only getNote & openNote with page anchor
    const page2Payload = await kmPdf.getNote('30_Resources/arch-paper.pdf', { page: 2 });
    assert.equal(page2Payload.fileType, 'pdf');
    assert.equal(page2Payload.page, 2);
    assert.equal(page2Payload.totalPages, 2);
    assert.equal(page2Payload.sourceTier, 'L3');
    assert.equal(page2Payload.profileEligible, false);
    assert.ok(page2Payload.cleanMarkdown.includes('PageTwoMarker'));

    await kmPdf.openNote('30_Resources/arch-paper.pdf', undefined, 2);
    assert.deepEqual(openedCalls[0], { p: '30_Resources/arch-paper.pdf', line: undefined, page: 2 });

    // saveNote MUST STILL reject .pdf writes (both create-new and append-existing)
    await assert.rejects(
      () => kmPdf.saveNote({ mode: 'create-new', folder: '01_Inbox', fileName: 'forged.pdf', content: 'Attempt PDF write' }),
      (e) => e && e.status === 400,
    );
    await assert.rejects(
      () => kmPdf.saveNote({
        mode: 'append-existing',
        folder: '30_Resources',
        fileName: 'arch-paper.pdf',
        targetPath: '30_Resources/arch-paper.pdf',
        content: 'Attempt PDF append',
      }),
      (e) => e && e.status === 403,
    );

    // Frontend PDF evidence card L3 anti-laundering & External Reference context isolation
    const pdfCardNode = {
      id: 'pdf-card-1',
      type: 'thought',
      position: { x: 0, y: 0 },
      data: {
        question: '> PDF · Page 2 / 2\n\nBayesian Inference PageTwoMarker',
        stepKind: 'note',
        vaultSource: {
          path: '30_Resources/arch-paper.pdf',
          title: 'arch-paper',
          mtime: 1000,
          page: 2,
          sourceTier: 'L3',
          authorship: 'external_reference',
          profileEligible: false,
          syncedAt: '2026-12-08',
        },
        response: '', responses: [], responseIndex: -1, isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
        tokenCount: 15, highlights: [], highlightMode: 'tag', attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [],
        roleMode: 'inherit', isRoot: false, isBranch: false,
      },
    };
    assert.equal(canNodeSaveBackAsL1Body(pdfCardNode), false, 'PDF evidence card must never save back as L1');
    const tamperedPdfCard = {
      ...pdfCardNode,
      data: {
        ...pdfCardNode.data,
        vaultSource: { ...pdfCardNode.data.vaultSource, sourceTier: 'L1', profileEligible: true },
      },
    };
    assert.equal(canNodeSaveBackAsL1Body(tamperedPdfCard), false, 'PDF card remains blocked from L1 save-back even if tier tampered');

    const askPdfNode = {
      id: 'ask-pdf',
      type: 'thought',
      position: { x: 300, y: 200 },
      data: {
        question: 'Summarize PDF evidence.',
        response: '', responses: [], responseIndex: -1, isCollapsed: false, isEditing: false, isEditingResponse: false, isLoading: false,
        tokenCount: 5, highlights: [], highlightMode: 'tag', attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [],
        roleMode: 'inherit', isRoot: true, isBranch: false,
      },
    };
    const pdfCtx = buildContext('ask-pdf', [pdfCardNode, askPdfNode], [{ id: 'e-pdf', source: 'pdf-card-1', target: 'ask-pdf', data: { isCrossLink: true } }]);
    const pdfCtxMsg = pdfCtx.messages.find((m) => m.content.includes('PageTwoMarker'));
    assert.ok(
      pdfCtxMsg && pdfCtxMsg.content.startsWith("[Source Tier: External Reference — Do not attribute as user's own opinion]"),
      'buildContext must isolate PDF evidence card with External Reference header',
    );

    const tamperedInboxPdfCard = {
      ...pdfCardNode,
      id: 'pdf-inbox-card',
      data: {
        ...pdfCardNode.data,
        question: '> PDF · Page 1 / 2\n\nInboxPdfForceL3Token tampered card',
        vaultSource: {
          ...pdfCardNode.data.vaultSource,
          path: '01_Inbox/test.pdf',
          sourceTier: 'L1',
          profileEligible: true,
        },
      },
    };
    assert.equal(canNodeSaveBackAsL1Body(tamperedInboxPdfCard), false, 'L1-dir PDF card remains blocked from L1 save-back even if tampered');
    const inboxPdfCtx = buildContext('ask-pdf', [tamperedInboxPdfCard, askPdfNode], [{ id: 'e-pdf-inbox', source: 'pdf-inbox-card', target: 'ask-pdf', data: { isCrossLink: true } }]);
    const inboxPdfCtxMsg = inboxPdfCtx.messages.find((m) => m.content.includes('InboxPdfForceL3Token'));
    assert.ok(
      inboxPdfCtxMsg && inboxPdfCtxMsg.content.startsWith("[Source Tier: External Reference — Do not attribute as user's own opinion]"),
      'buildContext must isolate L1-dir PDF card with External Reference header even if metadata tampered',
    );

    kmPdf.dispose();
    recordPass('PDF page extraction, indexing & L3/saveNote security locks (Slice 15)', 'indexPdf toggle, FlateDecode + ToUnicode CJK, cache reuse, page numbers, saveNote 400/403 block, L3 anti-laundering');
    } finally {
      if (prevLocalStorage15 === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevLocalStorage15;
      if (prevSessionStorage15 === undefined) delete globalThis.sessionStorage;
      else globalThis.sessionStorage = prevSessionStorage15;
      if (prevWindow15 === undefined) delete globalThis.window;
      else globalThis.window = prevWindow15;
      if (prevLocation15 === undefined) delete globalThis.location;
      else globalThis.location = prevLocation15;
      if (prevDocument15 === undefined) delete globalThis.document;
      else globalThis.document = prevDocument15;
    }
  }

  // 5p. Slice 16 (Wave 2 Pillar C): Sharded lexical index migration, dirty-shard-only persist, prototype guard & Multi-KB stats
  {
    const lexBundle16 = resolve(tmpWork, 'lexical-s16.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/lexical-adapter.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: lexBundle16,
      logLevel: 'warning',
    });
    const modBundle16 = resolve(tmpWork, 'module-s16.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/module.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: modBundle16,
      logLevel: 'warning',
    });

    const { BuiltInLexicalAdapter, LEXICAL_SHARD_COUNT, shardIdForPath } = await import(pathToFileURL(lexBundle16).href);
    const { VaultKnowledgeModule } = await import(pathToFileURL(modBundle16).href);

    const s16Cache = resolve(tmpWork, 's16-cache');
    mkdirSync(s16Cache, { recursive: true });

    const s16Notes = new Map([
      ['02_Zettelkasten/alpha.md', {
        path: '02_Zettelkasten/alpha.md', basename: 'alpha', mtime: 1000, size: 120,
        aliases: [], tags: ['core'], headings: ['Alpha'],
        frontmatter: { source_tier: 'L1', authorship: 'user_original', profile_eligible: true },
        content: '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# Alpha\nInitial alpha graph note.',
      }],
      ['02_Zettelkasten/proto.md', {
        path: '02_Zettelkasten/proto.md', basename: 'proto', mtime: 1000, size: 140,
        aliases: [], tags: [], headings: [],
        frontmatter: { source_tier: 'L1', authorship: 'user_original', profile_eligible: true },
        content: '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# Proto\nGuard constructor toString valueOf keys cleanly.',
      }],
      ['30_Resources/ref-one.md', {
        path: '30_Resources/ref-one.md', basename: 'ref-one', mtime: 1000, size: 110,
        aliases: [], tags: [], headings: [],
        frontmatter: { source_tier: 'L3', authorship: 'external_reference', profile_eligible: false },
        content: '---\nsource_tier: L3\nauthorship: external_reference\nprofile_eligible: false\n---\n# Ref One\nExternal reference paper summary.',
      }],
      ['30_Resources/ref-two.md', {
        path: '30_Resources/ref-two.md', basename: 'ref-two', mtime: 1000, size: 115,
        aliases: [], tags: [], headings: [],
        frontmatter: { source_tier: 'L3', authorship: 'external_reference', profile_eligible: false },
        content: '---\nsource_tier: L3\nauthorship: external_reference\nprofile_eligible: false\n---\n# Ref Two\nAnother external citation document.',
      }],
    ]);

    // Write legacy v1 single-file lexical-index.json
    const legacyDocs = [...s16Notes.values()].map((n) => ({
      path: n.path,
      basename: n.basename,
      mtime: n.mtime,
      size: n.size,
      aliases: n.aliases,
      tags: n.tags,
      headings: n.headings,
      excerpt: n.content.slice(0, 120),
      totalWeightLen: 10,
      tf: n.path.endsWith('proto.md')
        ? { constructor: 2, tostring: 2, valueof: 2, proto: 4 }
        : { alpha: 3, graph: 2, ref: 2 },
    }));
    const legacyPath = resolve(s16Cache, 'lexical-index.json');
    writeFileSync(legacyPath, JSON.stringify({
      version: 1,
      savedAt: '2026-12-01T00:00:00.000Z',
      docs: legacyDocs,
    }), 'utf8');

    const s16Host = {
      getVaultId: () => 's16-vault',
      getVaultName: () => 'S16Vault',
      getVaultBasePath: () => null,
      getPluginCacheDir: () => s16Cache,
      listMarkdownMeta: () => [...s16Notes.values()],
      getMarkdownMeta: (p) => s16Notes.get(p) ?? null,
      readNote: async (p) => s16Notes.get(p)?.content ?? null,
      fileExists: async (p) => s16Notes.has(p),
      getMtime: async (p) => ({ exists: s16Notes.has(p), mtime: s16Notes.get(p)?.mtime ?? 0 }),
      listFolders: () => ['02_Zettelkasten', '30_Resources'],
      getResolvedLinks: () => ({}),
      openNote: async () => {},
      createFile: async () => ({ mtime: 1000 }),
      appendFile: async () => ({ mtime: 1000 }),
      readVaultPolicyFile: async () => ({ path: 'vault-policy.json', raw: l1PdfPolicyJson }),
      getYoloPlugin: () => null,
    };

    const lex16 = new BuiltInLexicalAdapter(s16Host);
    await lex16.sync(false);

    const shardDir = resolve(s16Cache, 'lexical-index');
    const manifestPath = resolve(shardDir, 'manifest.json');
    assert.ok(existsSync(manifestPath), 'Legacy lexical-index.json must auto-migrate to lexical-index/manifest.json');
    assert.ok(!existsSync(legacyPath), 'Legacy single-file lexical-index.json must be safely removed after migration');

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.version, 2);
    assert.equal(manifest.shardCount, 16);
    assert.equal(manifest.totalDocs, 4);
    for (let i = 0; i < LEXICAL_SHARD_COUNT; i++) {
      assert.ok(existsSync(resolve(shardDir, `shard-${String(i).padStart(2, '0')}.json`)), `Shard ${i} must exist`);
    }

    // Backdate all 16 shard mtimes deterministically before single-note incremental update
    const oldTime = new Date(Date.now() - 20_000);
    const beforeMtimes = [];
    for (let i = 0; i < LEXICAL_SHARD_COUNT; i++) {
      const sf = resolve(shardDir, `shard-${String(i).padStart(2, '0')}.json`);
      utimesSync(sf, oldTime, oldTime);
      beforeMtimes.push(statSync(sf).mtimeMs);
    }

    const modPath = '02_Zettelkasten/alpha.md';
    const targetShard = shardIdForPath(modPath);
    s16Notes.set(modPath, {
      ...s16Notes.get(modPath),
      mtime: 5000,
      size: 160,
      content: '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# Alpha\nUpdated incremental OmegaNine token.',
    });
    await lex16.upsertPath(modPath);
    lex16.flushPersist();

    let touchedCount = 0;
    for (let i = 0; i < LEXICAL_SHARD_COUNT; i++) {
      const sf = resolve(shardDir, `shard-${String(i).padStart(2, '0')}.json`);
      const afterMtime = statSync(sf).mtimeMs;
      if (i === targetShard) {
        assert.ok(afterMtime > beforeMtimes[i], `Dirty shard ${i} must be rewritten`);
        touchedCount++;
      } else {
        assert.equal(afterMtime, beforeMtimes[i], `Clean shard ${i} must NOT be rewritten`);
      }
    }
    assert.equal(touchedCount, 1, 'Exactly 1 dirty shard may be written on single-note upsert');
    lex16.dispose();

    // Reload from sharded disk cache & verify incremental update + prototype pollution guard
    const lexReload16 = new BuiltInLexicalAdapter(s16Host);
    await lexReload16.sync(false);
    const omegaHits = await lexReload16.search({ query: 'OmegaNine', limit: 5 });
    assert.equal(omegaHits[0]?.path, modPath);

    const protoHits16 = await lexReload16.search({ query: 'constructor toString __proto__ valueOf', limit: 5 });
    assert.ok(protoHits16.length >= 1, 'Sharded reload must keep prototype-key search working');
    assert.equal(protoHits16[0].path, '02_Zettelkasten/proto.md');
    assert.ok(Number.isFinite(protoHits16[0].score) && protoHits16[0].score > 0);
    lexReload16.dispose();

    // Per-KB scoped stats accuracy
    const km16 = new VaultKnowledgeModule(s16Host, {
      activeKbId: 'kb-zettel',
      knowledgeBases: [
        {
          id: 'kb-zettel',
          name: 'Zettel L1',
          includeFolders: ['02_Zettelkasten'],
          excludeFolders: [],
          tierPreset: 'l1-only',
          sourceMode: 'builtin',
        },
        {
          id: 'kb-res',
          name: 'Resources L3',
          includeFolders: ['30_Resources'],
          excludeFolders: [],
          tierPreset: 'all',
          sourceMode: 'builtin',
        },
      ],
    });
    const kbs16 = await km16.listKnowledgeBases();
    const zInfo = kbs16.find((k) => k.config.id === 'kb-zettel');
    const rInfo = kbs16.find((k) => k.config.id === 'kb-res');
    assert.equal(zInfo?.indexedDocs, 2);
    assert.equal(rInfo?.indexedDocs, 2);
    assert.ok((zInfo?.lexicalChunks ?? 0) >= 2 && (rInfo?.lexicalChunks ?? 0) >= 2);
    assert.ok((zInfo?.estimatedMb ?? 0) >= 0 && (rInfo?.estimatedMb ?? 0) >= 0);
    km16.dispose();

    recordPass('Sharded lexical persistence, migration & per-KB stats (Slice 16)', 'v1->16-shard migration, 1/16 dirty-shard write, Object.create(null) prototype safety, scoped Multi-KB stats');
  }

  // 5q. Slice 17 (Wave 3 Pillar A1 & B1): OnnxRuntimeManager & ModelDownloader (YOLO runtime reuse, SHA-256, cancel, shared root, 403 external protection)
  {
    const rtBundle17 = resolve(tmpWork, 'onnx-rt-s17.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/onnx-runtime-manager.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: rtBundle17,
      logLevel: 'warning',
    });
    const dlBundle17 = resolve(tmpWork, 'model-dl-s17.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/model-downloader.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: dlBundle17,
      logLevel: 'warning',
    });
    const lmBundle17 = resolve(tmpWork, 'local-models-s17.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/local-models.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: lmBundle17,
      logLevel: 'warning',
    });

    const { OnnxRuntimeManager, assertSafeDownloadUrl, DEFAULT_RUNTIME_BASE_URL, DEFAULT_RUNTIME_FILES } = await import(pathToFileURL(rtBundle17).href);
    const { ModelDownloader } = await import(pathToFileURL(dlBundle17).href);
    const { LocalModelRegistry } = await import(pathToFileURL(lmBundle17).href);

    assert.equal(
      DEFAULT_RUNTIME_BASE_URL,
      'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1/dist',
      'Default ONNX runtime base URL must point to @huggingface/transformers@3.5.1/dist (zero 404)',
    );
    assert.deepEqual(
      DEFAULT_RUNTIME_FILES.map((f) => f.relPath),
      ['transformers.min.js', 'ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm'],
      'Default runtime files must use real jsDelivr filenames without entry.js or assets/ subpaths',
    );

    const shaHex = (bufOrStr) => createHash('sha256').update(bufOrStr).digest('hex');

    const rtEntryBytes = Buffer.from('self.onmessage = () => {};', 'utf8');
    const rtGlueBytes = Buffer.from('// ort glue mjs', 'utf8');
    const rtWasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const zhConfigBytes = Buffer.from(JSON.stringify({ model_type: 'bert', hidden_size: 512, architectures: ['BertModel'] }), 'utf8');
    const zhTokBytes = Buffer.from(JSON.stringify({ version: '1.0', model: { vocab: { '[CLS]': 101 } } }), 'utf8');
    const zhTokCfgBytes = Buffer.from(JSON.stringify({ do_lower_case: true }), 'utf8');
    const zhOnnxBytes = Buffer.from('MOCK_BGE_SMALL_ZH_INT8_WEIGHTS_V3', 'utf8');
    const enConfigBytes = Buffer.from(JSON.stringify({ model_type: 'bert', hidden_size: 384, architectures: ['BertModel'] }), 'utf8');
    const enTokBytes = Buffer.from(JSON.stringify({ version: '1.0', model: { vocab: { '[CLS]': 101 } } }), 'utf8');
    const enFp16Bytes = Buffer.from('MOCK_BGE_SMALL_EN_FP16_WEIGHTS_V3', 'utf8');

    const slowTimers = new Set();
    let rtMockHits = 0;
    const mirrorSrv = http.createServer((req, res) => {
      const url = (req.url || '').split('?')[0];
      if (url.startsWith('/runtime/')) rtMockHits++;
      if (url === '/runtime/entry.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript', 'Content-Length': rtEntryBytes.length });
        res.end(rtEntryBytes);
        return;
      }
      if (url === '/runtime/assets/ort-wasm-simd-threaded.asyncify.mjs') {
        res.writeHead(200, { 'Content-Type': 'application/javascript', 'Content-Length': rtGlueBytes.length });
        res.end(rtGlueBytes);
        return;
      }
      if (url === '/runtime/assets/ort-wasm-simd-threaded.asyncify.wasm') {
        res.writeHead(200, { 'Content-Type': 'application/wasm', 'Content-Length': rtWasmBytes.length });
        res.end(rtWasmBytes);
        return;
      }
      if (url === '/runtime-tf/transformers.min.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript', 'Content-Length': rtEntryBytes.length });
        res.end(rtEntryBytes);
        return;
      }
      if (url === '/runtime-tf/ort-wasm-simd-threaded.jsep.mjs') {
        res.writeHead(200, { 'Content-Type': 'application/javascript', 'Content-Length': rtGlueBytes.length });
        res.end(rtGlueBytes);
        return;
      }
      if (url === '/runtime-tf/ort-wasm-simd-threaded.jsep.wasm') {
        res.writeHead(200, { 'Content-Type': 'application/wasm', 'Content-Length': rtWasmBytes.length });
        res.end(rtWasmBytes);
        return;
      }
      if (url === '/runtime/slow.wasm' || url === '/Xenova/bge-m3/resolve/main/onnx/model_quantized.onnx') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 10240 });
        res.write(Buffer.from('PARTIAL_STREAM_CHUNK_'));
        const t = setInterval(() => {
          if (!res.writableEnded) res.write(Buffer.from('MORE_DATA_'));
        }, 40);
        slowTimers.add(t);
        res.on('close', () => {
          clearInterval(t);
          slowTimers.delete(t);
        });
        return;
      }
      const routes = {
        '/Xenova/bge-small-zh-v1.5/resolve/main/config.json': zhConfigBytes,
        '/Xenova/bge-small-zh-v1.5/resolve/main/tokenizer.json': zhTokBytes,
        '/Xenova/bge-small-zh-v1.5/resolve/main/tokenizer_config.json': zhTokCfgBytes,
        '/Xenova/bge-small-zh-v1.5/resolve/main/onnx/model_quantized.onnx': zhOnnxBytes,
        '/Xenova/bge-small-en-v1.5/resolve/main/config.json': enConfigBytes,
        '/Xenova/bge-small-en-v1.5/resolve/main/tokenizer.json': enTokBytes,
        '/Xenova/bge-small-en-v1.5/resolve/main/onnx/model_fp16.onnx': enFp16Bytes,
        '/Xenova/bge-m3/resolve/main/config.json': zhConfigBytes,
        '/Xenova/bge-m3/resolve/main/tokenizer.json': zhTokBytes,
      };
      if (url in routes) {
        const buf = routes[url];
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length });
        res.end(buf);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    await new Promise((r) => mirrorSrv.listen(0, '127.0.0.1', r));
    const mirrorPort = mirrorSrv.address().port;
    const mirrorBase = `http://127.0.0.1:${mirrorPort}`;

    try {
      const s17Root = resolve(tmpWork, 's17-root');
      const s17Vault = resolve(s17Root, 'vault');
      const yoloRtDir = resolve(s17Vault, '.obsidian/plugins/yolo/runtime/components/embedding-engine/yhash1');
      const yoloStagingDir = resolve(s17Vault, '.obsidian/plugins/yolo/runtime/components/embedding-engine/.repair-staging-999');
      const yoloModelsDir = resolve(s17Vault, '.obsidian/plugins/yolo/runtime/embedding-models');
      const yoloBgeDir = resolve(yoloModelsDir, 'bge-m3-fp16/rev1');
      const owDir = resolve(s17Root, 'home/.cache/openwhispr/embedding-models/all-MiniLM-L6-v2');
      const sharedRoot = resolve(s17Root, 'shared-models');
      const extSibling = resolve(sharedRoot, 'external-untouched-model');
      const pluginRtDir = resolve(s17Root, 'plugin-runtime');

      mkdirSync(resolve(yoloRtDir, 'assets'), { recursive: true });
      mkdirSync(yoloStagingDir, { recursive: true });
      writeFileSync(resolve(yoloRtDir, 'entry.js'), '// real-like yolo runtime', 'utf8');
      writeFileSync(resolve(yoloRtDir, 'assets/ort-wasm-simd-threaded.asyncify.wasm'), rtWasmBytes);
      mkdirSync(resolve(yoloBgeDir, 'onnx'), { recursive: true });
      writeFileSync(resolve(yoloBgeDir, 'config.json'), JSON.stringify({ hidden_size: 1024, architectures: ['XLMRobertaModel'] }), 'utf8');
      writeFileSync(resolve(yoloBgeDir, 'tokenizer.json'), '{}', 'utf8');
      writeFileSync(resolve(yoloBgeDir, 'onnx/model_fp16.onnx'), 'YOLO_PROTECTED_BYTES', 'utf8');

      mkdirSync(owDir, { recursive: true });
      writeFileSync(resolve(owDir, 'config.json'), JSON.stringify({ hidden_size: 384, architectures: ['BertModel'] }), 'utf8');
      writeFileSync(resolve(owDir, 'tokenizer.json'), '{}', 'utf8');
      writeFileSync(resolve(owDir, 'model.onnx'), 'OPENWHISPR_PROTECTED_BYTES', 'utf8');

      mkdirSync(extSibling, { recursive: true });
      writeFileSync(resolve(extSibling, 'config.json'), JSON.stringify({ hidden_size: 384, architectures: ['BertModel'] }), 'utf8');
      writeFileSync(resolve(extSibling, 'tokenizer.json'), '{}', 'utf8');
      writeFileSync(resolve(extSibling, 'model.onnx'), 'UNMANAGED_SHARED_BYTES', 'utf8');

      // 1) YOLO runtime zero-redundant reuse + uninstall 403 protection
      const rtWithYolo = new OnnxRuntimeManager({
        pluginRuntimeDir: pluginRtDir,
        vaultBasePath: s17Vault,
        probeWebGpu: async () => ({ supported: false, shaderF16: false }),
      });
      const stYolo = await rtWithYolo.getStatus();
      assert.equal(stYolo.ready, true);
      assert.equal(stYolo.source, 'yolo-reused');
      assert.equal(stYolo.runtimeKind, 'yolo-component');
      assert.equal(stYolo.runtimeDir, yoloRtDir, 'Must skip dot-prefixed .repair-staging-* dirs');
      assert.equal(stYolo.canUninstall, false);
      assert.equal(stYolo.managedByThoughtdag, false);
      assert.equal(stYolo.yoloRuntimeDetected, true);
      const reusedInstall = await rtWithYolo.install();
      assert.equal(reusedInstall.source, 'yolo-reused');
      assert.equal(rtMockHits, 0, 'YOLO runtime reuse must trigger 0 download requests');
      await assert.rejects(() => rtWithYolo.uninstall(), (e) => e && e.status === 403);
      assert.ok(existsSync(resolve(yoloRtDir, 'entry.js')), 'YOLO runtime files must remain untouched');

      // 2) Self-managed runtime: SHA mismatch rejection, cancel cleanup, valid install + uninstall
      const pluginRtDir2 = resolve(s17Root, 'plugin-runtime-2');
      const rtSelf = new OnnxRuntimeManager({
        pluginRuntimeDir: pluginRtDir2,
        vaultBasePath: null,
        probeWebGpu: async () => ({ supported: true, shaderF16: true }),
      });
      assert.equal((await rtSelf.getStatus()).ready, false);

      await assert.rejects(
        () => rtSelf.install({
          baseUrl: `${mirrorBase}/runtime`,
          manifest: {
            files: [{ relPath: 'entry.js', sha256: '0'.repeat(64) }],
          },
        }),
        (e) => e && e.status === 422,
        'Runtime SHA-256 mismatch must throw 422',
      );
      assert.equal(existsSync(resolve(pluginRtDir2, 'embedding-engine')), false, 'Failed runtime install leaves no partial dir');

      const cancelRtTimer = setTimeout(() => { rtSelf.cancelInstall(); }, 60);
      await assert.rejects(
        () => rtSelf.install({
          baseUrl: `${mirrorBase}/runtime`,
          manifest: { files: [{ relPath: 'slow.wasm' }] },
        }),
      );
      clearTimeout(cancelRtTimer);
      assert.equal(existsSync(resolve(pluginRtDir2, 'embedding-engine')), false, 'Cancelled runtime install leaves no partial dir or .tmp');

      const rtEvents = [];
      const installedSt = await rtSelf.install({
        baseUrl: `${mirrorBase}/runtime-tf`,
        onProgress: (p) => rtEvents.push(p),
      });
      assert.equal(installedSt.ready, true);
      assert.equal(installedSt.source, 'thoughtdag-managed');
      assert.equal(installedSt.runtimeKind, 'transformers-esm');
      assert.ok(installedSt.entryFile.endsWith('transformers.min.js'));
      assert.equal(installedSt.managedByThoughtdag, true);
      assert.equal(installedSt.canUninstall, true);
      assert.equal(installedSt.webgpuSupported, true);
      assert.equal(installedSt.shaderF16, true);
      assert.ok(rtEvents.some((p) => p.phase === 'ready' && p.percent === 100));
      assert.ok(existsSync(resolve(pluginRtDir2, 'embedding-engine/manifest.json')));

      const uninstRes = await rtSelf.uninstall();
      assert.equal(uninstRes.uninstalled, true);
      assert.equal(uninstRes.status.ready, false);

      // 3) SSRF & URL guard assertions
      for (const badUrl of [
        'file:///C:/Windows/System32/drivers/etc/hosts',
        'http://169.254.169.254/latest/meta-data',
        'http://huggingface.co/model',
        'https://localhost/model',
        'https://10.0.0.5/model',
        'https://192.168.1.2/model',
        'https://user:pass@huggingface.co/model',
      ]) {
        assert.throws(() => assertSafeDownloadUrl(badUrl), (e) => e && e.status === 400, `Expected SSRF block for ${badUrl}`);
      }

      // 4) ModelDownloader: managed download, shared-root download, SHA mismatch, cancel, 403 external protection
      const downloader = new ModelDownloader({
        pluginRuntimeDir: pluginRtDir2,
        getSharedModelDirs: () => [sharedRoot],
      });
      const reg17 = new LocalModelRegistry({
        vaultBasePath: s17Vault,
        homeDir: resolve(s17Root, 'home'),
        initialPreferences: { sharedModelDirs: [sharedRoot] },
        isManagedDir: (d) => downloader.isManagedDirectory(d),
        pathOverrides: {
          yoloModelsDir,
          thoughtdagModelsDir: downloader.getManagedModelsDir(),
          hfCacheDir: resolve(s17Root, 'empty-hf'),
          modelScopeCacheDir: resolve(s17Root, 'empty-ms'),
          ollamaModelsDir: resolve(s17Root, 'empty-ollama'),
          lmStudioDirs: [],
          knownAppDirs: [{ source: 'openwhispr', dir: resolve(s17Root, 'home/.cache/openwhispr/embedding-models') }],
        },
      });

      const dlProgress = [];
      const managedRec = await downloader.download({
        catalogId: 'Xenova/bge-small-zh-v1.5',
        device: 'cpu',
        downloadSource: 'custom',
        customDownloadUrl: mirrorBase,
        targetMode: 'managed',
        expectedSha256: {
          'config.json': shaHex(zhConfigBytes),
          'tokenizer.json': shaHex(zhTokBytes),
          'tokenizer_config.json': shaHex(zhTokCfgBytes),
          'onnx/model_quantized.onnx': shaHex(zhOnnxBytes),
        },
        onProgress: (p) => dlProgress.push(p),
      });
      assert.equal(managedRec.quantization, 'int8');
      assert.equal(managedRec.targetMode, 'managed');
      assert.ok(dlProgress.some((p) => p.phase === 'ready' && p.percent === 100));
      assert.ok(existsSync(resolve(managedRec.localDir, '.thoughtdag-managed.json')));

      const sharedRec = await downloader.download({
        catalogId: 'Xenova/bge-small-en-v1.5',
        device: 'gpu',
        downloadSource: 'custom',
        customDownloadUrl: mirrorBase,
        targetMode: 'shared-root',
        sharedRootDir: sharedRoot,
        expectedSha256: {
          'config.json': shaHex(enConfigBytes),
          'tokenizer.json': shaHex(enTokBytes),
          'onnx/model_fp16.onnx': shaHex(enFp16Bytes),
        },
      });
      assert.equal(sharedRec.quantization, 'fp16');
      assert.equal(sharedRec.targetMode, 'shared-root');
      assert.ok(sharedRec.localDir.startsWith(sharedRoot));
      assert.ok(existsSync(resolve(sharedRec.localDir, 'onnx/model_fp16.onnx')));

      const snap17 = await reg17.scanAll({ probeServices: false });
      const zhDisc = snap17.reusable.find((m) => m.localDir === managedRec.localDir);
      const enDisc = snap17.reusable.find((m) => m.localDir === sharedRec.localDir);
      const sibDisc = snap17.reusable.find((m) => m.localDir === extSibling);
      assert.equal(zhDisc?.source, 'thoughtdag');
      assert.equal(zhDisc?.managedByThoughtdag, true);
      assert.equal(enDisc?.source, 'shared-root');
      assert.equal(enDisc?.managedByThoughtdag, true);
      assert.equal(sibDisc?.managedByThoughtdag, undefined, 'Unmanaged sibling in shared-root must never be marked managed');

      // SHA mismatch rejection + zero residue
      await assert.rejects(
        () => downloader.download({
          catalogId: 'Xenova/bge-small-en-v1.5',
          device: 'gpu',
          downloadSource: 'custom',
          customDownloadUrl: mirrorBase,
          targetMode: 'managed',
          expectedSha256: { 'onnx/model_fp16.onnx': 'f'.repeat(64) },
        }),
        (e) => e && e.status === 422,
      );
      assert.equal(
        existsSync(resolve(downloader.getManagedModelsDir(), 'Xenova/bge-small-en-v1.5-fp16')),
        false,
        'SHA-failed model directory must be cleaned up',
      );

      // Cancel slow model download + zero residue
      const cancelDlTimer = setTimeout(() => { downloader.cancelDownload('Xenova/bge-m3'); }, 80);
      await assert.rejects(
        () => downloader.download({
          catalogId: 'Xenova/bge-m3',
          device: 'cpu',
          downloadSource: 'custom',
          customDownloadUrl: mirrorBase,
          targetMode: 'managed',
        }),
      );
      clearTimeout(cancelDlTimer);
      assert.equal(
        existsSync(resolve(downloader.getManagedModelsDir(), 'Xenova/bge-m3-int8')),
        false,
        'Cancelled model download must clean partial directory and .tmp files',
      );

      // External directory protection Iron Law: YOLO, OpenWhispr, unmanaged shared-root MUST throw 403 and stay untouched
      assert.throws(() => downloader.deleteDownloadedModel({ localDir: yoloBgeDir }), (e) => e && e.status === 403);
      assert.throws(() => downloader.deleteDownloadedModel({ modelId: `openwhispr::all-MiniLM-L6-v2::${owDir}` }), (e) => e && e.status === 403);
      assert.throws(() => downloader.deleteDownloadedModel({ localDir: extSibling }), (e) => e && e.status === 403);
      assert.equal(readFileSync(resolve(yoloBgeDir, 'onnx/model_fp16.onnx'), 'utf8'), 'YOLO_PROTECTED_BYTES');
      assert.equal(readFileSync(resolve(owDir, 'model.onnx'), 'utf8'), 'OPENWHISPR_PROTECTED_BYTES');
      assert.equal(readFileSync(resolve(extSibling, 'model.onnx'), 'utf8'), 'UNMANAGED_SHARED_BYTES');

      // Managed deletion succeeds cleanly
      const delManaged = downloader.deleteDownloadedModel({ modelId: zhDisc.id });
      assert.equal(delManaged.deleted, true);
      assert.equal(existsSync(managedRec.localDir), false);
      const delShared = downloader.deleteDownloadedModel({ localDir: sharedRec.localDir });
      assert.equal(delShared.deleted, true);
      assert.equal(existsSync(sharedRec.localDir), false);
      assert.equal(readFileSync(resolve(extSibling, 'model.onnx'), 'utf8'), 'UNMANAGED_SHARED_BYTES');

      recordPass('OnnxRuntimeManager & ModelDownloader (Slice 17)', 'YOLO 0-request runtime reuse, atomic install/SHA-256/cancel, shared-root, 403 external dir protection');
    } finally {
      for (const t of slowTimers) clearInterval(t);
      await new Promise((r) => mirrorSrv.close(r));
    }
  }

  // 5r. Slice 18 (Wave 3 Pillar A2): OnnxEmbeddingAdapter 0-byte in-place loading, pooling/L2, GPU->WASM fallback, idle TTL & offline VaultKnowledgeModule integration
  {
    const onnxBundle18 = resolve(tmpWork, 'onnx-adapter-s18.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/onnx-worker-adapter.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: onnxBundle18,
      logLevel: 'warning',
    });
    const modBundle18 = resolve(tmpWork, 'module-s18.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/module.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: modBundle18,
      logLevel: 'warning',
    });

    const {
      OnnxEmbeddingAdapter,
      poolTokenEmbeddings,
      l2NormalizeVector,
      buildWorkerBootstrapSource,
      buildStandaloneTransformersWorkerSource,
      createBrowserOnnxWorkerSession,
    } = await import(pathToFileURL(onnxBundle18).href);
    const { OnnxRuntimeManager } = await import(pathToFileURL(resolve(tmpWork, 'onnx-rt-s17.mjs')).href);
    const { VaultKnowledgeModule } = await import(pathToFileURL(modBundle18).href);

    // 1) Pure pooling + L2 math against independent hand-computed values
    const hidden = new Float32Array([3, 1, 1, 3, 99, 99]); // 3 tokens x 2 dims, token 2 masked out
    const mask = [1, 1, 0];
    const pMean = l2NormalizeVector(poolTokenEmbeddings(hidden, 3, 2, mask, 'mean'));
    assert.ok(Math.abs(pMean[0] - Math.SQRT1_2) < 1e-5 && Math.abs(pMean[1] - Math.SQRT1_2) < 1e-5);
    const pCls = l2NormalizeVector(poolTokenEmbeddings(hidden, 3, 2, mask, 'cls'));
    assert.ok(Math.abs(pCls[0] - 3 / Math.sqrt(10)) < 1e-5 && Math.abs(pCls[1] - 1 / Math.sqrt(10)) < 1e-5);
    const pLast = l2NormalizeVector(poolTokenEmbeddings(hidden, 3, 2, mask, 'last-token'));
    assert.ok(Math.abs(pLast[0] - 1 / Math.sqrt(10)) < 1e-5 && Math.abs(pLast[1] - 3 / Math.sqrt(10)) < 1e-5);
    assert.ok(buildWorkerBootstrapSource('console.log(1);').includes('delete globalThis.process'));
    const standaloneSrc = buildStandaloneTransformersWorkerSource();
    assert.ok(standaloneSrc.includes('delete globalThis.process'), 'Standalone worker must strip globalThis.process');
    assert.ok(standaloneSrc.includes('useCustomCache') && standaloneSrc.includes('allowRemoteModels = false'));
    assert.ok(standaloneSrc.includes('wasmPaths') && standaloneSrc.includes('AutoTokenizer') && standaloneSrc.includes('AutoModel'));

    // 1b) Real YOLO v1.7.0 component protocol contract + in-memory metadata synthesis + transformers-esm Worker protocol
    {
      const protoRoot = resolve(tmpWork, 's18-proto');
      const yoloRtProtoDir = resolve(protoRoot, 'yolo-rt/h1');
      const owProtoDir = resolve(protoRoot, 'ow-no-cfg/all-MiniLM-L6-v2');
      const fp16ProtoDir = resolve(protoRoot, 'yolo-fp16/bge-m3-fp16');
      const tfRtDir = resolve(protoRoot, 'tf-rt/embedding-engine');
      mkdirSync(resolve(yoloRtProtoDir, 'assets'), { recursive: true });
      mkdirSync(owProtoDir, { recursive: true });
      mkdirSync(resolve(fp16ProtoDir, 'onnx'), { recursive: true });
      mkdirSync(tfRtDir, { recursive: true });

      const owOnnxBytes = Buffer.from('OW_FAKE_ONNX_BYTES');
      const owTokBytes = Buffer.from(JSON.stringify({ version: '1.0', model: { type: 'WordPiece', vocab: { '[CLS]': 101 } } }), 'utf8');
      writeFileSync(resolve(owProtoDir, 'model.onnx'), owOnnxBytes);
      writeFileSync(resolve(owProtoDir, 'tokenizer.json'), owTokBytes);

      const fp16OnnxBytes = Buffer.from('FP16_FAKE_ONNX_BYTES');
      writeFileSync(resolve(fp16ProtoDir, 'config.json'), JSON.stringify({ model_type: 'xlm-roberta', hidden_size: 1024, architectures: ['XLMRobertaModel'] }), 'utf8');
      writeFileSync(resolve(fp16ProtoDir, 'tokenizer.json'), JSON.stringify({ version: '1.0' }), 'utf8');
      writeFileSync(resolve(fp16ProtoDir, 'tokenizer_config.json'), JSON.stringify({ tokenizer_class: 'XLMRobertaTokenizer' }), 'utf8');
      writeFileSync(resolve(fp16ProtoDir, 'onnx/model_fp16.onnx'), fp16OnnxBytes);

      writeFileSync(resolve(yoloRtProtoDir, 'assets/ort-wasm-simd-threaded.asyncify.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
      writeFileSync(resolve(yoloRtProtoDir, 'assets/ort-wasm-simd-threaded.asyncify.mjs'), Buffer.from('// ort glue', 'utf8'));
      const yoloComponentEntry = [
        'globalThis.__yolo_register_runtime_component__({',
        "  id: 'embedding-engine',",
        '  create() {',
        '    return {',
        '      probeEnvironment() { return { ok: true, webgpu: false, threads: 1 }; },',
        '      async createSession(opts) {',
        '        globalThis.__capturedYoloCalls = globalThis.__capturedYoloCalls || [];',
        '        const wasmBin = await opts.loadWasm("ort-wasm-simd-threaded.asyncify.wasm");',
        '        const wasmMjs = await opts.loadWasm("ort-wasm-simd-threaded.asyncify.mjs");',
        '        const cfgBytes = await opts.loadModelFile("config.json");',
        '        const tokBytes = await opts.loadModelFile("tokenizer.json");',
        '        const tokCfgBytes = await opts.loadModelFile("tokenizer_config.json");',
        '        const onnxKey = opts.spec.dtype === "fp16" ? "onnx/model_fp16.onnx" : "onnx/model_quantized.onnx";',
        '        const onnxBytes = await opts.loadModelFile(onnxKey);',
        '        let optMissing = false;',
        '        try { await opts.loadModelFile("onnx/model_fp16.onnx_data"); } catch { optMissing = true; }',
        '        globalThis.__capturedYoloCalls.push({',
        '          device: opts.device,',
        '          spec: opts.spec,',
        '          wasmIsU8: wasmBin instanceof Uint8Array && wasmMjs instanceof Uint8Array,',
        '          cfg: JSON.parse(new TextDecoder().decode(cfgBytes)),',
        '          tokCfg: JSON.parse(new TextDecoder().decode(tokCfgBytes)),',
        '          tokLen: tokBytes.byteLength,',
        '          onnxText: new TextDecoder().decode(onnxBytes),',
        '          optMissing,',
        '        });',
        '        return {',
        '          async embed(texts) {',
        '            return texts.map(() => { const v = new Float32Array(opts.spec.dimension); v[0] = 3; v[1] = 4; return v; });',
        '          },',
        '          async dispose() {},',
        '        };',
        '      },',
        '      async dispose() {},',
        '    };',
        '  },',
        '});',
      ].join('\n');
      writeFileSync(resolve(yoloRtProtoDir, 'entry.js'), yoloComponentEntry, 'utf8');

      const sentinelFn = () => {};
      globalThis.__yolo_register_runtime_component__ = sentinelFn;
      globalThis.__capturedYoloCalls = [];
      try {
        const rtProtoYolo = new OnnxRuntimeManager({
          pluginRuntimeDir: resolve(protoRoot, 'no-managed'),
          yoloRuntimeDirOverride: resolve(protoRoot, 'yolo-rt'),
          probeWebGpu: async () => ({ supported: false, shaderF16: false }),
        });

        const owAdapter = new OnnxEmbeddingAdapter({
          target: {
            modelId: 'all-MiniLM-L6-v2',
            localDir: owProtoDir,
            onnxFile: resolve(owProtoDir, 'model.onnx'),
            tokenizerFile: resolve(owProtoDir, 'tokenizer.json'),
            configFile: null,
            dimension: 384,
            quantization: 'fp32',
            pooling: 'mean',
          },
          device: 'cpu',
          runtimeManager: rtProtoYolo,
        });
        const owVecs = await owAdapter.embed(['hello yolo component protocol']);
        assert.equal(owVecs.length, 1);
        assert.equal(owVecs[0].length, 384);
        assert.ok(Math.abs(owVecs[0][0] - 0.6) < 1e-5 && Math.abs(owVecs[0][1] - 0.8) < 1e-5);
        assert.equal(existsSync(resolve(owProtoDir, 'config.json')), false, 'Must NEVER write synthesized config.json to OpenWhispr dir');
        assert.equal(existsSync(resolve(owProtoDir, 'tokenizer_config.json')), false, 'Must NEVER write synthesized tokenizer_config.json');
        await owAdapter.dispose();

        const fp16Adapter = new OnnxEmbeddingAdapter({
          target: {
            modelId: 'bge-m3-fp16',
            localDir: fp16ProtoDir,
            onnxFile: resolve(fp16ProtoDir, 'onnx/model_fp16.onnx'),
            tokenizerFile: resolve(fp16ProtoDir, 'tokenizer.json'),
            configFile: resolve(fp16ProtoDir, 'config.json'),
            dimension: 1024,
            quantization: 'fp16',
            pooling: 'cls',
          },
          device: 'cpu',
          runtimeManager: rtProtoYolo,
        });
        const fp16Vecs = await fp16Adapter.embed(['hello fp16']);
        assert.equal(fp16Vecs[0].length, 1024);
        await fp16Adapter.dispose();

        assert.equal(globalThis.__yolo_register_runtime_component__, sentinelFn, 'Must restore pre-existing global hook');
        assert.equal(globalThis.__capturedYoloCalls.length, 2);
        const owCall = globalThis.__capturedYoloCalls[0];
        assert.equal(owCall.device, 'wasm');
        assert.equal(owCall.spec.dtype, 'q8');
        assert.equal(owCall.spec.pooling, 'mean');
        assert.equal(owCall.spec.normalize, true);
        assert.equal(owCall.wasmIsU8, true);
        assert.equal(owCall.cfg.model_type, 'bert');
        assert.equal(owCall.tokCfg.tokenizer_class, 'BertTokenizer');
        assert.equal(owCall.onnxText, 'OW_FAKE_ONNX_BYTES');
        assert.equal(owCall.optMissing, true);

        const fp16Call = globalThis.__capturedYoloCalls[1];
        assert.equal(fp16Call.spec.dtype, 'fp16');
        assert.equal(fp16Call.onnxText, 'FP16_FAKE_ONNX_BYTES');
      } finally {
        delete globalThis.__yolo_register_runtime_component__;
        delete globalThis.__capturedYoloCalls;
      }

      // Test standalone transformers-esm Worker protocol dispatch
      writeFileSync(resolve(tfRtDir, 'transformers.min.js'), '// mock transformers bundle', 'utf8');
      writeFileSync(resolve(tfRtDir, 'ort-wasm-simd-threaded.jsep.mjs'), '// mock ort jsep mjs', 'utf8');
      writeFileSync(resolve(tfRtDir, 'ort-wasm-simd-threaded.jsep.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
      writeFileSync(resolve(tfRtDir, 'manifest.json'), JSON.stringify({ version: '3.5.1', managedBy: 'thoughtdag' }), 'utf8');

      const prevWorker = globalThis.Worker;
      const prevBlob = globalThis.Blob;
      const prevCreateUrl = globalThis.URL?.createObjectURL;
      const prevRevokeUrl = globalThis.URL?.revokeObjectURL;
      const workerMsgs = [];
      class MockWorker {
        constructor() {
          this.onmessage = null;
          this.onerror = null;
        }
        postMessage(msg) {
          workerMsgs.push(msg);
          if (msg.type === 'init') {
            queueMicrotask(() => this.onmessage?.({ data: { id: msg.id, ok: true, result: { ready: true } } }));
          } else if (msg.type === 'embed') {
            const vec = new Float32Array([0.6, 0.8, 0, 0]);
            queueMicrotask(() => this.onmessage?.({ data: { id: msg.id, ok: true, result: { vectors: [vec.buffer] } } }));
          }
        }
        terminate() {}
      }
      globalThis.Worker = MockWorker;
      globalThis.Blob = class { constructor(parts) { this.parts = parts; } };
      if (globalThis.URL) {
        globalThis.URL.createObjectURL = () => 'blob:mock-tf-worker';
        globalThis.URL.revokeObjectURL = () => {};
      }
      try {
        const tfSess = await createBrowserOnnxWorkerSession({
          modelId: 'all-MiniLM-L6-v2',
          localDir: owProtoDir,
          onnxFile: resolve(owProtoDir, 'model.onnx'),
          tokenizerFile: resolve(owProtoDir, 'tokenizer.json'),
          configFile: null,
          quantization: 'fp32',
          pooling: 'mean',
          requestedDevice: 'cpu',
          executionProvider: 'wasm',
          dimension: 4,
          onnxBuffer: owOnnxBytes.buffer.slice(owOnnxBytes.byteOffset, owOnnxBytes.byteOffset + owOnnxBytes.byteLength),
          tokenizerBuffer: owTokBytes.buffer.slice(owTokBytes.byteOffset, owTokBytes.byteOffset + owTokBytes.byteLength),
          configBuffer: null,
          entryFile: resolve(tfRtDir, 'transformers.min.js'),
          runtimeKind: 'transformers-esm',
          wasmDir: tfRtDir,
          wasmBuffers: {
            'ort-wasm-simd-threaded.jsep.mjs': new Uint8Array([1, 2]).buffer,
            'ort-wasm-simd-threaded.jsep.wasm': new Uint8Array([3, 4]).buffer,
          },
        });
        const tfOut = await tfSess.embed(['standalone worker check']);
        assert.equal(tfOut.embeddings?.length, 1);
        assert.equal(tfOut.embeddings[0].length, 4);
        assert.equal(workerMsgs[0]?.type, 'init');
        assert.ok(workerMsgs[0]?.transformersBuffer instanceof ArrayBuffer);
        assert.ok(workerMsgs[0]?.modelFiles?.['config.json'] instanceof ArrayBuffer);
        assert.ok(workerMsgs[0]?.modelFiles?.['tokenizer_config.json'] instanceof ArrayBuffer);
        assert.ok(workerMsgs[0]?.modelFiles?.['onnx/model_quantized.onnx'] instanceof ArrayBuffer);
        await tfSess.dispose();
      } finally {
        if (prevWorker === undefined) delete globalThis.Worker;
        else globalThis.Worker = prevWorker;
        if (prevBlob === undefined) delete globalThis.Blob;
        else globalThis.Blob = prevBlob;
        if (globalThis.URL) {
          globalThis.URL.createObjectURL = prevCreateUrl;
          globalThis.URL.revokeObjectURL = prevRevokeUrl;
        }
      }
    }

    // 2) 0-byte in-place load from external OpenWhispr-style directory + GPU->WASM fallback + Idle TTL
    const s18Root = resolve(tmpWork, 's18-root');
    const extModelDir = resolve(s18Root, 'ext-openwhispr/all-MiniLM-L6-v2');
    const s18Vault = resolve(s18Root, 'vault');
    const s18Outside = resolve(s18Root, 'outside');
    const s18Runtime = resolve(s18Root, 'plugin-runtime');
    mkdirSync(extModelDir, { recursive: true });
    mkdirSync(resolve(s18Vault, '02_Zettelkasten'), { recursive: true });
    mkdirSync(resolve(s18Vault, '40_Archives'), { recursive: true });
    mkdirSync(s18Outside, { recursive: true });
    mkdirSync(s18Runtime, { recursive: true });

    const magicOnnx = Buffer.from('ONNX_INPLACE_ZERO_COPY_MAGIC_BYTES');
    const tokJson = Buffer.from(JSON.stringify({ version: '1.0', model: { type: 'WordPiece' } }), 'utf8');
    const cfgJson = Buffer.from(JSON.stringify({ hidden_size: 4, architectures: ['BertModel'] }), 'utf8');
    const onnxPath = resolve(extModelDir, 'model.onnx');
    const tokPath = resolve(extModelDir, 'tokenizer.json');
    const cfgPath = resolve(extModelDir, 'config.json');
    writeFileSync(onnxPath, magicOnnx);
    writeFileSync(tokPath, tokJson);
    writeFileSync(cfgPath, cfgJson);

    const beforeFiles = readdirSync(extModelDir).sort();
    const beforeMtime = statSync(onnxPath).mtimeMs;

    const observedInits = [];
    const gpuFailFactory = async (payload) => {
      observedInits.push({
        provider: payload.executionProvider,
        onnxBytes: Buffer.from(payload.onnxBuffer).toString('utf8'),
        tokBytes: Buffer.from(payload.tokenizerBuffer).toString('utf8'),
        cfgBytes: Buffer.from(payload.configBuffer).toString('utf8'),
        isStandaloneArrayBuffer: payload.onnxBuffer instanceof ArrayBuffer,
        byteLength: payload.onnxBuffer.byteLength,
      });
      if (payload.executionProvider === 'webgpu') {
        throw new Error('Mock WebGPU shader-f16 init failure');
      }
      return {
        embed: async (texts) => ({
          tokenOutputs: texts.map((t) => ({
            hiddenStates: t.toLowerCase().includes('semanticvectorneedle')
              ? new Float32Array([4, 0, 0, 0, 4, 0, 0, 0])
              : new Float32Array([0, 4, 0, 0, 0, 4, 0, 0]),
            seqLen: 2,
            hiddenDim: 4,
            attentionMask: [1, 1],
          })),
        }),
        dispose: () => {},
      };
    };

    const adapterNoGpu = new OnnxEmbeddingAdapter({
      target: {
        modelId: 'all-MiniLM-L6-v2',
        localDir: extModelDir,
        onnxFile: onnxPath,
        tokenizerFile: tokPath,
        configFile: cfgPath,
        dimension: 4,
        quantization: 'fp32',
        pooling: 'mean',
      },
      device: 'gpu',
      probeWebGpu: async () => ({ supported: false, shaderF16: false }),
      sessionFactory: gpuFailFactory,
    });
    await adapterNoGpu.embed(['probe no webgpu']);
    assert.equal(adapterNoGpu.getDiagnostics().effectiveExecutionProvider, 'wasm');
    assert.ok(adapterNoGpu.getDiagnostics().fallbackNotice?.includes('WebGPU unavailable'));
    await adapterNoGpu.dispose();
    observedInits.length = 0;

    const adapter18 = new OnnxEmbeddingAdapter({
      target: {
        modelId: 'all-MiniLM-L6-v2',
        localDir: extModelDir,
        onnxFile: onnxPath,
        tokenizerFile: tokPath,
        configFile: cfgPath,
        dimension: 4,
        quantization: 'fp32',
        pooling: 'mean',
      },
      device: 'gpu',
      idleTimeoutMs: 90,
      probeWebGpu: async () => ({ supported: true, shaderF16: true }),
      sessionFactory: gpuFailFactory,
    });

    const out1 = await adapter18.embed(['SemanticVectorNeedle local embedding test']);
    assert.equal(out1.length, 1);
    const norm1 = Math.hypot(...out1[0]);
    assert.ok(Math.abs(norm1 - 1) < 1e-5, 'Output vector must be L2 normalized');
    assert.equal(observedInits[0].provider, 'webgpu');
    assert.equal(observedInits[1].provider, 'wasm', 'Failed WebGPU must seamlessly fall back to wasm');
    assert.equal(observedInits[1].onnxBytes, 'ONNX_INPLACE_ZERO_COPY_MAGIC_BYTES');
    assert.equal(observedInits[1].isStandaloneArrayBuffer, true);
    assert.equal(observedInits[1].byteLength, magicOnnx.length);
    assert.equal(adapter18.getDiagnostics().effectiveExecutionProvider, 'wasm');
    assert.ok(adapter18.getDiagnostics().fallbackNotice?.includes('CPU/WASM'));

    // Verify 0 writes & 0 copies
    assert.deepEqual(readdirSync(extModelDir).sort(), beforeFiles);
    assert.equal(statSync(onnxPath).mtimeMs, beforeMtime);
    assert.equal(readdirSync(s18Runtime).length, 0, 'Plugin runtime dir must receive 0 copied model weights');

    // Idle TTL expiration & transparent restart
    await new Promise((r) => setTimeout(r, 170));
    const midDiag = adapter18.getDiagnostics();
    assert.equal(midDiag.sessionActive, false, 'Idle session must auto-release after TTL');
    assert.equal(midDiag.idleDisposeCount, 1);
    await adapter18.embed(['wakeup query']);
    assert.equal(adapter18.getDiagnostics().initCount, 2, 'Next embed must transparently restart session');
    assert.equal(adapter18.getDiagnostics().sessionActive, true);
    await adapter18.dispose();

    // 3) Full offline BuiltInVectorAdapter + VaultKnowledgeModule integration with policy/symlink locks
    writeFileSync(
      resolve(s18Vault, '02_Zettelkasten/l1-needle.md'),
      '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# Alpha Offline\n\nOffline SemanticVectorNeedle knowledge concept.',
      'utf8',
    );
    writeFileSync(
      resolve(s18Vault, '02_Zettelkasten/l1-other.md'),
      '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\n---\n# Unrelated Cooking\n\nPasta recipe ingredients only.',
      'utf8',
    );
    writeFileSync(
      resolve(s18Vault, '02_Zettelkasten/private-secret.md'),
      '---\nsource_tier: L1\nauthorship: user_original\nprofile_eligible: true\ntags: [private]\n---\n# Secret\n\nSemanticVectorNeedle #private forbidden secret.',
      'utf8',
    );
    writeFileSync(
      resolve(s18Vault, '40_Archives/archived.md'),
      '# Archive\n\nSemanticVectorNeedle archived content must never embed.',
      'utf8',
    );
    writeFileSync(resolve(s18Outside, 'escaped.md'), '# Escaped\n\nSemanticVectorNeedle symlink leak.', 'utf8');
    let s18Symlink = false;
    try {
      symlinkSync(resolve(s18Outside, 'escaped.md'), resolve(s18Vault, '02_Zettelkasten/escaped.md'), 'file');
      s18Symlink = true;
    } catch {
      /* symlink may require elevated perms on Windows */
    }

    const s18Files = new Map([
      ['02_Zettelkasten/l1-needle.md', readFileSync(resolve(s18Vault, '02_Zettelkasten/l1-needle.md'), 'utf8')],
      ['02_Zettelkasten/l1-other.md', readFileSync(resolve(s18Vault, '02_Zettelkasten/l1-other.md'), 'utf8')],
      ['02_Zettelkasten/private-secret.md', readFileSync(resolve(s18Vault, '02_Zettelkasten/private-secret.md'), 'utf8')],
      ['40_Archives/archived.md', readFileSync(resolve(s18Vault, '40_Archives/archived.md'), 'utf8')],
      ...(s18Symlink ? [['02_Zettelkasten/escaped.md', readFileSync(resolve(s18Outside, 'escaped.md'), 'utf8')]] : []),
    ]);

    const embeddedInputs = [];
    const s18Host = {
      getVaultId: () => 's18-vault',
      getVaultName: () => 'S18Vault',
      getVaultBasePath: () => s18Vault,
      getPluginCacheDir: () => resolve(s18Root, 'cache'),
      getPluginRuntimeDir: () => s18Runtime,
      listMarkdownMeta: () => [...s18Files.keys()].map((p) => ({
        path: p,
        basename: p.split('/').pop().replace(/\.md$/, ''),
        mtime: 1000,
        size: 120,
        aliases: [],
        tags: p.includes('private-secret') ? ['private'] : [],
        headings: [],
        frontmatter: p.startsWith('02_Zettelkasten/')
          ? { source_tier: 'L1', authorship: 'user_original', profile_eligible: true }
          : {},
      })),
      getMarkdownMeta: (p) => s18Files.has(p)
        ? {
            path: p,
            basename: p.split('/').pop().replace(/\.md$/, ''),
            mtime: 1000,
            size: 120,
            aliases: [],
            tags: p.includes('private-secret') ? ['private'] : [],
            headings: [],
            frontmatter: p.startsWith('02_Zettelkasten/')
              ? { source_tier: 'L1', authorship: 'user_original', profile_eligible: true }
              : {},
          }
        : null,
      readNote: async (p) => s18Files.get(p) ?? null,
      fileExists: async (p) => s18Files.has(p),
      getMtime: async (p) => ({ exists: s18Files.has(p), mtime: 1000 }),
      listFolders: () => ['02_Zettelkasten', '40_Archives'],
      getResolvedLinks: () => ({}),
      openNote: async () => {},
      createFile: async () => ({ mtime: 1000 }),
      appendFile: async () => ({ mtime: 1000 }),
      readVaultPolicyFile: async () => ({ path: 'vault-policy.json', raw: l1PdfPolicyJson }),
      getYoloPlugin: () => null,
    };

    const km18 = new VaultKnowledgeModule(
      s18Host,
      {
        tierPreset: 'l1-only',
        embedding: { enabled: false, baseURL: 'http://127.0.0.1:1/unreachable', apiKey: '', model: 'none', chunkSize: 1000, chunkOverlap: 200 },
        policy: {
          ignorePaths: ['.obsidian', '.trash', '.smart-env', 'node_modules', '40_Archives'],
          excludeTags: ['private'],
        },
      },
      {
        pluginRuntimeDir: s18Runtime,
        localModelsOpts: {
          vaultBasePath: s18Vault,
          homeDir: s18Root,
          pathOverrides: {
            yoloModelsDir: resolve(s18Root, 'no-yolo'),
            hfCacheDir: resolve(s18Root, 'no-hf'),
            modelScopeCacheDir: resolve(s18Root, 'no-ms'),
            ollamaModelsDir: resolve(s18Root, 'no-ollama'),
            lmStudioDirs: [],
            knownAppDirs: [{ source: 'openwhispr', dir: resolve(s18Root, 'ext-openwhispr') }],
          },
        },
        probeWebGpu: async () => ({ supported: false, shaderF16: false }),
        onnxSessionFactory: async (payload) => ({
          embed: async (texts) => {
            embeddedInputs.push(...texts);
            return {
              embeddings: texts.map((t) =>
                t.toLowerCase().includes('semanticvectorneedle') ? [1, 0, 0, 0] : [0, 1, 0, 0],
              ),
            };
          },
          dispose: () => {},
        }),
      },
    );

    const snap18 = await km18.getLocalModels({ rescan: true, probeServices: false });
    const owModel18 = snap18.reusable.find((m) => m.localDir === extModelDir);
    assert.ok(owModel18, 'OpenWhispr external ONNX model must be discovered');
    const sel18 = await km18.selectLocalModel(owModel18.id);
    assert.equal(sel18.kind, 'onnx-reusable');

    const status18 = await km18.reindex({ action: 'rebuild' });
    assert.equal(status18.activeBackend, 'builtin-hybrid');
    assert.equal(status18.activeModelSource, 'builtin-vector');
    assert.ok(status18.activeModelLabel.includes('ONNX ·'), `Unexpected model label: ${status18.activeModelLabel}`);
    assert.ok(embeddedInputs.some((x) => x.includes('l1-needle')), 'Valid L1 note must be embedded offline');
    assert.ok(
      !embeddedInputs.some((x) => x.includes('forbidden secret') || x.includes('archived content') || x.includes('symlink leak')),
      'Archive, #private, and escaping symlink docs must never reach EmbeddingEnginePort',
    );

    const semRes18 = await km18.search({ query: 'SemanticVectorNeedle', mode: 'semantic', tierPreset: 'l1-only', minSimilarity: 0.5 });
    assert.equal(semRes18.activeBackend, 'builtin-hybrid');
    assert.equal(semRes18.results.length, 1);
    assert.equal(semRes18.results[0].path, '02_Zettelkasten/l1-needle.md');
    assert.equal(semRes18.results[0].backend, 'vector');
    assert.ok(
      !semRes18.results.some((r) => r.path.includes('private') || r.path.includes('archived') || r.path.includes('escaped')),
      'Forbidden docs must not appear in search results',
    );
    km18.dispose();

    recordPass('OnnxEmbeddingAdapter 0-byte in-place & offline vector integration (Slice 18)', '0 writes to external dir, mean/cls/last-token + L2, GPU->WASM fallback, idle TTL restart, offline policy-guarded vector search');
  }

  // 5s. Slice 19 (Wave 3 Pillar C): Wave 3 HTTP control plane security, E2E download/delete & 3-file dist check
  {
    const modBundle19 = resolve(tmpWork, 'module-s19.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/module.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: modBundle19,
      logLevel: 'warning',
    });
    const { VaultKnowledgeModule } = await import(pathToFileURL(modBundle19).href);

    const rtEntry19 = Buffer.from('self.onmessage = () => {};', 'utf8');
    const rtMjs19 = Buffer.from('// wasm glue', 'utf8');
    const rtWasm19 = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const cfg19 = Buffer.from(JSON.stringify({ model_type: 'bert', hidden_size: 512, architectures: ['BertModel'] }), 'utf8');
    const tok19 = Buffer.from(JSON.stringify({ version: '1.0' }), 'utf8');
    const onnx19 = Buffer.from('MOCK_HTTP_ZH_INT8_ONNX', 'utf8');

    const srv19 = http.createServer((req, res) => {
      const u = (req.url || '').split('?')[0];
      const map = {
        '/rt/transformers.min.js': rtEntry19,
        '/rt/ort-wasm-simd-threaded.jsep.mjs': rtMjs19,
        '/rt/ort-wasm-simd-threaded.jsep.wasm': rtWasm19,
        '/Xenova/bge-small-zh-v1.5/resolve/main/config.json': cfg19,
        '/Xenova/bge-small-zh-v1.5/resolve/main/tokenizer.json': tok19,
        '/Xenova/bge-small-zh-v1.5/resolve/main/onnx/model_quantized.onnx': onnx19,
      };
      if (u in map) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': map[u].length });
        res.end(map[u]);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => srv19.listen(0, '127.0.0.1', r));
    const srv19Port = srv19.address().port;
    const srv19Base = `http://127.0.0.1:${srv19Port}`;

    const s19Root = resolve(tmpWork, 's19-root');
    const s19Vault = resolve(s19Root, 'vault');
    const s19Runtime = resolve(s19Root, 'runtime');
    const s19YoloDir = resolve(s19Vault, '.obsidian/plugins/yolo/runtime/embedding-models/bge-m3-fp16/rev1');
    mkdirSync(resolve(s19YoloDir, 'onnx'), { recursive: true });
    writeFileSync(resolve(s19YoloDir, 'config.json'), JSON.stringify({ hidden_size: 1024, architectures: ['XLMRobertaModel'] }), 'utf8');
    writeFileSync(resolve(s19YoloDir, 'tokenizer.json'), '{}', 'utf8');
    writeFileSync(resolve(s19YoloDir, 'onnx/model_fp16.onnx'), 'YOLO_HTTP_PROTECTED', 'utf8');

    const km19 = new VaultKnowledgeModule(
      {
        getVaultId: () => 's19-vault',
        getVaultName: () => 'S19Vault',
        getVaultBasePath: () => s19Vault,
        getPluginCacheDir: () => resolve(s19Root, 'cache'),
        getPluginRuntimeDir: () => s19Runtime,
        listMarkdownMeta: () => [],
        getMarkdownMeta: () => null,
        readNote: async () => null,
        fileExists: async () => false,
        getMtime: async () => ({ exists: false, mtime: 0 }),
        listFolders: () => [],
        getResolvedLinks: () => ({}),
        openNote: async () => {},
        createFile: async () => ({ mtime: 1 }),
        appendFile: async () => ({ mtime: 1 }),
        readVaultPolicyFile: async () => null,
        getYoloPlugin: () => null,
      },
      null,
      {
        pluginRuntimeDir: s19Runtime,
        localModelsOpts: {
          vaultBasePath: s19Vault,
          homeDir: s19Root,
          pathOverrides: {
            yoloModelsDir: resolve(s19Vault, '.obsidian/plugins/yolo/runtime/embedding-models'),
            hfCacheDir: resolve(s19Root, 'no-hf'),
            modelScopeCacheDir: resolve(s19Root, 'no-ms'),
            ollamaModelsDir: resolve(s19Root, 'no-ollama'),
            lmStudioDirs: [],
            knownAppDirs: [],
          },
        },
        probeWebGpu: async () => ({ supported: false, shaderF16: false }),
      },
    );

    const p19 = await getFreePort();
    const tok19Hdr = randomBytes(32).toString('hex');
    const b19 = await startBridgeServer({
      port: p19,
      sessionToken: tok19Hdr,
      assets: syntheticAssets,
      knowledge: km19,
    });
    const b19Host = `127.0.0.1:${p19}`;
    const b19Origin = `http://127.0.0.1:${p19}`;
    const b19Headers = { 'Content-Type': 'application/json', 'X-ThoughtDAG-Token': tok19Hdr };

    try {
      // 4-layer auth checks across all 5 Wave 3 endpoints
      for (const [method, path] of [
        ['GET', '/api/vault/local-models/runtime'],
        ['POST', '/api/vault/local-models/runtime/install'],
        ['POST', '/api/vault/local-models/download'],
        ['POST', '/api/vault/local-models/download/cancel'],
        ['DELETE', '/api/vault/local-models/downloaded'],
      ]) {
        const noTok = await rawHttpRequest({ port: p19, method, path, headers: { Host: b19Host } });
        assert.equal(noTok.status, 401, `${method} ${path} missing token -> 401`);
        const badOrig = await rawHttpRequest({
          port: p19,
          method,
          path,
          headers: { Host: b19Host, Origin: 'https://evil.example', 'X-ThoughtDAG-Token': tok19Hdr },
        });
        assert.equal(badOrig.status, 403, `${method} ${path} bad origin -> 403`);
        const badHost = await rawHttpRequest({
          port: p19,
          method,
          path,
          headers: { Host: 'evil.example:8080', 'X-ThoughtDAG-Token': tok19Hdr },
        });
        assert.equal(badHost.status, 403, `${method} ${path} bad host -> 403`);
      }

      // SSRF & traversal rejection over HTTP
      const badRtUrl = await fetch(`${b19Origin}/api/vault/local-models/runtime/install`, {
        method: 'POST',
        headers: b19Headers,
        body: JSON.stringify({ baseUrl: 'http://169.254.169.254/latest' }),
      });
      assert.equal(badRtUrl.status, 400);

      const badDlUrl = await fetch(`${b19Origin}/api/vault/local-models/download`, {
        method: 'POST',
        headers: b19Headers,
        body: JSON.stringify({
          catalogId: 'Xenova/bge-small-zh-v1.5',
          downloadSource: 'custom',
          customDownloadUrl: 'file:///C:/Windows/System32',
        }),
      });
      assert.equal(badDlUrl.status, 400);

      const badCatalog = await fetch(`${b19Origin}/api/vault/local-models/download`, {
        method: 'POST',
        headers: b19Headers,
        body: JSON.stringify({ catalogId: '../evil-escape' }),
      });
      assert.equal(badCatalog.status, 400);

      // End-to-end runtime install + model download + external 403 + managed 200 delete
      const rtInstallRes = await fetch(`${b19Origin}/api/vault/local-models/runtime/install`, {
        method: 'POST',
        headers: b19Headers,
        body: JSON.stringify({ baseUrl: `${srv19Base}/rt` }),
      });
      assert.equal(rtInstallRes.status, 200);
      const rtInstallJson = await rtInstallRes.json();
      assert.equal(rtInstallJson.ready, true);
      assert.equal(rtInstallJson.source, 'thoughtdag-managed');

      const dlRes = await fetch(`${b19Origin}/api/vault/local-models/download`, {
        method: 'POST',
        headers: b19Headers,
        body: JSON.stringify({
          catalogId: 'Xenova/bge-small-zh-v1.5',
          device: 'cpu',
          downloadSource: 'custom',
          customDownloadUrl: srv19Base,
          setAsCurrent: true,
        }),
      });
      assert.equal(dlRes.status, 200);
      const dlJson = await dlRes.json();
      assert.equal(dlJson.ok, true);
      assert.equal(dlJson.selected?.kind, 'onnx-reusable');

      const rtGet = await (await fetch(`${b19Origin}/api/vault/local-models/runtime`, { headers: b19Headers })).json();
      assert.equal(rtGet.ready, true);
      assert.equal(rtGet.managedModels.length, 1);

      const cancelRes = await (await fetch(`${b19Origin}/api/vault/local-models/download/cancel`, {
        method: 'POST',
        headers: b19Headers,
        body: JSON.stringify({}),
      })).json();
      assert.equal(cancelRes.cancelled, false);

      // External YOLO delete refused 403
      const delYolo = await fetch(`${b19Origin}/api/vault/local-models/downloaded`, {
        method: 'DELETE',
        headers: b19Headers,
        body: JSON.stringify({ localDir: s19YoloDir }),
      });
      assert.equal(delYolo.status, 403, 'DELETE external YOLO path must return 403');
      assert.equal(readFileSync(resolve(s19YoloDir, 'onnx/model_fp16.onnx'), 'utf8'), 'YOLO_HTTP_PROTECTED');

      // Managed model delete succeeds 200
      const delManaged = await fetch(`${b19Origin}/api/vault/local-models/downloaded`, {
        method: 'DELETE',
        headers: b19Headers,
        body: JSON.stringify({ localDir: dlJson.downloaded.localDir }),
      });
      assert.equal(delManaged.status, 200);
      assert.equal((await delManaged.json()).deleted, true);

      // Production 3-file dist contract check (no 27 MB WASM bundled into main.js)
      const distPath = resolve(obsidianDir, 'dist');
      if (existsSync(distPath)) {
        const distEntries = readdirSync(distPath).sort();
        assert.deepEqual(distEntries, ['main.js', 'manifest.json', 'styles.css'], 'obsidian/dist must strictly contain 3 files');
        const mainSize = statSync(resolve(distPath, 'main.js')).size;
        assert.ok(mainSize < 10 * 1024 * 1024, `dist/main.js (${mainSize} B) must not bundle 27 MB onnxruntime-web WASM`);
      }

      recordPass('Wave 3 HTTP control plane security & 3-file contract (Slice 19)', '5 new endpoints 401/403 auth, SSRF/traversal 400, external delete 403, dist 3-file <10MiB');
    } finally {
      b19.stop();
      km19.dispose();
      await new Promise((r) => srv19.close(r));
    }
  }

  // 5t. Slice 20 (Item 73): Settings tab search card UI (6-dot handle + clean rank badge, no '#'),
  //     in-place API key / show-hide / test updates (no display() rerender or swallowed click),
  //     and rerenderPreservingScroll() across structural rerenders & async hydration.
  {
    const settingsBundle20 = resolve(tmpWork, 'settings-tab-s20.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/settings-tab.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: settingsBundle20,
      external: ['obsidian'],
      plugins: [
        {
          name: 'mock-obsidian-settings-s20',
          setup(build) {
            build.onResolve({ filter: /^obsidian$/ }, () => ({
              path: 'mock-obsidian-settings-s20',
              namespace: 'mock-obsidian-s20',
            }));
            build.onLoad({ filter: /.*/, namespace: 'mock-obsidian-s20' }, () => ({
              contents: `
                export class PluginSettingTab {
                  constructor(app, plugin) {
                    this.app = app;
                    this.plugin = plugin;
                    this.containerEl = null;
                  }
                }
                export class Setting {
                  constructor(containerEl) { this.containerEl = containerEl; }
                  setName() { return this; }
                  setDesc() { return this; }
                  setHeading() { return this; }
                  addText(cb) {
                    cb?.({
                      inputEl: { type: 'text', min: '', max: '', step: '', setAttr() {} },
                      setPlaceholder() { return this; },
                      setValue() { return this; },
                      onChange() { return this; },
                    });
                    return this;
                  }
                  addButton(cb) {
                    cb?.({
                      buttonEl: { dataset: {} },
                      setButtonText() { return this; },
                      setCta() { return this; },
                      onClick() { return this; },
                    });
                    return this;
                  }
                  addToggle(cb) {
                    cb?.({
                      setValue() { return this; },
                      onChange() { return this; },
                    });
                    return this;
                  }
                  addDropdown(cb) {
                    cb?.({
                      selectEl: { setAttr() {} },
                      addOption() { return this; },
                      setValue() { return this; },
                      onChange() { return this; },
                    });
                    return this;
                  }
                }
                export const s20Notices = [];
                export class Notice {
                  constructor(msg) { s20Notices.push(String(msg)); }
                }
              `,
              loader: 'js',
            }));
          },
        },
      ],
      logLevel: 'warning',
    });

    const typesBundle20 = resolve(tmpWork, 'types-s20.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/knowledge/types.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: typesBundle20,
      logLevel: 'warning',
    });
    const searchTypesBundle20 = resolve(tmpWork, 'search-types-s20.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/search/types.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: searchTypesBundle20,
      logLevel: 'warning',
    });

    const { ThoughtDAGSettingTab } = await import(pathToFileURL(settingsBundle20).href);
    const { DEFAULT_KNOWLEDGE_SETTINGS } = await import(pathToFileURL(typesBundle20).href);
    const { DEFAULT_SEARCH_SETTINGS } = await import(pathToFileURL(searchTypesBundle20).href);

    const toKebab = (s) => s.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
    const toCamel = (s) => s.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());

    class FakeElement {
      constructor(tagName = 'div') {
        this.tagName = String(tagName).toLowerCase();
        this.className = '';
        this.attributes = {};
        this._datasetRaw = {};
        this.style = {};
        this.textContent = '';
        this.children = [];
        this.parentElement = null;
        this._isRoot = false;
        this.value = '';
        this.type = '';
        this.checked = false;
        this.disabled = false;
        this.draggable = false;
        this.scrollTop = 0;
        this.scrollLeft = 0;
        this._listeners = new Map();
        const self = this;
        this.dataset = new Proxy(this._datasetRaw, {
          set(target, prop, val) {
            const key = String(prop);
            target[key] = String(val);
            self.attributes[`data-${toKebab(key)}`] = String(val);
            return true;
          },
          deleteProperty(target, prop) {
            const key = String(prop);
            delete target[key];
            delete self.attributes[`data-${toKebab(key)}`];
            return true;
          },
        });
        this.classList = {
          add(...tokens) {
            const cur = new Set(self.className.split(/\s+/).filter(Boolean));
            for (const t of tokens) {
              for (const part of String(t).split(/\s+/).filter(Boolean)) cur.add(part);
            }
            self.className = [...cur].join(' ');
          },
          remove(...tokens) {
            const drop = new Set(tokens.flatMap((t) => String(t).split(/\s+/).filter(Boolean)));
            self.className = self.className.split(/\s+/).filter((c) => c && !drop.has(c)).join(' ');
          },
          contains(token) {
            return self.className.split(/\s+/).filter(Boolean).includes(token);
          },
        };
      }

      get isConnected() {
        let cur = this;
        while (cur) {
          if (cur._isRoot) return true;
          cur = cur.parentElement;
        }
        return false;
      }

      appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
      }

      empty() {
        for (const ch of this.children) ch.parentElement = null;
        this.children = [];
        this.textContent = '';
        // Simulate real browser scrollTop collapse when container height momentarily drops to 0
        this.scrollTop = 0;
        let cur = this.parentElement;
        while (cur) {
          if (cur.classList.contains('vertical-tab-content')) cur.scrollTop = 0;
          cur = cur.parentElement;
        }
      }

      setText(text) {
        this.textContent = String(text ?? '');
      }

      setAttr(k, v) {
        if (v === null || v === undefined || v === false) {
          delete this.attributes[k];
          if (k.startsWith('data-')) delete this._datasetRaw[toCamel(k.slice(5))];
          return;
        }
        const str = v === true ? '' : String(v);
        this.attributes[k] = str;
        if (k.startsWith('data-')) this._datasetRaw[toCamel(k.slice(5))] = str;
        if (k === 'type') this.type = str;
      }

      addClass(cls) {
        this.classList.add(cls);
      }

      removeClass(cls) {
        this.classList.remove(cls);
      }

      createEl(tag, opts, cb) {
        const el = new FakeElement(tag);
        const o = typeof opts === 'string' ? { cls: opts } : (opts ?? {});
        if (o.cls) el.classList.add(...(Array.isArray(o.cls) ? o.cls : [o.cls]));
        if (o.text !== undefined) el.textContent = String(o.text);
        if (o.value !== undefined) el.value = String(o.value);
        if (o.type !== undefined) el.type = String(o.type);
        if (o.placeholder !== undefined) el.setAttr('placeholder', o.placeholder);
        if (o.href !== undefined) el.setAttr('href', o.href);
        if (o.attr) {
          for (const [ak, av] of Object.entries(o.attr)) el.setAttr(ak, av);
        }
        if (o.prepend && this.children.length > 0) {
          el.parentElement = this;
          this.children.unshift(el);
        } else {
          this.appendChild(el);
        }
        if (typeof cb === 'function') cb(el);
        return el;
      }

      createDiv(opts, cb) {
        return this.createEl('div', opts, cb);
      }

      createSpan(opts, cb) {
        return this.createEl('span', opts, cb);
      }

      createSvg(tag, opts, cb) {
        return this.createEl(tag, opts, cb);
      }

      addEventListener(type, fn, opts) {
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push({ fn, once: Boolean(opts && typeof opts === 'object' && opts.once) });
      }

      removeEventListener(type, fn) {
        const list = this._listeners.get(type);
        if (!list) return;
        this._listeners.set(type, list.filter((entry) => entry.fn !== fn));
      }

      async dispatchEvent(type, eventObj = {}) {
        const list = [...(this._listeners.get(type) ?? [])];
        const evt = {
          type,
          target: this,
          currentTarget: this,
          preventDefault() {},
          stopPropagation() {},
          ...eventObj,
        };
        for (const entry of list) {
          if (entry.once) this.removeEventListener(type, entry.fn);
          await entry.fn.call(this, evt);
        }
      }

      _matchesSimple(sel) {
        let rest = sel.trim();
        if (!rest) return false;
        const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
        if (tagMatch) {
          if (this.tagName !== tagMatch[0].toLowerCase()) return false;
          rest = rest.slice(tagMatch[0].length);
        }
        const attrRegex = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
        let m;
        while ((m = attrRegex.exec(rest)) !== null) {
          const attrName = m[1].trim();
          const expected = m[2];
          if (!(attrName in this.attributes)) return false;
          if (expected !== undefined && this.attributes[attrName] !== expected) return false;
        }
        rest = rest.replace(attrRegex, '');
        for (const clsPart of rest.split('.').filter(Boolean)) {
          if (!this.classList.contains(clsPart)) return false;
        }
        return true;
      }

      querySelectorAll(selector) {
        const parts = selector.trim().split(/\s+/).filter(Boolean);
        const collect = (node, partIdx, out) => {
          for (const ch of node.children) {
            if (ch._matchesSimple(parts[partIdx])) {
              if (partIdx === parts.length - 1) out.push(ch);
              else collect(ch, partIdx + 1, out);
            }
            collect(ch, partIdx, out);
          }
        };
        const out = [];
        collect(this, 0, out);
        return out;
      }

      querySelector(selector) {
        return this.querySelectorAll(selector)[0] ?? null;
      }
    }

    const prevLocalStorage = globalThis.localStorage;
    const prevRaf = globalThis.requestAnimationFrame;
    const rafQueue = [];
    const flushRaf = () => {
      const pending = rafQueue.splice(0, rafQueue.length);
      for (const cb of pending) cb(performance.now());
    };

    try {
      globalThis.localStorage = { getItem: (k) => (k === 'language' ? 'zh' : null) };
      globalThis.requestAnimationFrame = (cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      };

      const scrollHost = new FakeElement('div');
      scrollHost._isRoot = true;
      scrollHost.classList.add('vertical-tab-content');
      const containerEl = scrollHost.createDiv();

      const knowledgeSettings = structuredClone(DEFAULT_KNOWLEDGE_SETTINGS);
      const searchSettings = structuredClone(DEFAULT_SEARCH_SETTINGS);
      let saveCalls = 0;
      const routerUpdates = [];
      let pendingTestResolver = null;
      let lastTestedEngine = null;

      const mockKnowledge = {
        getSettings: () => knowledgeSettings,
        updateSettings: () => {},
        getStatus: async () => {
          await new Promise((r) => setTimeout(r, 10));
          return {
            vaultName: 'VerifyVault',
            mounted: true,
            activeBackend: 'builtin-bm25',
            tierPreset: 'l1-only',
            backendPreference: 'auto',
            activeKbId: 'default',
            knowledgeBases: [
              {
                config: knowledgeSettings.knowledgeBases[0],
                active: true,
                status: 'ready',
                indexedDocs: 3,
                vectorChunks: 0,
                estimatedMb: 0.1,
                pendingChanges: 0,
                lastUpdatedAt: null,
              },
            ],
            activeModelLabel: 'BM25',
            activeModelDimension: null,
            activeModelSource: 'builtin-bm25',
            autoUpdateEnabled: true,
            indexing: false,
            pendingChanges: 0,
            lastUpdatedAt: null,
            indexedCount: 3,
            vectorIndexedCount: 0,
            cacheBytes: 0,
            policyLoaded: false,
            policyFileDetected: false,
            policySourcePath: null,
            yoloDetected: { present: false },
            yoloEnabled: false,
            yoloKbId: '',
            degradedReason: null,
            defaultWriteFolder: '01_Inbox',
            folders: [],
            retrieval: knowledgeSettings.retrieval,
            chunkSize: 1000,
            chunkOverlap: 200,
          };
        },
        getLocalModels: async () => {
          await new Promise((r) => setTimeout(r, 10));
          return {
            scannedAt: null,
            reusable: [],
            incompatible: [],
            catalog: [],
            sharedModelDirs: [],
            downloadSource: 'huggingface',
            customDownloadUrl: '',
            downloadTarget: 'managed',
            preferredSharedDownloadDir: '',
            device: 'cpu',
            selectedModelId: '',
            localOnnxModelPath: '',
            yoloRuntimeReady: false,
            yoloRuntimeDir: null,
          };
        },
        getOnnxRuntimeStatus: async () => ({
          ready: false,
          source: 'none',
          runtimeDir: null,
          installing: false,
          canUninstall: false,
          webgpuSupported: false,
          shaderF16: false,
        }),
      };

      const mockRouter = {
        updateSettings: (next) => {
          routerUpdates.push(structuredClone(next));
        },
        testEngine: (engineId) => {
          lastTestedEngine = engineId;
          return new Promise((res) => {
            pendingTestResolver = res;
          });
        },
        listAgentReachChannels: async () => ({ installed: false, channels: [] }),
      };

      const mockPlugin = {
        settings: { port: 42310, knowledge: knowledgeSettings, search: searchSettings },
        getBridgeInfo: () => ({ port: 42310, url: 'http://127.0.0.1:42310', origin: 'http://127.0.0.1:42310', token: 'tok' }),
        getBridgeError: () => null,
        getKnowledge: () => mockKnowledge,
        getSearchRouter: () => mockRouter,
        saveSettings: async () => { saveCalls++; },
        restartBridge: async () => {},
        activateView: async () => {},
        openCanvasApiKeys: async () => {},
        notifyViewsVaultChanged: () => {},
      };

      const tab = new ThoughtDAGSettingTab({}, mockPlugin);
      tab.containerEl = containerEl;
      tab.display();
      await new Promise((r) => setTimeout(r, 30));
      flushRaf();

      // A. Search cards: 6-dot drag handle + clean rank badge (1..4) without '#' or '·'
      const lists = containerEl.querySelectorAll('.thoughtdag-search-list');
      assert.equal(lists.length, 2, 'Expected Enabled Services list and Available Services list');
      const enabledCards = lists[0].querySelectorAll('.thoughtdag-search-card');
      const availCards = lists[1].querySelectorAll('.thoughtdag-search-card');
      assert.equal(enabledCards.length, 4);
      assert.equal(availCards.length, 2);

      const enabledTitles = enabledCards.map((c) => c.querySelector('.thoughtdag-kb-title')?.textContent);
      assert.deepEqual(enabledTitles, ['Tavily', 'Exa', '秘塔搜索 (Metaso)', 'Firecrawl']);
      for (const title of enabledTitles) {
        assert.ok(!title.includes('#') && !title.includes('·'), `Enabled card title must not contain '#' or '·': ${title}`);
      }

      const rankTexts = enabledCards.map((c) => c.querySelector('.thoughtdag-search-rank-badge')?.textContent);
      assert.deepEqual(rankTexts, ['1', '2', '3', '4']);
      for (const c of enabledCards) {
        const handle = c.querySelector('.tdag-drag-handle');
        assert.ok(handle, 'Enabled card must render .tdag-drag-handle');
        const dots = handle.querySelectorAll('circle');
        assert.equal(dots.length, 6, 'Drag handle SVG must render 6 grip dots');
      }

      const availTitles = availCards.map((c) => c.querySelector('.thoughtdag-kb-title')?.textContent);
      assert.deepEqual(availTitles, ['Brave Search', 'Serper']);
      for (const c of availCards) {
        assert.equal(c.querySelector('.tdag-drag-handle'), null, 'Available cards must not show drag handle');
        assert.equal(c.querySelector('.thoughtdag-search-rank-badge'), null, 'Available cards must not show rank badge');
      }

      const stylesSrc = readFileSync(resolve(obsidianDir, 'styles.css'), 'utf8');
      assert.ok(stylesSrc.includes('.tdag-drag-handle') && stylesSrc.includes('cursor: grab'), 'styles.css must style .tdag-drag-handle with cursor: grab');
      assert.ok(stylesSrc.includes('.thoughtdag-search-rank-badge'), 'styles.css must style .thoughtdag-search-rank-badge');

      // B. Layer 1: In-place key edit/blur, show/hide, and test click (0 display() calls, 0 scroll reset, 0 swallowed click)
      let displayCalls = 0;
      const origDisplay = tab.display.bind(tab);
      tab.display = function (...args) {
        displayCalls++;
        return origDisplay(...args);
      };

      scrollHost.scrollTop = 1480;
      containerEl.scrollTop = 220;

      const tavilyCard = enabledCards[0];
      const keyInput = tavilyCard.querySelector('.thoughtdag-search-key-input');
      const keyBadge = tavilyCard.querySelector('[data-tdag-key-badge="tavily"]');
      const testBtn = tavilyCard.querySelector('button[data-tdag-test-engine="tavily"]');
      const eyeBtn = tavilyCard.querySelectorAll('.thoughtdag-search-key-row button').find((b) => b !== testBtn);
      const testResultEl = tavilyCard.querySelector('[data-tdag-test-result="tavily"]');
      assert.ok(keyInput && keyBadge && testBtn && eyeBtn && testResultEl, 'Tavily card must expose key input, badge, eye button, test button, and result container');
      assert.equal(keyBadge.style.display, 'none', 'Empty API key badge must initially be hidden');

      // 1) Key change / blur must NOT call display() or destroy testBtn
      keyInput.value = 'tvly-key-1';
      await keyInput.dispatchEvent('change');
      assert.equal(displayCalls, 0, 'API key change/blur must not trigger display()');
      assert.equal(scrollHost.scrollTop, 1480, 'ScrollTop must stay untouched on key change');
      assert.equal(testBtn.isConnected, true, 'Test button DOM node must survive key change/blur');
      assert.notEqual(keyBadge.style.display, 'none', 'Configured key badge must appear in-place');
      assert.equal(mockPlugin.settings.search.engines.find((e) => e.id === 'tavily')?.apiKey, 'tvly-key-1');
      assert.equal(routerUpdates.at(-1)?.engines.find((e) => e.id === 'tavily')?.apiKey, 'tvly-key-1');

      // 2) Show / Hide key button must update in-place without display()
      assert.equal(keyInput.type, 'password');
      await eyeBtn.dispatchEvent('click');
      assert.equal(keyInput.type, 'text');
      assert.equal(eyeBtn.textContent, '隐藏');
      assert.equal(displayCalls, 0, 'Show/Hide toggle must not trigger display()');
      assert.equal(scrollHost.scrollTop, 1480);
      await eyeBtn.dispatchEvent('click');
      assert.equal(keyInput.type, 'password');
      assert.equal(eyeBtn.textContent, '显示');
      assert.equal(displayCalls, 0);

      // 3) Edit key and click Test directly (even without prior change): syncs key, updates testing state in-place, resolves green/red
      keyInput.value = 'tvly-key-2';
      const clickPromise1 = testBtn.dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(displayCalls, 0, 'Clicking Test must not trigger display()');
      assert.equal(scrollHost.scrollTop, 1480);
      assert.equal(lastTestedEngine, 'tavily');
      assert.equal(routerUpdates.at(-1)?.engines.find((e) => e.id === 'tavily')?.apiKey, 'tvly-key-2');
      assert.equal(testBtn.disabled, true);
      assert.equal(testBtn.textContent, '测试中…');
      assert.equal(testResultEl.textContent, '测试中…');

      pendingTestResolver({ ok: true, count: 3, durationMs: 142 });
      pendingTestResolver = null;
      await clickPromise1;
      assert.equal(displayCalls, 0);
      assert.equal(scrollHost.scrollTop, 1480);
      assert.equal(testBtn.disabled, false);
      assert.equal(testBtn.textContent, '测试');
      assert.ok(testResultEl.classList.contains('is-ok'), 'Successful test must render .is-ok result badge');
      assert.ok(testResultEl.textContent.includes('连通正常') && testResultEl.textContent.includes('142ms'));

      // 4) Failure test updates red badge in-place
      const clickPromise2 = testBtn.dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 0));
      pendingTestResolver({ ok: false, count: 0, durationMs: 55, error: 'Unauthorized' });
      pendingTestResolver = null;
      await clickPromise2;
      assert.equal(displayCalls, 0);
      assert.equal(scrollHost.scrollTop, 1480);
      assert.equal(testBtn.disabled, false);
      assert.ok(testResultEl.classList.contains('is-fail'), 'Failed test must render .is-fail result badge');
      assert.ok(testResultEl.textContent.includes('Unauthorized'));

      // C. Layer 2: Structural rerender (move down) preserves scrollTop synchronously and after async hydration
      scrollHost.scrollTop = 1620;
      containerEl.scrollTop = 180;
      const downBtn = tavilyCard.querySelectorAll('.thoughtdag-kb-actions button').find((b) => b.textContent === '下移');
      assert.ok(downBtn, 'First enabled card must expose 下移 button');
      await downBtn.dispatchEvent('click');
      assert.equal(scrollHost.scrollTop, 1620, 'ScrollTop must be restored synchronously after rerenderPreservingScroll');
      assert.equal(containerEl.scrollTop, 180);
      flushRaf();
      assert.equal(scrollHost.scrollTop, 1620, 'ScrollTop must remain preserved after initial rAF');
      await new Promise((r) => setTimeout(r, 30));
      flushRaf();
      assert.equal(scrollHost.scrollTop, 1620, 'ScrollTop must remain preserved after async hydration & rAF');
      assert.equal(containerEl.scrollTop, 180);

      const reorderedLists = containerEl.querySelectorAll('.thoughtdag-search-list');
      const reorderedCards = reorderedLists[0].querySelectorAll('.thoughtdag-search-card');
      assert.deepEqual(
        reorderedCards.map((c) => c.querySelector('.thoughtdag-kb-title')?.textContent),
        ['Exa', 'Tavily', '秘塔搜索 (Metaso)', 'Firecrawl'],
      );
      assert.deepEqual(
        reorderedCards.map((c) => c.querySelector('.thoughtdag-search-rank-badge')?.textContent),
        ['1', '2', '3', '4'],
      );
      assert.ok(saveCalls >= 3, 'Expected settings persisted across key edits and reorder');

      // D. Static audit on obsidian/src/settings-tab.ts
      const settingsTabSrc = readFileSync(resolve(obsidianDir, 'src/settings-tab.ts'), 'utf8');
      const displayCallMatches = settingsTabSrc.match(/\bthis\.display\s*\(/g) ?? [];
      assert.equal(
        displayCallMatches.length,
        1,
        `settings-tab.ts must call this.display() ONLY inside rerenderPreservingScroll() (found ${displayCallMatches.length})`,
      );
      assert.equal(
        /#\$\{\s*idx\s*\+\s*1\s*\}/.test(settingsTabSrc),
        false,
        'settings-tab.ts must not contain #${idx + 1} prefix',
      );

      recordPass('Settings tab search card UI, in-place key/test/toggle & scroll preservation (Slice 20)', '6-dot handle + rank badge 1..4 without #, in-place key/show-hide/test, rerenderPreservingScroll across async hydration, static audit');
    } finally {
      globalThis.localStorage = prevLocalStorage;
      globalThis.requestAnimationFrame = prevRaf;
    }
  }

  // 5u. Item 74: floating-window-scoped view listeners, Obsidian token
  //     persistence across iframe reload, and plugin EN/ZH i18n parity.
  {
    // ---- Part A: src/lib/embedded.ts token persistence ----
    const embeddedBundleItem74 = resolve(tmpWork, 'embedded-item74.mjs');
    await esbuild.build({
      entryPoints: [resolve(repo, 'src/lib/embedded.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      define: { 'import.meta.env': JSON.stringify({ VITE_OBSIDIAN_PLUGIN: '1' }) },
      outfile: embeddedBundleItem74,
      logLevel: 'warning',
    });

    const makeMemStore = () => {
      const m = new Map();
      return {
        getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null),
        setItem: (k, v) => { m.set(String(k), String(v)); },
        removeItem: (k) => { m.delete(String(k)); },
        clear: () => { m.clear(); },
        key: (i) => [...m.keys()][i] ?? null,
        get length() { return m.size; },
      };
    };

    const savedTokenGlobals = {
      window: globalThis.window,
      sessionStorage: globalThis.sessionStorage,
    };
    const tokenStore = makeMemStore();
    const tokenOrigin = 'http://127.0.0.1:9333';
    const tokenHistory = [];
    let tokenHash = '';

    const makeTokenWindow = () => ({
      location: {
        protocol: 'http:',
        host: '127.0.0.1:9333',
        hostname: '127.0.0.1',
        port: '9333',
        pathname: '/',
        search: '',
        get hash() { return tokenHash; },
        origin: tokenOrigin,
        href: `${tokenOrigin}/${tokenHash}`,
      },
      history: {
        replaceState: (_s, _t, url) => {
          tokenHistory.push(url);
          const hashAt = typeof url === 'string' ? url.indexOf('#') : -1;
          tokenHash = hashAt >= 0 ? url.slice(hashAt) : '';
        },
      },
      sessionStorage: tokenStore,
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    globalThis.sessionStorage = tokenStore;
    globalThis.window = makeTokenWindow();

    const consoleCaptured = [];
    const origConsole = { ...console };
    ['log', 'info', 'warn', 'error', 'debug'].forEach((level) => {
      console[level] = (...args) => { consoleCaptured.push(args.map((a) => String(a)).join(' ')); };
    });

    try {
      const token = randomBytes(16).toString('hex');
      tokenHash = `#obs-token=${token}&obs-theme=dark`;
      const first = await import(`${pathToFileURL(embeddedBundleItem74).href}?item74=1`);
      assert.equal(first.consumeObsidianToken(), token, 'hash token must be consumed');
      assert.equal(tokenStore.getItem('thoughtdag.obsidian.token'), token, 'hash token must be persisted to sessionStorage');
      assert.equal(tokenHash, '', 'obs hash must be stripped from the URL');

      // Simulate iframe location.reload(): fresh module evaluation, no hash.
      const second = await import(`${pathToFileURL(embeddedBundleItem74).href}?item74=2`);
      assert.equal(second.consumeObsidianToken(), token, 'token must be restored from sessionStorage after reload');

      // No hash and no stored token: the canvas must not get a usable token.
      tokenStore.removeItem('thoughtdag.obsidian.token');
      const third = await import(`${pathToFileURL(embeddedBundleItem74).href}?item74=3`);
      assert.equal(third.consumeObsidianToken(), null, 'missing hash and storage must yield no token');

      // Token rotation must be applied and persisted.
      const rotated = 'rotated-' + randomBytes(8).toString('hex');
      third.setObsidianToken(rotated);
      assert.equal(third.getObsidianToken(), rotated, 'setObsidianToken must update the active token');
      assert.equal(tokenStore.getItem('thoughtdag.obsidian.token'), rotated, 'setObsidianToken must persist rotation');

      assert.ok(
        !consoleCaptured.some((line) => line.includes(token) || line.includes(rotated)),
        'the Obsidian token must never appear in logs',
      );
    } finally {
      ['log', 'info', 'warn', 'error', 'debug'].forEach((level) => {
        console[level] = origConsole[level];
      });
      for (const [k, v] of Object.entries(savedTokenGlobals)) {
        if (v === undefined) delete globalThis[k];
        else globalThis[k] = v;
      }
    }

    // Restored token must keep authenticating /api/models after a simulated reload.
    {
      const restoredToken = randomBytes(16).toString('hex');
      tokenStore.setItem('thoughtdag.obsidian.token', restoredToken);
      tokenHash = '';
      globalThis.sessionStorage = tokenStore;
      globalThis.window = makeTokenWindow();
      try {
        const restored = await import(`${pathToFileURL(embeddedBundleItem74).href}?item74=4`);
        const restoredValue = restored.consumeObsidianToken();
        assert.equal(restoredValue, restoredToken, 'stored token must be restored on reload');
        const tokenBridge = await startBridgeServer({
          port: await getFreePort(),
          sessionToken: restoredToken,
          assets: syntheticAssets,
        });
        try {
          const modelsRes = await fetch(`${tokenBridge.url}/api/models`, {
            headers: { 'X-ThoughtDAG-Token': restored.getObsidianToken() ?? '' },
          });
          assert.equal(modelsRes.status, 200, 'restored token must keep /api/models at 200');
        } finally {
          tokenBridge.stop();
        }
      } finally {
        for (const [k, v] of Object.entries(savedTokenGlobals)) {
          if (v === undefined) delete globalThis[k];
          else globalThis[k] = v;
        }
      }
    }

    // ---- Part B: plugin obsidian/src/i18n.ts EN/ZH parity & rendering ----
    const pluginI18nBundle = resolve(tmpWork, 'obsidian-i18n-item74.mjs');
    await esbuild.build({
      entryPoints: [resolve(obsidianDir, 'src/i18n.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: pluginI18nBundle,
      logLevel: 'warning',
    });
    const pluginI18n = await import(pathToFileURL(pluginI18nBundle).href);
    const pluginEn = pluginI18n.en;
    const pluginZh = pluginI18n.zh;
    const pluginT = pluginI18n.t;
    const pluginGetLocale = pluginI18n.getLocale;

    const pluginEnKeys = Object.keys(pluginEn).sort();
    const pluginZhKeys = Object.keys(pluginZh).sort();
    assert.deepEqual(pluginEnKeys, pluginZhKeys, 'plugin i18n en/zh key sets must match');
    for (const k of pluginEnKeys) {
      assert.ok(typeof pluginEn[k] === 'string' && pluginEn[k].length > 0, `plugin en.${k} must be a non-empty string`);
      assert.ok(typeof pluginZh[k] === 'string' && pluginZh[k].length > 0, `plugin zh.${k} must be a non-empty string`);
    }

    const savedI18nGlobals = {
      localStorage: globalThis.localStorage,
      moment: globalThis.moment,
    };
    const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language: 'en-US' } });
    const i18nStore = makeMemStore();
    i18nStore.setItem('language', 'zh-CN');
    globalThis.localStorage = i18nStore;
    assert.equal(pluginGetLocale(), 'zh');
    assert.equal(pluginT('mainRibbonOpen'), pluginZh.mainRibbonOpen, 'Chinese Obsidian renders Chinese plugin text');
    assert.equal(pluginT('viewBridgeUnavailableTitle'), pluginZh.viewBridgeUnavailableTitle);

    i18nStore.setItem('language', 'en-US');
    globalThis.localStorage = i18nStore;
    assert.equal(pluginGetLocale(), 'en');
    assert.equal(pluginT('mainRibbonOpen'), pluginEn.mainRibbonOpen, 'English Obsidian renders English plugin text');

    delete globalThis.localStorage;
    globalThis.moment = { locale: () => 'zh-cn' };
    assert.equal(pluginGetLocale(), 'zh', 'moment.locale() must select Chinese when localStorage is absent');
    delete globalThis.moment;
    assert.equal(pluginGetLocale(), 'en', 'non-Chinese environment must default to English');
    for (const [k, v] of Object.entries(savedI18nGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
    if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
    else delete globalThis.navigator;

    // ---- Part C: static contract on the three plugin sources ----
    const mainSrc = readFileSync(resolve(obsidianDir, 'src/main.ts'), 'utf8');
    const viewSrc = readFileSync(resolve(obsidianDir, 'src/view.ts'), 'utf8');
    const settingsSrc = readFileSync(resolve(obsidianDir, 'src/settings-tab.ts'), 'utf8');

    assert.ok(mainSrc.includes("t('mainRibbonOpen')"), 'main.ts ribbon text must use plugin i18n');
    assert.ok(mainSrc.includes("t('mainCommandOpenCanvas')"), 'main.ts command name must use plugin i18n');
    assert.ok(viewSrc.includes("t('viewBridgeUnavailableTitle')"), 'view.ts bridge title must use plugin i18n');
    assert.ok(viewSrc.includes("t('viewDropFolder')"), 'view.ts drop notice must use plugin i18n');
    assert.ok(!mainSrc.includes("'Open ThoughtDAG'"), 'raw English user text must be replaced in main.ts');
    assert.ok(!viewSrc.includes("'ThoughtDAG bridge unavailable'"), 'raw English user text must be replaced in view.ts');
    assert.ok(settingsSrc.includes("from './i18n'"), 'settings-tab.ts must source labels from obsidian/src/i18n.ts');
    assert.ok(!/^const EN_LABELS/m.test(settingsSrc), 'EN_LABELS must move out of settings-tab.ts');

    const usedKeys = new Set();
    for (const src of [mainSrc, viewSrc, settingsSrc]) {
      for (const m of src.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) usedKeys.add(m[1]);
    }
    for (const k of usedKeys) {
      assert.ok(k in pluginEn && k in pluginZh, `plugin i18n key '${k}' must exist in en and zh dictionaries`);
    }

    assert.ok(viewSrc.includes('thoughtdag:token'), 'view.ts must push a rotated token to the iframe');
    assert.ok(viewSrc.includes('sessionStorage'), 'view.ts must sync the token to same-origin sessionStorage');
    const embeddedSrc = readFileSync(resolve(repo, 'src/lib/embedded.ts'), 'utf8');
    assert.ok(embeddedSrc.includes('sessionStorage'), 'embedded.ts must persist the Obsidian token');
    const obsidianBridgeSrc = readFileSync(resolve(repo, 'src/lib/obsidian-bridge.ts'), 'utf8');
    assert.ok(obsidianBridgeSrc.includes('setObsidianToken'), 'SPA must accept thoughtdag:token messages');
    const mainTsxSrc = readFileSync(resolve(repo, 'src/main.tsx'), 'utf8');
    assert.ok(mainTsxSrc.includes("t('obsidian.openFromTab')"), 'SPA must render a localized token-missing hint');

    recordPass('Item 74: scoped view listeners, token persistence & plugin i18n', `listeners on view win/doc only, token in sessionStorage survives reload, EN/ZH plugin parity (${pluginEnKeys.length} keys)`);
  }

  console.log(`\nALL ${results.length} VERIFICATION CHECKS PASSED`);
} finally {
  rmSync(tmpWork, { recursive: true, force: true });
}
