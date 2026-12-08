// ThoughtDAG public-deployment proxy — Cloudflare Pages Functions.
//
// The DEMO twin of server.mjs: same wire protocol, radically narrower
// trust model. There is NO .env here by design — every generation request
// carries the visitor's own provider set (stateless BYOK, see server.mjs
// providerEntries), a per-request registry is built and forgotten with
// the response. Nothing is stored: no keys, no content, no users.
//
// Deliberately absent vs the local proxy: web search (would spend the
// operator's search-API key), MCP (local-machine feature), PDF extraction
// (needs poppler; the frontend degrades gracefully), .env providers.
// Scholarly search stays — arXiv / Semantic Scholar are free public APIs.

import { streamText, generateText, tool, stepCountIs } from 'ai';
import { z } from 'zod';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

// No output cap is sent: providers apply their own defaults, and a cap
// larger than a model's allowed max makes some upstreams reject outright.
const isOpenRouter = (baseURL) => /openrouter\.ai/i.test(String(baseURL));

// ── per-request provider registry (mirror of server.mjs providerEntries) ──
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
        // three states (mirror of server.mjs): false reroutes, undefined
        // ships images optimistically for the client's capability learning
        name: `${shortId} (${name})`, provider: name, vision: m.vision,
        // browser-configured endpoints all speak the OpenAI-compatible
        // protocol; the slug is the providerOptions key the SDK reads
        transport: 'compat',
        optionsKey: slug,
        openrouter: isOpenRouter(baseURL),
        model: () => make(m.id), ...extra,
        // OpenRouter's :online variant makes the GATEWAY search the web —
        // same key, no extra configuration
        ...(isOpenRouter(baseURL) ? { online: () => make(`${m.id}:online`) } : {}),
      };
    }
  }
  return out;
}

function resolveModel(modelId, hasImages, providers) {
  const reg = providerEntries(providers);
  const pickedId = reg[modelId] ? modelId : Object.keys(reg)[0];
  const entry = reg[pickedId];
  if (!entry) return null;
  // vision reroute carries its provenance (mirror of server.mjs) — only a
  // DECLARED text-only model reroutes; unknown ships images optimistically
  if (hasImages && entry.vision === false) {
    const found = Object.entries(reg).find(([, m]) => m.vision);
    if (found) return { entry: found[1], id: found[0], reroutedFrom: pickedId };
  }
  return { entry, id: pickedId };
}

// ── prompt assembly (mirror of server.mjs) ──
function baseDirective() {
  return [
    `Current date: ${new Date().toISOString().slice(0, 10)}.`,
    'Respond in the language of the latest user message unless asked otherwise.',
    'Bracketed markers such as [Note], [Reference: …], [Link snapshot: …], [Important]…[/Important] and [Stale: …] are provenance labels attached to your context by the canvas. Use them to judge where information came from and how much to trust it; never repeat the markers themselves in your answer.',
  ].join(' ');
}

function toSdkPrompt(messages, images) {
  const systemParts = [];
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'system') { systemParts.push(m.content); continue; }
    const isLastUser = i === messages.length - 1 && m.role === 'user';
    if (isLastUser && images && images.length > 0) {
      out.push({
        role: 'user',
        content: [
          { type: 'text', text: m.content },
          ...images.map((img) => ({ type: 'file', data: img.data, mediaType: img.mimeType || 'image/png' })),
        ],
      });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return { system: [baseDirective(), ...systemParts].join('\n\n'), messages: out };
}

// ── web search via a GLM key (mirror of server.mjs) ──────────────────
// Non-OpenRouter models get web search when the user has ALSO connected a
// GLM interface (Zhipu or Z.ai — a free key suffices): that key powers the
// provider's web_search endpoint as the engine, stateless like everything
// else here (the key arrives with the request and is forgotten with it).
const GLM_BASES = ['open.bigmodel.cn', 'api.z.ai'];
function findGlmSearch(providers) {
  for (const p of Array.isArray(providers) ? providers : []) {
    const base = String(p.baseURL ?? '');
    if (p.apiKey && GLM_BASES.some((h) => base.includes(h))) {
      return { key: p.apiKey, endpoint: `${base.replace(/\/$/, '')}/web_search` };
    }
  }
  return null;
}
const SEARCH_BLOCKED = [
  'doc88.com', 'docin.com', 'book118.com', 'renrendoc.com', 'taodocs.com',
  'wenku.baidu.com', 'zhidao.baidu.com', 'baijiahao.baidu.com',
  'wenwen.sogou.com', 'zhihu.com', '360doc.com', 'docs.qq.com', 'jianshu.com',
];
const isBlockedUrl = (url) => {
  try { const h = new URL(url).hostname; return SEARCH_BLOCKED.some((d) => h === d || h.endsWith(`.${d}`)); }
  catch { return false; }
};
async function glmWebSearch(glm, query, count = 5) {
  const r = await fetch(glm.endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${glm.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ search_engine: 'search_std', search_query: query, count: Math.min(count * 2, 10) }),
  });
  if (!r.ok) throw new Error(`web_search HTTP ${r.status}`);
  const data = await r.json();
  return (data.search_result || [])
    .filter((x) => !isBlockedUrl(x.link))
    .slice(0, count)
    .map((x) => ({ title: x.title, url: x.link, content: (x.content || '').slice(0, 600), media: x.media, date: x.publish_date }));
}

// ── AnySearch (mirror of server.mjs, but key REQUIRED here) ─────────
// Anonymous AnySearch is per-client-IP; proxied through the worker every
// user would share one egress IP, so the hosted app only offers this
// engine when the user brings their own (free-signup) key — stateless,
// arriving with the request and forgotten with it.
async function anySearchWeb(key, query, count = 5) {
  const r = await fetch('https://api.anysearch.com/v1/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, max_results: Math.min(count * 2, 10) }),
    signal: AbortSignal.timeout(30000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.code !== 0) {
    const code = data?.data?.error_code || data?.error_code || '';
    if (String(code).includes('quota')) throw new Error('search quota used up for today');
    throw new Error(data?.message || `anysearch HTTP ${r.status}`);
  }
  return (data.data?.results || [])
    .filter((x) => !isBlockedUrl(x.url))
    .slice(0, count)
    .map((x) => ({ title: x.title || x.url, url: x.url, content: (x.snippet || x.content || '').slice(0, 600), date: x.date || undefined }));
}

// ── scholarly search (free public APIs — mirror of server.mjs) ──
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

function makeTools(sources, onSearch, prefs = {}) {
  const pushNumbered = (results) => {
    const start = sources.length;
    sources.push(...results);
    if (results.length === 0) return 'No results found.';
    return results
      .map((r, i) => `[${start + i + 1}] ${r.title}${r.authors ? ` — ${r.authors}` : ''}${r.date ? ` (${r.date})` : ''}\n${r.url ?? ''}\n${r.content}`)
      .join('\n\n');
  };
  const tools = {};
  if (prefs.web && (prefs.glm || prefs.anysearchKey)) {
    tools.web_search = tool({
      description:
        'ONLY for current events, time-sensitive facts, or specific verifiable claims you cannot answer confidently from your own knowledge. ' +
        'NEVER use for conceptual, definitional, reasoning or creative questions — answer those directly. ' +
        'Results are numbered [1], [2], ... — when you use information from a result, cite it inline as [n]. At most 3 searches per answer.',
      inputSchema: z.object({
        query: z.string().describe('The search query, in the language most likely to find good results'),
      }),
      execute: async ({ query }) => {
        onSearch?.('web_search', query);
        const useAnysearch = prefs.anysearchKey && (prefs.searchEngine === 'anysearch' || !prefs.glm);
        try {
          return pushNumbered(useAnysearch
            ? await anySearchWeb(prefs.anysearchKey, query)
            : await glmWebSearch(prefs.glm, query));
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
      inputSchema: z.object({ query: z.string().describe('Search terms — paper title, topic, method, or author. English works best on arXiv.') }),
      execute: async ({ query }) => {
        onSearch?.('arxiv_search', query);
        try { return pushNumbered(await arxivSearch(query)); }
        catch (e) { return `arXiv search failed (${e.message}) — try semantic_scholar or answer from your knowledge.`; }
      },
    });
    tools.semantic_scholar = tool({
      description:
        'Search Semantic Scholar across all scholarly fields — includes citation counts, useful for judging impact and finding published (peer-reviewed) work beyond preprints. Numbered for [n] citations.',
      inputSchema: z.object({ query: z.string().describe('Search terms — topic, title, or author, in English') }),
      execute: async ({ query }) => {
        onSearch?.('semantic_scholar', query);
        try { return pushNumbered(await semanticScholarSearch(query)); }
        catch (e) { return `Semantic Scholar search failed (${e.message}) — try arxiv_search or answer from your knowledge.`; }
      },
    });
  }
  return Object.keys(tools).length > 0 ? tools : undefined;
}

// ── routes ──
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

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

// Mirror of server.mjs (thinkingCall, compatible lanes only): the client
// sends the body fields its thinking choice resolved to. OpenRouter reads
// thinking from `reasoning` alone; any other endpoint gets the body as
// written, with the effort passed as reasoningEffort because the SDK writes
// reasoning_effort itself after spreading the options.
const OPENROUTER_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);
function openRouterReasoning(thinking, body) {
  if (body.reasoning && typeof body.reasoning === 'object' && !Array.isArray(body.reasoning)) return { reasoning: body.reasoning };
  if (thinking.mode === 'off') return { reasoning: { effort: 'none' } };
  const level = thinking.level === 'max' ? 'xhigh' : thinking.level;
  return { reasoning: OPENROUTER_EFFORTS.has(level) ? { effort: level } : { enabled: true } };
}
function thinkingProviderOptions(entry, thinking) {
  const base = entry.providerOptions;
  if (!thinking || !entry.optionsKey || !thinking.body) return base;
  const body = thinkingBody(thinking.body);
  if (Object.keys(body).length === 0) return base;
  const key = entry.optionsKey;
  const add = (patch) => ({ ...base, [key]: { ...(base?.[key] ?? {}), ...patch } });
  if (entry.openrouter) return add(openRouterReasoning(thinking, body));
  const { reasoning_effort: effort, ...rest } = body;
  return add(typeof effort === 'string' ? { ...rest, reasoningEffort: effort } : rest);
}

async function handleStream(body) {
  const { messages, model: modelId, images, webSearch, scholarSearch, searchEngine, anysearchKey, providers, thinking } = body;
  const resolved = resolveModel(modelId, images && images.length > 0, providers);
  if (!resolved) return json({ error: 'No model configured. Add an API key first.' }, 503);
  const { entry, id: actualModelId, reroutedFrom } = resolved;
  // a vision stand-in answers for another model: the thinking fields belong
  // to the model that was asked (mirror of server.mjs)
  const providerOptions = reroutedFrom ? entry.providerOptions : thinkingProviderOptions(entry, thinking);

  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const write = (obj) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
      // Batched delta forwarding. Workers get a small per-request CPU
      // allowance; heavy thinking models (Kimi, GLM) emit thousands of tiny
      // reasoning deltas and a per-delta stringify+enqueue burns through it —
      // the runtime then kills the stream mid-thought with no error frame.
      // Coalescing to a few writes per second is invisible client-side.
      let pendingKind = null;
      let pending = '';
      let lastFlush = 0;
      const flushBuf = () => {
        if (!pending) return;
        write(pendingKind === 'text' ? { text: pending } : { reasoning: pending });
        pending = '';
      };
      const push = (kind, chunk) => {
        if (pendingKind !== kind) { flushBuf(); pendingKind = kind; }
        pending += chunk;
        const now = Date.now();
        if (now - lastFlush >= 250 || pending.length >= 4096) { lastFlush = now; flushBuf(); }
      };
      const sources = [];
      let emittedChars = 0;
      let charsAtLastSearch = 0;
      if (reroutedFrom) write({ rerouted: { from: reroutedFrom, to: actualModelId } });
      const useOnline = webSearch !== false && !!entry.online;
      // OpenRouter models search through the gateway's :online variant; for
      // every other model a connected GLM key powers the web_search tool.
      // Never both — that would run two searches for one question.
      const glm = useOnline ? null : findGlmSearch(providers);
      const tools = makeTools(sources, (name, query) => {
        charsAtLastSearch = emittedChars;
        flushBuf();
        write({ tool: { name, query } });
      }, { scholar: scholarSearch !== false, web: webSearch !== false, glm, searchEngine, anysearchKey: useOnline ? null : anysearchKey });
      const prompt = toSdkPrompt(messages, images);
      if (tools) {
        const directive = [
          'Tools are AVAILABLE, not mandatory: first decide whether your own knowledge answers the question. Conceptual, definitional, reasoning and creative questions must be answered DIRECTLY, with no tool calls. Search only when the answer depends on current events, specific verifiable facts you are unsure of, or literature citations — or when the user explicitly asks you to look something up.',
          'After using any search tool, you MUST follow up with a complete answer that SYNTHESIZES the results in your own words — analyze and conclude, never just list the results.',
          "Cite sources inline as [n], using EXACTLY the bracket numbers shown in this turn's search results (they always start at [1]). Ignore any citation numbers appearing in earlier conversation messages — they refer to different sources.",
          'If the search results are not actually relevant to the question, say so explicitly and answer from your own knowledge instead of forcing citations.',
          'Never end your turn immediately after a search.',
        ].join(' ');
        prompt.system = prompt.system ? `${prompt.system}\n\n${directive}` : directive;
      }

      try {
        const result = streamText({
          model: useOnline ? entry.online() : entry.model(),
          system: prompt.system,
          messages: prompt.messages,
          providerOptions,
          tools,
          // No smoothStream here: its per-word re-chunking multiplies the
          // delta count ~10\u00d7 \u2014 pure CPU cost on Workers with no upside once
          // deltas are batched anyway.
          stopWhen: stepCountIs(5),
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

        // <tool_call> leak filter (mirror of server.mjs)
        let holdback = '';
        const emitFiltered = (chunk) => {
          let buf = holdback + chunk;
          holdback = '';
          buf = buf.replace(/<tool_call>[\s\S]*?<\/tool_call>\n?/g, '');
          const open = buf.search(/<tool_call/);
          if (open !== -1) { holdback = buf.slice(open); buf = buf.slice(0, open); }
          else {
            for (let k = Math.min(buf.length, 10); k > 0; k--) {
              if ('<tool_call'.startsWith(buf.slice(-k))) { holdback = buf.slice(-k); buf = buf.slice(0, -k); break; }
            }
          }
          if (buf) { emittedChars += buf.length; push('text', buf); }
        };

        for await (const part of result.fullStream) {
          if (part.type === 'text-delta') emitFiltered(part.text);
          else if (part.type === 'reasoning-delta' && part.text) push('reasoning', part.text);
          else if (part.type === 'error') throw part.error instanceof Error ? part.error : new Error(String(part.errorText ?? part.error));
        }
        if (holdback && !holdback.startsWith('<tool_call')) { emittedChars += holdback.length; push('text', holdback); }
        flushBuf();

        // :online sometimes closes with zero text (thinking models most of
        // all) — retry once with the plain model so the visitor always gets
        // an answer; the search just silently didn't happen this turn.
        if (useOnline && emittedChars === 0) {
          const retry = streamText({
            model: entry.model(), system: prompt.system, messages: prompt.messages,
            providerOptions,
          });
          for await (const part of retry.fullStream) {
            if (part.type === 'text-delta') { emittedChars += part.text.length; push('text', part.text); }
            else if (part.type === 'reasoning-delta' && part.text) push('reasoning', part.text);
            else if (part.type === 'error') throw part.error instanceof Error ? part.error : new Error(String(part.errorText ?? part.error));
          }
          flushBuf();
        }

        // synthesis fallback: searched but wrote almost nothing after it
        if (sources.length > 0 && emittedChars - charsAtLastSearch < 200) {
          const numbered = sources
            .map((r, i) => `[${i + 1}] ${r.title}${r.authors ? ` — ${r.authors}` : ''}${r.date ? ` (${r.date})` : ''}\n${r.url ?? ''}\n${r.content}`)
            .join('\n\n');
          const lastUser = [...messages].reverse().find((m) => m.role === 'user');
          const synth = streamText({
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
            providerOptions,
          });
          for await (const part of synth.fullStream) {
            if (part.type === 'text-delta') push('text', part.text);
            else if (part.type === 'reasoning-delta' && part.text) push('reasoning', part.text);
          }
          flushBuf();
        }

        if (emittedChars === 0) {
          // Still nothing after the fallback: surface WHY (finish reason is
          // the diagnosis: 'length' = token budget, 'content-filter', ...)
          const fr = await result.finishReason.catch(() => 'unknown');
          write({ error: `Model produced no text (finish: ${fr}, model: ${actualModelId}${useOnline ? ' via :online' : ''})` });
        }
        if (sources.length > 0) write({ sources });
        const usage = await result.totalUsage;
        if (usage) write({ usage });
        controller.enqueue(enc.encode('data: [DONE]\n\n'));
      } catch (err) {
        flushBuf(); // deliver whatever was buffered before the failure
        let failure = err;
        if (reroutedFrom) {
          // the vision stand-in failed (usually a far smaller window):
          // one rescue pass with the original model, companion text only
          try {
            const original = resolveModel(reroutedFrom, false, providers);
            if (original) {
              write({ imageFallback: { model: reroutedFrom } });
              const plainPrompt = toSdkPrompt(messages);
              const rescue = streamText({
                model: original.entry.model(),
                system: plainPrompt.system,
                messages: plainPrompt.messages,
                providerOptions: thinkingProviderOptions(original.entry, thinking),
              });
              for await (const part of rescue.fullStream) {
                if (part.type === 'text-delta') push('text', part.text);
                else if (part.type === 'reasoning-delta' && part.text) push('reasoning', part.text);
                else if (part.type === 'error') throw part.error instanceof Error ? part.error : new Error(String(part.errorText ?? part.error));
              }
              flushBuf();
              const usage = await rescue.totalUsage.catch(() => null);
              if (usage) write({ usage });
              controller.enqueue(enc.encode('data: [DONE]\n\n'));
              controller.close();
              return;
            }
          } catch (rescueErr) {
            failure = rescueErr;
          }
        }
        let message = failure?.message || 'LLM request failed';
        if (/context.{0,20}(length|window)|maximum.{0,20}tokens|too (long|many tokens)|input.{0,10}too large|max_new_tokens|input validation error/i.test(message)) {
          message = `Context exceeds the window of the model that actually ran (${actualModelId}). Prune upstream: collapse nodes to summaries, archive dead ends, or switch a reference edge back to quote depth. (${message})`;
        } else {
          message = `[${actualModelId}] ${message}`;
        }
        write({ error: message });
        controller.enqueue(enc.encode('data: [DONE]\n\n'));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
  });
}

async function handleClaude(body) {
  const { messages, model: modelId, images, providers } = body;
  const resolved = resolveModel(modelId, images && images.length > 0, providers);
  if (!resolved) return json({ error: 'No model configured. Add an API key first.' }, 503);
  const { entry, id: actualModelId } = resolved;
  try {
    const prompt = toSdkPrompt(messages, images);
    const result = await generateText({
      model: entry.model(),
      system: prompt.system,
      messages: prompt.messages,
      providerOptions: entry.providerOptions,
    });
    // the model that answered: an id this proxy does not know falls back to its first model (as server.mjs reports it)
    return json({ text: result.text, model: actualModelId });
  } catch (err) {
    return json({ error: `[${actualModelId}] ${err?.message || 'LLM request failed'}` }, 502);
  }
}

async function handleProbeModels(body) {
  const { baseURL, apiKey } = body ?? {};
  if (!baseURL) return json({ error: 'baseURL required' }, 400);
  // the hosted proxy probes public https endpoints only: it is unauthenticated, and a local runtime is reached from the desktop app, not from here
  let target;
  try { target = new URL(String(baseURL)); } catch { return json({ error: 'baseURL must be an https URL' }, 400); }
  if (target.protocol !== 'https:' || isDisallowedHost(target.hostname)) return json({ error: 'baseURL must be a public https URL' }, 400);
  try {
    const r = await fetch(`${String(baseURL).replace(/\/$/, '')}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return json({ error: `endpoint answered HTTP ${r.status}` }, r.status);
    const data = await r.json();
    const list = Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : [];
    const models = list.map((m) => ({
      // Google's OpenAI-compat layer prefixes ids with "models/" — strip it
      id: (m.id ?? m.name)?.replace?.(/^models\//, ''),
      ...(typeof m.created === 'number' ? { created: m.created } : {}),
      ...(m.architecture?.input_modalities ? { vision: m.architecture.input_modalities.includes('image') } : {}),
      ...(typeof m.context_length === 'number' ? { contextLength: m.context_length } : {}),
    })).filter((m) => m.id);
    return json({ models });
  } catch (err) {
    return json({ error: `could not reach the endpoint: ${err.message}` }, 502);
  }
}

function modelsPayloadFor(providers, anysearchKey) {
  const overlay = providerEntries(providers);
  const models = Object.entries(overlay).map(([id, m]) => ({ id, name: m.name, provider: m.provider, vision: m.vision, ...(m.transport ? { transport: m.transport } : {}) }));
  return {
    models,
    default: models[0]?.id ?? null,
    capabilities: {
      // Web search exists when EITHER an OpenRouter interface (gateway
      // :online) or a GLM interface (its key doubles as the search engine
      // for every other model) is connected.
      webSearch: Object.values(overlay).some((m) => m.online) || !!findGlmSearch(providers) || !!anysearchKey,
      searchEngine: Object.values(overlay).some((m) => m.online) ? 'openrouter-online'
        : findGlmSearch(providers) ? 'glm-tools'
        : anysearchKey ? 'anysearch' : 'glm-tools',
      anysearch: !!anysearchKey,
      scholarSearch: true,
      vision: models.some((m) => m.vision),
    },
  };
}

// The judge forwarded for the hosted app: only the known decision
// endpoints, never an arbitrary URL (this proxy is public).
// For Bailian workspace hosts (*.maas.aliyuncs.com), restrict forwarding to
// the System One decision path so this proxy cannot be used as a general LLM relay.
const JUDGE_HOSTS = new Set(['api.typesafe.ai', 'api.cloudflare.com', 'openrouter.ai']);
const BAILIAN_MAAS_HOST_RE = /^[a-z0-9-]+\.[a-z0-9-]+\.maas\.aliyuncs\.com$/i;
const BAILIAN_SYSTEMONE_PATH_RE = /^\/(?:compatible-mode\/)?v1\/systemone$/i;
const isAllowedJudgeUrl = (parsed) => (
  parsed.protocol === 'https:'
  && (
    JUDGE_HOSTS.has(parsed.hostname)
    || (BAILIAN_MAAS_HOST_RE.test(parsed.hostname) && BAILIAN_SYSTEMONE_PATH_RE.test(parsed.pathname))
  )
);
async function handleJudge(body) {
  const { url, headers, body: payload } = body || {};
  try {
    const parsed = new URL(String(url));
    if (!isAllowedJudgeUrl(parsed)) throw new Error('This endpoint is not one the hosted proxy forwards to');
    const incomingHeaders = headers && typeof headers === 'object' ? { ...headers } : {};
    for (const k of Object.keys(incomingHeaders)) {
      if (k.toLowerCase() === 'authorization') {
        const v = String(incomingHeaders[k] ?? '').trim();
        if (!v || /^Bearer\s*$/i.test(v)) delete incomingHeaders[k];
      }
    }
    const r = await fetch(parsed.href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...incomingHeaders },
      body: JSON.stringify(payload ?? {}),
      signal: AbortSignal.timeout(60000),
    });
    const text = await r.text();
    return new Response(text || '{}', { status: r.status, headers: { 'Content-Type': 'application/json' } });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
}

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

async function handleFetchUrl(body) {
  const { url } = body || {};
  try {
    const parsed = new URL(String(url));
    if (!/^https?:$/.test(parsed.protocol)) throw new Error('Only http(s) URLs are supported');
    if (isDisallowedHost(parsed.hostname)) throw new Error('Refusing to fetch private addresses');
    const r = await fetchPublic(parsed.href, {
      signal: AbortSignal.timeout(15000),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ThoughtDAG/0.1; link snapshot)' },
    });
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
    return json({ title, text, html, fetchedAt: new Date().toISOString() });
  } catch (err) {
    return json({ error: err.message || 'Fetch failed' }, 400);
  }
}

export async function onRequest({ request, params }) {
  const path = '/' + (Array.isArray(params.path) ? params.path.join('/') : params.path ?? '');
  const method = request.method;

  if (method === 'GET' && path === '/models') return json(modelsPayloadFor([]));
  if (method === 'GET' && path === '/tools') return json({ mcpServers: [] });

  if (method !== 'POST') return json({ error: 'Not found' }, 404);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }

  switch (path) {
    case '/stream': return handleStream(body);
    case '/claude': return handleClaude(body);
    case '/probe-models': return handleProbeModels(body);
    case '/runtime-providers': return json(modelsPayloadFor(body?.providers, body?.anysearchKey));
    case '/runtime-key': return json(modelsPayloadFor(body?.key ? [{
      name: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1', apiKey: body.key,
      models: (Array.isArray(body.models) && body.models.length > 0 ? body.models : ['openrouter/auto']).map((id) => (typeof id === 'string' ? { id } : id)),
    }] : []));
    case '/fetch-url': return handleFetchUrl(body);
    case '/judge': return handleJudge(body);
    case '/pdf-extract': return json({ error: 'PDF extraction runs on the local proxy only — the file still attaches; text extraction is skipped on the demo deployment.' }, 501);
    default: return json({ error: 'Not found' }, 404);
  }
}
