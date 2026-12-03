import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed = null;
      try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = null; }
      resolve({ raw, parsed });
    });
  });
}

function buildJudgeContent(body, opts = {}) {
  const text = JSON.stringify(body ?? {});
  const lc = text.toLowerCase();

  // Direct /systemone-style payload { state, questions }
  if (body?.questions && typeof body.questions === 'object') {
    const answers = {};
    for (const [k, q] of Object.entries(body.questions)) {
      if (q?.type === 'noul') answers[k] = { type: 'noul', noul: k === 'urgent' ? 0.92 : 0.85 };
      else if (q?.type === 'choice') {
        const keys = Object.keys(q.criteria ?? { a: '1', b: '2' });
        const probs = Object.fromEntries(keys.map((key, idx) => [key, idx === 0 ? 0.8 : 0.2 / Math.max(1, keys.length - 1)]));
        answers[k] = { type: 'choice', choice: keys[0], probabilities: probs, confidence: 0.8 };
      } else if (q?.type === 'score') {
        const n = Array.isArray(q.criteria) ? q.criteria.length : 4;
        const probs = Object.fromEntries(Array.from({ length: n }, (_, i) => [String(i), i === n - 1 ? 0.7 : 0.3 / Math.max(1, n - 1)]));
        answers[k] = { type: 'score', score: n - 1, probabilities: probs, confidence: 0.75 };
      }
    }
    return { systemone: { model: body.model || 'qwen-plus', answers } };
  }

  // Self-test: urgent + department
  if (lc.includes('urgent') && lc.includes('department')) {
    return {
      json: {
        urgent: { noul: 0.92 },
        department: { choice: 'billing', probabilities: { billing: 0.85, technical: 0.10, other: 0.05 } },
      },
      topToken: 'billing',
      topLogprobs: [
        { token: 'billing', logprob: -0.16 },
        { token: 'technical', logprob: -2.30 },
        { token: 'other', logprob: -3.00 },
      ],
    };
  }

  // Takeaway: kind + conclusive
  if (lc.includes('conclusive') && (lc.includes('ruleout') || lc.includes('decision') || lc.includes('pivot'))) {
    const kind = opts.takeawayKind || 'decision';
    const probs = { ruleout: 0.04, decision: 0.04, pivot: 0.04, open: 0.04, insight: 0.04 };
    probs[kind] = 0.84;
    return {
      json: {
        kind: { choice: kind, probabilities: probs },
        conclusive: { probabilities: { '0': 0.02, '1': 0.08, '2': 0.25, '3': 0.65 } },
      },
      topToken: kind,
      topLogprobs: Object.entries(probs).map(([token, p]) => ({ token, logprob: Math.log(Math.max(p, 1e-6)) })),
    };
  }

  // Memory: durable + category + stated + covers
  if (lc.includes('durable') && lc.includes('category') && lc.includes('covers')) {
    return {
      json: {
        durable: { noul: opts.durable ?? 0.88 },
        category: { choice: 'preference', probabilities: { preference: 0.82, identity: 0.08, project: 0.05, none: 0.05 } },
        stated: { noul: opts.stated ?? 0.86 },
        covers: { choice: 'none', probabilities: { none: 0.95 } },
      },
      topToken: 'preference',
      topLogprobs: [{ token: 'preference', logprob: -0.2 }, { token: 'none', logprob: -3.0 }],
    };
  }

  // Staleness: n0..nK with upstream_changes
  if (lc.includes('upstream_changes')) {
    const noulVal = opts.staleNoul ?? 0.91;
    return {
      json: { n0: { noul: noulVal }, n1: { noul: noulVal }, n2: { noul: noulVal } },
      topToken: 'true',
      topLogprobs: [{ token: 'true', logprob: -0.1 }, { token: 'false', logprob: -2.4 }],
    };
  }

  // Detail query
  if (lc.includes('"detail"') || lc.includes('specific detail')) {
    return {
      json: { detail: { noul: 0.86 } },
      topToken: 'true',
      topLogprobs: [{ token: 'true', logprob: -0.15 }, { token: 'false', logprob: -2.0 }],
    };
  }

  // Generic single-question fallback
  return {
    json: { urgent: { noul: 0.8 }, n0: { noul: 0.8 }, detail: { noul: 0.8 } },
    topToken: '0.8',
    topLogprobs: [{ token: '0.8', logprob: -0.2 }],
  };
}

function buildUnnormalizedContent(body) {
  const lc = JSON.stringify(body ?? {}).toLowerCase();
  if (lc.includes('durable') && lc.includes('category') && lc.includes('covers')) {
    return {
      durable: { noul: 1.8 },
      category: { choice: 'preference', probabilities: { preference: 3, identity: -1, project: 1, none: 'bad' } },
      stated: { noul: -0.4 },
      covers: { choice: 'none', probabilities: { none: 5 } },
    };
  }
  if (lc.includes('conclusive') && (lc.includes('ruleout') || lc.includes('decision') || lc.includes('pivot'))) {
    return {
      kind: { choice: 'decision', probabilities: { decision: 3, insight: 1, ruleout: -2, pivot: 0, open: 'invalid' } },
      conclusive: { probabilities: { '0': -1, '1': 2, '2': 4, '3': 2 } },
    };
  }
  return {
    urgent: { noul: 1.8 },
    department: { choice: 'billing', probabilities: { billing: 3, technical: -1, other: 'NaN' } },
  };
}

export async function createMockDashScopeServer() {
  let mode = 'ok';
  let opts = {};
  const requests = [];

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      });
      res.end();
      return;
    }

    const { raw, parsed } = await readJsonBody(req);
    requests.push({
      timestamp: Date.now(),
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: parsed,
      rawBody: raw,
    });

    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Content-Type': 'application/json; charset=utf-8',
    };

    if (req.url?.endsWith('/models') && req.method === 'GET') {
      res.writeHead(200, cors);
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'qwen-plus', object: 'model' },
          { id: 'qwen-turbo', object: 'model' },
        ],
      }));
      return;
    }

    if (mode === 'timeout_8500ms') {
      await new Promise((r) => setTimeout(r, 8500));
      if (res.writableEnded || req.destroyed) return;
    }

    if (mode === '401') {
      res.writeHead(401, cors);
      res.end(JSON.stringify({
        error: { message: 'Invalid API-key provided.', type: 'invalid_request_error', code: 'InvalidApiKey' },
      }));
      return;
    }
    if (mode === '429') {
      res.writeHead(429, cors);
      res.end(JSON.stringify({
        error: { message: 'Rate limit exceeded.', type: 'rate_limit_error', code: 'Throttling' },
      }));
      return;
    }
    if (mode === '502') {
      res.writeHead(502, cors);
      res.end(JSON.stringify({ error: { message: 'Bad Gateway' } }));
      return;
    }
    if (mode === 'malformed_json') {
      res.writeHead(200, cors);
      res.end('<html>502 Bad Gateway</html>');
      return;
    }
    if (mode === 'empty_choices') {
      res.writeHead(200, cors);
      res.end(JSON.stringify({ id: 'chatcmpl-empty', object: 'chat.completion', choices: [] }));
      return;
    }
    if (mode === 'prose_non_json') {
      res.writeHead(200, cors);
      res.end(JSON.stringify({
        id: 'chatcmpl-prose',
        object: 'chat.completion',
        model: parsed?.model || 'qwen-plus',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Sure! Here is my opinion without JSON.' }, finish_reason: 'stop' }],
      }));
      return;
    }

    if (mode === 'unnormalized_probs') {
      const payload = buildUnnormalizedContent(parsed);
      res.writeHead(200, cors);
      res.end(JSON.stringify({
        id: 'chatcmpl-unnorm',
        object: 'chat.completion',
        model: parsed?.model || 'qwen-plus',
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(payload) }, finish_reason: 'stop' }],
      }));
      return;
    }

    const built = buildJudgeContent(parsed, opts);
    if (built.systemone) {
      res.writeHead(200, cors);
      res.end(JSON.stringify(built.systemone));
      return;
    }

    res.writeHead(200, cors);
    res.end(JSON.stringify({
      id: `chatcmpl-mock-dashscope-${requests.length}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: parsed?.model || 'qwen-plus',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: JSON.stringify(built.json) },
          finish_reason: 'stop',
          logprobs: {
            content: [
              {
                token: built.topToken,
                logprob: built.topLogprobs[0]?.logprob ?? -0.1,
                top_logprobs: built.topLogprobs,
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 110, completion_tokens: 28, total_tokens: 138 },
    }));
  });

  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    rootUrl: `http://127.0.0.1:${port}`,
    requests,
    setMode: (m, nextOpts = {}) => { mode = m; opts = { ...opts, ...nextOpts }; },
    setOpts: (nextOpts) => { opts = { ...opts, ...nextOpts }; },
    resetRequests: () => { requests.length = 0; },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

export async function attachDashScopeInterceptor(page, mockServer, { simulateCorsBlock = false } = {}) {
  await page.route(/https:\/\/dashscope(-intl)?\.aliyuncs\.com\/.*/i, async (route) => {
    if (simulateCorsBlock) {
      await route.abort('failed');
      return;
    }
    const req = route.request();
    const urlObj = new URL(req.url());
    const target = `${mockServer.rootUrl}${urlObj.pathname}${urlObj.search}`;
    const res = await fetch(target, {
      method: req.method(),
      headers: req.headers(),
      body: req.postData() ?? undefined,
    });
    const text = await res.text();
    await route.fulfill({
      status: res.status,
      contentType: res.headers.get('content-type') || 'application/json',
      body: text,
    });
  });

  await page.route('**/api/judge', async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') {
      await route.continue();
      return;
    }
    let payload = null;
    try { payload = req.postDataJSON(); } catch { payload = null; }
    if (payload && typeof payload.url === 'string' && /dashscope(-intl)?\.aliyuncs\.com/i.test(payload.url)) {
      const targetUrl = new URL(payload.url);
      const suffix = targetUrl.pathname.replace(/^\/compatible-mode\/v1/, '') + targetUrl.search;
      const rewritten = {
        ...payload,
        url: `${mockServer.baseUrl}${suffix.startsWith('/') ? '' : '/'}${suffix}`,
      };
      await route.continue({ postData: JSON.stringify(rewritten) });
      return;
    }
    await route.continue();
  });
}

export async function createMockChatLlmServer() {
  const requests = [];
  let skipSummary = false;
  let nextResponse =
    'This is a detailed architectural response from the mock chat model covering trade-offs, experimental setup, latency bounds, memory overhead, and final recommendations. '.repeat(5);

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      });
      res.end();
      return;
    }

    const { raw, parsed } = await readJsonBody(req);
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: parsed, raw });

    if (req.url?.endsWith('/models') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({
        object: 'list',
        data: [{ id: 'mock-chat-model', object: 'model', created: 1796292000 }],
      }));
      return;
    }

    const bodyText = JSON.stringify(parsed ?? {});
    const isSummaryCall = bodyText.includes('TAG | topic | takeaway') || bodyText.includes('Compress the above exchange');
    const isLadderCall = bodyText.includes('Compress this step for a map plaque')
      || (bodyText.includes('takeaway') && bodyText.includes('evidence'));
    const content = (skipSummary && (isLadderCall || isSummaryCall))
      ? ''
      : isLadderCall
        ? JSON.stringify({
            move: 'DECISION',
            topic: 'Mock analysis',
            takeaway: 'Mock analysis confirms architecture choice',
            reason: 'Trade-offs and latency bounds support this choice.',
            evidence: [0, 1],
          })
        : isSummaryCall
          ? 'DECISION | Mock analysis | Confirmed architecture choice'
          : nextResponse;

    if (parsed?.stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Access-Control-Allow-Origin': '*',
      });
      const chunks = content === ''
        ? ['']
        : (() => {
            const words = content.split(' ');
            const mid = Math.ceil(words.length / 2);
            return [words.slice(0, mid).join(' ') + ' ', words.slice(mid).join(' ')];
          })();
      for (const delta of chunks) {
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-mock-stream',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: parsed?.model || 'mock-chat-model',
          choices: [{ index: 0, delta: { role: 'assistant', content: delta }, finish_reason: null }],
        })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-mock-stream',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: parsed?.model || 'mock-chat-model',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 40, completion_tokens: 60, total_tokens: 100 },
      })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({
      id: 'chatcmpl-mock-sync',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: parsed?.model || 'mock-chat-model',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 40, completion_tokens: 60, total_tokens: 100 },
    }));
  });

  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    setNextResponse: (text) => { nextResponse = text; },
    setSkipSummary: (flag) => { skipSummary = !!flag; },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

export function createMockAgyBin(binDir, {
  tracePath = path.join(binDir, 'agy-trace.jsonl'),
  configPath = path.join(binDir, 'agy-config.json'),
} = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const defaultConfig = {
    scenario: 'normal',
    conversationId: 'conv-agy-001',
    childPidPath: path.join(binDir, 'agy-child-pid.txt'),
    models: [
      { slug: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
      { slug: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
      { slug: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { slug: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
    ],
  };
  fs.writeFileSync(configPath, JSON.stringify(defaultConfig, null, 2));

  const agyPath = path.join(binDir, 'agy');
  const script = `#!${process.execPath}
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const TRACE = ${JSON.stringify(tracePath)};
const CONFIG_PATH = ${JSON.stringify(configPath)};

function loadCfg() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); }
  catch { return { scenario: 'normal', conversationId: 'conv-agy-001', models: [] }; }
}

const argv = process.argv.slice(2);
const cfg = loadCfg();
const scenario = process.env.MOCK_AGY_SCENARIO || cfg.scenario || 'normal';

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    const chunks = [];
    let resolved = false;
    const finish = () => {
      if (resolved) return;
      resolved = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    process.stdin.on('data', (d) => chunks.push(d));
    process.stdin.on('end', finish);
    setTimeout(finish, 250);
  });
}

(async () => {
  const isRun = argv[0] !== '--version' && argv[0] !== '--help' && argv[0] !== 'models';
  const stdin = isRun ? await readStdin() : '';

  fs.appendFileSync(TRACE, JSON.stringify({
    timestamp: Date.now(),
    argv,
    cwd: process.cwd(),
    stdin,
    scenario,
    envKeys: Object.keys(process.env).sort(),
  }) + '\\n');

  if (argv.includes('--version')) {
    process.stdout.write('1.5.23\\n');
    process.exit(0);
  }

  if (argv.includes('--help')) {
    process.stdout.write([
      'Usage: agy [options] [command]',
      'Options:',
      '  --add-dir <dir>',
      '  --agent <name>',
      '  -c, --continue',
      '  --conversation <id>',
      '  --dangerously-skip-permissions',
      '  --disable-slash-commands',
      '  --effort <level>',
      '  --input-format <format>',
      '  --json-schema <file>',
      '  --mode <mode>',
      '  --model <model>',
      '  --output-format <format>',
      '  -p, --print <prompt>',
      '  --print-timeout <duration>',
      '  --settings <json>',
      'Commands:',
      '  models',
      '  agents',
      '  conversations',
      '  usage',
    ].join('\\n') + '\\n');
    process.exit(0);
  }

  if (argv[0] === 'models') {
    process.stderr.write('Fetching available models...\\n');
    if (scenario === 'unauth_models') {
      process.stderr.write('Not logged in. Please authenticate via agy acp --login\\n');
      process.exit(1);
    }
    for (const m of (cfg.models || [])) {
      process.stdout.write(m.slug + '\\t' + m.name + '\\n');
    }
    process.exit(0);
  }

  const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? (argv[idx + 1] ?? '') : '';
  };

  const convArg = getArg('--conversation') || getArg('-r') || getArg('--resume');
  const convId = convArg || cfg.conversationId || 'conv-agy-001';
  const model = getArg('--model') || 'gemini-4-neon-low';

  if (scenario === 'stderr_noise_bad_stdout') {
    process.stderr.write('\\r⠋ Connecting to runtime...\\nWARN: transient diagnostic message\\n');
    out({ event: 'init', init: { conversation_id: convId, model, agent: 'default', tools: ['view_file'] } });
    process.stdout.write('\\n');
    process.stdout.write('NOT_JSON_NOISE_LINE_SHOULD_NOT_CRASH\\n');
    out({ event: 'step_update', step_update: { step_index: 0, step_type: 'model_response', state: 'streaming', text_delta: 'Recovered cleanly.' } });
    out({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Recovered cleanly.', duration_seconds: 0.2, num_turns: 1 } });
    process.exit(0);
  }

  if (scenario === 'exit0_error_status') {
    out({ event: 'init', init: { conversation_id: convId, model, agent: 'default', tools: [] } });
    out({ event: 'step_update', step_update: { step_index: 0, step_type: 'model_response', state: 'streaming', text_delta: 'Partial incomplete output ' } });
    out({ event: 'result', result: { conversation_id: convId, status: 'ERROR', error: 'Network stream interrupted mid-turn', response: 'Partial incomplete output ', duration_seconds: 0.4, num_turns: 1 } });
    process.exit(0);
  }

  if (scenario === 'exit1_success_status') {
    out({ event: 'init', init: { conversation_id: convId, model, agent: 'default', tools: [] } });
    out({ event: 'step_update', step_update: { step_index: 0, step_type: 'model_response', state: 'streaming', text_delta: 'Claimed ok before crash' } });
    out({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Claimed ok before crash', duration_seconds: 0.3, num_turns: 1 } });
    process.exit(1);
  }

  if (scenario === 'no_result_event') {
    out({ event: 'init', init: { conversation_id: convId, model, agent: 'default', tools: [] } });
    out({ event: 'step_update', step_update: { step_index: 0, step_type: 'model_response', state: 'streaming', text_delta: 'Truncated before result' } });
    process.exit(0);
  }

  if (scenario === 'slow_stream' || scenario === 'spawn_child_sleep') {
    let sleeper = null;
    if (scenario === 'spawn_child_sleep') {
      sleeper = spawn('sleep', ['60'], { stdio: 'ignore' });
      if (cfg.childPidPath && sleeper.pid) {
        fs.writeFileSync(cfg.childPidPath, String(sleeper.pid));
      }
    }
    out({ event: 'init', init: { conversation_id: convId, model, agent: 'default', tools: ['view_file'] } });
    let tick = 0;
    const iv = setInterval(() => {
      tick++;
      out({ event: 'step_update', step_update: { step_index: 0, step_type: 'model_response', state: 'streaming', text_delta: 'chunk-' + tick + ' ' } });
      if (tick >= 200) {
        clearInterval(iv);
        if (sleeper) { try { sleeper.kill('SIGTERM'); } catch {} }
        out({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'finished', duration_seconds: 10 } });
        process.exit(0);
      }
    }, 80);
    process.on('SIGTERM', () => {
      clearInterval(iv);
      if (sleeper) { try { sleeper.kill('SIGKILL'); } catch {} }
      process.exit(143);
    });
    return;
  }

  // Normal (and multi-turn / slash / large prompt) scenario
  let promptText = getArg('-p') || getArg('--print') || getArg('--prompt') || '';
  if (!promptText && stdin) {
    try {
      const parsedIn = JSON.parse(stdin.trim().split('\\n')[0]);
      promptText = parsedIn?.message?.content || parsedIn?.prompt || stdin;
    } catch {
      promptText = stdin;
    }
  }
  const replyText = cfg.replyText
    || (convArg
      ? ('Resumed conversation ' + convArg + ' reply: ' + promptText.slice(0, 80))
      : ('Mock agy response for: ' + promptText.slice(0, 80) + ' — ' + 'Detailed analysis segment. '.repeat(25)));

  out({ event: 'init', init: { conversation_id: convId, model, agent: 'default', tools: ['view_file', 'grep_search'] } });
  out({ event: 'step_update', step_update: { step_index: 0, step_type: 'thinking', state: 'streaming', thinking_delta: 'Inspecting project entrypoints...' } });
  out({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool_call', state: 'running', tool_info: { call_id: 'tc-1', name: 'view_file', args: { path: 'README.md' } } } });
  out({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool_call', state: 'completed', tool_info: { call_id: 'tc-1', name: 'view_file', result: 'ok', is_error: false } } });
  const half = Math.ceil(replyText.length / 2);
  out({ event: 'step_update', step_update: { step_index: 2, step_type: 'model_response', state: 'streaming', text_delta: replyText.slice(0, half) } });
  out({ event: 'step_update', step_update: { step_index: 2, step_type: 'model_response', state: 'streaming', text_delta: replyText.slice(half) } });
  out({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: replyText, duration_seconds: 0.4, num_turns: 1, usage: { input_tokens: 64, output_tokens: 42 } } });
  process.exit(0);
})();
`;

  fs.writeFileSync(agyPath, script, 'utf8');
  fs.chmodSync(agyPath, 0o755);

  const readTrace = () => {
    if (!fs.existsSync(tracePath)) return [];
    return fs.readFileSync(tracePath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  return {
    agyPath,
    tracePath,
    configPath,
    childPidPath: defaultConfig.childPidPath,
    setConfig: (patch) => {
      const cur = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      fs.writeFileSync(configPath, JSON.stringify({ ...cur, ...patch }, null, 2));
    },
    readTrace,
    clearTrace: () => {
      if (fs.existsSync(tracePath)) fs.unlinkSync(tracePath);
    },
  };
}
