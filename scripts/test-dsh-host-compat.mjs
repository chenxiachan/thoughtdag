// DSH host compatibility for the plugin's model catalog and permission presets.
//
// DSH 0.3.0 moved the model catalog from `sessionController.modelCatalog()` to
// `modelController.catalog()`, and permission presets from `names`/`apply()` to
// `catalog().options`/`set()`. The plugin supports both the old and new host
// spellings so the canvas keeps its model picker and permission modes on either
// release. These checks hold the compatibility helpers and their call sites to
// that behavior without requiring a running Harness.
// Usage: `node scripts/test-dsh-host-compat.mjs`
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(ROOT, 'dsh/lib/index.js'), 'utf8');

let failures = 0;
let checks = 0;
const ok = (name, cond, extra = '') => {
  checks++;
  if (!cond) failures++;
  console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Extract one top-level (optionally async) function declaration from the source. */
function extractFunction(name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`, 'm');
  const m = re.exec(src);
  if (!m) throw new Error(`missing function ${name} in dsh/lib/index.js`);
  let i = src.indexOf('{', m.index);
  let depth = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    const n = src[j + 1];
    if (lineComment) { if (c === '\n') lineComment = false; continue; }
    if (blockComment) { if (c === '*' && n === '/') { blockComment = false; j++; } continue; }
    if (quote) {
      if (c === '\\') { j++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && n === '/') { lineComment = true; j++; continue; }
    if (c === '/' && n === '*') { blockComment = true; j++; continue; }
    if (c === '\'' || c === '"' || c === '`') { quote = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return src.slice(m.index, j + 1);
    }
  }
  throw new Error(`unterminated function ${name} in dsh/lib/index.js`);
}

const modelCatalog = new Function(`return (${extractFunction('modelCatalog')})`)();
const permissionPresetNames = new Function(`return (${extractFunction('permissionPresetNames')})`)();
const applyPermissionPreset = new Function(`return (${extractFunction('applyPermissionPreset')})`)();

// ── model catalog ──────────────────────────────────────────────────────
const newCatalog = {
  groups: [{ id: 'deepseek-official', name: 'DeepSeek API', models: [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }] }],
  default: { provider: 'deepseek-official', model: 'deepseek-flash' },
  routableProviders: ['deepseek-official'],
  failures: [],
};
let newCatalogCalls = 0;
const newHost = {
  get(name) {
    return name === 'modelController'
      ? { catalog: async () => { newCatalogCalls++; return newCatalog; } }
      : undefined;
  },
  sessionController: {
    modelCatalog: async () => { throw new Error('the old catalog API must not run when the new one is present'); },
  },
};
ok('DSH 0.3 reads the catalog from modelController.catalog()', await modelCatalog(newHost) === newCatalog && newCatalogCalls === 1);

const oldCatalog = { groups: [], default: null, routableProviders: [], failures: [] };
const oldHost = { sessionController: { modelCatalog: async () => oldCatalog } };
ok('older DSH hosts keep reading sessionController.modelCatalog()', await modelCatalog(oldHost) === oldCatalog);

let missingError = null;
try { await modelCatalog({}); } catch (error) { missingError = error; }
ok('a host with neither catalog API reports a clear error',
  missingError instanceof Error && /no model catalog/.test(missingError.message));

ok('modelsPayload and visionModel both call the compatibility helper',
  (src.match(/await modelCatalog\(ctx\)/g) ?? []).length === 2);
ok('no awaited call to the removed sessionController.modelCatalog remains',
  !/await\s+ctx\.sessionController\.modelCatalog\(/.test(src));

// ── permission presets ─────────────────────────────────────────────────
ok('DSH 0.3 preset names come from catalog().options',
  same(permissionPresetNames({ catalog: () => ({ options: [{ value: 'workspace-write' }, { value: 'danger-full-access' }] }) }),
    ['workspace-write', 'danger-full-access']));
ok('older hosts keep reading the plain names array',
  same(permissionPresetNames({ names: ['auto', 'danger-full-access'] }), ['auto', 'danger-full-access']));

const agent = { id: 'session-1' };
const session = {};
let oldApply = null;
let oldPolicy = null;
applyPermissionPreset(
  { approval: { setPolicy(a, policy) { oldPolicy = [a, policy]; } } },
  agent,
  { apply(s, name, setPolicy) { oldApply = [s, name]; setPolicy('never'); } },
  session,
  'danger-full-access',
);
ok('older hosts still go through apply() with the approval-policy callback',
  oldApply?.[0] === session && oldApply?.[1] === 'danger-full-access'
  && oldPolicy?.[0] === agent && oldPolicy?.[1] === 'never');

let newSet = null;
applyPermissionPreset(
  { approval: { setPolicy() { throw new Error('set() owns the policy on DSH 0.3'); } } },
  agent,
  { set(s, name) { newSet = [s, name]; } },
  session,
  'danger-full-access',
);
ok('DSH 0.3 switches presets through set()',
  newSet?.[0] === session && newSet?.[1] === 'danger-full-access');

ok('the permission-modes route reads names through the compatibility helper',
  /permissionPresets \? permissionPresetNames\(permissionPresets\) : \[\]/.test(src));
ok('canvasPermission switches presets through applyPermissionPreset()',
  /applyPermissionPreset\(ctx, agent, presets, session, name\)/.test(src));

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} — ${checks - failures}/${checks} checks passed`);
process.exit(failures === 0 ? 0 : 1);
