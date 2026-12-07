#!/usr/bin/env node
// Automated security, protocol, and bundle verification for the Obsidian ThoughtDAG bridge.
// Usage: node obsidian/scripts/verify-bridge.mjs

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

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
      assert.ok(errMsg.includes(String(pluginOccupiedPort)) && /already in use/i.test(errMsg), `Expected EADDRINUSE message, got: ${errMsg}`);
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

      const makeMockEl = (tag) => {
        const listeners = new Map();
        const classes = new Set();
        const el = {
          tagName: tag.toUpperCase(),
          clientWidth: 800,
          clientHeight: 600,
          dataset: {},
          style: {},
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
                    for (const fn of windowListeners.get('message') ?? []) {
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
        for (const fn of [...(windowListeners.get('message') ?? [])]) fn(ev);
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
    assert.ok(existsSync(resolve(cacheDir, 'lexical-index.json')), 'lexical-index.json persisted');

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

  console.log(`\nALL ${results.length} VERIFICATION CHECKS PASSED`);
} finally {
  rmSync(tmpWork, { recursive: true, force: true });
}
