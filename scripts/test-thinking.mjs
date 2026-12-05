#!/usr/bin/env node
// Thinking mode: the built-in reading of a model id, the fallbacks that keep a
// stale choice from becoming an invalid request, the JSON body a choice turns
// into, and the exact fields the proxy puts on the wire.
//
// Run: node scripts/test-thinking.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'tdag-thinking-'));
const bundle = join(tmp, 'thinking.mjs');

await build({
  entryPoints: [join(ROOT, 'src/lib/thinking.ts')],
  bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
  define: { 'import.meta.env': '{}' },
});
const {
  builtinThinkingSpec, thinkingSpec, resolveThinking, thinkingWire,
  canDisableThinking, thinkingBodyFields, defaultThinkingChoice, parseThinkingBody,
} = await import(pathToFileURL(bundle).href);

const eq = (actual, expected, label) => assert.deepEqual(actual, expected, label);

// ── built-in families ───────────────────────────────────────────────────
const deepseek = builtinThinkingSpec('deepseek-v4.1-flash-1017');
eq(deepseek.levels, ['low', 'high', 'max'], 'deepseek levels');
eq(deepseek.defaultLevel, 'high', 'deepseek default');
eq(deepseek.defaultMode, 'default', 'deepseek starts at the provider default');
eq(deepseek.offBody, { thinking: { type: 'disabled' } }, 'deepseek off body');

const glm = builtinThinkingSpec('glm-5.3');
eq(glm.defaultLevel, 'max', 'glm default');
eq(glm.offBody, null, 'glm always thinks');
eq(canDisableThinking(glm, 'compat'), false, 'glm cannot be switched off');

const qwen = builtinThinkingSpec('qwen3.8-27b');
eq(qwen.levels, ['low', 'medium', 'xhigh'], 'qwen levels');
eq(qwen.defaultLevel, 'xhigh', 'qwen default');
eq(qwen.offBody, { chat_template_kwargs: { enable_thinking: false } }, 'qwen off body');

const gpt = builtinThinkingSpec('gpt-5.1');
eq(gpt.offBody, { reasoning_effort: 'none' }, 'gpt-5.1 off body');
// 'none' is a 400 on GPT-5 and its mini/nano, and on the o-series
for (const id of ['gpt-5', 'gpt-5-mini', 'openai/gpt-5-nano', 'o3', 'o4-mini']) {
  eq(builtinThinkingSpec(id).offBody, null, `${id} cannot be switched off`);
}
eq(builtinThinkingSpec('gpt-5-mini').levels, ['minimal', 'low', 'medium', 'high'], 'gpt-5-mini levels');
eq(builtinThinkingSpec('gpt-5.2').offBody, { reasoning_effort: 'none' }, 'later 5.x can be switched off');
// Gemini: one effort spelling (Google's compatible endpoint takes it; the
// native lane hands it to the SDK, which makes 2.5 a budget and 3 a level)
const gemini = builtinThinkingSpec('gemini-2.5-flash');
eq(gemini.levelBody, { reasoning_effort: '{level}' }, 'gemini level body');
eq(gemini.offBody, { reasoning_effort: 'none' }, 'gemini 2.5 flash can be switched off');
eq(builtinThinkingSpec('gemini-2.5-pro').offBody, null, 'gemini 2.5 pro always thinks');
eq(builtinThinkingSpec('google/gemini-3-pro-preview').levels, ['low', 'high'], 'gemini 3 levels');
eq(builtinThinkingSpec('gemini-3-flash').offBody, null, 'gemini 3 always thinks');

const unknown = builtinThinkingSpec('some-new-model');
eq(unknown.levels, [], 'unknown model offers no invented levels');
eq(unknown.offBody, null, 'unknown model has no off switch');
eq(defaultThinkingChoice(unknown), { mode: 'default' }, 'unknown model starts at default');

// ── resolution: a stale choice never becomes an invalid request ─────────
eq(resolveThinking({ mode: 'off' }, glm, 'compat'), { mode: 'default' }, 'off on an always-on model falls back');
eq(resolveThinking({ mode: 'level', level: 'minimal' }, qwen, 'compat'), { mode: 'default' }, 'unknown level falls back');
eq(resolveThinking({ mode: 'level', level: 'xhigh' }, qwen, 'compat'), { mode: 'level', level: 'xhigh' }, 'declared level is kept');
eq(resolveThinking({ mode: 'off' }, deepseek, 'deepseek'), { mode: 'off' }, 'native deepseek can switch off');
eq(resolveThinking({ mode: 'off' }, { ...deepseek, supported: false }, 'compat'), { mode: 'default' }, 'declared unsupported sends nothing');

// ── person overrides win, and inherit what they leave out ───────────────
const overridden = thinkingSpec('glm-5.3', { 'glm-5.3': { levels: ['low', 'max'], defaultLevel: 'low', defaultMode: 'level', levelBody: { reasoning: { effort: '{level}' } } } });
eq(overridden.levels, ['low', 'max'], 'override levels');
eq(overridden.defaultLevel, 'low', 'override default');
eq(overridden.levelBody, { reasoning: { effort: '{level}' } }, 'override body');
eq(overridden.offBody, null, 'omitted field inherits the built-in');

// ── the body a choice becomes ───────────────────────────────────────────
eq(thinkingWire({ mode: 'default' }, deepseek, 'compat'), undefined, 'default sends nothing');
eq(thinkingWire({ mode: 'level', level: 'max' }, deepseek, 'compat'), { mode: 'level', level: 'max', body: { reasoning_effort: 'max' } }, 'level body');
eq(thinkingWire({ mode: 'off' }, deepseek, 'compat'), { mode: 'off', body: { thinking: { type: 'disabled' } } }, 'off body');
eq(thinkingWire({ mode: 'off' }, qwen, 'compat'), { mode: 'off', body: { chat_template_kwargs: { enable_thinking: false } } }, 'qwen off body');
eq(thinkingWire({ mode: 'off' }, glm, 'compat'), undefined, 'always-on never carries an off wire');
eq(defaultThinkingChoice(deepseek), { mode: 'default' }, 'built-in starts by sending nothing');

// nested placeholder substitution and a body with no placeholder
const nested = thinkingSpec('custom', { custom: { supported: true, levels: ['low', 'high'], defaultMode: 'level', defaultLevel: 'low', offBody: null, levelBody: { thinking: { type: 'enabled', budget_tokens: 1024, label: 't-{level}' } } } });
eq(thinkingWire({ mode: 'level', level: 'high' }, nested, 'compat').body,
  { thinking: { type: 'enabled', budget_tokens: 1024, label: 't-high' } }, 'nested {level}');

// ── direct lane ─────────────────────────────────────────────────────────
eq(thinkingBodyFields({ mode: 'off', body: { thinking: { type: 'disabled' } } }), { thinking: { type: 'disabled' } }, 'direct: body as written');
eq(thinkingBodyFields({ mode: 'level', level: 'high', body: { reasoning_effort: 'high' } }), { reasoning_effort: 'high' }, 'direct: effort');
eq(thinkingBodyFields({ mode: 'level', level: 'high', body: { reasoning_effort: 'high' } }, true), { reasoning: { effort: 'high' } }, 'direct OpenRouter maps to reasoning.effort');
eq(thinkingBodyFields({ mode: 'off', body: { reasoning_effort: 'none' } }, true), { reasoning: { effort: 'none' } }, 'direct OpenRouter off');
// OpenRouter reads only `reasoning`: a family's own off switch becomes effort none there
eq(thinkingBodyFields({ mode: 'off', body: { thinking: { type: 'disabled' } } }, true), { reasoning: { effort: 'none' } }, 'direct OpenRouter: DeepSeek off');
eq(thinkingBodyFields({ mode: 'off', body: { chat_template_kwargs: { enable_thinking: false } } }, true), { reasoning: { effort: 'none' } }, 'direct OpenRouter: Qwen off');
eq(thinkingBodyFields({ mode: 'level', level: 'max', body: { reasoning_effort: 'max' } }, true), { reasoning: { effort: 'xhigh' } }, 'direct OpenRouter: max is xhigh');
eq(thinkingBodyFields({ mode: 'level', level: 'turbo', body: { x: 'turbo' } }, true), { reasoning: { enabled: true } }, 'direct OpenRouter: an unknown level keeps reasoning on');
eq(thinkingBodyFields({ mode: 'level', level: 'high', body: { reasoning: { effort: 'high' } } }, true), { reasoning: { effort: 'high' } }, 'direct OpenRouter passthrough');

// ── the person's JSON is checked, multi-line included ───────────────────
eq(parseThinkingBody(`{
  "thinking": {
    "type": "disabled"
  }
}`).body,
  { thinking: { type: 'disabled' } }, 'multi-line JSON parses');
eq(parseThinkingBody('[1, 2]').error, 'object', 'an array is refused');
eq(parseThinkingBody('"x"').error, 'object', 'a scalar is refused');
eq(parseThinkingBody('{"a": ').error, 'syntax', 'broken JSON is refused');
eq(parseThinkingBody('{"__proto__": {"polluted": true}}').error, 'dangerous', 'prototype keys are refused');
eq(parseThinkingBody('{"a": {"constructor": 1}}').error, 'dangerous', 'nested prototype keys are refused');
eq(parseThinkingBody('{"model": "other"}').error, 'reserved', 'keys that define the call are refused');
eq(parseThinkingBody(`{"a": "${'x'.repeat(5000)}"}`).error, 'large', 'oversized bodies are refused');
eq(parseThinkingBody('   ').body, null, 'blank means none');

// ── the ask-side snapshot follows the catalog's default model ───────────
// The picker stores null when the picked model IS the catalog default, so an
// unpinned ask runs on that model. The chip writes the choice under the
// model's real id; the node snapshot must resolve the same id, or a chosen
// strength silently stays home (web ui, 2026-12-04).
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};
globalThis.window = globalThis;
mem.set('thoughtdag.thinkingModels', JSON.stringify({
  'Atria-Dawn': { supported: true, levels: ['low', 'high'], defaultLevel: 'high', defaultMode: 'level', offBody: null, levelBody: { reasoning_effort: '{level}' } },
}));
mem.set('thoughtdag.thinkingChoices', JSON.stringify({ 'Atria-Dawn': { mode: 'level', level: 'high' } }));
const uiStoreBundle = join(tmp, 'ui-store.mjs');
await build({
  entryPoints: [join(ROOT, 'src/lib/ui-store.ts')],
  bundle: true, format: 'esm', platform: 'node', outfile: uiStoreBundle, logLevel: 'silent',
  define: { 'import.meta.env': '{}' },
});
const { useUiStore, thinkingSnapshot } = await import(pathToFileURL(uiStoreBundle).href);
useUiStore.getState().setSelectedModel(null); // the picker's "catalog default"
eq(thinkingSnapshot(), { mode: 'default' }, 'no catalog default yet: the snapshot cannot guess a model');
useUiStore.getState().setDefaultModelId('Atria-Dawn');
eq(thinkingSnapshot(), { mode: 'level', level: 'high' }, 'the default model keeps the strength its chip stored');
delete globalThis.localStorage;
delete globalThis.window;

// ── the proxy puts those fields on the upstream body ────────────────────
const seen = [];
const fake = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'test-think' }] }));
      return;
    }
    seen.push(JSON.parse(raw || '{}'));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'test-think', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'test-think', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
const fakePort = fake.address().port;
const baseURL = `http://127.0.0.1:${fakePort}/v1`;

const port = 31000 + Math.floor(Math.random() * 500);
const proxy = spawn(process.execPath, ['server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let proxyLog = '';
proxy.stdout.on('data', (c) => { proxyLog += c; });
proxy.stderr.on('data', (c) => { proxyLog += c; });
const ready = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`proxy did not start:\n${proxyLog}`)), 15000);
  proxy.stdout.on('data', () => { if (proxyLog.includes('running on')) { clearTimeout(timer); resolve(); } });
  proxy.on('exit', (code) => { clearTimeout(timer); reject(new Error(`proxy exited ${code}:\n${proxyLog}`)); });
});

const providers = [{ preset: 'custom', name: 'Test', baseURL, apiKey: 'test', models: [{ id: 'test-think' }] }];
// a gateway is recognized as OpenRouter by its address, whatever it is named
const orProviders = [{ preset: 'custom', name: 'My gateway', baseURL: `http://127.0.0.1:${fakePort}/openrouter.ai/v1`, apiKey: 'test', models: [{ id: 'test-think' }] }];
const ask = async (thinking, provs = providers) => {
  seen.length = 0;
  const res = await fetch(`http://127.0.0.1:${port}/api/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'hi' }],
      model: 'test-think', providers: provs, thinking,
      webSearch: false, scholarSearch: false, mcpTools: false,
    }),
  });
  assert.equal(res.status, 200, 'stream status');
  await res.text();
  assert.equal(seen.length, 1, 'one upstream request');
  return seen[0];
};

try {
  await ready;

  const plain = await ask(undefined);
  assert.equal(plain.reasoning_effort, undefined, 'no thinking: no reasoning_effort');
  assert.equal(plain.thinking, undefined, 'no thinking: no thinking field');
  assert.equal(plain.chat_template_kwargs, undefined, 'no thinking: no chat template field');

  const level = await ask({ mode: 'level', level: 'high', body: { reasoning_effort: 'high' } });
  assert.equal(level.reasoning_effort, 'high', 'level body reaches the upstream body');

  const offThinking = await ask({ mode: 'off', body: { thinking: { type: 'disabled' } } });
  assert.deepEqual(offThinking.thinking, { type: 'disabled' }, 'off body reaches the upstream body as written');

  const offTemplate = await ask({ mode: 'off', body: { chat_template_kwargs: { enable_thinking: false } } });
  assert.deepEqual(offTemplate.chat_template_kwargs, { enable_thinking: false }, 'off body reaches the upstream body as chat_template_kwargs');

  // any JSON the person declared rides along untouched
  const custom = await ask({ mode: 'level', level: 'high', body: { thinking: { type: 'enabled', budget_tokens: 7000 } } });
  assert.deepEqual(custom.thinking, { type: 'enabled', budget_tokens: 7000 }, 'declared fields reach the upstream body');

  // …but the call's own keys and prototype keys never do, even from a client
  // that skipped the page's checks
  const filtered = await ask({
    mode: 'level', level: 'low',
    body: JSON.parse('{"reasoning_effort":"low","model":"evil","messages":[],"stream":false,"__proto__":{"polluted":true},"thinking":{"polluted":{"__proto__":{"x":1}}}}'),
  });
  assert.equal(filtered.reasoning_effort, 'low', 'the allowed field survives');
  assert.equal(filtered.model, 'test-think', 'model is not overridable');
  assert.equal(filtered.stream, true, 'stream is not overridable');
  assert.equal(Object.prototype.hasOwnProperty.call(filtered, '__proto__'), false, 'prototype key is dropped');
  assert.equal(Object.prototype.hasOwnProperty.call(filtered.thinking, '__proto__'), false, 'nested prototype key is dropped');

  // OpenRouter: the choice goes in `reasoning`, replacing the default reasoning.enabled
  const orDefault = await ask(undefined, orProviders);
  assert.deepEqual(orDefault.reasoning, { enabled: true }, 'OpenRouter default keeps reasoning on');
  const orOff = await ask({ mode: 'off', body: { thinking: { type: 'disabled' } } }, orProviders);
  assert.deepEqual(orOff.reasoning, { effort: 'none' }, 'OpenRouter off is effort none');
  assert.equal(orOff.thinking, undefined, 'OpenRouter gets no family off switch');
  const orLevel = await ask({ mode: 'level', level: 'max', body: { reasoning_effort: 'max' } }, orProviders);
  assert.deepEqual(orLevel.reasoning, { effort: 'xhigh' }, 'OpenRouter level is reasoning.effort');
  assert.equal(orLevel.reasoning_effort, undefined, 'OpenRouter gets no reasoning_effort');

  // the capability report must let the picker know the transport
  const models = await (await fetch(`http://127.0.0.1:${port}/api/runtime-providers`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ providers }),
  })).json();
  const entry = models.models.find((m) => m.id === 'test-think');
  assert.equal(entry?.transport, 'compat', 'models report carries transport');

  console.log('thinking: all checks passed');
} finally {
  proxy.kill();
  fake.close();
  rmSync(tmp, { recursive: true, force: true });
}
