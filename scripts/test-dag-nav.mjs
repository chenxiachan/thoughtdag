#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const bundled = execFileSync(join(ROOT, 'node_modules/.bin/esbuild'), [
  join(ROOT, 'src/lib/graph.ts'),
  '--bundle',
  '--format=esm',
  '--platform=node',
], { encoding: 'utf8' });

const { resolveDagArrowNav } = await import(`data:text/javascript;base64,${Buffer.from(bundled).toString('base64')}`);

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

const mkNode = (id, x, y, stepKind) => ({
  id,
  type: stepKind ? 'content' : 'thought',
  position: { x, y },
  data: { ...(stepKind ? { stepKind } : {}) },
});
const mkEdge = (source, target, isCrossLink = false) => ({
  id: `e-${source}-${target}`,
  source,
  target,
  data: isCrossLink ? { isCrossLink: true } : {},
});

console.log('dag arrow navigation unit tests\n');

test('ArrowUp prefers thought-chain parent over material card parent', () => {
  const nodes = [
    mkNode('mat', 0, 0, 'file'),
    mkNode('p1', 100, 0),
    mkNode('child', 0, 300),
  ];
  const edges = [mkEdge('mat', 'child'), mkEdge('p1', 'child')];
  assert(resolveDagArrowNav('child', 'ArrowUp', nodes, edges) === 'p1', 'should prefer thought parent over closer file card');
});

test('ArrowUp ignores dashed cross-links', () => {
  const nodes = [mkNode('ref', 0, 0), mkNode('p1', 300, 0), mkNode('child', 0, 300)];
  const edges = [mkEdge('ref', 'child', true), mkEdge('p1', 'child')];
  assert(resolveDagArrowNav('child', 'ArrowUp', nodes, edges) === 'p1', 'should ignore cross-link');
});

test('ArrowDown follows vertically aligned main chain before offset branches', () => {
  const nodes = [
    mkNode('root', 200, 0),
    mkNode('branch-left', -400, 300),
    mkNode('main-child', 200, 300),
    mkNode('branch-right', 800, 300),
  ];
  const edges = [
    mkEdge('root', 'branch-left'),
    mkEdge('root', 'main-child'),
    mkEdge('root', 'branch-right'),
  ];
  assert(resolveDagArrowNav('root', 'ArrowDown', nodes, edges) === 'main-child', 'should follow vertically aligned child');
});

test('ArrowLeft / ArrowRight walk siblings in visual left-to-right order and wrap', () => {
  const nodes = [
    mkNode('root', 0, 0),
    mkNode('c-right', 600, 300),
    mkNode('c-left', -600, 300),
    mkNode('c-mid', 0, 300),
  ];
  // Edge creation order deliberately scrambled vs visual X
  const edges = [
    mkEdge('root', 'c-right'),
    mkEdge('root', 'c-left'),
    mkEdge('root', 'c-mid'),
  ];
  assert(resolveDagArrowNav('c-left', 'ArrowRight', nodes, edges) === 'c-mid', 'left -> mid');
  assert(resolveDagArrowNav('c-mid', 'ArrowRight', nodes, edges) === 'c-right', 'mid -> right');
  assert(resolveDagArrowNav('c-right', 'ArrowRight', nodes, edges) === 'c-left', 'right wraps -> left');
  assert(resolveDagArrowNav('c-left', 'ArrowLeft', nodes, edges) === 'c-right', 'left wraps -> right');
});

test('Root sibling navigation excludes frames and separates content roots from thought roots', () => {
  const nodes = [
    mkNode('frame1', -100, -100, 'frame'),
    mkNode('note1', 0, 0, 'note'),
    mkNode('t2', 600, 0),
    mkNode('t1', 100, 0),
    mkNode('file1', 900, 0, 'file'),
  ];
  assert(resolveDagArrowNav('t1', 'ArrowRight', nodes, []) === 't2', 't1 -> t2');
  assert(resolveDagArrowNav('t2', 'ArrowRight', nodes, []) === 't1', 't2 wraps -> t1 (skipping notes/files/frames)');
  assert(resolveDagArrowNav('note1', 'ArrowRight', nodes, []) === 'file1', 'note1 -> file1');
});

test('Hidden nodes are skipped', () => {
  const hiddenNote = { ...mkNode('note-hidden', 300, 0, 'note'), hidden: true };
  const nodes = [mkNode('note1', 0, 0, 'note'), hiddenNote, mkNode('note2', 600, 0, 'note')];
  assert(resolveDagArrowNav('note1', 'ArrowRight', nodes, []) === 'note2', 'note1 -> note2, skipping the hidden note');
});

console.log(failures ? `\n${failures} failing` : '\nall passed');
process.exit(failures ? 1 : 0);
