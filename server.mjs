import express from 'express';
import cors from 'cors';
import { streamText, generateText, tool, stepCountIs, smoothStream } from 'ai';
import { z } from 'zod';
import { createZhipu } from 'zhipu-ai-provider';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createMCPClient } from '@ai-sdk/mcp';
import { Experimental_StdioMCPTransport as StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createDeepSeek } from '@ai-sdk/deepseek';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';
// Inside Electron's utilityProcess pdfjs does not consider itself in Node
// (process.versions.electron flips its environment check) and refuses to run
// without a workerSrc. Point its fake worker at the real worker module so
// text extraction works in the desktop app — silently broken there before.
if (process.versions.electron) {
  GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
}
import { execSync, execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';

// ─── Environment ────────────────────────────────────────────────
// Minimal .env loader (avoids dotenv dependency and Node --env-file version quirks)
try {
  for (const line of fs.readFileSync(new URL('.env', import.meta.url), 'utf8').split('\n')) {
    const m = line.match(/^\s*([\w.]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
} catch { /* .env is optional — env vars may come from the shell */ }

const ZHIPU_KEY = process.env.ZHIPU_API_KEY;
const QWEN_KEY = (process.env.DASHSCOPE_API_KEY ?? '').trim();
const PORT = Number(process.env.PORT) || 3001;

// Optional dependency: poppler's pdftoppm renders PDF pages as images for Vision.
// Without it, PDF attachments fall back to extracted text only.
let POPPLER_AVAILABLE = true;
try {
  execSync('pdftoppm -v', { stdio: 'ignore' });
} catch {
  POPPLER_AVAILABLE = false;
  console.warn('⚠ pdftoppm (poppler) not found — PDF page rendering disabled, text-only fallback.');
  console.warn('  Install with: brew install poppler');
}

// ─── Model Configuration (Vercel AI SDK providers) ──────────────
// Every provider registers only when its API key is present in .env.
// Default model IDs can be overridden per provider with <PREFIX>_MODELS
// (comma-separated), so new model releases never require a code change:
//   OPENAI_MODELS="gpt-5.2,gpt-5.2-mini"  ANTHROPIC_MODELS="claude-opus-4-8"

// id → { name, provider, vision, visionFallback?, model(), providerOptions? }
const modelRegistry = {};

const envModels = (prefix, fallback) => {
  const raw = process.env[`${prefix}_MODELS`];
  return raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : fallback;
};
const register = (ids, provider, make, opts = {}) => {
  for (const id of ids) {
    const shortId = id.includes('/') ? id.split('/').slice(1).join('/') : id;
    modelRegistry[id] = { name: `${shortId} (${provider})`, provider, vision: opts.vision ?? true, model: () => make(id), ...opts, ...(opts.perId?.[id] || {}) };
  }
};

if (ZHIPU_KEY) {
  const zhipu = createZhipu({ apiKey: ZHIPU_KEY, baseURL: 'https://open.bigmodel.cn/api/paas/v4' });
  // zhipu-ai-provider 0.3.1 DROPS image bytes (it sends image_url
  // "data:image/png;base64," with an EMPTY payload — every image reads as
  // "blank"). The same endpoint speaks the OpenAI protocol, and that
  // provider's image conversion works, so vision goes through it.
  const zhipuCompat = createOpenAICompatible({
    name: 'zhipu', apiKey: ZHIPU_KEY, baseURL: 'https://open.bigmodel.cn/api/paas/v4',
  });
  // glm-4.5-flash was HALF-RETIRED upstream (2026-08-28): requests hang
  // with zero bytes and no error, and the id vanished from /models — the
  // worst possible way for a free tier to die. glm-5.3-flash is its live
  // successor: still free, natively multimodal (verified with real image
  // requests), an always-thinking model whose reasoning streams through
  // the existing thinking channel.
  modelRegistry['glm-5.3-flash'] = {
    name: 'GLM-5.3 Flash · free', provider: 'Zhipu', vision: true, transport: 'compat', optionsKey: 'zhipu',
    model: () => zhipuCompat('glm-5.3-flash'),
  };
  modelRegistry['glm-4v-flash'] = {
    name: 'GLM-4V Flash · free vision', provider: 'Zhipu', vision: true, transport: 'compat', optionsKey: 'zhipu', model: () => zhipuCompat('glm-4v-flash'),
  };
}

if (QWEN_KEY) {
  const qwen = createOpenAICompatible({
    name: 'dashscope', apiKey: QWEN_KEY,
    baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
  });
  modelRegistry['qwen-plus'] = {
    name: 'Qwen Plus', provider: 'Qwen', vision: false, visionFallback: 'qwen-vl-plus', transport: 'compat', optionsKey: 'dashscope', model: () => qwen('qwen-plus'),
  };
  modelRegistry['qwen-vl-plus'] = {
    name: 'Qwen VL Plus', provider: 'Qwen', vision: true, transport: 'compat', optionsKey: 'dashscope', model: () => qwen('qwen-vl-plus'),
  };
}

if (process.env.OPENAI_API_KEY) {
  const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });
  register(envModels('OPENAI', ['gpt-5.1', 'gpt-5-mini']), 'OpenAI', (id) => openai(id), { transport: 'openai', optionsKey: 'openai' });
}

if (process.env.ANTHROPIC_API_KEY) {
  const anthropic = createAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  register(envModels('ANTHROPIC', ['claude-sonnet-5', 'claude-haiku-4-5']), 'Anthropic', (id) => anthropic(id), { transport: 'anthropic', optionsKey: 'anthropic' });
}

if (process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
  const google = createGoogleGenerativeAI({
    apiKey: process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY,
  });
  register(envModels('GOOGLE', ['gemini-2.5-pro', 'gemini-2.5-flash']), 'Google', (id) => google(id), { transport: 'google', optionsKey: 'google' });
}

if (process.env.DEEPSEEK_API_KEY) {
  const deepseek = createDeepSeek({ apiKey: process.env.DEEPSEEK_API_KEY });
  // deepseek-chat/-reasoner were retired 2026-07-24 in favor of explicit V4
  // ids; deepseek-v4-flash in turn on 2026-09-10, served since by
  // deepseek-flash (V4.1 Flash). That model reads images, but this provider
  // library drops image parts, so images reroute to a vision model here.
  register(envModels('DEEPSEEK', ['deepseek-flash', 'deepseek-v4-pro']), 'DeepSeek', (id) => deepseek(id), { vision: false, transport: 'deepseek', optionsKey: 'deepseek' });
}

if (process.env.MOONSHOT_API_KEY) {
  // Kimi (Moonshot) — OpenAI-compatible; .cn endpoint by default,
  // set MOONSHOT_BASE_URL=https://api.moonshot.ai/v1 for the intl platform
  const moonshot = createOpenAICompatible({
    name: 'moonshot', apiKey: process.env.MOONSHOT_API_KEY,
    baseURL: process.env.MOONSHOT_BASE_URL || 'https://api.moonshot.cn/v1',
  });
  register(envModels('MOONSHOT', ['kimi-k2-turbo-preview', 'kimi-latest']), 'Kimi', (id) => moonshot(id), { vision: false, transport: 'compat', optionsKey: 'moonshot' });
}

// Vision capability per slug from OpenRouter's public model list — the
// registry defaults would otherwise claim every routed model sees images.
async function applyOpenRouterVision() {
  const slugged = Object.keys(modelRegistry).filter((id) => id.includes('/'));
  if (slugged.length === 0) return;
  try {
    const res = await fetch('https://openrouter.ai/api/v1/models');
    const { data } = await res.json();
    const caps = new Map(data.map((m) => [m.id, m.architecture?.input_modalities ?? []]));
    for (const id of slugged) {
      const mods = caps.get(id);
      if (mods) modelRegistry[id].vision = mods.includes('image');
    }
    console.log(`OpenRouter capabilities: ${slugged.filter((id) => modelRegistry[id].vision).length}/${slugged.length} vision-capable`);
  } catch { /* offline: flags stay conservative (text-only) */ }
}

if (process.env.OPENROUTER_API_KEY) {
  // Gateway to 300+ models — put any "vendor/model" slugs in OPENROUTER_MODELS
  const openrouter = createOpenAICompatible({
    name: 'openrouter', apiKey: process.env.OPENROUTER_API_KEY,
    baseURL: 'https://openrouter.ai/api/v1',
  });
  // Ask OpenRouter to include reasoning/thinking output; models that don't
  // reason ignore the flag (it's a gateway-level parameter, normalized away)
  register(envModels('OPENROUTER', ['openrouter/auto']), 'OpenRouter', (id) => openrouter(id), {
    vision: false,
    transport: 'compat',
    optionsKey: 'openrouter',
    openrouter: true,
    providerOptions: { openrouter: { reasoning: { enabled: true } } },
  });
  void applyOpenRouterVision();
}

if (process.env.OLLAMA_MODELS) {
  // Local models, fully offline — e.g. OLLAMA_MODELS="qwen3:8b,llama3.2"
  const ollama = createOpenAICompatible({
    name: 'ollama', apiKey: 'ollama',
    baseURL: (process.env.OLLAMA_BASE_URL || 'http://localhost:11434') + '/v1',
  });
  register(envModels('OLLAMA', []), 'Ollama', (id) => ollama(id), { vision: false, transport: 'compat', optionsKey: 'ollama' });
}

if (Object.keys(modelRegistry).length === 0) {
  console.warn(
    '\n⚠ No LLM API key in .env — starting empty. 未在 .env 找到任何 LLM API key。\n' +
    '  The app will ask for an OpenRouter key in the browser on first load.\n' +
    '  Or: cp .env.example .env and fill in any key (ZHIPU_API_KEY is free).\n'
  );
}

let DEFAULT_MODEL = ZHIPU_KEY ? 'glm-5.3-flash' : Object.keys(modelRegistry)[0];

// Choose model entry: if images are attached and the model is text-only,
// switch to its provider's vision counterpart — or, failing that, any
// registered vision-capable model.
// Ids a provider retired and now serves through a successor: a pick or pin
// still naming one runs on the successor where only the new id is listed.
const RETIRED_MODEL_IDS = { 'deepseek-v4-flash': 'deepseek-flash', 'deepseek-v4-flash-vision-exp': 'deepseek-flash' };

function resolveModel(modelId, hasImages, reqProviders) {
  // per-request overlay from browser-supplied providers; .env wins on collision
  const reg = reqProviders?.length ? { ...providerEntries(reqProviders), ...modelRegistry } : modelRegistry;
  const fallbackId = modelRegistry[DEFAULT_MODEL] ? DEFAULT_MODEL : Object.keys(reg)[0];
  const successor = RETIRED_MODEL_IDS[modelId];
  const pickedId = reg[modelId] ? modelId : successor && reg[successor] ? successor : fallbackId;
  const entry = reg[pickedId];
  if (!entry) return null; // empty registry: no .env key and no request providers
  // Vision reroute is never silent: the caller gets who actually answers
  // (reroutedFrom), streams it to the client, and can fall back to the
  // original model with companion text if the vision stand-in blows up.
  // Only a DECLARED text-only model reroutes; unknown vision ships the
  // images optimistically (the first real request is the probe — the
  // client records the verdict and the next run takes the right lane).
  if (hasImages && entry.vision === false) {
    if (entry.visionFallback && reg[entry.visionFallback]) {
      return { entry: reg[entry.visionFallback], id: entry.visionFallback, reroutedFrom: pickedId };
    }
    const found = Object.entries(reg).find(([, m]) => m.vision);
    if (found) return { entry: found[1], id: found[0], reroutedFrom: pickedId };
  }
  return { entry, id: pickedId };
}

// The body is the person's own JSON, so it is filtered before it becomes
// provider options: prototype keys are dropped at any depth, and the keys
// that define the call itself (model / messages / stream …) never come from
// here. A body beyond the client's size limit is ignored whole.
const THINKING_RESERVED = new Set(['model', 'messages', 'stream', 'tools', 'tool_choice', 'input', 'prompt', 'images']);
const THINKING_DANGEROUS = new Set(['__proto__', 'constructor', 'prototype']);
function thinkingBody(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  if (JSON.stringify(raw).length > 8192) return {};
  const walk = (v, depth) => {
    if (depth > 8 || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (THINKING_DANGEROUS.has(k)) continue;
      out[k] = walk(x, depth + 1);
    }
    return out;
  };
  const out = walk(raw, 0);
  for (const k of THINKING_RESERVED) delete out[k];
  return out;
}

// ── Thinking mode ────────────────────────────────────────────────
// The client resolved the ask's thinking choice against this model's declared
// capabilities and sends the body fields to add: whatever JSON the person
// wrote for that model, {level} already filled in. Returns what a streamText
// call spreads in: the provider options, and on a native Gemini lane the
// SDK's own `reasoning` option.
const OPENROUTER_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);
// OpenRouter reads thinking from `reasoning` alone, whatever the model behind
// it, so the choice is translated by its mode (mirror of src/lib/thinking.ts).
function openRouterReasoning(thinking, body) {
  if (body.reasoning && typeof body.reasoning === 'object' && !Array.isArray(body.reasoning)) return { reasoning: body.reasoning };
  if (thinking.mode === 'off') return { reasoning: { effort: 'none' } };
  const level = thinking.level === 'max' ? 'xhigh' : thinking.level;
  return { reasoning: OPENROUTER_EFFORTS.has(level) ? { effort: level } : { enabled: true } };
}
function thinkingCall(entry, thinking) {
  const plain = { providerOptions: entry.providerOptions };
  if (!thinking || !entry.optionsKey || !thinking.body) return plain;
  const body = thinkingBody(thinking.body);
  if (Object.keys(body).length === 0) return plain;
  const key = entry.optionsKey;
  const add = (patch) => ({ providerOptions: { ...entry.providerOptions, [key]: { ...(entry.providerOptions?.[key] ?? {}), ...patch } } });
  if (entry.openrouter) return add(openRouterReasoning(thinking, body));
  const effort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : undefined;
  switch (entry.transport) {
    case 'anthropic': return plain; // budget semantics, not levels
    case 'openai': return effort ? add({ reasoningEffort: effort }) : plain;
    case 'deepseek': {
      const patch = {};
      if ('thinking' in body) patch.thinking = body.thinking;
      if (effort) patch.reasoningEffort = effort;
      return Object.keys(patch).length > 0 ? add(patch) : plain;
    }
    case 'google':
      // a declared thinkingConfig goes as written; the effort spelling goes
      // to the SDK, which makes it a budget on 2.5 and a level on 3
      if ('thinkingConfig' in body) return add({ thinkingConfig: body.thinkingConfig });
      return effort ? { ...plain, reasoning: effort } : plain;
    default: {
      // A compatible endpoint gets the body as written, except the effort:
      // the SDK writes reasoning_effort itself, from reasoningEffort, after
      // spreading these options, so the snake_case key would be overwritten
      // with nothing.
      const { reasoning_effort: _effort, ...rest } = body;
      return add(effort ? { ...rest, reasoningEffort: effort } : rest);
    }
  }
}

// Convert our wire format ({role, content}[] + images[]) to AI SDK inputs.
// Base directive prepended to EVERY generation: models default to their
// training-cutoff sense of "now" (bad for temporal questions and search
// decisions), drift into English on weak models, and would otherwise echo
// the canvas' provenance markers back into answers.
function baseDirective() {
  return [
    `Current date: ${new Date().toISOString().slice(0, 10)}.`,
    'Respond in the language of the latest user message unless asked otherwise.',
    'Bracketed markers such as [Note], [Reference: …], [Link snapshot: …], [Important]…[/Important] and [Stale: …] are provenance labels attached to your context by the canvas. Use them to judge where information came from and how much to trust it; never repeat the markers themselves in your answer.',
  ].join(' ');
}

// System messages are lifted into the top-level `system` option (AI SDK v7
// rejects system roles inside `messages`); images attach to the last user
// message, like the previous pi-ai bridge.
function toSdkPrompt(messages, images) {
  const systemParts = [];
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'system') {
      systemParts.push(m.content);
      continue;
    }
    const isLastUser = i === messages.length - 1 && m.role === 'user';
    if (isLastUser && images && images.length > 0) {
      out.push({
        role: 'user',
        content: [
          { type: 'text', text: m.content },
          // 'file' parts — the 'image' part type is deprecated in AI SDK v7
          ...images.map((img) => ({ type: 'file', data: img.data, mediaType: img.mimeType || 'image/png' })),
        ],
      });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  const system = [baseDirective(), ...systemParts].join('\n\n');
  return { system, messages: out };
}

// ─── Web search tool (Zhipu Web Search API, ¥0.01/query) ───────
// Registered as an AI SDK tool: the MODEL decides when to search.

// Engine tier is configurable (search_pro returns noticeably better
// sources at ~3x the price); document-farm / Q&A-farm domains are filtered
// out — they dominate search_std results and pollute research answers.
const SEARCH_ENGINE = process.env.ZHIPU_SEARCH_ENGINE || 'search_std';
const BLOCKED_DOMAINS = [
  'doc88.com', 'docin.com', 'book118.com', 'renrendoc.com', 'taodocs.com',
  'wenku.baidu.com', 'zhidao.baidu.com', 'baijiahao.baidu.com',
  'wenwen.sogou.com', 'zhihu.com', '360doc.com', 'docs.qq.com', 'jianshu.com',
  ...(process.env.SEARCH_BLOCK_DOMAINS || '').split(',').map((d) => d.trim()).filter(Boolean),
];
const isBlockedUrl = (url) => {
  try { const h = new URL(url).hostname; return BLOCKED_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`)); }
  catch { return false; }
};

// AnySearch: a keyless aggregator engine (api.anysearch.com). Anonymous
// calls are metered per client IP — running on the user's own machine,
// that means per-user quota with zero config. An optional key (env or
// per-request) lifts the quota. No CORS on their end, so this only ever
// runs server-side; the hosted worker mirrors it but requires a key
// (proxying anonymous traffic would pool every user onto one egress IP).
const ANYSEARCH_KEY = process.env.ANYSEARCH_API_KEY || '';
async function anySearchWeb(query, count = 5, key = ANYSEARCH_KEY) {
  const r = await fetch('https://api.anysearch.com/v1/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ query, max_results: Math.min(count * 2, 10) }),
    signal: AbortSignal.timeout(30000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.code !== 0) {
    const code = data?.data?.error_code || data?.error_code || '';
    if (String(code).includes('quota')) throw new Error('search quota for today is used up — resets tomorrow, or set ANYSEARCH_API_KEY in .env');
    throw new Error(data?.message || `anysearch HTTP ${r.status}`);
  }
  return (data.data?.results || [])
    .filter((x) => !isBlockedUrl(x.url))
    .slice(0, count)
    .map((x) => ({
      title: x.title || x.url,
      url: x.url,
      content: (x.snippet || x.content || '').slice(0, 600),
      date: x.date || undefined,
    }));
}

// DeepSeek Search API ($0.75 per 1,000 successful requests; empty results
// and errors are free): its own index, results ranked for relevance,
// authority and freshness, each with a summary written for a model to read.
// The key is the DeepSeek one already in use: .env, or a DeepSeek interface
// configured in the browser. Only an explicit engine pick turns it on —
// every search is billed, so it never becomes a default by itself.
const DEEPSEEK_KEY = process.env.DEEPSEEK_API_KEY || '';
function findDeepSeekKey(providers) {
  if (DEEPSEEK_KEY) return DEEPSEEK_KEY;
  for (const p of (Array.isArray(providers) ? providers : [])) {
    if (p.apiKey && /(^|\/\/|\.)api\.deepseek\.com/i.test(String(p.baseURL ?? ''))) return p.apiKey;
  }
  return '';
}

async function deepseekSearchWeb(query, count = 5, key, question = '') {
  const ori = String(question).replace(/\s+/g, ' ').trim().slice(0, 128);
  const r = await fetch('https://api.deepseek.com/v1/tools/search', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    // over-fetch so filtering still leaves `count` usable results (count
    // does not change the price); the API takes queries of 1–128 characters
    body: JSON.stringify({ query: query.slice(0, 128), count: Math.min(count * 2, 10), ...(ori ? { ori_question: ori } : {}) }),
    signal: AbortSignal.timeout(30000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error?.message || `DeepSeek search HTTP ${r.status}`);
  return (data.results || [])
    .filter((x) => x.url && !isBlockedUrl(x.url))
    .slice(0, count)
    .map((x) => ({
      title: x.title || x.url,
      url: x.url,
      content: (x.summary || x.snippet || '').slice(0, 800),
      media: x.site_name || undefined,
      date: x.date ? x.date.slice(0, 10) : undefined,
    }));
}

// A GLM interface configured in the BROWSER can power search too (same key
// shape as the .env one; the international z.ai endpoint is symmetric).
const GLM_SEARCH_BASES = ['open.bigmodel.cn', 'api.z.ai'];
function findGlmSearch(providers) {
  for (const p of (Array.isArray(providers) ? providers : [])) {
    const base = String(p.baseURL ?? '');
    if (p.apiKey && GLM_SEARCH_BASES.some((h) => base.includes(h))) {
      return { key: p.apiKey, endpoint: `${base.replace(/\/$/, '')}/web_search` };
    }
  }
  return null;
}

async function zhipuWebSearch(query, count = 5, engine = SEARCH_ENGINE, glm = null) {
  const r = await fetch(glm?.endpoint ?? 'https://open.bigmodel.cn/api/paas/v4/web_search', {
    method: 'POST',
    headers: { Authorization: `Bearer ${glm?.key ?? ZHIPU_KEY}`, 'Content-Type': 'application/json' },
    // over-fetch so filtering still leaves `count` usable results
    body: JSON.stringify({ search_engine: engine, search_query: query, count: Math.min(count * 2, 10) }),
  });
  if (!r.ok) throw new Error(`web_search HTTP ${r.status}`);
  const data = await r.json();
  return (data.search_result || [])
    .filter((s) => !isBlockedUrl(s.link))
    .slice(0, count)
    .map((s) => ({
    title: s.title || s.link,
    url: s.link,
    content: (s.content || '').slice(0, 600),
    media: s.media || undefined,
    date: s.publish_date || undefined,
  }));
}

// ─── MCP servers (optional, mcp.config.json) ────────────────────
// Standard Claude-Desktop-style config: { "mcpServers": { name: {command,
// args, env} | {url, type?, headers?} } }. Connected once at startup;
// their tools join the same agentic loop as web/scholar search — the
// model decides when to call them.

const mcpToolsets = []; // [{ server, tools: ToolSet }]
const mcpClients = [];

async function loadMcpServers() {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(new URL('mcp.config.json', import.meta.url), 'utf8'));
  } catch {
    return; // no config file — MCP integration stays off
  }
  for (const [name, spec] of Object.entries(config.mcpServers || {})) {
    try {
      const transport = spec.url
        ? { type: spec.type || 'http', url: spec.url, headers: spec.headers }
        : new StdioMCPTransport({ command: spec.command, args: spec.args, env: spec.env, cwd: spec.cwd });
      const client = await Promise.race([
        createMCPClient({ transport, onUncaughtError: (e) => console.warn(`MCP [${name}]:`, e?.message || e) }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('connect timeout (10s)')), 10000)),
      ]);
      const tools = await client.tools();
      mcpClients.push(client);
      mcpToolsets.push({ server: name, tools });
      console.log(`✓ MCP [${name}]: ${Object.keys(tools).length} tool(s) — ${Object.keys(tools).join(', ')}`);
    } catch (e) {
      console.warn(`⚠ MCP [${name}] failed to connect: ${e.message}`);
    }
  }
}
await loadMcpServers();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await Promise.all(mcpClients.map((c) => c.close().catch(() => {})));
    process.exit(0);
  });
}

// ─── Scholarly search (free open APIs, no keys) ─────────────────

// arXiv Atom API — regex-parse the stable entry fields (no XML dep needed)
async function arxivSearch(query, maxResults = 5) {
  const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&max_results=${maxResults}&sortBy=relevance`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`arXiv HTTP ${r.status}`);
  const xml = await r.text();
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => m[1]);
  const field = (s, tag) => {
    const m = s.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
    return m ? m[1].replace(/\s+/g, ' ').trim() : '';
  };
  return entries.map((e) => ({
    title: field(e, 'title'),
    url: field(e, 'id').replace('http://', 'https://'),
    content: field(e, 'summary').slice(0, 600),
    media: 'arXiv',
    date: field(e, 'published').slice(0, 10) || undefined,
    authors: [...e.matchAll(/<name>([^<]+)<\/name>/g)].map((m) => m[1]).slice(0, 3).join(', '),
  }));
}

// Semantic Scholar Graph API — free tier, no key (rate-limited but ample)
async function semanticScholarSearch(query, limit = 5) {
  const url = `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(query)}&limit=${limit}&fields=title,abstract,year,citationCount,url,authors`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Semantic Scholar HTTP ${r.status}`);
  const data = await r.json();
  return (data.data || []).map((p) => ({
    title: p.title,
    url: p.url || undefined,
    content: `${(p.abstract || '').slice(0, 500)}${p.citationCount != null ? ` (cited ${p.citationCount}×)` : ''}`,
    media: 'Semantic Scholar',
    date: p.year ? String(p.year) : undefined,
    authors: (p.authors || []).map((a) => a.name).slice(0, 3).join(', '),
  }));
}

// Build the tools map for one request. `sources` accumulates every result
// so the route can stream them back to the client; numbering is global
// across all tools within the same generation. The MODEL decides which
// tool to call and when; `prefs` lets the user hide whole tool groups.
function makeTools(sources, onSearch, prefs = {}) {
  const pushNumbered = (results) => {
    const start = sources.length;
    sources.push(...results);
    if (results.length === 0) return 'No results found.';
    return results
      .map((r, i) =>
        `[${start + i + 1}] ${r.title}${r.authors ? ` — ${r.authors}` : ''}${r.date ? ` (${r.date})` : ''}\n${r.url ?? ''}\n${r.content}`)
      .join('\n\n');
  };
  const tools = {};

  if (prefs.web !== false) {
    // engine dispatch: an explicit 'deepseek' or 'anysearch' pref wins (a
    // DeepSeek pick without a DeepSeek key falls through to the default);
    // otherwise GLM when a key exists (env or browser-configured), AnySearch
    // as the keyless default for everyone else.
    const picked = prefs.searchEngine || SEARCH_ENGINE;
    const deepseekKey = picked === 'deepseek' ? prefs.deepseekKey : '';
    const engine = picked === 'deepseek' ? SEARCH_ENGINE : picked;
    tools.web_search = tool({
      description:
        'ONLY for current events, time-sensitive facts, or specific verifiable claims you cannot answer confidently from your own knowledge. ' +
        'NEVER use for conceptual, definitional, reasoning or creative questions — answer those directly. ' +
        'Results are numbered [1], [2], ... — when you use information from a result, cite it inline as [n]. At most 3 searches per answer.',
      inputSchema: z.object({
        query: z.string().describe(deepseekKey
          ? 'The search query, in the language most likely to find good results. Operators work: site:example.com (several joined with OR), -site:, "exact phrase", -term, lang:en, after:2025 / before:2026-06-01'
          : 'The search query, in the language most likely to find good results'),
      }),
      execute: async ({ query }) => {
        onSearch?.('web_search', query);
        const useAnysearch = engine === 'anysearch' || (!ZHIPU_KEY && !prefs.glm);
        try {
          return pushNumbered(deepseekKey
            ? await deepseekSearchWeb(query, 5, deepseekKey, prefs.question)
            : useAnysearch
              ? await anySearchWeb(query, 5, prefs.anysearchKey || ANYSEARCH_KEY)
              : await zhipuWebSearch(query, 5, engine, ZHIPU_KEY ? null : prefs.glm));
        }
        catch (e) { return `Search failed (${e.message}) — try a different tool or answer from your knowledge.`; }
      },
    });
  }

  if (prefs.scholar !== false) {
    tools.arxiv_search = tool({
      description:
        'Search arXiv for academic papers and preprints (physics, math, CS, ML, stats…). ' +
        'ONLY when the user asks about papers or literature, or a claim genuinely needs a scholarly citation — not for questions you can answer directly. Returns title, authors, abstract, and link, numbered for [n] citations.',
      inputSchema: z.object({
        query: z.string().describe('Search terms — paper title, topic, method, or author. English works best on arXiv.'),
      }),
      execute: async ({ query }) => {
        onSearch?.('arxiv_search', query);
        try { return pushNumbered(await arxivSearch(query)); }
        catch (e) { return `arXiv search failed (${e.message}) — try semantic_scholar or answer from your knowledge.`; }
      },
    });
    tools.semantic_scholar = tool({
      description:
        'Search Semantic Scholar across all scholarly fields — includes citation counts, useful for judging impact and finding published (peer-reviewed) work beyond preprints. Numbered for [n] citations.',
      inputSchema: z.object({
        query: z.string().describe('Search terms — topic, title, or author, in English'),
      }),
      execute: async ({ query }) => {
        onSearch?.('semantic_scholar', query);
        try { return pushNumbered(await semanticScholarSearch(query)); }
        catch (e) { return `Semantic Scholar search failed (${e.message}) — try arxiv_search or answer from your knowledge.`; }
      },
    });
  }

  if (prefs.mcp !== false) {
    for (const { server, tools: ts } of mcpToolsets) {
      for (const [tname, tdef] of Object.entries(ts)) {
        // Provider tool-name rules: [a-zA-Z0-9_-], prefixed to avoid clashes
        const key = `${server}_${tname}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
        tools[key] = {
          ...tdef,
          execute: async (args, opts) => {
            onSearch?.(`mcp:${server}`, `${tname} ${JSON.stringify(args ?? {}).slice(0, 60)}`);
            return tdef.execute(args, opts);
          },
        };
      }
    }
  }

  return Object.keys(tools).length > 0 ? tools : undefined;
}

// ─── Express App ────────────────────────────────────────────────
// Output ceiling for every generation. OpenRouter pre-authorizes the FULL
// requested max_tokens against your balance (65k+ when unspecified), so an
// explicit modest cap is required for small credit balances — and no answer
// in this tool legitimately needs more.
// Only cap output when the operator explicitly asks (env). An imposed cap
// above a model's allowed max makes some upstreams (e.g. Moonshot) reject.
const MAX_OUTPUT_TOKENS = process.env.MAX_OUTPUT_TOKENS ? Number(process.env.MAX_OUTPUT_TOKENS) : undefined;

const app = express();
// This proxy runs on the user's own machine (desktop shell / `npm run server`)
// and can spawn processes — so it must NOT be reachable from the network or
// from arbitrary websites. CORS is restricted to same-origin (desktop shell)
// and localhost dev ports; the listen() call binds loopback only. The hosted
// Worker deployment shares none of this file's process-spawning code.
const ALLOWED_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
// Loopback ONLY by default: opt into LAN exposure explicitly with HOST=0.0.0.0.
const HOST = process.env.HOST || '127.0.0.1';
// CORS does not cover a page that points its own domain at 127.0.0.1 (DNS
// rebinding): the browser then treats its calls as same-origin. The Host
// header still names that domain, so on loopback only this machine's own
// names get through. With HOST set to a network address, which names reach
// the proxy is the person's choice, and nothing is checked.
if (/^(127\.0\.0\.1|localhost|::1)$/i.test(HOST)) {
  const LOCAL_NAME = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
  app.use((req, res, next) => (LOCAL_NAME.test(req.headers.host ?? '') ? next() : res.status(403).json({ error: 'This proxy answers to localhost only' })));
}
app.use(cors({
  origin(origin, cb) {
    // no Origin header = same-origin / curl / server-to-server: allow
    if (!origin || ALLOWED_ORIGIN.test(origin)) return cb(null, true);
    cb(null, false);
  },
}));
app.use(express.json({ limit: '50mb' })); // Support image uploads

// ── agent runtimes and the other agents' session files, when this server
// runs on the person's machine (the desktop shell has its own road; the
// hosted deployment has neither, and answers 404) ──
import { createRequire } from 'node:module';
const localRequire = createRequire(import.meta.url);
let agentsHttp = null;
app.all(/^\/api\/agents\/.*/, async (req, res) => {
  if (!agentsHttp) agentsHttp = localRequire('./runtime/agents/http.cjs').createAgentsHttp({ log: (line) => console.log(line) });
  const handled = await agentsHttp.handle(req, res, req.path.replace(/^\/api/, ''), req.body ?? null);
  if (!handled) res.status(404).json({ error: 'not found' });
});
app.get(/^\/api\/roots(\/.*)?$/, async (req, res) => {
  const handled = await localRequire('./runtime/sessions-fs.cjs').handleSessions(req, res, req.path.replace(/^\/api/, ''));
  if (!handled) res.status(404).json({ error: 'not found' });
});

// PDF text extraction (pdfjs-dist) + page rendering (pdftoppm/poppler)
app.post('/api/pdf-extract', async (req, res) => {
  try {
    const { base64, renderImages = true } = req.body;
    // dpi is coerced to a bounded integer BEFORE it can reach a subprocess.
    // Combined with execFileSync (no shell) below, an injection payload here
    // is impossible — but validating anyway keeps the value sane.
    const dpi = Math.min(300, Math.max(72, Math.round(Number(req.body?.dpi)) || 150));
    if (!base64) return res.status(400).json({ error: 'Missing base64 field' });
    const buffer = Buffer.from(base64, 'base64');
    console.log(`PDF extract: ${buffer.length} bytes, header: ${buffer.slice(0, 5).toString()}`);

    // Save to temp file for pdftoppm
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-'));
    const pdfPath = path.join(tmpDir, 'input.pdf');
    fs.writeFileSync(pdfPath, buffer);

    // 1. Extract text via pdfjs-dist
    let text = '';
    let numPages = 0;
    try {
      const uint8 = new Uint8Array(buffer);
      const doc = await getDocument({ data: uint8, verbosity: 0 }).promise;
      numPages = doc.numPages;
      const pageTexts = [];
      for (let i = 1; i <= numPages; i++) {
        try {
          const page = await doc.getPage(i);
          const content = await page.getTextContent();
          pageTexts.push(content.items.map(item => item.str).join(' '));
        } catch { pageTexts.push(''); }
      }
      text = pageTexts.join('\n\n');
    } catch (textErr) {
      console.warn('pdfjs text extraction failed:', textErr.message);
    }

    // 2. Render pages as images via pdftoppm (poppler) — much better quality
    const pageImages = [];
    if (renderImages && POPPLER_AVAILABLE) {
      try {
        const outPrefix = path.join(tmpDir, 'page');
        // execFileSync (argv array, no shell): the arguments are passed to
        // pdftoppm directly, so no value here can ever be interpreted as a
        // shell command. This is the root fix for the command-injection class.
        execFileSync('pdftoppm', ['-png', '-r', String(dpi), pdfPath, outPrefix], { timeout: 60000 });
        const files = fs.readdirSync(tmpDir).filter(f => f.startsWith('page-') && f.endsWith('.png')).sort();
        for (const f of files) {
          const imgBuf = fs.readFileSync(path.join(tmpDir, f));
          pageImages.push(imgBuf.toString('base64'));
        }
      } catch (renderErr) {
        console.warn('pdftoppm rendering failed:', renderErr.message);
      }
    }

    // Cleanup temp files
    try { fs.rmSync(tmpDir, { recursive: true }); } catch {}

    console.log(`PDF done: ${numPages} pages, ${text.length} chars, ${pageImages.length} images`);
    res.json({
      text,
      numPages,
      images: pageImages.length > 0 ? pageImages : undefined,
      imagesUnavailable: !POPPLER_AVAILABLE || undefined,
    });
  } catch (err) {
    console.error('PDF extract error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Fetch a URL server-side (browsers can't: CORS) and return a TEXT SNAPSHOT
// for a link node. Snapshot semantics: content is captured once, stamped,
// and wrapped as [Link] when it enters context — web drift and prompt
// injection are the threat model here, so no scripts, tags stripped, length
// capped. Basic SSRF guard: http(s) only, no localhost / private ranges.
// The judge (a System One decision endpoint) forwarded: TypeSafe and
// Cloudflare do not answer browsers directly, and a self-hosted
// /v1/systemone may sit on this very machine. The key rides in the request
// and is not kept. Any http(s) target is allowed here — this proxy serves
// one person's own machine.
const BAILIAN_MAAS_HOST_RE = /^[a-z0-9-]+\.[a-z0-9-]+\.maas\.aliyuncs\.com$/i;
const BAILIAN_SYSTEMONE_PATH_RE = /^\/(?:compatible-mode\/)?v1\/systemone$/i;
app.post('/api/judge', async (req, res) => {
  const { url, headers, body } = req.body || {};
  try {
    const parsed = new URL(String(url));
    if (!/^https?:$/.test(parsed.protocol)) throw new Error('Only http(s) URLs are supported');
    const targetUrl = parsed.href;
    // Server-side DASHSCOPE_API_KEY fallback applies ONLY to Bailian's
    // /systemone decision endpoint (never to chat/completions or other paths).
    const isBailianSystemOne = parsed.protocol === 'https:'
      && BAILIAN_MAAS_HOST_RE.test(parsed.hostname)
      && BAILIAN_SYSTEMONE_PATH_RE.test(parsed.pathname);
    const incomingHeaders = headers && typeof headers === 'object' ? { ...headers } : {};
    for (const k of Object.keys(incomingHeaders)) {
      if (k.toLowerCase() === 'authorization') {
        const v = String(incomingHeaders[k] ?? '').trim();
        if (!v || /^Bearer\s*$/i.test(v)) delete incomingHeaders[k];
      }
    }
    const hasAuth = Object.keys(incomingHeaders).some((k) => k.toLowerCase() === 'authorization');
    if (isBailianSystemOne && !hasAuth) {
      if (QWEN_KEY) {
        incomingHeaders.Authorization = `Bearer ${QWEN_KEY}`;
      } else {
        res.status(401).json({ error: 'DASHSCOPE_API_KEY is not configured' });
        return;
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    const onClose = () => { if (!res.writableFinished) controller.abort(); };
    res.on('close', onClose);
    try {
      const r = await fetch(targetUrl, {
        method: 'POST', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', ...incomingHeaders },
        body: JSON.stringify(body ?? {}),
      });
      const text = await r.text();
      res.status(r.status).type('application/json').send(text || '{}');
    } finally {
      clearTimeout(timer);
      res.off('close', onClose);
    }
  } catch (e) {
    if (!res.headersSent) res.status(502).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// Addresses no page snapshot or model probe may reach from here: this host
// itself, the private ranges, link-local and the metadata address, in IPv4,
// IPv6 and IPv4-mapped spellings. new URL() has already turned decimal, octal
// and hex IPv4 forms into dotted ones before a hostname reaches this.
function isDisallowedHost(hostname) {
  const h = String(hostname ?? '').toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h === '0.0.0.0') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const a = Number(v4[1]), b = Number(v4[2]);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (h.startsWith('[') || h.includes(':')) {
    const v6 = h.replace(/^\[|\]$/g, '');
    if (v6 === '::' || v6 === '::1') return true;
    if (v6.startsWith('::ffff:')) {
      const tail = v6.slice(7);
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(tail)) return isDisallowedHost(tail);
      const m = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
      if (!m) return true;
      const n = (parseInt(m[1], 16) << 16) | parseInt(m[2], 16);
      return isDisallowedHost(`${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`);
    }
    return /^(fe[89ab]|fc|fd)/.test(v6);
  }
  return false;
}

// A fetch that follows redirects itself, checking every hop the way the first
// URL was checked: a public host that answers with a redirect to a private
// address stops there.
async function fetchPublic(url, init = {}, hops = 5) {
  let current = new URL(url);
  for (let i = 0; i <= hops; i++) {
    if (!/^https?:$/.test(current.protocol)) throw new Error('Only http(s) URLs are supported');
    if (isDisallowedHost(current.hostname)) throw new Error('Refusing to fetch private addresses');
    const r = await fetch(current.href, { ...init, redirect: 'manual' });
    const location = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && location) {
      if (i === hops) throw new Error('Too many redirects');
      current = new URL(location, current);
      continue;
    }
    return r;
  }
  throw new Error('Too many redirects');
}

app.post('/api/fetch-url', async (req, res) => {
  const { url } = req.body || {};
  try {
    const parsed = new URL(String(url));
    if (!/^https?:$/.test(parsed.protocol)) throw new Error('Only http(s) URLs are supported');
    if (isDisallowedHost(parsed.hostname)) throw new Error('Refusing to fetch private addresses');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const r = await fetchPublic(parsed.href, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ThoughtDAG/0.1; link snapshot)' },
    });
    clearTimeout(timer);
    // "Page responded" distinguishes the TARGET failing from the proxy
    // route itself being absent (stale server → bare Express 404)
    if (!r.ok) throw new Error(`Page responded HTTP ${r.status}`);
    const type = r.headers.get('content-type') || '';
    if (!/text\/html|text\/plain|application\/xhtml/.test(type)) throw new Error(`Unsupported content type: ${type}`);
    const html = (await r.text()).slice(0, 800_000);

    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim();
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<(nav|footer|header|aside)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/[ \t]+/g, ' ')
      .replace(/\s*\n\s*(\s*\n\s*)+/g, '\n\n')
      .trim()
      .slice(0, 15_000);

    // html rides along for the client-side extraction pipeline + the
    // reader's original view; `text` stays as the old-client fallback
    res.json({ title, text, html, fetchedAt: new Date().toISOString() });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Fetch failed' });
  }
});

// List available models
// Connected external tool servers — the UI shows an MCP toggle when non-empty
app.get('/api/tools', (req, res) => {
  res.json({
    mcpServers: mcpToolsets.map(({ server, tools }) => ({
      name: server,
      tools: Object.keys(tools),
    })),
  });
});

function modelsPayload() {
  const models = Object.entries(modelRegistry).map(([id, m]) => ({
    id,
    name: m.name,
    provider: m.provider,
    vision: m.vision,
    ...(m.transport ? { transport: m.transport } : {}),
  }));
  return {
    models,
    default: DEFAULT_MODEL ?? null,
    // capability report: what the door sign may show, what stays hidden
    capabilities: {
      // AnySearch's anonymous tier makes web search keyless on local runs;
      // a GLM key stays the default engine when present.
      webSearch: true,
      searchEngine: ZHIPU_KEY ? (process.env.ZHIPU_SEARCH_ENGINE || 'search_std') : 'anysearch',
      anysearch: true,
      // a DeepSeek key is at hand, so the DeepSeek engine can be picked
      deepseekSearch: !!DEEPSEEK_KEY,
      dashscopeEnv: !!QWEN_KEY,
      scholarSearch: true,
      vision: models.some((m) => m.vision),
    },
  };
}

app.get('/api/models', (req, res) => res.json(modelsPayload()));

// Browser-supplied OpenRouter key: an alternative to .env for people who
// try the app before touching a config file. The key lives in the BROWSER
// (localStorage) and in this process's memory only — never written to disk.
// The frontend re-pushes it on boot, so proxy restarts self-heal. Models
// registered here are tagged runtime:true so a new push replaces them
// without touching .env-registered ones.
// ── Browser-configured providers ─────────────────────────────────
// Any OpenAI-compatible endpoint registers at runtime: OpenRouter, OpenAI,
// DeepSeek, Zhipu, Kimi, a local Ollama, or any custom gateway. Keys live
// in the BROWSER (localStorage) and this process's memory only — never on
// disk. The frontend re-pushes on boot, so proxy restarts self-heal.

const isOpenRouter = (baseURL) => /openrouter\.ai/i.test(String(baseURL));

/** List models from an OpenAI-compatible endpoint (the /models standard).
    Serves the frontend's "fetch model list" step — proxied here because
    the browser would hit CORS on most providers. */
app.post('/api/probe-models', async (req, res) => {
  const { baseURL, apiKey } = req.body ?? {};
  if (!baseURL) { res.status(400).json({ error: 'baseURL required' }); return; }
  try {
    const r = await fetch(`${String(baseURL).replace(/\/$/, '')}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) { res.status(r.status).json({ error: `endpoint answered HTTP ${r.status}` }); return; }
    const body = await r.json();
    const list = Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : [];
    const models = list.map((m) => ({
      // Google's OpenAI-compat layer prefixes ids with "models/" — strip it
      id: (m.id ?? m.name)?.replace?.(/^models\//, ''),
      ...(typeof m.created === 'number' ? { created: m.created } : {}),
      // OpenRouter ships modality metadata; elsewhere vision stays unknown
      ...(m.architecture?.input_modalities ? { vision: m.architecture.input_modalities.includes('image') } : {}),
      // OpenRouter/Moonshot/others publish the window; used for the
      // client-side context budget check before a doomed request is sent
      ...(typeof m.context_length === 'number' ? { contextLength: m.context_length } : {}),
    })).filter((m) => m.id);
    res.json({ models });
  } catch (err) {
    res.status(502).json({ error: `could not reach the endpoint: ${err.message}` });
  }
});

// ── Stateless browser-provider handling ────────────────────────────
// Browser-configured providers are NEVER registered into server memory:
// every generation request carries its own provider set, an overlay
// registry is built per request and forgotten with it. This is what makes
// a shared public deployment safe (no cross-user key leakage) and the
// "your key is never stored" promise literally true — a stateless handler
// has nowhere to put it.

/** Build a per-request registry overlay from browser-supplied providers. */
function providerEntries(providers) {
  const out = {};
  for (const p of (Array.isArray(providers) ? providers : []).slice(0, 12)) {
    const baseURL = String(p.baseURL ?? '').replace(/\/$/, '');
    if (!baseURL) continue;
    const name = String(p.name || 'Custom').slice(0, 40);
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const make = createOpenAICompatible({ name: slug, apiKey: p.apiKey || 'none', baseURL });
    // the SDK reads provider options under the provider's own name, so an
    // OpenRouter gateway named anything else still gets its reasoning stream
    const extra = isOpenRouter(baseURL)
      ? { providerOptions: { [slug]: { reasoning: { enabled: true } } } }
      : {};
    const models = (Array.isArray(p.models) ? p.models : [])
      .map((m) => (typeof m === 'string' ? { id: m } : m))
      .filter((m) => m && m.id).slice(0, 60);
    for (const m of models) {
      if (out[m.id]) continue;
      const shortId = m.id.includes('/') ? m.id.split('/').slice(1).join('/') : m.id;
      out[m.id] = {
        name: `${shortId} (${name})`, provider: name,
        // three states, kept honest: true = send images, false = reroute,
        // undefined = nobody knows — send optimistically and let the
        // client's lazy capability learning record the verdict
        vision: m.vision ?? (openRouterCaps?.has(m.id) ? openRouterCaps.get(m.id).includes('image') : undefined),
        // every browser-configured endpoint speaks the OpenAI-compatible
        // protocol; the slug is also the providerOptions key the SDK reads
        transport: 'compat',
        optionsKey: slug,
        openrouter: isOpenRouter(baseURL),
        model: () => make(m.id), ...extra,
        ...(isOpenRouter(baseURL) ? { online: () => make(`${m.id}:online`) } : {}),
      };
    }
  }
  return out;
}

// OpenRouter's PUBLIC model-capability list — shared metadata, not user
// state; cached so per-request overlays get vision flags without a fetch.
let openRouterCaps = null;
async function loadOpenRouterCaps() {
  if (openRouterCaps) return;
  try {
    const res = await fetch('https://openrouter.ai/api/v1/models');
    const { data } = await res.json();
    openRouterCaps = new Map(data.map((m) => [m.id, m.architecture?.input_modalities ?? []]));
  } catch { /* offline: overlay flags stay conservative */ }
}

/** Stateless echo: the model list this provider set would serve (.env models included). */
async function modelsPayloadFor(providers) {
  if ((providers ?? []).some((p) => isOpenRouter(p?.baseURL))) await loadOpenRouterCaps();
  const overlay = providerEntries(providers);
  const base = modelsPayload();
  const extra = Object.entries(overlay)
    .filter(([id]) => !modelRegistry[id]) // .env wins on collision
    .map(([id, m]) => ({ id, name: m.name, provider: m.provider, vision: m.vision, ...(m.transport ? { transport: m.transport } : {}) }));
  const models = [...base.models, ...extra];
  return {
    ...base,
    models,
    default: base.default ?? extra[0]?.id ?? null,
    capabilities: {
      ...base.capabilities,
      webSearch: base.capabilities.webSearch || Object.values(overlay).some((m) => m.online) || !!findGlmSearch(providers),
      deepseekSearch: !!findDeepSeekKey(providers),
      vision: models.some((m) => m.vision),
    },
  };
}

app.post('/api/runtime-providers', async (req, res) => {
  res.json(await modelsPayloadFor(req.body?.providers));
});

// Legacy single-OpenRouter-key endpoint: a thin shim so keys stored by
// earlier builds keep working until the frontend migrates them.
app.post('/api/runtime-key', async (req, res) => {
  const { key, models } = req.body ?? {};
  if (key) {
    try {
      const probe = await fetch('https://openrouter.ai/api/v1/auth/key', {
        headers: { Authorization: `Bearer ${key}` },
      });
      if (!probe.ok) { res.status(401).json({ error: `key rejected (HTTP ${probe.status})` }); return; }
    } catch (err) {
      res.status(502).json({ error: `could not reach openrouter.ai: ${err.message}` });
      return;
    }
  }
  res.json(await modelsPayloadFor(key ? [{
    name: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1', apiKey: key,
    models: (Array.isArray(models) && models.length > 0 ? models : ['openrouter/auto']),
  }] : []));
});

// Non-streaming endpoint (background summaries)
// Selection and classification calls (`fast: true`) should not think out loud.
// OpenRouter models take a reasoning switch; Zhipu's flash models always think
// ("该模型始终思考，不支持关闭思考") and the provider library exposes no effort
// level, so they keep their defaults.
// The switch is a preference, never a condition: some endpoints refuse it
// ("Reasoning is mandatory for this endpoint", z-ai/glm-5.3-flash and
// openrouter/auto among them, 2026-10-22, answered with HTTP 400), and a fast
// call must not fail where the ordinary call succeeds. A failed quiet request
// is sent again as the ordinary one. Only a rejection of the request itself
// (400, 404, 422) is remembered, so that model's later fast calls go out
// ordinary from the start; a 5xx or a dropped connection says nothing about
// the switch, and the next fast call tries quiet again. The provider's wording
// is never parsed; statuses no request shape can change (the key, the
// balance, the rate) and a caller who left skip the second request.
const quietOptions = (entry) => entry.providerOptions?.openrouter
  ? { ...entry.providerOptions, openrouter: { ...entry.providerOptions.openrouter, reasoning: { enabled: false } } }
  : null;
const quietRefused = new Set();
const UNCHANGEABLE_STATUS = new Set([401, 402, 403, 429]);
const REFUSAL_STATUS = new Set([400, 404, 422]);
const upstreamStatus = (err) => err?.statusCode ?? err?.lastError?.statusCode;
async function generateForBackground(entry, id, args, fast) {
  const quiet = fast && !quietRefused.has(id) ? quietOptions(entry) : null;
  if (!quiet) return generateText({ ...args, providerOptions: entry.providerOptions });
  try {
    return await generateText({ ...args, providerOptions: quiet });
  } catch (err) {
    const status = upstreamStatus(err);
    if (args.abortSignal?.aborted || UNCHANGEABLE_STATUS.has(status)) throw err;
    const out = await generateText({ ...args, providerOptions: entry.providerOptions });
    if (REFUSAL_STATUS.has(status)) {
      quietRefused.add(id);
      console.warn(`[fast] ${id} refused the reasoning switch, its fast calls now go out ordinary: ${err?.message}`);
    }
    return out;
  }
}

app.post('/api/claude', async (req, res) => {
  const { messages, model: modelId, images, providers, fast } = req.body;
  const resolved = resolveModel(modelId || DEFAULT_MODEL, images && images.length > 0, providers);
  if (!resolved) { res.status(503).json({ error: 'No model configured. Add an API key first.' }); return; }
  const { entry, id: actualModelId } = resolved;
  // a caller that gave up (a background call's deadline, a closed page) stops the upstream call with it:
  // nothing would read the answer, and it would still be billed
  const left = new AbortController();
  res.on('close', () => { if (!res.writableFinished) left.abort(); });

  try {
    const prompt = toSdkPrompt(messages, images);
    const { text, usage } = await generateForBackground(entry, actualModelId, {
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      model: entry.model(),
      system: prompt.system,
      messages: prompt.messages,
      abortSignal: left.signal,
    }, fast);
    res.json({ text, usage, model: actualModelId });
  } catch (err) {
    if (left.signal.aborted) return;
    console.error('Generate error:', err);
    res.status(500).json({ error: `[${actualModelId}] ${err.message}` });
  }
});

// SSE streaming endpoint. The model decides on its own which tools to use
// and when; `webSearch: false` / `scholarSearch: false` hide tool groups.
app.post('/api/stream', async (req, res) => {
  const { messages, model: modelId, images, webSearch, scholarSearch, mcpTools, searchEngine, providers, anysearchKey, thinking } = req.body;
  const resolved = resolveModel(modelId || DEFAULT_MODEL, images && images.length > 0, providers);
  if (!resolved) { res.status(503).json({ error: 'No model configured. Add an API key first.' }); return; }
  const { entry, id: actualModelId, reroutedFrom } = resolved;
  // the ask's thinking choice, translated once for this model's transport.
  // A vision stand-in answers differently from the model that was asked, so
  // its provider options stay untouched (the dialect belongs to the asked
  // model, not to whoever reads the images).
  const think = reroutedFrom ? { providerOptions: entry.providerOptions } : thinkingCall(entry, thinking);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

  // a stand-in never works in silence
  if (reroutedFrom) res.write(`data: ${JSON.stringify({ rerouted: { from: reroutedFrom, to: actualModelId } })}\n\n`);

  const sources = [];
  // Tracks how much prose has streamed out since the LAST tool call — the
  // synthesis-fallback trigger. (An opening line before the first search
  // must not count as "the answer".)
  let emittedChars = 0;
  let charsAtLastSearch = 0;

  // No local search key but an OpenRouter model: the gateway's :online
  // variant searches instead — and the web TOOL stands down (never both,
  // that would run two searches for one question). An explicit 'anysearch'
  // or 'deepseek' engine pref keeps the tool loop instead.
  const gatewayOnline = !ZHIPU_KEY && webSearch !== false && !!entry.online && searchEngine !== 'anysearch' && searchEngine !== 'deepseek';
  // The gateway searches without tool pings — the UI would show nothing.
  // One frame up front lets it say "searching the web" and stamp the answer.
  if (gatewayOnline) res.write(`data: ${JSON.stringify({ gatewaySearch: true })}\n\n`);

  const tools = makeTools(
    sources,
    (name, query) => {
      charsAtLastSearch = emittedChars;
      // Progress ping so the UI can show what's being searched
      res.write(`data: ${JSON.stringify({ tool: { name, query } })}\n\n`);
    },
    {
      web: webSearch !== false && !gatewayOnline, scholar: scholarSearch !== false, mcp: mcpTools !== false,
      searchEngine, glm: findGlmSearch(providers), anysearchKey, deepseekKey: findDeepSeekKey(providers),
      // the question that set off the search, which the DeepSeek engine reads to understand a terse query
      question: [...(messages || [])].reverse().find((m) => m.role === 'user')?.content,
    }
  );

  const prompt = toSdkPrompt(messages, images);
  if (tools) {
    // Make sure the model always synthesizes after searching, with citation
    // numbers that match THIS answer's search results (earlier messages in
    // the thread may contain their own [n] citations — those must not
    // continue the numbering).
    const directive = [
      'Tools are AVAILABLE, not mandatory: first decide whether your own knowledge answers the question. Conceptual, definitional, reasoning and creative questions must be answered DIRECTLY, with no tool calls. Search only when the answer depends on current events, specific verifiable facts you are unsure of, or literature citations — or when the user explicitly asks you to look something up.',
      'After using any search tool, you MUST follow up with a complete answer that SYNTHESIZES the results in your own words — analyze and conclude, never just list the results.',
      'Cite sources inline as [n], using EXACTLY the bracket numbers shown in this turn\'s search results (they always start at [1]). Ignore any citation numbers appearing in earlier conversation messages — they refer to different sources.',
      'If the search results are not actually relevant to the question, say so explicitly and answer from your own knowledge instead of forcing citations.',
      'Never end your turn immediately after a search.',
    ].join(' ');
    prompt.system = prompt.system ? `${prompt.system}\n\n${directive}` : directive;
  }

  try {
    const result = streamText({
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      model: gatewayOnline ? entry.online() : entry.model(),
      system: prompt.system,
      messages: prompt.messages,
      ...think,
      tools,
      experimental_transform: smoothStream({ chunking: /[\u3040-\u30ff\u4e00-\u9fff]|\S+\s+/ }),
      stopWhen: stepCountIs(5),
      // Force a synthesis step: from step 4 on, tools are disabled AND the
      // instructions switch to "write the final answer now" — GLM otherwise
      // keeps trying to search and leaks raw <tool_call> text into the answer.
      prepareStep: ({ stepNumber }) =>
        stepNumber >= 3 && tools
          ? {
              activeTools: [],
              instructions:
                (prompt.system ? prompt.system + '\n\n' : '') +
                'The search tool is NO LONGER available. Based on the search results above, write your FINAL synthesized answer now, citing sources as [n]. Do not attempt any further searches and do not emit tool-call syntax.',
            }
          : undefined,
    });

    // Models occasionally leak raw tool-call markup into the text stream
    // (e.g. when they want to search but tools are disabled). Two dialects
    // observed: GLM's "<tool_call>...</tool_call>" and Kimi's
    // "<|tool_calls_section_begin|>...<|tool_call_end|>" token family.
    // Filter both, holding back a possible partial tag at the chunk tail.
    let holdback = '';
    const emitFiltered = (chunk) => {
      let buf = holdback + chunk;
      holdback = '';
      buf = buf
        .replace(/<tool_call>[\s\S]*?<\/tool_call>\n?/g, '')
        // a section swallows the call blocks that have fully arrived
        .replace(/<\|tool_calls_section_begin\|>(?:[\s\S]*?<\|tool_call_end\|>)+(?:<\|tool_calls_section_end\|>)?\n?/g, '')
        // an orphan call block (its section was scrubbed in an earlier chunk)
        .replace(/<\|tool_call_begin\|>[\s\S]*?<\|tool_call_end\|>\n?/g, '')
        // stray single tokens — but never the two openers: unfinished
        // blocks must stay intact in the holdback until their end arrives
        .replace(/<\|tool_call(?!s_section_begin|_begin)[a-z_]*\|>/g, '');
      const open = buf.search(/<tool_call|<\|tool_call/);
      if (open !== -1) {
        holdback = buf.slice(open);
        buf = buf.slice(0, open);
      } else {
        // hold a tail that could be the start of either dialect's opener
        for (let k = Math.min(buf.length, 12); k > 0; k--) {
          const tail = buf.slice(-k);
          if ('<tool_call'.startsWith(tail) || '<|tool_call'.startsWith(tail)) {
            holdback = buf.slice(-k);
            buf = buf.slice(0, -k);
            break;
          }
        }
      }
      if (buf) {
        emittedChars += buf.length;
        res.write(`data: ${JSON.stringify({ text: buf })}\n\n`);
      }
    };

    // fullStream so reasoning models (DeepSeek, Claude thinking, GLM) get
    // their thinking forwarded on its own channel; text keeps the filter.
    for await (const part of result.fullStream) {
      if (part.type === 'text-delta') {
        emitFiltered(part.text);
      } else if (part.type === 'reasoning-delta' && part.text) {
        res.write(`data: ${JSON.stringify({ reasoning: part.text })}\n\n`);
      } else if (part.type === 'error') {
        throw part.error instanceof Error ? part.error : new Error(String(part.errorText ?? part.error));
      }
    }
    if (holdback && !holdback.startsWith('<tool_call')) {
      emittedChars += holdback.length;
      res.write(`data: ${JSON.stringify({ text: holdback })}\n\n`);
    }

    // :online closed with zero text (thinking models most of all): retry
    // once with the plain model so the user always gets an answer.
    if (gatewayOnline && emittedChars === 0) {
      const retry = streamText({
        model: entry.model(), system: prompt.system, messages: prompt.messages,
        ...think,
      });
      for await (const part of retry.fullStream) {
        if (part.type === 'text-delta') { emittedChars += part.text.length; res.write(`data: ${JSON.stringify({ text: part.text })}\n\n`); }
        else if (part.type === 'reasoning-delta' && part.text) res.write(`data: ${JSON.stringify({ reasoning: part.text })}\n\n`);
      }
    }

    // Deterministic synthesis fallback: if the model searched but wrote
    // almost nothing AFTER its last search (an opening "I'll look that up"
    // before the search doesn't count), run one tool-free pass that can
    // only answer.
    if (sources.length > 0 && emittedChars - charsAtLastSearch < 200) {
      const numbered = sources
        .map((r, i) => `[${i + 1}] ${r.title}${r.authors ? ` — ${r.authors}` : ''}${r.date ? ` (${r.date})` : ''}\n${r.url ?? ''}\n${r.content}`)
        .join('\n\n');
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      const synth = streamText({
      maxOutputTokens: MAX_OUTPUT_TOKENS,
        model: entry.model(),
        system: prompt.system,
        messages: [
          ...prompt.messages,
          {
            role: 'user',
            content:
              `Search results:\n\n${numbered}\n\n` +
              `Based on these results and your own knowledge, write the final synthesized answer to my previous question` +
              `${lastUser ? ` ("${String(lastUser.content).slice(0, 200)}")` : ''}. ` +
              'Analyze rather than list; cite sources inline as [n] using the numbers above; if the results are not relevant, say so and answer from your own knowledge.',
          },
        ],
        ...think,
      });
      for await (const part of synth.fullStream) {
        if (part.type === 'text-delta') res.write(`data: ${JSON.stringify({ text: part.text })}\n\n`);
        else if (part.type === 'reasoning-delta' && part.text) res.write(`data: ${JSON.stringify({ reasoning: part.text })}\n\n`);
      }
    }

    if (emittedChars === 0) {
      const fr = await result.finishReason.catch(() => 'unknown');
      res.write(`data: ${JSON.stringify({ error: `Model produced no text (finish: ${fr}, model: ${actualModelId}${gatewayOnline ? ' via :online' : ''})` })}\n\n`);
    }
    if (sources.length > 0) {
      res.write(`data: ${JSON.stringify({ sources })}\n\n`);
    }

    const usage = await result.totalUsage;
    if (usage) {
      res.write(`data: ${JSON.stringify({ usage })}\n\n`);
    }

    res.write('data: [DONE]\n\n');
    res.end();
  } catch (err) {
    console.error('Stream error:', err);
    // The vision stand-in failed (its window is usually far smaller than
    // the chosen model's): retry ONCE with the original model, images
    // replaced by their companion text — which is already in the context.
    if (reroutedFrom) {
      try {
        const original = resolveModel(reroutedFrom, false, providers);
        if (original) {
          res.write(`data: ${JSON.stringify({ imageFallback: { model: reroutedFrom } })}\n\n`);
          const plainPrompt = toSdkPrompt(messages);
          const rescue = streamText({
            maxOutputTokens: MAX_OUTPUT_TOKENS,
            model: original.entry.model(),
            system: plainPrompt.system,
            messages: plainPrompt.messages,
            ...thinkingCall(original.entry, thinking),
          });
          for await (const part of rescue.fullStream) {
            if (part.type === 'text-delta') res.write(`data: ${JSON.stringify({ text: part.text })}\n\n`);
            else if (part.type === 'reasoning-delta' && part.text) res.write(`data: ${JSON.stringify({ reasoning: part.text })}\n\n`);
            else if (part.type === 'error') throw part.error instanceof Error ? part.error : new Error(String(part.errorText ?? part.error));
          }
          const usage = await rescue.totalUsage.catch(() => null);
          if (usage) res.write(`data: ${JSON.stringify({ usage })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
      } catch (rescueErr) {
        console.error('Image-fallback rescue failed:', rescueErr);
        err = rescueErr;
      }
    }
    let message = err.message || 'LLM request failed';
    if (/context.{0,20}(length|window)|maximum.{0,20}tokens|too (long|many tokens)|input.{0,10}too large|max_new_tokens|input validation error/i.test(message)) {
      message = `Context exceeds the window of the model that actually ran (${actualModelId}). Prune upstream: collapse nodes to summaries, archive dead ends, or switch a reference edge back to quote depth. (${message})`;
    } else {
      message = `[${actualModelId}] ${message}`;
    }
    res.write(`data: ${JSON.stringify({ error: message })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  }
});

// ── Sign in with OpenRouter, desktop flow ──
// The desktop shell sends the consent page to the SYSTEM browser (the user
// is already signed in there); the callback lands here on the bundled local
// server, and the app polls the code out. One-time read, loopback only —
// the PKCE verifier and the minted key never pass through this file.
let orOauthCode = null;
app.get('/oauth/openrouter', (req, res) => {
  orOauthCode = typeof req.query.code === 'string' ? req.query.code : null;
  res.type('html').send(`<!doctype html><meta charset="utf-8"><title>ThoughtDAG</title>
<body style="font-family:system-ui;display:grid;place-items:center;height:100vh;margin:0;background:#FAF9F7;color:#1f1d1a">
<div style="text-align:center;line-height:1.7"><div style="font-size:40px">✓</div>
<h2 style="margin:8px 0 4px">授权完成 · Authorized</h2>
<p style="color:#6b6558">回到 ThoughtDAG 应用即可，本页可以关闭。<br/>Return to the ThoughtDAG app; this tab can be closed.</p></div>`);
});
app.get('/oauth/openrouter/code', (_req, res) => {
  res.json({ code: orOauthCode });
  orOauthCode = null;
});

// Desktop shell: serve the built app from the SAME origin as the API.
// The production bundle uses relative /api/* paths (API_BASE=''), so the
// same dist that runs on the Workers deployment runs here unchanged —
// one bundle, three hosts (worker, browser+proxy, desktop shell).
if (process.env.SERVE_DIST) {
  const distDir = process.env.SERVE_DIST;
  app.use(express.static(distDir));
  // SPA fallback (Express 5: middleware, not a '*' route)
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
    res.sendFile('index.html', { root: distDir });
  });
}

// Loopback ONLY by default (HOST, read where the Host check is set up): this
// process can spawn subprocesses, so it must never be reachable from the
// network unless the person sets HOST=0.0.0.0 understanding the risk.
app.listen(PORT, HOST, () => {
  console.log(`ThoughtDAG proxy (Vercel AI SDK) running on http://localhost:${PORT}`);
  console.log(`Models: ${Object.keys(modelRegistry).join(', ')}`);
  if (!Object.values(modelRegistry).some((m) => m.vision)) {
    console.warn('⚠ No vision model configured — image understanding & auto-extraction are disabled. Add a vision-capable key (free tier: ZHIPU_API_KEY → glm-4v-flash).');
  }
});
