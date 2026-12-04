// Antigravity CLI (`agy`) as an agent runtime: one `agy` headless process
// per turn, emitting NDJSON via `--output-format stream-json` (with
// `--print` for normal prompts and `--input-format stream-json` over stdin
// when the prompt exceeds safe argv length). Sessions continue across turns
// via `--conversation <id>`. Same 6-method contract and event kinds as the
// other runtimes.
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
const PROMPT_ARG_LIMIT = 16384; // UTF-8 byte ceiling before falling back to stdin stream-json
// Antigravity CLI silently truncates single user prompts above ~192 KB from the tail,
// which cuts off the current question when many PDFs are inlined. Offload oversized
// prompts to .thoughtdag/materials/ below that ceiling so the full question and recent
// conversation always arrive intact while the agent reads materials on demand.
const INLINE_PROMPT_LIMIT = 120 * 1024;
const INLINE_ATTACHMENT_MAX = 4096;
const INLINE_FALLBACK_HEAD = 16 * 1024;
const INLINE_FALLBACK_TAIL = 92 * 1024;
const MODELS_TIMEOUT_MS = 15000;
const DEFAULT_MODEL_TIMEOUT_MS = 5000;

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

/** Map `<cwd>/.thoughtdag/guard.json` to agy CLI permission flags. */
async function permissionFlagsFor(cwd) {
  let mode = 'ask';
  let allow = [];
  try {
    const raw = JSON.parse(await fsp.readFile(path.join(cwd, '.thoughtdag', 'guard.json'), 'utf8'));
    if (raw?.mode === 'allow' || raw?.mode === 'auto') mode = raw.mode;
    if (Array.isArray(raw?.allow)) {
      allow = raw.allow.filter((d) => typeof d === 'string' && path.isAbsolute(d)).slice(0, 100);
    }
  } catch { /* default to ask */ }

  const args = [];
  if (mode === 'allow') args.push('--dangerously-skip-permissions');
  else if (mode === 'auto') args.push('--mode', 'auto');
  else args.push('--sandbox');

  for (const dir of allow) args.push('--add-dir', dir);
  return args;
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
    written.push(dest);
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
 * silently truncated by the CLI's ~192 KB per-message cap.
 */
async function compactOversizedPrompt(cwd, runId, prompt) {
  const totalBytes = Buffer.byteLength(prompt, 'utf8');
  if (totalBytes <= INLINE_PROMPT_LIMIT) return prompt;

  const materialsDir = path.join(cwd, '.thoughtdag', 'materials');
  await fsp.mkdir(materialsDir, { recursive: true });
  const contextPath = path.join(materialsDir, `agy-context-${runId.slice(0, 8)}.md`);
  await fsp.writeFile(contextPath, prompt, 'utf8');

  // Identify boundary positions where compiled turns / footer sections begin.
  const boundaryRe = /\n\n(?=\[(?:user|assistant)\]\n|The canvas's materials are also on disk|\[Attached images saved on disk)/g;
  const boundaries = [0];
  let m;
  while ((m = boundaryRe.exec(prompt)) !== null) {
    boundaries.push(m.index + 2);
  }
  // Also mark the final `\n\n---\n\n` (which separates canvas context from the current question)
  const attachedIdx = prompt.lastIndexOf('\n\n[Attached images saved on disk');
  const searchEnd = attachedIdx >= 0 ? attachedIdx : prompt.length;
  const finalSep = prompt.lastIndexOf('\n\n---\n\n', searchEnd);
  if (finalSep > 0) boundaries.push(finalSep + 2);
  boundaries.push(prompt.length);
  const uniq = [...new Set(boundaries)].sort((a, b) => a - b);

  // Pass 1: offload oversized inlined PDF/File/Record blocks (> 4 KiB) to contextPath pointers.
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

  // Pass 2: fallback when remaining conversation itself still exceeds INLINE_PROMPT_LIMIT.
  // Preserve the opening instructions and the full tail (recent turns + current question).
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
        final: null,
        sessionId: null,
        resolvedModel: null,
        startedTools: new Set(),
        endedTools: new Set(),
        ended: false,
        aborted: false,
        timedOut: false,
        errorEmitted: false,
        resultSeen: false,
        resultStatus: '',
        lastErr: '',
      };
      runs.set(runId, state);

      void (async () => {
        const IDLE = Number(process.env.TD_AGENT_IDLE_MS) || 10 * 60 * 1000;
        let lastEvent = Date.now();
        const mark = (event) => { lastEvent = Date.now(); emit(event); };
        let watchdog = null;
        let proc = null;

        try {
          // Materialize attached images and any oversized prompt under .thoughtdag/materials/ before snapshotting cwd
          const imagePaths = await materializeImages(cwd, runId, req.images);
          let prompt = String(req.prompt ?? '');
          if (imagePaths.length > 0) {
            prompt += '\n\n[Attached images saved on disk; inspect them with view_file if needed:]\n' + imagePaths.map((p) => `- ${p}`).join('\n');
          }
          prompt = await compactOversizedPrompt(cwd, runId, prompt);

          const before = await snapshotDir(cwd).catch(() => null);
          const permArgs = await permissionFlagsFor(cwd);
          if (state.aborted) {
            mark({ type: 'run_end', text: '', how: 'aborted' });
            return;
          }
          const model = req.model && typeof req.model === 'object' && req.model.id && req.model.id !== 'default' ? String(req.model.id) : null;
          const resumeId = safeSessionId(req.sessionId) || sessionIdOf(req.sessionPath);

          const commonArgs = ['--output-format', 'stream-json', '--disable-slash-commands', ...permArgs];
          if (model) commonArgs.push('--model', model);
          if (resumeId) commonArgs.push('--conversation', resumeId);

          const usePrint = Buffer.byteLength(prompt, 'utf8') <= PROMPT_ARG_LIMIT && !prompt.includes('\0');
          const args = usePrint
            ? ['--print', prompt, ...commonArgs]
            : ['--input-format', 'stream-json', ...commonArgs];
          const stdio = usePrint ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'];

          proc = spawn(b, args, {
            cwd,
            env: childEnv(),
            stdio,
            detached: process.platform !== 'win32',
          });
          proc.stdin?.on('error', () => {});
          proc.stdout?.on('error', () => {});
          proc.stderr?.on('error', () => {});
          proc.stdout.setEncoding('utf8');
          proc.stderr.setEncoding('utf8');
          state.proc = proc;

          let buf = '';
          const handle = (m, done) => {
            if (!m || typeof m !== 'object') return;
            switch (m.event) {
              case 'init': {
                const cid = m.conversation_id || m.init?.conversation_id || null;
                if (typeof cid === 'string' && cid) state.sessionId = cid;
                const resolvedModel = typeof m.init?.model === 'string' && m.init.model ? m.init.model : null;
                if (resolvedModel) state.resolvedModel = resolvedModel;
                const modelId = model ?? resolvedModel;
                mark({
                  type: 'session',
                  sessionId: state.sessionId,
                  sessionFile: sessionFileSync(state.sessionId),
                  model: modelId
                    ? {
                        provider: 'agy',
                        id: modelId,
                        name: modelId,
                        ...(model && resolvedModel && resolvedModel !== model ? { resolved: resolvedModel } : {}),
                      }
                    : null,
                  cwd,
                });
                break;
              }
              case 'step_update': {
                const u = m.step_update ?? {};
                if (u.step_type === 'agent_response' || u.step_type === 'model_response' || u.step_type === 'thinking') {
                  if (typeof u.text_delta === 'string' && u.text_delta) {
                    state.text += u.text_delta;
                    mark({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: u.text_delta } });
                  }
                  if (typeof u.thinking_delta === 'string' && u.thinking_delta) {
                    mark({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: u.thinking_delta } });
                  }
                } else if (u.step_type === 'tool' || u.step_type === 'tool_call' || u.step_type === 'subagent') {
                  const callId = (typeof u.tool_info?.call_id === 'string' && u.tool_info.call_id)
                    || `${u.conversation_id || state.sessionId || 'agy'}-step-${u.step_index ?? 'x'}`;
                  const toolName = u.tool_name || u.tool_info?.name || (u.step_type === 'subagent' ? 'invoke_subagent' : 'tool');
                  const rawParams = (u.tool_info?.parameters && typeof u.tool_info.parameters === 'object' ? u.tool_info.parameters : null)
                    ?? (u.tool_info?.args && typeof u.tool_info.args === 'object' ? u.tool_info.args : null)
                    ?? {};
                  const argsObj = u.step_type === 'subagent' && Array.isArray(u.subagent_info?.subagents)
                    ? {
                        subagents: u.subagent_info.subagents
                          .map((s) => `${s.type_name || 'subagent'}:${s.conversation_id || ''}`)
                          .join(', '),
                        ...rawParams,
                      }
                    : rawParams;

                  if (u.state === 'ACTIVE' || u.state === 'running') {
                    if (!state.startedTools.has(callId)) {
                      state.startedTools.add(callId);
                      mark({ type: 'tool_execution_start', toolCallId: callId, toolName, args: argsObj });
                    }
                  } else if (u.state === 'DONE' || u.state === 'completed' || u.state === 'ERROR' || u.state === 'error' || u.state === 'failed') {
                    if (!state.startedTools.has(callId)) {
                      state.startedTools.add(callId);
                      mark({ type: 'tool_execution_start', toolCallId: callId, toolName, args: argsObj });
                    }
                    if (!state.endedTools.has(callId)) {
                      state.endedTools.add(callId);
                      const errObj = u.tool_info?.error;
                      const errText = typeof errObj === 'string'
                        ? errObj
                        : (typeof errObj?.message === 'string' ? errObj.message : undefined);
                      const nonEmptyErrText = typeof errText === 'string' && errText.trim() ? errText : undefined;
                      const hasErrorObj = !!errObj && (
                        typeof errObj === 'string'
                          ? errObj.trim().length > 0
                          : (typeof errObj === 'object'
                            ? Object.values(errObj).some((v) => (typeof v === 'string' ? v.trim().length > 0 : Boolean(v)))
                            : Boolean(errObj))
                      );
                      const isError = u.state === 'ERROR' || u.state === 'error' || u.state === 'failed' || hasErrorObj || !!u.tool_info?.is_error;
                      const rawRes = nonEmptyErrText
                        ?? (isError && hasErrorObj && errObj && typeof errObj === 'object' ? errObj : undefined)
                        ?? u.tool_info?.output
                        ?? u.tool_info?.result
                        ?? '';
                      const result = typeof rawRes === 'string' ? rawRes.slice(0, 4000) : JSON.stringify(rawRes).slice(0, 4000);
                      mark({ type: 'tool_execution_end', toolCallId: callId, toolName, result, isError });
                    }
                  }
                }
                break;
              }
              case 'result': {
                const res = m.result ?? {};
                state.resultSeen = true;
                state.resultStatus = typeof res.status === 'string' ? res.status : '';
                if (!state.sessionId && typeof res.conversation_id === 'string' && res.conversation_id) {
                  state.sessionId = res.conversation_id;
                }
                state.final = typeof res.response === 'string' && res.response ? res.response : null;
                if (state.resultStatus !== 'SUCCESS') {
                  const canceled = state.resultStatus === 'CANCELED' || state.resultStatus === 'INTERRUPTED';
                  if (state.aborted && !state.timedOut && canceled) {
                    done('aborted');
                  } else {
                    const rawResErr = typeof res.error === 'string'
                      ? res.error.trim()
                      : (typeof res.error?.message === 'string' ? res.error.message.trim() : '');
                    const errText = rawResErr
                      || res.finished_reason
                      || `agy ended with status ${state.resultStatus || 'UNKNOWN'}`;
                    if (!state.errorEmitted) {
                      state.errorEmitted = true;
                      mark({ type: 'run_error', message: errText });
                    }
                    done('error');
                  }
                } else {
                  done('end');
                }
                break;
              }
              default:
                break;
            }
          };

          const finished = new Promise((resolve) => {
            const done = (how) => {
              if (state.ended) return;
              state.ended = true;
              resolve(how);
            };

            const processLine = (line) => {
              if (!line.trim()) return;
              let m;
              try { m = JSON.parse(line); } catch { return; }
              handle(m, done);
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
              say('[agy stderr] ' + text.trim().slice(0, 400));
            });

            proc.on('error', (e) => {
              if (!state.errorEmitted) {
                state.errorEmitted = true;
                mark({ type: 'run_error', message: 'spawn error: ' + e.message });
              }
              done('error');
            });

            proc.on('close', (code, signal) => {
              if (buf.trim()) {
                processLine(buf);
                buf = '';
              }
              if (!state.ended) {
                if (state.aborted && !state.timedOut) {
                  done('aborted');
                } else if (code !== 0 || signal) {
                  if (!state.errorEmitted) {
                    state.errorEmitted = true;
                    mark({ type: 'run_error', message: `agy exited (${signal || code})${state.lastErr ? ': ' + state.lastErr : ''}` });
                  }
                  done('error');
                } else if (!state.resultSeen) {
                  if (!state.errorEmitted) {
                    state.errorEmitted = true;
                    mark({ type: 'run_error', message: `agy exited without a result event${state.lastErr ? ': ' + state.lastErr : ''}` });
                  }
                  done('error');
                } else {
                  done('end');
                }
              }
            });

            const checkMs = Math.min(15000, Math.max(50, Math.floor(IDLE / 3)));
            watchdog = setInterval(() => {
              if (Date.now() - lastEvent < IDLE) return;
              state.timedOut = true;
              state.aborted = true;
              if (!state.errorEmitted) {
                state.errorEmitted = true;
                mark({ type: 'run_error', message: `no activity for ${IDLE >= 60000 ? Math.round(IDLE / 60000) + ' min' : Math.round(IDLE / 1000) + ' s'}; the turn was stopped` });
              }
              killTree(proc);
              done('error');
            }, checkMs);
            watchdog.unref?.();
          });

          if (!usePrint) {
            try {
              proc.stdin.write(JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n');
              proc.stdin.end();
            } catch { /* process exited early */ }
          }

          let how = await finished;

          // Wait for the process to actually exit (up to 8s) so we can verify exitCode === 0
          await new Promise((resolve) => {
            if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
            const t = setTimeout(() => { killTree(proc); resolve(); }, 8000);
            t.unref?.();
            proc.once('exit', () => { clearTimeout(t); resolve(); });
          });

          if (state.timedOut) {
            how = 'error';
          } else if (state.aborted) {
            how = 'aborted';
          } else {
            const badExit = proc.exitCode !== 0 || proc.signalCode !== null;
            const badResult = !state.resultSeen || state.resultStatus !== 'SUCCESS';
            if (badExit || badResult) {
              if (!state.errorEmitted) {
                state.errorEmitted = true;
                const reason = badExit
                  ? `agy exited (${proc.signalCode || (proc.exitCode ?? 'timeout')})${state.lastErr ? ': ' + state.lastErr : ''}`
                  : `agy ended with status ${state.resultStatus || 'UNKNOWN'}`;
                mark({ type: 'run_error', message: reason });
              }
              how = 'error';
            }
          }

          if (state.sessionId) {
            const file = await sessionFileFor(state.sessionId);
            if (file) {
              const modelId = model ?? state.resolvedModel;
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

          mark({ type: 'run_end', text: state.text || state.final || '', how });
        } catch (e) {
          if (!state.errorEmitted) {
            state.errorEmitted = true;
            mark({ type: 'run_error', message: e instanceof Error ? e.message : String(e) });
          }
          mark({ type: 'run_end', text: state.text || state.final || '', how: 'error' });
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
      killTree(r.proc);
      return true;
    },

    answer() {
      return false;
    },

    shutdown() {
      for (const r of runs.values()) {
        r.aborted = true;
        killTree(r.proc);
      }
    },
  };
}

module.exports = { createAgyRuntime, findAgy };
