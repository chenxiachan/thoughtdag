// Antigravity CLI (`agy`) as an agent runtime via the Agent Client Protocol
// (ACP) over stdio JSON-RPC (`agy acp --stdio`).
//
// Each turn launches an isolated `agy acp --stdio` process inside `req.cwd`,
// creates or resumes (`session/load`) a conversation, sets model/mode, streams
// thoughts/text/tool updates, and bridges `session/request_permission`
// interactively to ThoughtDAG's node approval cards via `question` / `answer()`.
// Same 6-method contract and event kinds as the other runtimes.
'use strict';

const { spawn, execFile } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { snapshotDir, diffSnapshots } = require('./fs-diff.cjs');

const fsp = fs.promises;
const { locate, childEnv: envWith } = require('./where.cjs');

const EXTRA_HOMES = [path.join(os.homedir(), '.local', 'bin')];
// Antigravity CLI truncates very large single user prompts from the tail.
// Offload oversized prompts to .thoughtdag/materials/ below 120 KiB so the
// full question and recent conversation always arrive intact while the agent
// reads materials on demand.
const INLINE_PROMPT_LIMIT = 120 * 1024;
const INLINE_ATTACHMENT_MAX = 4096;
const INLINE_FALLBACK_HEAD = 16 * 1024;
const INLINE_FALLBACK_TAIL = 92 * 1024;
const MODELS_TIMEOUT_MS = 15000;
const DEFAULT_MODEL_TIMEOUT_MS = 5000;
const RPC_SETUP_TIMEOUT_MS = 30000;

let located = null;
const findAgy = () => (located ??= locate('agy', EXTRA_HOMES));
const childEnv = () => envWith(EXTRA_HOMES);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_ANY_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SAFE_CONV_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const validUuid = (v) => {
  const s = typeof v === 'string' ? v.trim() : '';
  return UUID_RE.test(s) ? s : null;
};

const safeSessionId = (v) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s || s.includes('..')) return null;
  return SAFE_CONV_ID_RE.test(s) ? s : null;
};

// Take the LAST UUID in a path in case a parent directory carries one of its own.
const sessionIdOf = (sessionPath) => {
  const all = String(sessionPath ?? '').match(UUID_ANY_RE);
  return all && all.length ? all[all.length - 1] : null;
};

const BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
function sessionFilePath(sessionId) {
  const id = validUuid(sessionId);
  if (!id) return null;
  return path.join(BRAIN_DIR, id, '.system_generated', 'logs', 'transcript.jsonl');
}
function sessionFileSync(sessionId) {
  const p = sessionFilePath(sessionId);
  if (!p) return null;
  try { return fs.existsSync(p) ? p : null; } catch { return null; }
}
async function sessionFileFor(sessionId) {
  const p = sessionFilePath(sessionId);
  if (!p) return null;
  return (await fsp.access(p).then(() => true, () => false)) ? p : null;
}

// Strip ANSI escape sequences and spinner carriage returns from stderr.
function cleanErrorText(raw) {
  const s = String(raw || '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
  const parts = s.split(/[\r\n]+/).map((x) => x.trim()).filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    const line = parts[i].replace(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*/, '').trim();
    if (line && !/^Fetching available models/i.test(line)) return line.slice(0, 300);
  }
  return '';
}

function execFileAsync(bin, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    });
  });
}

function parseModelsStdout(stdout) {
  const out = [];
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const tab = line.indexOf('\t');
    const id = (tab >= 0 ? line.slice(0, tab) : line).trim();
    if (!id || /\s/.test(id)) continue;
    const name = (tab >= 0 ? line.slice(tab + 1) : id).trim() || id;
    out.push({
      provider: 'agy',
      id,
      name,
      reasoning: true,
      vision: true,
      efforts: [],
      defaultEffort: null,
    });
  }
  return out;
}

/** Read `<cwd>/.thoughtdag/guard.json` and map to ACP CLI flags + mode. */
async function guardConfigFor(cwd) {
  let mode = 'ask';
  let allow = [];
  try {
    const raw = JSON.parse(await fsp.readFile(path.join(cwd, '.thoughtdag', 'guard.json'), 'utf8'));
    if (raw?.mode === 'allow' || raw?.mode === 'auto') mode = raw.mode;
    if (Array.isArray(raw?.allow)) {
      allow = raw.allow.filter((d) => typeof d === 'string' && path.isAbsolute(d)).slice(0, 100);
    }
  } catch { /* default to ask */ }

  const args = ['acp', '--stdio'];
  if (mode === 'allow') args.push('--dangerously-skip-permissions');
  else args.push('--sandbox');

  for (const dir of allow) args.push('--add-dir', dir);
  return { mode, allow, args };
}

const IMAGE_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

async function materializeImages(cwd, runId, images) {
  if (!Array.isArray(images) || images.length === 0) return [];
  const valid = images.filter((img) => img && typeof img.data === 'string' && img.data.length > 0).slice(0, 20);
  if (valid.length === 0) return [];
  const dir = path.join(cwd, '.thoughtdag', 'materials');
  await fsp.mkdir(dir, { recursive: true });
  const prefix = `agy-image-${runId.slice(0, 8)}`;
  const written = [];
  for (let i = 0; i < valid.length; i++) {
    const img = valid[i];
    const ext = IMAGE_EXT[String(img.mimeType || '').toLowerCase()] ?? '.png';
    const dest = path.join(dir, `${prefix}-${i + 1}${ext}`);
    await fsp.writeFile(dest, Buffer.from(img.data, 'base64'));
    written.push({ path: dest, data: img.data, mimeType: String(img.mimeType || 'image/png') });
  }
  return written;
}

function sliceUtf8Head(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

function sliceUtf8Tail(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString('utf8');
}

function countLines(str) {
  let n = 1;
  for (let i = 0; i < str.length; i++) if (str.charCodeAt(i) === 10) n++;
  return n;
}

const OFFLOADABLE_HEADER_RE = /^\[user\]\n(\[(?:PDF:|File:|Link snapshot:|Image:|Execution record)[^\n]*)/;

/**
 * When a compiled prompt exceeds Antigravity CLI's safe inline ceiling (~120 KiB),
 * write the complete untruncated prompt to `.thoughtdag/materials/agy-context-<id>.md`
 * and compact the inline copy so the user's question and conversation turns never get
 * silently truncated.
 */
async function compactOversizedPrompt(cwd, runId, prompt) {
  const totalBytes = Buffer.byteLength(prompt, 'utf8');
  if (totalBytes <= INLINE_PROMPT_LIMIT) return prompt;

  const materialsDir = path.join(cwd, '.thoughtdag', 'materials');
  await fsp.mkdir(materialsDir, { recursive: true });
  const contextPath = path.join(materialsDir, `agy-context-${runId.slice(0, 8)}.md`);
  await fsp.writeFile(contextPath, prompt, 'utf8');

  const boundaryRe = /\n\n(?=\[(?:user|assistant)\]\n|The canvas's materials are also on disk|\[Attached images saved on disk)/g;
  const boundaries = [0];
  let m;
  while ((m = boundaryRe.exec(prompt)) !== null) {
    boundaries.push(m.index + 2);
  }
  const attachedIdx = prompt.lastIndexOf('\n\n[Attached images saved on disk');
  const searchEnd = attachedIdx >= 0 ? attachedIdx : prompt.length;
  const finalSep = prompt.lastIndexOf('\n\n---\n\n', searchEnd);
  if (finalSep > 0) boundaries.push(finalSep + 2);
  boundaries.push(prompt.length);
  const uniq = [...new Set(boundaries)].sort((a, b) => a - b);

  let offloadedCount = 0;
  let lineCursor = 1;
  let prevEnd = 0;
  const rebuilt = [];
  for (let i = 0; i < uniq.length - 1; i++) {
    const start = uniq[i];
    const end = uniq[i + 1];
    if (start > prevEnd) {
      const gap = prompt.slice(prevEnd, start);
      rebuilt.push(gap);
      lineCursor += countLines(gap) - 1;
    }
    const seg = prompt.slice(start, end);
    const trailing = seg.match(/\n+$/)?.[0] ?? '';
    const body = trailing ? seg.slice(0, seg.length - trailing.length) : seg;
    const contentEndLine = lineCursor + countLines(body) - 1;
    const hdr = OFFLOADABLE_HEADER_RE.exec(body);
    const segBytes = Buffer.byteLength(body, 'utf8');
    if (hdr && segBytes > INLINE_ATTACHMENT_MAX) {
      offloadedCount++;
      const headerLine = hdr[1].slice(0, 200);
      const kb = (segBytes / 1024).toFixed(1);
      rebuilt.push(
        `[user]\n${headerLine}\n[Omitted ${kb} KB from inline message to stay under Antigravity CLI's ~192 KB single-message limit. Full extracted text is saved in ${contextPath} (lines ${lineCursor}-${contentEndLine}); original files are in ${materialsDir}. Use view_file or grep_search to read as needed.]${trailing}`,
      );
    } else {
      rebuilt.push(seg);
    }
    lineCursor += countLines(seg) - 1;
    prevEnd = end;
  }

  let compact = rebuilt.join('');
  if (offloadedCount > 0) {
    compact = `[Note: ${offloadedCount} large inlined material block(s) from this canvas were offloaded to stay under Antigravity CLI's per-message limit. Full untruncated context (${(totalBytes / 1024).toFixed(1)} KB): ${contextPath} | Original files: ${materialsDir}]\n\n${compact}`;
  }

  if (Buffer.byteLength(compact, 'utf8') <= INLINE_PROMPT_LIMIT) {
    return compact;
  }

  const totalLines = countLines(prompt);
  const head = sliceUtf8Head(compact, INLINE_FALLBACK_HEAD);
  const tail = sliceUtf8Tail(compact, INLINE_FALLBACK_TAIL);
  const notice = `\n\n[... Middle portion omitted to stay under Antigravity CLI's ~192 KB single-message limit. The COMPLETE untruncated prompt (${(totalBytes / 1024).toFixed(1)} KB, ${totalLines} lines) is saved at ${contextPath}; original attachments are in ${materialsDir}. Use view_file or grep_search to inspect any earlier turns or documents. ...]\n\n`;
  return head + notice + tail;
}

function killTree(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => { try { proc.kill(); } catch { /* gone */ } });
    } catch {
      try { proc.kill(); } catch { /* gone */ }
    }
    return;
  }
  try {
    process.kill(-proc.pid, 'SIGTERM');
  } catch {
    try { proc.kill('SIGTERM'); } catch { /* gone */ }
  }
  const force = setTimeout(() => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {
      try { proc.kill('SIGKILL'); } catch { /* gone */ }
    }
  }, 3500);
  force.unref?.();
  proc.once('exit', () => clearTimeout(force));
}

function writeJson(proc, obj) {
  try {
    if (!proc?.stdin || proc.stdin.destroyed || proc.stdin.writableEnded) return false;
    proc.stdin.write(JSON.stringify(obj) + '\n');
    return true;
  } catch {
    return false;
  }
}

function extractAcpText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (content.type === 'text' && typeof content.text === 'string') return content.text;
  if (content.content && typeof content.content === 'object') return extractAcpText(content.content);
  if (Array.isArray(content)) {
    return content.map(extractAcpText).filter(Boolean).join('\n');
  }
  return '';
}

function extractAcpToolOutcome(u) {
  const rawOut = u.rawOutput && typeof u.rawOutput === 'object' ? u.rawOutput : null;
  const errObj = rawOut?.error ?? u.error;
  const errText = typeof errObj === 'string'
    ? errObj
    : (typeof errObj?.message === 'string' ? errObj.message : undefined);
  const nonEmptyErrText = typeof errText === 'string' && errText.trim() ? errText.trim() : undefined;
  const hasErrorObj = !!errObj && (
    typeof errObj === 'string'
      ? errObj.trim().length > 0
      : (typeof errObj === 'object'
        ? Object.values(errObj).some((v) => (typeof v === 'string' ? v.trim().length > 0 : Boolean(v)))
        : Boolean(errObj))
  );
  const badExitCode = typeof rawOut?.exit_code === 'number' && rawOut.exit_code !== 0;
  const isError = u.status === 'failed'
    || u.status === 'error'
    || u.status === 'cancelled'
    || hasErrorObj
    || !!rawOut?.is_error
    || badExitCode;

  const contentText = extractAcpText(u.content);
  const rawRes = nonEmptyErrText
    ?? (isError && hasErrorObj && errObj && typeof errObj === 'object' ? errObj : undefined)
    ?? (typeof rawOut?.output === 'string' && rawOut.output.trim() ? rawOut.output : undefined)
    ?? (typeof rawOut?.result === 'string' && rawOut.result.trim() ? rawOut.result : undefined)
    ?? (contentText.trim() ? contentText : undefined)
    ?? (rawOut && typeof rawOut === 'object' && Object.keys(rawOut).length > 0 ? rawOut : '');

  const result = typeof rawRes === 'string' ? rawRes.slice(0, 4000) : JSON.stringify(rawRes).slice(0, 4000);
  return { isError, result };
}

function summarizeToolLine(tc) {
  const input = (tc?.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : null)
    ?? (tc?.args && typeof tc.args === 'object' ? tc.args : null)
    ?? {};
  const candidate = input.CommandLine
    ?? input.command
    ?? input.cmd
    ?? input.AbsolutePath
    ?? input.TargetFile
    ?? input.DirectoryPath
    ?? input.SearchPath
    ?? input.path
    ?? input.file_path
    ?? input.Url
    ?? input.url
    ?? tc?.title;
  if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().slice(0, 400);
  const s = JSON.stringify(input);
  return s && s !== '{}' ? s.slice(0, 240) : String(tc?.name || 'tool');
}

function createAgyRuntime({ log, locateBin } = {}) {
  const say = log || (() => {});
  const lookup = typeof locateBin === 'function' ? locateBin : findAgy;
  const runs = new Map(); // runId → state
  let binPromise = null;
  const bin = () => {
    if (!binPromise) {
      binPromise = Promise.resolve(lookup()).then((r) => {
        if (!r?.path) {
          if (lookup === findAgy) located = null;
          binPromise = null;
        }
        return r?.path ?? null;
      });
    }
    return binPromise;
  };
  const searched = async () => (await lookup())?.searched ?? [];

  return {
    available: () => bin(),

    async models() {
      const b = await bin();
      if (!b) return { installed: false, models: [], default: null, searched: await searched() };

      const [modelsRes, defaultRes] = await Promise.allSettled([
        execFileAsync(b, ['models'], { env: childEnv(), timeout: MODELS_TIMEOUT_MS, maxBuffer: 1 << 20 }),
        execFileAsync(b, ['-p', '/model', '--output-format', 'json'], { env: childEnv(), timeout: DEFAULT_MODEL_TIMEOUT_MS, maxBuffer: 1 << 16 }),
      ]);

      if (modelsRes.status === 'rejected') {
        const err = modelsRes.reason;
        const msg = cleanErrorText(err?.stderr) || cleanErrorText(err?.message) || 'agy models failed';
        return { installed: true, models: [], default: null, error: msg };
      }

      const models = parseModelsStdout(modelsRes.value.stdout);
      if (models.length === 0) {
        const msg = cleanErrorText(modelsRes.value.stderr) || 'agy models returned no models';
        return { installed: true, models: [], default: null, error: msg };
      }

      let defaultId = null;
      if (defaultRes.status === 'fulfilled') {
        try {
          const parsed = JSON.parse(defaultRes.value.stdout);
          const candidate = parsed?.command?.data?.id;
          if (typeof candidate === 'string' && models.some((m) => m.id === candidate)) {
            defaultId = candidate;
          }
        } catch { /* ignore malformed /model output */ }
      }
      if (!defaultId) defaultId = models[0].id;

      return { installed: true, models, default: `agy/agy/${defaultId}` };
    },

    async run(req, onEvent) {
      const cwd = String(req.cwd || '');
      if (!cwd || !path.isAbsolute(cwd)) throw new Error('run needs an absolute cwd');
      await fsp.mkdir(cwd, { recursive: true });
      const b = await bin();
      if (!b) throw new Error('agy is not installed (no `agy` on PATH or in the usual places)');

      const runId = randomUUID();
      const emit = (event) => { try { onEvent({ runId, event }); } catch { /* renderer gone */ } };
      const state = {
        runId,
        proc: null,
        text: '',
        sessionId: null,
        resolvedModel: null,
        startedTools: new Set(),
        endedTools: new Set(),
        asks: new Map(),
        allowRules: new Set(),
        pendingRpc: new Map(),
        nextRpcId: 1,
        promptActive: false,
        promptDone: false,
        closing: false,
        aborted: false,
        timedOut: false,
        errorEmitted: false,
        lastErr: '',
        lastToolError: null,
      };
      runs.set(runId, state);

      void (async () => {
        const IDLE = Number(process.env.TD_AGENT_IDLE_MS) || 10 * 60 * 1000;
        let lastEvent = Date.now();
        const mark = (event) => { lastEvent = Date.now(); emit(event); };
        let watchdog = null;
        let proc = null;

        const rejectAllPending = (err) => {
          for (const [id, p] of state.pendingRpc) {
            state.pendingRpc.delete(id);
            if (p.timer) clearTimeout(p.timer);
            p.reject(err);
          }
        };

        const rpcCall = (method, params, timeoutMs = 0) => new Promise((resolve, reject) => {
          if (!proc || state.aborted || proc.exitCode !== null || proc.signalCode !== null) {
            reject(new Error('agy acp process is not running'));
            return;
          }
          const id = state.nextRpcId++;
          let timer = null;
          if (timeoutMs > 0) {
            timer = setTimeout(() => {
              state.pendingRpc.delete(id);
              reject(new Error(`agy acp ${method} timed out`));
            }, timeoutMs);
            timer.unref?.();
          }
          state.pendingRpc.set(id, { resolve, reject, timer });
          if (!writeJson(proc, { jsonrpc: '2.0', id, method, params })) {
            state.pendingRpc.delete(id);
            if (timer) clearTimeout(timer);
            reject(new Error(`failed to write agy acp ${method}`));
          }
        });

        try {
          // Materialize attached images and any oversized prompt under .thoughtdag/materials/ before snapshotting cwd
          const materializedImages = await materializeImages(cwd, runId, req.images);
          let prompt = String(req.prompt ?? '');
          if (materializedImages.length > 0) {
            prompt += '\n\n[Attached images saved on disk; inspect them with view_file if needed:]\n'
              + materializedImages.map((img) => `- ${img.path}`).join('\n');
          }
          prompt = await compactOversizedPrompt(cwd, runId, prompt);

          const before = await snapshotDir(cwd).catch(() => null);
          const guard = await guardConfigFor(cwd);
          if (state.aborted) {
            mark({ type: 'run_end', text: '', how: 'aborted' });
            return;
          }

          const model = req.model && typeof req.model === 'object' && req.model.id && req.model.id !== 'default' ? String(req.model.id) : null;
          const resumeId = safeSessionId(req.sessionId) || sessionIdOf(req.sessionPath);

          proc = spawn(b, guard.args, {
            cwd,
            env: childEnv(),
            stdio: ['pipe', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
          });
          proc.stdin?.on('error', () => {});
          proc.stdout?.on('error', () => {});
          proc.stderr?.on('error', () => {});
          proc.stdout.setEncoding('utf8');
          proc.stderr.setEncoding('utf8');
          state.proc = proc;

          const handleUpdate = (u) => {
            if (!u || typeof u !== 'object' || !state.promptActive) return;
            switch (u.sessionUpdate) {
              case 'agent_message_chunk': {
                const delta = extractAcpText(u.content);
                if (delta) {
                  state.text += delta;
                  mark({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } });
                }
                break;
              }
              case 'agent_thought_chunk': {
                const delta = extractAcpText(u.content);
                if (delta) {
                  mark({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta } });
                }
                break;
              }
              case 'tool_call':
              case 'tool_call_update': {
                const callId = (typeof u.toolCallId === 'string' && u.toolCallId)
                  || `${state.sessionId || 'agy'}-tool-${state.startedTools.size + 1}`;
                const toolName = u.name || u.title || 'tool';
                const argsObj = (u.args && typeof u.args === 'object' ? u.args : null)
                  ?? (u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : null)
                  ?? (u.title ? { title: u.title } : {});
                const st = String(u.status || '').toLowerCase();

                if (!state.startedTools.has(callId)) {
                  state.startedTools.add(callId);
                  mark({ type: 'tool_execution_start', toolCallId: callId, toolName, args: argsObj });
                }
                if (st === 'completed' || st === 'failed' || st === 'error' || st === 'cancelled') {
                  if (!state.endedTools.has(callId)) {
                    state.endedTools.add(callId);
                    const { isError, result } = extractAcpToolOutcome(u);
                    if (isError && result.trim()) {
                      state.lastToolError = { name: toolName, message: result.trim().slice(0, 600) };
                    }
                    mark({ type: 'tool_execution_end', toolCallId: callId, toolName, result, isError });
                  }
                }
                break;
              }
              default:
                // usage_update, session_info_update, available_commands_update, etc. still prove liveness
                lastEvent = Date.now();
                break;
            }
          };

          const handlePermissionRequest = (rpcId, params) => {
            lastEvent = Date.now();
            const tc = params?.toolCall ?? {};
            const options = Array.isArray(params?.options) ? params.options : [];
            const allowOnceOpt = options.find((o) => o?.kind === 'allow_once')
              || options.find((o) => o?.kind === 'allow_always')
              || options.find((o) => /allow/i.test(String(o?.optionId || o?.name || '')))
              || options[0];
            const allowAlwaysOpt = options.find((o) => o?.kind === 'allow_always') || null;
            const rejectOpt = options.find((o) => o?.kind === 'reject_once')
              || options.find((o) => o?.kind === 'reject_always')
              || options.find((o) => /deny|reject/i.test(String(o?.optionId || o?.name || '')))
              || null;

            const callId = typeof tc.toolCallId === 'string' && tc.toolCallId ? tc.toolCallId : null;
            const toolName = tc.name || tc.kind || 'tool';
            const argsObj = (tc.args && typeof tc.args === 'object' ? tc.args : null)
              ?? (tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : null)
              ?? {};
            if (callId && !state.startedTools.has(callId)) {
              state.startedTools.add(callId);
              mark({ type: 'tool_execution_start', toolCallId: callId, toolName, args: argsObj });
            }

            const line = summarizeToolLine(tc);
            const title = `${toolName} needs approval`;
            const rule = allowAlwaysOpt ? `agy:${toolName}` : null;
            const reqId = `acp-perm-${rpcId}`;

            const sendSelected = (opt) => {
              if (opt?.optionId != null) {
                writeJson(proc, { jsonrpc: '2.0', id: rpcId, result: { outcome: { outcome: 'selected', optionId: opt.optionId } } });
              } else {
                writeJson(proc, { jsonrpc: '2.0', id: rpcId, result: { outcome: { outcome: 'cancelled' } } });
              }
            };

            if (guard.mode === 'allow' && allowOnceOpt) {
              sendSelected(allowAlwaysOpt || allowOnceOpt);
              mark({ type: 'question_answered', id: reqId, outcome: 'allowed-session', value: null, auto: true, title, message: line, rule });
              return;
            }
            if (rule && state.allowRules.has(rule) && (allowAlwaysOpt || allowOnceOpt)) {
              sendSelected(allowAlwaysOpt || allowOnceOpt);
              mark({ type: 'question_answered', id: reqId, outcome: 'allowed-session', value: null, auto: true, title, message: line, rule });
              return;
            }

            state.asks.set(reqId, (answer) => {
              const yes = !!answer?.confirmed;
              const forSession = yes && answer?.scope === 'session' && !!rule;
              if (forSession) state.allowRules.add(rule);
              if (yes && (allowAlwaysOpt || allowOnceOpt)) {
                sendSelected(forSession && allowAlwaysOpt ? allowAlwaysOpt : allowOnceOpt);
                mark({ type: 'question_answered', id: reqId, outcome: forSession ? 'allowed-session' : 'allowed-once', value: null, ...(forSession ? { rule } : {}) });
              } else {
                if (answer?.cancelled) {
                  writeJson(proc, { jsonrpc: '2.0', id: rpcId, result: { outcome: { outcome: 'cancelled' } } });
                } else {
                  sendSelected(rejectOpt);
                }
                mark({ type: 'question_answered', id: reqId, outcome: answer?.cancelled ? 'cancelled' : 'rejected', value: null });
              }
            });

            mark({
              type: 'question',
              kind: 'confirm',
              id: reqId,
              rule,
              title,
              message: line,
              options: [],
              placeholder: null,
              prefill: null,
              paths: [],
              suggest: null,
            });
          };

          const handleMessage = (m) => {
            if (!m || typeof m !== 'object') return;
            // JSON-RPC response to our outgoing call
            if (m.id != null && !m.method) {
              const p = state.pendingRpc.get(m.id);
              if (!p) return;
              state.pendingRpc.delete(m.id);
              if (p.timer) clearTimeout(p.timer);
              if (m.error) {
                const msg = typeof m.error === 'string'
                  ? m.error
                  : (m.error.message || JSON.stringify(m.error));
                p.reject(new Error(msg));
              } else {
                p.resolve(m.result);
              }
              return;
            }
            // Incoming JSON-RPC request from agent -> client
            if (m.id != null && typeof m.method === 'string') {
              if (m.method === 'session/request_permission') {
                handlePermissionRequest(m.id, m.params);
              } else {
                writeJson(proc, { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not supported: ${m.method}` } });
              }
              return;
            }
            // Incoming JSON-RPC notification
            if (m.method === 'session/update') {
              handleUpdate(m.params?.update);
            }
          };

          let buf = '';
          const processLine = (line) => {
            if (!line.trim()) return;
            let m;
            try { m = JSON.parse(line); } catch { return; }
            handleMessage(m);
          };

          proc.stdout.on('data', (d) => {
            buf += String(d);
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, i);
              buf = buf.slice(i + 1);
              processLine(line);
            }
          });

          proc.stderr.on('data', (d) => {
            const text = String(d);
            const s = cleanErrorText(text);
            if (s) state.lastErr = s;
            say('[agy acp stderr] ' + text.trim().slice(0, 400));
          });

          proc.on('error', (e) => {
            rejectAllPending(new Error('spawn error: ' + e.message));
          });

          proc.on('close', (code, signal) => {
            if (buf.trim()) {
              processLine(buf);
              buf = '';
            }
            if (!state.closing && !state.promptDone) {
              const reason = state.aborted
                ? 'aborted'
                : `agy acp exited (${signal || code})${state.lastErr ? ': ' + state.lastErr : ''}`;
              rejectAllPending(new Error(reason));
            }
          });

          const checkMs = Math.min(15000, Math.max(50, Math.floor(IDLE / 3)));
          watchdog = setInterval(() => {
            // Never time out while waiting for the person to answer an approval card
            if (state.asks.size > 0) {
              lastEvent = Date.now();
              return;
            }
            if (Date.now() - lastEvent < IDLE) return;
            state.timedOut = true;
            state.aborted = true;
            const msg = `no activity for ${IDLE >= 60000 ? Math.round(IDLE / 60000) + ' min' : Math.round(IDLE / 1000) + ' s'}; the turn was stopped`;
            if (!state.errorEmitted) {
              state.errorEmitted = true;
              mark({ type: 'run_error', message: msg });
            }
            rejectAllPending(new Error(msg));
            killTree(proc);
          }, checkMs);
          watchdog.unref?.();

          // 1. ACP initialize
          const initRes = await rpcCall('initialize', {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: 'thoughtdag', version: '0.1.0' },
          }, RPC_SETUP_TIMEOUT_MS);

          // 2. Create or resume session (replayed session/update events during session/load are ignored while promptActive=false)
          const sessRes = resumeId
            ? await rpcCall('session/load', { sessionId: resumeId, cwd, mcpServers: [] }, RPC_SETUP_TIMEOUT_MS)
            : await rpcCall('session/new', { cwd, mcpServers: [] }, RPC_SETUP_TIMEOUT_MS);

          state.sessionId = (typeof sessRes?.sessionId === 'string' && sessRes.sessionId) ? sessRes.sessionId : (resumeId || null);
          state.resolvedModel = typeof sessRes?.models?.currentModelId === 'string' && sessRes.models.currentModelId
            ? sessRes.models.currentModelId
            : null;

          // 3. Select requested model & auto mode if configured
          if (model && model !== state.resolvedModel) {
            await rpcCall('session/set_model', { sessionId: state.sessionId, modelId: model }, RPC_SETUP_TIMEOUT_MS);
            state.resolvedModel = model;
          }
          if (guard.mode === 'auto' && state.sessionId) {
            await rpcCall('session/set_mode', { sessionId: state.sessionId, modeId: 'auto' }, 10000).catch(() => {});
          }

          const modelId = model ?? state.resolvedModel;
          mark({
            type: 'session',
            sessionId: state.sessionId,
            sessionFile: sessionFileSync(state.sessionId),
            model: modelId
              ? {
                  provider: 'agy',
                  id: modelId,
                  name: modelId,
                  ...(model && state.resolvedModel && state.resolvedModel !== model ? { resolved: state.resolvedModel } : {}),
                }
              : null,
            cwd,
          });

          // 4. Send prompt (native ACP image blocks when supported, plus disk paths for tools)
          const promptBlocks = [{ type: 'text', text: prompt }];
          if (initRes?.agentCapabilities?.promptCapabilities?.image && materializedImages.length > 0) {
            for (const img of materializedImages) {
              promptBlocks.push({ type: 'image', data: img.data, mimeType: img.mimeType });
            }
          }

          state.promptActive = true;
          const promptRes = await rpcCall('session/prompt', {
            sessionId: state.sessionId,
            prompt: promptBlocks,
          });
          state.promptDone = true;

          let how = 'end';
          const stopReason = typeof promptRes?.stopReason === 'string' ? promptRes.stopReason : '';
          if (state.timedOut) {
            how = 'error';
          } else if (state.aborted || stopReason === 'cancelled') {
            how = 'aborted';
          } else if (stopReason === 'refusal') {
            if (!state.errorEmitted) {
              state.errorEmitted = true;
              mark({ type: 'run_error', message: 'Antigravity refused to complete this turn.' });
            }
            how = 'error';
          } else if (!state.text.trim() && state.lastToolError) {
            const detailLine = state.lastToolError.message.split(/\r?\n/).slice(0, 3).join(' ').trim().slice(0, 320);
            if (!state.errorEmitted) {
              state.errorEmitted = true;
              mark({ type: 'run_error', message: `Tool "${state.lastToolError.name}" failed with no response: ${detailLine}` });
            }
            how = 'error';
          }

          // 5. Gracefully close ACP server so transcript flushes to disk
          state.closing = true;
          try { proc.stdin.end(); } catch { /* gone */ }
          await new Promise((resolve) => {
            if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
            const grace = setTimeout(() => { killTree(proc); }, 600);
            const hard = setTimeout(() => { killTree(proc); resolve(); }, 3500);
            grace.unref?.();
            hard.unref?.();
            proc.once('exit', () => { clearTimeout(grace); clearTimeout(hard); resolve(); });
          });

          if (state.sessionId) {
            const file = await sessionFileFor(state.sessionId);
            if (file) {
              mark({
                type: 'session',
                sessionId: state.sessionId,
                sessionFile: file,
                model: modelId
                  ? {
                      provider: 'agy',
                      id: modelId,
                      name: modelId,
                      ...(model && state.resolvedModel && state.resolvedModel !== model ? { resolved: state.resolvedModel } : {}),
                    }
                  : null,
                cwd,
              });
            }
          }

          if (before) {
            const after = await snapshotDir(cwd).catch(() => null);
            if (after) {
              const d = diffSnapshots(before, after);
              if (d.changed.length || d.added.length || d.removed.length || d.truncated) {
                mark({ type: 'fs_changes', ...d });
              }
            }
          }

          mark({ type: 'run_end', text: state.text, how });
        } catch (e) {
          state.closing = true;
          if (proc) {
            try { proc.stdin.end(); } catch { /* gone */ }
            killTree(proc);
          }
          if (state.aborted && !state.timedOut) {
            mark({ type: 'run_end', text: state.text, how: 'aborted' });
          } else {
            if (!state.errorEmitted) {
              state.errorEmitted = true;
              mark({ type: 'run_error', message: e instanceof Error ? e.message : String(e) });
            }
            mark({ type: 'run_end', text: state.text, how: 'error' });
          }
        } finally {
          if (watchdog) clearInterval(watchdog);
          runs.delete(runId);
        }
      })();

      return runId;
    },

    abort(runId) {
      const r = runs.get(runId);
      if (!r) return false;
      r.aborted = true;
      for (const [id, respond] of r.asks) {
        r.asks.delete(id);
        respond({ cancelled: true });
      }
      if (r.sessionId && r.proc) {
        writeJson(r.proc, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: r.sessionId } });
      }
      killTree(r.proc);
      return true;
    },

    answer(runId, requestId, response) {
      const r = runs.get(runId);
      const respond = r?.asks.get(String(requestId));
      if (!respond) return false;
      r.asks.delete(String(requestId));
      const a = response && typeof response === 'object' ? response : { confirmed: !!response };
      respond(a.cancelled ? { cancelled: true } : a);
      return true;
    },

    shutdown() {
      for (const r of runs.values()) {
        r.aborted = true;
        for (const [id, respond] of r.asks) {
          r.asks.delete(id);
          respond({ cancelled: true });
        }
        killTree(r.proc);
      }
    },
  };
}

module.exports = { createAgyRuntime, findAgy };
