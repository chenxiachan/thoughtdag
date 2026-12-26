#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const bundled = execFileSync(join(ROOT, 'node_modules/.bin/esbuild'), [
  join(ROOT, 'src/lib/edge-path.ts'),
  '--bundle',
  '--format=esm',
  '--platform=node',
  '--define:import.meta.env.VITE_API_BASE=""',
  '--define:import.meta.env.DEV=false',
], { encoding: 'utf8' });

const { routeEdge } = await import(`data:text/javascript;base64,${Buffer.from(bundled).toString('base64')}`);

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures++;
    console.log(`  FAIL ${name}\n       ${err instanceof Error ? err.message : String(err)}`);
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

const mkNode = (id, x, y, extra = {}) => ({
  id,
  type: extra.stepKind ? 'content' : 'thought',
  position: { x, y },
  measured: { width: 520, height: extra.height ?? 300 },
  data: {
    question: 'q',
    response: 'r',
    responses: ['r'],
    responseIndex: 0,
    ...extra,
  },
});

console.log('glyph-tier edge routing unit tests\n');

test('work tier bends around full card width while glyph tier passes cleanly through empty box margin', () => {
  const src = mkNode('src', 0, 0);
  const mid = mkNode('mid', 150, 350); // card spans x=[150, 670], center at x=410
  const tgt = mkNode('tgt', 0, 750);
  // Straight vertical line at x=260 passes through mid's full card [150..670]
  // but misses mid's centered glyph dot at cx=410 (x=[362..458])!
  const work = routeEdge(260, 300, 'bottom', 260, 750, 'top', 'src', 'tgt', [src, mid, tgt], false);
  const glyph = routeEdge(260, 300, 'bottom', 260, 750, 'top', 'src', 'tgt', [src, mid, tgt], true);
  assert(Math.abs(work.labelX - 260) > 10, `work tier should bend away from full card (got labelX=${work.labelX})`);
  assert(Math.abs(glyph.labelX - 260) < 1, `glyph tier should stay straight past empty card margin (got labelX=${glyph.labelX})`);
});

test('glyph tier still bends around a centered seal directly on the edge path', () => {
  const src = mkNode('src', 0, 0);
  const mid = mkNode('mid', 0, 350, { summaryTypes: ['decision'], height: 128 });
  const tgt = mkNode('tgt', 0, 750);
  const glyph = routeEdge(260, 128, 'bottom', 260, 750, 'top', 'src', 'tgt', [src, mid, tgt], true);
  assert(Math.abs(glyph.labelX - 260) > 10, `glyph tier should bend around centered seal (got labelX=${glyph.labelX})`);
});

test('background frames are ignored as edge obstacles in both work and glyph tiers', () => {
  const src = mkNode('src', 0, 0);
  const frame = mkNode('frame', -50, 200, { stepKind: 'frame', height: 400 });
  const tgt = mkNode('tgt', 0, 750);
  const work = routeEdge(260, 300, 'bottom', 260, 750, 'top', 'src', 'tgt', [src, frame, tgt], false);
  const glyph = routeEdge(260, 300, 'bottom', 260, 750, 'top', 'src', 'tgt', [src, frame, tgt], true);
  assert(Math.abs(work.labelX - 260) < 1, 'work tier should ignore frame obstacle');
  assert(Math.abs(glyph.labelX - 260) < 1, 'glyph tier should ignore frame obstacle');
});

console.log(failures ? `\n${failures} failing` : '\nall passed');
process.exit(failures ? 1 : 0);
