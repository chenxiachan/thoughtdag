#!/usr/bin/env node
import { launchBrowser, resolveDefaultMode, sleep } from './lib/harness.mjs';
import { getR1Tests } from './suites/r1-dashscope.mjs';
import { getR2Tests } from './suites/r2-zoom-layout.mjs';
import { getR3Tests } from './suites/r3-scroll-memory.mjs';
import { getR4Tests } from './suites/r4-agy-runtime.mjs';
import { getTier3Tests } from './suites/tier3-cross-feature.mjs';
import { getTier4Tests } from './suites/tier4-workflows.mjs';

function parseArgs(argv) {
  const args = {
    tier: 'all',
    suite: 'all',
    mode: resolveDefaultMode(),
    liveAgy: false,
    json: false,
    filter: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tier' && argv[i + 1]) args.tier = argv[++i];
    else if (a === '--suite' && argv[i + 1]) args.suite = argv[++i];
    else if (a === '--mode' && argv[i + 1]) args.mode = argv[++i];
    else if (a === '--live-agy') args.liveAgy = true;
    else if (a === '--json') args.json = true;
    else if (a === '--filter' && argv[i + 1]) args.filter = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/e2e/run.mjs [--tier 1|2|3|4|all] [--suite r1|r2|r3|r4|t3|t4|all] [--mode dist|dev] [--live-agy] [--json] [--filter str]');
      process.exit(0);
    }
  }
  return args;
}

const SUITE_MAP = {
  r1: getR1Tests,
  r2: getR2Tests,
  r3: getR3Tests,
  r4: getR4Tests,
  t3: getTier3Tests,
  t4: getTier4Tests,
};

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const suiteKeys = opts.suite === 'all' ? ['r1', 'r2', 'r3', 'r4', 't3', 't4'] : [opts.suite];

  let tests = [];
  for (const k of suiteKeys) {
    const loader = SUITE_MAP[k];
    if (!loader) {
      console.error(`Unknown suite: ${k}. Valid: r1, r2, r3, r4, t3, t4, all`);
      process.exit(2);
    }
    tests.push(...loader());
  }

  if (opts.tier !== 'all') {
    const tierNum = Number(opts.tier);
    tests = tests.filter((t) => t.tier === tierNum);
  }
  if (opts.filter) {
    const f = opts.filter.toLowerCase();
    tests = tests.filter((t) => t.id.toLowerCase().includes(f) || t.name.toLowerCase().includes(f));
  }

  if (!opts.json) {
    console.log(`ThoughtDAG E2E Runner — mode=${opts.mode}, suite=${opts.suite}, tier=${opts.tier}, tests=${tests.length}\n`);
  }

  const browser = await launchBrowser();
  const results = [];

  try {
    for (const tc of tests) {
      const t0 = Date.now();
      let status = 'PASS';
      let errorMsg = null;
      let skipReason = null;

      try {
        const ret = await tc.run({ browser, mode: opts.mode, liveAgy: opts.liveAgy });
        if (ret && ret.skipped) {
          status = 'SKIP';
          skipReason = ret.reason || 'skipped';
        }
      } catch (err) {
        status = 'FAIL';
        errorMsg = err instanceof Error ? err.message : String(err);
      }

      const durationMs = Date.now() - t0;
      const entry = {
        id: tc.id,
        tier: tc.tier,
        area: tc.area,
        features: tc.features,
        status,
        durationMs,
        ...(skipReason ? { reason: skipReason } : {}),
        ...(errorMsg ? { error: errorMsg } : {}),
      };
      results.push(entry);

      if (!opts.json) {
        const badge = status === 'PASS' ? 'PASS' : status === 'SKIP' ? 'SKIP' : 'FAIL';
        console.log(`  ${badge.padEnd(4)} [${tc.id}] (T${tc.tier}/${tc.area}) ${tc.name} (${durationMs}ms)`);
        if (skipReason) console.log(`       reason: ${skipReason}`);
        if (errorMsg) console.log(`       error: ${errorMsg}`);
      }
    }
  } finally {
    await Promise.race([browser.close().catch(() => {}), sleep(3000)]);
    try { browser.process()?.kill('SIGKILL'); } catch { /* already exited */ }
  }

  const counts = {
    total: results.length,
    pass: results.filter((r) => r.status === 'PASS').length,
    fail: results.filter((r) => r.status === 'FAIL').length,
    skip: results.filter((r) => r.status === 'SKIP').length,
  };

  const byTier = {};
  for (const tier of [1, 2, 3, 4]) {
    const sub = results.filter((r) => r.tier === tier);
    if (sub.length > 0) {
      byTier[`tier${tier}`] = {
        total: sub.length,
        pass: sub.filter((r) => r.status === 'PASS').length,
        fail: sub.filter((r) => r.status === 'FAIL').length,
        skip: sub.filter((r) => r.status === 'SKIP').length,
      };
    }
  }

  if (opts.json) {
    console.log(JSON.stringify({ mode: opts.mode, counts, byTier, results }, null, 2));
  } else {
    console.log('\n── Summary ──');
    for (const [k, v] of Object.entries(byTier)) {
      console.log(`  ${k}: ${v.pass} pass, ${v.fail} fail, ${v.skip} skip (total ${v.total})`);
    }
    console.log(`  TOTAL: ${counts.pass} pass, ${counts.fail} fail, ${counts.skip} skip (total ${counts.total})`);
  }

  process.exit(counts.fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Fatal E2E runner error:', err);
  process.exit(1);
});
