import fs from 'node:fs';
import path from 'node:path';
import {
  assert,
  makeTempDir,
  openAppContext,
  removeDirSafe,
  sleep,
  startAppServer,
} from '../lib/harness.mjs';
import { createMockAgyBin } from '../lib/mocks.mjs';

const NON_RUN_SUBCOMMANDS = new Set(['models', 'agents', 'conversations', 'usage']);

export function readRunTraces(mockAgy) {
  return mockAgy.readTrace().filter((t) => {
    const argv = Array.isArray(t.argv) ? t.argv : [];
    if (argv.length === 0) return false;
    if (argv.includes('--version') || argv.includes('--help')) return false;
    if (NON_RUN_SUBCOMMANDS.has(argv[0])) return false;
    const fmtIdx = argv.indexOf('--output-format');
    if (argv[0] === '-p' && argv[1] === '/model' && fmtIdx !== -1 && argv[fmtIdx + 1] === 'json') {
      return false;
    }
    return true;
  });
}

function isPidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function openModelPickerAndSelectAgy(page, modelTextPattern = /Gemini 4 Neon \(Low\)|gemini-4-neon-low/i) {
  // Wait for agents bridge and initial catalog check
  await page.waitForFunction(() => !!window.desktopAgents, null, { timeout: 10000 });
  await sleep(600);

  const cpuBtn = page.locator('[data-top-toolbar] button:has(svg.lucide-cpu)').first();
  const entryBtn = page.locator('[data-apikey-entry]').first();
  const pickerMarker = page.locator('[data-runtime-group], [data-runtime-missing], [data-picker-judge], [data-agent-group-pending]').first();

  await cpuBtn.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});

  for (let attempt = 0; attempt < 12; attempt++) {
    if (await pickerMarker.isVisible().catch(() => false)) break;
    const trigger = (await cpuBtn.count()) ? cpuBtn : entryBtn;
    await trigger.click();
    await sleep(150);
    if (await pickerMarker.isVisible().catch(() => false)) break;
    if (await page.locator('[data-apikey-tab]').first().isVisible().catch(() => false)) {
      await page.locator('.fixed.inset-0 button:has(svg.lucide-x)').first().click();
      await sleep(500);
    } else {
      await sleep(250);
    }
  }

  // Wait for pending runtime discovery if active
  await page.waitForFunction(
    () => document.querySelectorAll('[data-agent-group-pending]').length === 0,
    null,
    { timeout: 10000 },
  ).catch(() => {});

  const agyGroup = page.locator('[data-runtime-group]').filter({ hasText: /Antigravity|agy/i }).first();
  await agyGroup.waitFor({ state: 'visible', timeout: 10000 });
  if ((await agyGroup.getAttribute('data-runtime-open')) === 'closed') {
    await agyGroup.locator('[data-runtime-toggle]').click();
  }
  const modelBtn = agyGroup.locator('button').filter({ hasText: modelTextPattern }).first();
  await modelBtn.waitFor({ state: 'visible', timeout: 5000 });
  await modelBtn.click();
  await sleep(200);
}

async function openSseReader(apiUrl) {
  const controller = new AbortController();
  const res = await fetch(`${apiUrl}/api/agents/events`, { signal: controller.signal });
  assert(res.ok, `SSE /api/agents/events failed: HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buf = '';

  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';
        for (const chunk of parts) {
          for (const line of chunk.split('\n')) {
            if (line.startsWith('data: ')) {
              try {
                events.push(JSON.parse(line.slice(6)));
              } catch { /* ignore malformed heartbeat */ }
            }
          }
        }
      }
    } catch { /* aborted on close */ }
  })();

  await sleep(120);
  return {
    events,
    waitForEvent: async (runId, pred, timeoutMs = 10000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = events.find((e) => e.runId === runId && pred(e.event));
        if (hit) return hit;
        await sleep(50);
      }
      throw new Error(`Timed out waiting for SSE event on runId=${runId}. Seen: ${JSON.stringify(events.filter((e) => e.runId === runId))}`);
    },
    close: async () => {
      controller.abort();
      await pump.catch(() => {});
    },
  };
}

export function getR4Tests() {
  return [
    // ── Tier 1 ──
    {
      id: 'T1-R4-01',
      tier: 1,
      area: 'R4',
      features: ['F10', 'F12'],
      name: 'Available mock agy CLI exposes /api/agents/available, models with efforts:[], and ModelPicker group without stderr noise',
      async run({ browser, mode }) {
        const mockBin = makeTempDir('tdag-agy-bin-');
        const mockAgy = createMockAgyBin(mockBin);
        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const ctx = await openAppContext(browser, srv);
        try {
          const availRes = await fetch(`${srv.apiUrl}/api/agents/available`);
          assert(availRes.ok, `available HTTP ${availRes.status}`);
          const avail = await availRes.json();
          assert(typeof avail.agy === 'string' && avail.agy.length > 0, `Expected non-null avail.agy, got ${JSON.stringify(avail)}`);

          const modelsRes = await fetch(`${srv.apiUrl}/api/agents/models?runtime=agy`);
          assert(modelsRes.ok, `models HTTP ${modelsRes.status}`);
          const modelsPayload = await modelsRes.json();
          assert(modelsPayload.installed === true, `Expected installed=true, got ${JSON.stringify(modelsPayload)}`);
          assert(Array.isArray(modelsPayload.models) && modelsPayload.models.length === 4, `Expected 4 models, got ${JSON.stringify(modelsPayload)}`);
          for (const m of modelsPayload.models) {
            assert(Array.isArray(m.efforts) && m.efforts.length === 0, `Expected efforts: [] on tiered agy slug ${m.id}, got ${JSON.stringify(m)}`);
            assert(!/Fetching available models/i.test(m.name), `Stderr spinner leaked into model name: ${m.name}`);
          }

          await openModelPickerAndSelectAgy(ctx.page);
          // Effort step must NOT appear for tiered agy models (efforts: [])
          assert(await ctx.page.locator('[data-agent-effort]').count() === 0, 'Effort step should not unfold for agy tiered slugs');
          // Verify mock agy was actually invoked
          const traces = mockAgy.readTrace();
          assert(traces.some((t) => t.argv[0] === 'models'), 'Expected agy models invocation in trace');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          removeDirSafe(mockBin);
        }
      },
    },
    {
      id: 'T1-R4-02',
      tier: 1,
      area: 'R4',
      features: ['F10', 'F12'],
      name: 'Missing agy binary surfaces graceful not-installed state without blocking app startup or other runtimes',
      async run({ browser, mode }) {
        const emptyBin = makeTempDir('tdag-empty-bin-');
        const srv = await startAppServer({ mode, mockBinDir: emptyBin, isolateHome: true });
        const ctx = await openAppContext(browser, srv);
        try {
          const availRes = await fetch(`${srv.apiUrl}/api/agents/available`);
          const avail = await availRes.json();
          assert(avail.agy === null, `Expected agy: null when binary absent, got ${JSON.stringify(avail)}`);

          const modelsRes = await fetch(`${srv.apiUrl}/api/agents/models?runtime=agy`);
          const modelsPayload = await modelsRes.json();
          assert(modelsPayload.installed === false, `Expected installed: false, got ${JSON.stringify(modelsPayload)}`);
          assert(Array.isArray(modelsPayload.models) && modelsPayload.models.length === 0, 'Expected empty models list');

          // App booted cleanly with zero errors and ModelPicker displays missing-runtime row gracefully
          assert(ctx.errors.length === 0, `App startup errors when agy missing: ${ctx.errors.join('; ')}`);
          await ctx.page.waitForFunction(() => !!window.desktopAgents, null, { timeout: 10000 });
          const trigger = ctx.page.locator('[data-top-toolbar] button:has(svg.lucide-cpu), [data-apikey-entry]').first();
          const dropdownMarker = ctx.page.locator('[data-runtime-missing], [data-runtime-group], [data-picker-judge], [data-agent-group-pending]').first();
          for (let attempt = 0; attempt < 15; attempt++) {
            await trigger.click();
            if (await dropdownMarker.isVisible().catch(() => false)) break;
            if (await ctx.page.locator('[data-apikey-tab]').first().isVisible().catch(() => false)) {
              await ctx.page.locator('.fixed.inset-0 button:has(svg.lucide-x)').first().click();
            }
            await sleep(300);
          }
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('[data-agent-group-pending]').length === 0,
            null,
            { timeout: 10000 },
          );
          const missingRow = ctx.page.locator('[data-runtime-missing="agy"]');
          await missingRow.waitFor({ state: 'visible', timeout: 8000 });
          const txt = await missingRow.innerText();
          assert(/Antigravity|agy/i.test(txt), `Expected Antigravity label on missing row, got: ${txt}`);
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          removeDirSafe(emptyBin);
        }
      },
    },
    {
      id: 'T1-R4-03',
      tier: 1,
      area: 'R4',
      features: ['F10', 'F12'],
      name: 'Mock agy streams thinking, tool calls, and text deltas without duplicating result.response; displays AgentSessionLine',
      async run({ browser, mode }) {
        const mockBin = makeTempDir('tdag-agy-bin-');
        const reply = 'UNIQUE_AGY_REPLY_SEGMENT_ALPHA_BETA_GAMMA';
        const mockAgy = createMockAgyBin(mockBin);
        mockAgy.setConfig({ replyText: reply });

        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const sse = await openSseReader(srv.apiUrl);
        const ctx = await openAppContext(browser, srv);
        try {
          await openModelPickerAndSelectAgy(ctx.page);
          const landingTa = ctx.page.locator('textarea[placeholder*="explore"], textarea').first();
          await landingTa.fill('Inspect README.md and summarize entry points.');
          await landingTa.press('Enter');

          await ctx.page.waitForSelector('.thought-node', { timeout: 10000 });
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(400);

          assert(
            sse.events.some((e) => e.event?.type === 'message_update' && e.event?.assistantMessageEvent?.type === 'thinking_delta'),
            `Expected SSE thinking_delta event, saw: ${JSON.stringify(sse.events.map((e) => e.event?.type))}`,
          );
          assert(
            sse.events.some((e) => e.event?.type === 'tool_execution_start' && e.event?.toolName === 'view_file'),
            'Expected SSE tool_execution_start for view_file',
          );
          assert(
            sse.events.some((e) => e.event?.type === 'tool_execution_end' && e.event?.toolName === 'view_file' && e.event?.isError === false),
            'Expected SSE tool_execution_end for view_file (isError === false)',
          );
          assert(
            sse.events.some((e) => e.event?.type === 'message_update' && e.event?.assistantMessageEvent?.type === 'text_delta'),
            'Expected SSE text_delta event',
          );
          assert(
            sse.events.some((e) => e.event?.type === 'run_end' && e.event?.how === 'end'),
            'Expected SSE run_end with how="end"',
          );

          const cardText = await ctx.page.locator('.react-flow__node .markdown-body').last().innerText();
          const occurrences = cardText.split(reply).length - 1;
          assert(occurrences === 1, `Expected reply exactly once (no result.response duplication), found ${occurrences} in: ${cardText}`);

          const reasoningToggle = ctx.page.locator('.react-flow__node [data-reasoning-toggle]').first();
          await reasoningToggle.waitFor({ state: 'visible', timeout: 5000 });
          await reasoningToggle.click();
          const reasoningBody = ctx.page.locator('.react-flow__node [data-reasoning-body]').first();
          await reasoningBody.waitFor({ state: 'visible', timeout: 5000 });
          const reasoningText = await reasoningBody.innerText();
          assert(reasoningText.includes('Inspecting project entrypoints...'), `Expected thinking trace inside [data-reasoning-body], got: ${reasoningText}`);

          // Open Focus Panel and verify AgentSessionLine displays Antigravity + cwd
          await ctx.page.locator('.react-flow__node .thought-node > div.drag-handle').first().dblclick();
          const sessionLine = ctx.page.locator('[data-agent-session-line]');
          await sessionLine.waitFor({ state: 'visible', timeout: 8000 });
          const slText = await sessionLine.innerText();
          assert(/Antigravity|agy/i.test(slText), `Expected Antigravity runtime badge in AgentSessionLine, got: ${slText}`);
          assert(await sessionLine.locator('[data-agent-session-cwd]').count() === 1, 'Expected cwd in AgentSessionLine');
        } finally {
          await sse.close();
          await ctx.cleanup();
          await srv.cleanup();
          removeDirSafe(mockBin);
        }
      },
    },
    {
      id: 'T1-R4-04',
      tier: 1,
      area: 'R4',
      features: ['F11'],
      name: 'Follow-up turn passes --conversation <sessionId> (never --continue) without re-compiling full context',
      async run({ browser, mode }) {
        const mockBin = makeTempDir('tdag-agy-bin-');
        const mockAgy = createMockAgyBin(mockBin);
        mockAgy.setConfig({ conversationId: 'conv-turn-1', replyText: 'TURN_ONE_UNIQUE_MARKER_TEXT' });

        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const ctx = await openAppContext(browser, srv);
        try {
          await openModelPickerAndSelectAgy(ctx.page);
          const landingTa = ctx.page.locator('textarea').first();
          await landingTa.fill('Initial root question for agy session');
          await landingTa.press('Enter');

          await ctx.page.waitForSelector('.react-flow__node', { timeout: 10000 });
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(400);

          // Turn 2 via follow-up input on root node
          mockAgy.clearTrace();
          mockAgy.setConfig({ conversationId: 'conv-turn-1', replyText: 'TURN_TWO_CONTINUED_OK' });
          const followUp = ctx.page.locator('.react-flow__node textarea[placeholder*="Follow"], .react-flow__node textarea[placeholder*="追问"]').first();
          await followUp.fill('Second turn follow-up question');
          await followUp.press('Enter');

          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.react-flow__node').length >= 2,
            null,
            { timeout: 10000 },
          );
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(400);

          const traces = readRunTraces(mockAgy);
          assert(traces.length >= 1, 'Expected agy run invocation for Turn 2');
          const turn2 = traces[traces.length - 1];
          const convIdx = turn2.argv.indexOf('--conversation');
          assert(convIdx >= 0 && turn2.argv[convIdx + 1] === 'conv-turn-1', `Expected --conversation conv-turn-1 in Turn 2 argv: ${JSON.stringify(turn2.argv)}`);
          assert(!turn2.argv.includes('--continue') && !turn2.argv.includes('-c'), `Forbidden --continue flag passed: ${JSON.stringify(turn2.argv)}`);

          const joinedArgsAndStdin = JSON.stringify(turn2.argv) + turn2.stdin;
          assert(!joinedArgsAndStdin.includes('TURN_ONE_UNIQUE_MARKER_TEXT'), 'Continued agy turn should not re-compile prior turn text into prompt');
          assert(await ctx.page.locator('[data-agent-continued="same"]').count() >= 1, 'Expected continued badge on child card');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          removeDirSafe(mockBin);
        }
      },
    },
    {
      id: 'T1-R4-05',
      tier: 1,
      area: 'R4',
      features: ['F10', 'F12'],
      name: 'Clicking Stop aborts mid-stream agy run via /api/agents/abort cleanly',
      async run({ browser, mode }) {
        const mockBin = makeTempDir('tdag-agy-bin-');
        const mockAgy = createMockAgyBin(mockBin);
        mockAgy.setConfig({ scenario: 'slow_stream' });

        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const ctx = await openAppContext(browser, srv);
        try {
          await openModelPickerAndSelectAgy(ctx.page);
          let abortCalled = false;
          ctx.page.on('response', async (r) => {
            if (r.url().includes('/api/agents/abort') && r.status() === 200) abortCalled = true;
          });

          const landingTa = ctx.page.locator('textarea').first();
          await landingTa.fill('Run slow streaming task to abort');
          await landingTa.press('Enter');

          const stopBtn = ctx.page.locator('.thought-node button[title="Stop"], .thought-node button[title="停止"]').first();
          await stopBtn.waitFor({ state: 'visible', timeout: 10000 });
          await sleep(250);
          await stopBtn.click();

          await stopBtn.waitFor({ state: 'hidden', timeout: 8000 });
          assert(abortCalled, 'Expected POST /api/agents/abort to return 200');
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          removeDirSafe(mockBin);
        }
      },
    },
    {
      id: 'T1-R4-06',
      tier: 1,
      area: 'R4',
      features: ['F11', 'F12'],
      name: 'AgentPermissionChip modes (ask -> auto -> allow) update guard.json and map to agy CLI flags + spawn cwd',
      async run({ browser, mode }) {
        const mockBin = makeTempDir('tdag-agy-bin-');
        const mockAgy = createMockAgyBin(mockBin);
        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const ctx = await openAppContext(browser, srv);
        try {
          await openModelPickerAndSelectAgy(ctx.page);

          // Turn 1: default 'ask'
          const landingTa = ctx.page.locator('textarea').first();
          await landingTa.fill('Turn in ask mode');
          await landingTa.press('Enter');
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0 && document.querySelectorAll('.thought-node').length === 1,
            null,
            { timeout: 15000 },
          );
          await sleep(300);

          const tracesAsk = readRunTraces(mockAgy);
          const tAsk = tracesAsk[tracesAsk.length - 1];
          assert(tAsk.argv.includes('--disable-slash-commands'), `Missing --disable-slash-commands in ask mode: ${JSON.stringify(tAsk.argv)}`);
          assert(!tAsk.argv.includes('--cwd'), `Forbidden --cwd flag passed: ${JSON.stringify(tAsk.argv)}`);
          assert(!tAsk.argv.includes('--dangerously-skip-permissions'), `ask mode must NOT bypass permissions: ${JSON.stringify(tAsk.argv)}`);
          const guardAsk = JSON.parse(fs.readFileSync(path.join(tAsk.cwd, '.thoughtdag/guard.json'), 'utf8'));
          assert(guardAsk.mode === 'ask', `Expected guard.json mode=ask, got ${JSON.stringify(guardAsk)}`);

          // Switch to 'auto'
          await ctx.page.locator('[data-agent-permission-chip]').click();
          await ctx.page.locator('[data-agent-permission="auto"]').click();
          await sleep(150);

          const followUp1 = ctx.page.locator('.react-flow__node textarea[placeholder*="Follow"], .react-flow__node textarea[placeholder*="追问"]').first();
          await followUp1.fill('Turn in auto mode');
          await followUp1.press('Enter');
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.react-flow__node').length >= 2 && document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(300);

          const tracesAuto = readRunTraces(mockAgy);
          const tAuto = tracesAuto[tracesAuto.length - 1];
          const modeIdx = tAuto.argv.indexOf('--mode');
          assert(modeIdx >= 0 && tAuto.argv[modeIdx + 1] === 'auto', `auto mode should pass --mode auto: ${JSON.stringify(tAuto.argv)}`);
          assert(!tAuto.argv.includes('--dangerously-skip-permissions'), `auto mode must NOT pass --dangerously-skip-permissions: ${JSON.stringify(tAuto.argv)}`);

          // Switch to 'allow'
          await ctx.page.locator('[data-agent-permission-chip]').click();
          await ctx.page.locator('[data-agent-permission="allow"]').click();
          await sleep(150);

          const followUp2 = ctx.page.locator('.react-flow__node[data-id] textarea[placeholder*="Follow"], .react-flow__node[data-id] textarea[placeholder*="追问"]').last();
          await followUp2.fill('Turn in allow mode');
          await followUp2.press('Enter');
          await ctx.page.waitForFunction(
            () => document.querySelectorAll('.react-flow__node').length >= 3 && document.querySelectorAll('.thought-node button[title="Stop"], .thought-node button[title="停止"]').length === 0,
            null,
            { timeout: 15000 },
          );
          await sleep(300);

          const tracesAllow = readRunTraces(mockAgy);
          const tAllow = tracesAllow[tracesAllow.length - 1];
          assert(tAllow.argv.includes('--dangerously-skip-permissions'), `allow mode must pass --dangerously-skip-permissions: ${JSON.stringify(tAllow.argv)}`);
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          removeDirSafe(mockBin);
        }
      },
    },

    // ── Tier 2 ──
    {
      id: 'T2-R4-01',
      tier: 2,
      area: 'R4',
      features: ['F10'],
      name: 'Exit code 0 with result.status="ERROR" emits run_error and run_end(how="error")',
      async run({ mode }) {
        const mockBin = makeTempDir('tdag-agy-bin-');
        const workDir = makeTempDir('tdag-agy-work-');
        const mockAgy = createMockAgyBin(mockBin);
        mockAgy.setConfig({ scenario: 'exit0_error_status' });
        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const sse = await openSseReader(srv.apiUrl);
        try {
          const r = await fetch(`${srv.apiUrl}/api/agents/run`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ runtime: 'agy', cwd: workDir, prompt: 'test', model: { provider: 'agy', id: 'gemini-4-neon-low' } }),
          });
          assert(r.ok, `POST /api/agents/run failed: ${r.status}`);
          const { runId } = await r.json();
          const errEv = await sse.waitForEvent(runId, (ev) => ev.type === 'run_error');
          assert(/Network stream interrupted|ERROR/i.test(errEv.event.message || ''), `Expected error detail in run_error: ${JSON.stringify(errEv)}`);
          const endEv = await sse.waitForEvent(runId, (ev) => ev.type === 'run_end');
          assert(endEv.event.how === 'error', `Expected run_end how='error', got ${JSON.stringify(endEv)}`);
        } finally {
          await sse.close();
          await srv.cleanup();
          removeDirSafe(workDir);
          removeDirSafe(mockBin);
        }
      },
    },
    {
      id: 'T2-R4-02',
      tier: 2,
      area: 'R4',
      features: ['F10'],
      name: 'Non-zero exit code 1 with result.status="SUCCESS" still fails with run_error + run_end(how="error")',
      async run({ mode }) {
        const mockBin = makeTempDir('tdag-agy-bin-');
        const workDir = makeTempDir('tdag-agy-work-');
        const mockAgy = createMockAgyBin(mockBin);
        mockAgy.setConfig({ scenario: 'exit1_success_status' });
        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const sse = await openSseReader(srv.apiUrl);
        try {
          const r = await fetch(`${srv.apiUrl}/api/agents/run`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ runtime: 'agy', cwd: workDir, prompt: 'test', model: { provider: 'agy', id: 'gemini-4-neon-low' } }),
          });
          const { runId } = await r.json();
          await sse.waitForEvent(runId, (ev) => ev.type === 'run_error');
          const endEv = await sse.waitForEvent(runId, (ev) => ev.type === 'run_end');
          assert(endEv.event.how === 'error', `Expected run_end how='error' when exitCode=1, got ${JSON.stringify(endEv)}`);
        } finally {
          await sse.close();
          await srv.cleanup();
          removeDirSafe(workDir);
          removeDirSafe(mockBin);
        }
      },
    },
    {
      id: 'T2-R4-03',
      tier: 2,
      area: 'R4',
      features: ['F10'],
      name: 'Stderr ANSI spinner, blank lines, and malformed stdout line do not crash NDJSON parser',
      async run({ mode }) {
        const mockBin = makeTempDir('tdag-agy-bin-');
        const workDir = makeTempDir('tdag-agy-work-');
        const mockAgy = createMockAgyBin(mockBin);
        mockAgy.setConfig({ scenario: 'stderr_noise_bad_stdout' });
        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const sse = await openSseReader(srv.apiUrl);
        try {
          const r = await fetch(`${srv.apiUrl}/api/agents/run`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ runtime: 'agy', cwd: workDir, prompt: 'test', model: { provider: 'agy', id: 'gemini-4-neon-low' } }),
          });
          const { runId } = await r.json();
          const endEv = await sse.waitForEvent(runId, (ev) => ev.type === 'run_end');
          assert(endEv.event.how === 'end', `Expected recovery to run_end how='end', got ${JSON.stringify(endEv)}`);
          const msgEv = sse.events.find((e) => e.runId === runId && e.event.type === 'message_update');
          assert(msgEv, 'Expected valid step_update message_update event despite stdout/stderr noise');
        } finally {
          await sse.close();
          await srv.cleanup();
          removeDirSafe(workDir);
          removeDirSafe(mockBin);
        }
      },
    },
    {
      id: 'T2-R4-04',
      tier: 2,
      area: 'R4',
      features: ['F10'],
      name: 'Slash-prefixed prompt passes --disable-slash-commands and >100KB payload uses stdin stream-json without E2BIG',
      async run({ mode }) {
        const mockBin = makeTempDir('tdag-agy-bin-');
        const workDir = makeTempDir('tdag-agy-work-');
        const mockAgy = createMockAgyBin(mockBin);
        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const sse = await openSseReader(srv.apiUrl);
        try {
          // 1. Slash-prefixed prompt
          const r1 = await fetch(`${srv.apiUrl}/api/agents/run`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ runtime: 'agy', cwd: workDir, prompt: '/plan do not trigger slash command', model: { provider: 'agy', id: 'gemini-4-neon-low' } }),
          });
          const { runId: id1 } = await r1.json();
          const end1 = await sse.waitForEvent(id1, (ev) => ev.type === 'run_end');
          assert(end1.event.how === 'end', `Slash prompt failed: ${JSON.stringify(end1)}`);

          // 2. Oversized >120KB prompt (avoids E2BIG by streaming via stdin)
          const bigPrompt = '/model ' + 'X'.repeat(130_000);
          const r2 = await fetch(`${srv.apiUrl}/api/agents/run`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ runtime: 'agy', cwd: workDir, prompt: bigPrompt, model: { provider: 'agy', id: 'gemini-4-neon-low' } }),
          });
          const { runId: id2 } = await r2.json();
          const end2 = await sse.waitForEvent(id2, (ev) => ev.type === 'run_end');
          assert(end2.event.how === 'end', `Oversized >120KB prompt failed: ${JSON.stringify(end2)}`);

          const traces = readRunTraces(mockAgy);
          assert(traces.length >= 2, 'Expected 2 run traces');
          assert(traces[0].argv.includes('--disable-slash-commands'), 'Missing --disable-slash-commands');
          assert(traces[1].argv.includes('--input-format') && traces[1].argv.includes('stream-json'), `Expected stdin stream-json for oversized prompt: ${JSON.stringify(traces[1].argv)}`);
          assert(traces[1].stdin.length > 100_000, 'Expected oversized prompt on stdin');
        } finally {
          await sse.close();
          await srv.cleanup();
          removeDirSafe(workDir);
          removeDirSafe(mockBin);
        }
      },
    },
    {
      id: 'T2-R4-05',
      tier: 2,
      area: 'R4',
      features: ['F10'],
      name: 'Abort kills entire POSIX process group including spawned child sleep process (zero orphans)',
      async run({ mode }) {
        const mockBin = makeTempDir('tdag-agy-bin-');
        const workDir = makeTempDir('tdag-agy-work-');
        const mockAgy = createMockAgyBin(mockBin);
        mockAgy.setConfig({ scenario: 'spawn_child_sleep' });
        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const sse = await openSseReader(srv.apiUrl);
        try {
          const r = await fetch(`${srv.apiUrl}/api/agents/run`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ runtime: 'agy', cwd: workDir, prompt: 'spawn child and sleep', model: { provider: 'agy', id: 'gemini-4-neon-low' } }),
          });
          const { runId } = await r.json();
          await sse.waitForEvent(runId, (ev) => ev.type === 'session');

          // Wait for child sleep pid file
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline && !fs.existsSync(mockAgy.childPidPath)) await sleep(50);
          assert(fs.existsSync(mockAgy.childPidPath), 'Mock agy did not record child sleep PID');
          const childPid = Number(fs.readFileSync(mockAgy.childPidPath, 'utf8').trim());
          assert(isPidAlive(childPid), `Expected child sleep pid ${childPid} to be alive before abort`);

          const abortRes = await fetch(`${srv.apiUrl}/api/agents/abort`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ runId }),
          });
          const abortJson = await abortRes.json();
          assert(abortJson.ok === true, `Expected abort ok:true, got ${JSON.stringify(abortJson)}`);

          await sleep(800);
          assert(!isPidAlive(childPid), `Orphan child process ${childPid} still alive after process-group abort!`);
        } finally {
          if (fs.existsSync(mockAgy.childPidPath)) {
            const p = Number(fs.readFileSync(mockAgy.childPidPath, 'utf8').trim());
            try { process.kill(p, 'SIGKILL'); } catch { /* already dead */ }
          }
          await sse.close();
          await srv.cleanup();
          removeDirSafe(workDir);
          removeDirSafe(mockBin);
        }
      },
    },
    {
      id: 'T2-R4-06',
      tier: 2,
      area: 'R4',
      features: ['F10', 'F11'],
      name: 'Unauthenticated agy models failure is non-blocking and conflicting --effort flag is never passed for tiered slugs',
      async run({ browser, mode }) {
        const mockBin = makeTempDir('tdag-agy-bin-');
        const mockAgy = createMockAgyBin(mockBin);
        mockAgy.setConfig({ scenario: 'unauth_models' });
        const srv = await startAppServer({ mode, mockBinDir: mockBin });
        const ctx = await openAppContext(browser, srv);
        try {
          const res = await fetch(`${srv.apiUrl}/api/agents/models?runtime=agy`);
          assert(res.ok, `Expected HTTP 200 on unauthenticated models call, got ${res.status}`);
          const payload = await res.json();
          assert(Array.isArray(payload.models) && payload.models.length === 0, `Expected empty models on auth failure, got ${JSON.stringify(payload)}`);
          assert(typeof payload.error === 'string' && /Not logged in/i.test(payload.error), `Expected non-blocking error message, got ${JSON.stringify(payload)}`);
          assert(ctx.errors.length === 0, `App errors on unauthenticated agy: ${ctx.errors.join('; ')}`);

          // Even if global effort is stored in localStorage, running a tiered agy slug must never pass --effort
          mockAgy.setConfig({ scenario: 'normal' });
          const workDir = makeTempDir('tdag-agy-work-');
          const sse = await openSseReader(srv.apiUrl);
          try {
            const runRes = await fetch(`${srv.apiUrl}/api/agents/run`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                runtime: 'agy',
                cwd: workDir,
                prompt: 'check no conflicting effort flag',
                model: { provider: 'agy', id: 'gemini-4-neon-low' },
                effort: 'high',
              }),
            });
            assert(runRes.ok, `run HTTP ${runRes.status}`);
            const { runId } = await runRes.json();
            const endEv = await sse.waitForEvent(runId, (ev) => ev.type === 'run_end');
            assert(endEv.event.how === 'end', `Expected run_end how='end', got ${JSON.stringify(endEv)}`);
            const runTrace = readRunTraces(mockAgy).pop();
            assert(runTrace && !runTrace.argv.includes('--effort'), `Conflicting --effort flag passed to tiered slug: ${JSON.stringify(runTrace?.argv)}`);
          } finally {
            await sse.close();
            removeDirSafe(workDir);
          }
        } finally {
          await ctx.cleanup();
          await srv.cleanup();
          removeDirSafe(mockBin);
        }
      },
    },
  ];
}
