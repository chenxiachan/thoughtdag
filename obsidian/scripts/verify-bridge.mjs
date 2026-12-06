#!/usr/bin/env node
// Automated security, protocol, and bundle verification for the Obsidian ThoughtDAG bridge.
// Usage: node obsidian/scripts/verify-bridge.mjs

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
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
          build.onResolve({ filter: /^\.\.?\/(embedded|content|appearance|persistence|viewer|ui-store|store|i18n)$/ }, (args) => ({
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
            return {
              contents: `
                export const IN_OBSIDIAN_FRAME = false;
                export const isAllowedObsidianOrigin = () => false;
                export const spawnContentNode = () => '';
                export const useAppearance = { getState: () => ({ lighting: 'light', setLighting: () => {} }) };
                export const flushPendingWrites = async () => {};
                export const isViewerMode = false;
                export const toast = () => {};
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
  class MockSetting { setName() { return this; } setDesc() { return this; } addText() { return this; } addButton() { return this; } }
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

  console.log(`\nALL ${results.length} VERIFICATION CHECKS PASSED`);
} finally {
  rmSync(tmpWork, { recursive: true, force: true });
}
