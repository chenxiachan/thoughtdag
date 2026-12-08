#!/usr/bin/env node
import { createServer as createViteServer } from 'vite';

const memStorage = new Map();
globalThis.localStorage = {
  getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
  setItem: (k, v) => { memStorage.set(k, String(v)); },
  removeItem: (k) => { memStorage.delete(k); },
  clear: () => { memStorage.clear(); },
};
globalThis.document = {
  addEventListener: () => {},
  removeEventListener: () => {},
  visibilityState: 'visible',
};
globalThis.window = {
  location: { origin: 'http://localhost:5173', hostname: 'localhost', protocol: 'http:', search: '', hash: '' },
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => true,
};
globalThis.location = globalThis.window.location;

const vite = await createViteServer({
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
});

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

try {
  const { extractToolError } = await vite.ssrLoadModule('/src/lib/agents/agent-runtime.ts');

  console.log('tool & generation error display unit tests\n');

  test('extractToolError handles plain string results (Claude Code / Codex)', () => {
    assert(extractToolError('permission denied') === 'permission denied', 'plain string');
    assert(extractToolError('   ') === undefined, 'whitespace returns undefined');
  });

  test('extractToolError handles structured object and Pi content array results', () => {
    assert(extractToolError({ error: 'command failed with exit 1' }) === 'command failed with exit 1', 'error field');
    assert(extractToolError({ message: 'file not found' }) === 'file not found', 'message field');
    assert(
      extractToolError({ content: [{ type: 'text', text: 'line 1' }, { type: 'text', text: 'line 2' }] }) === 'line 1\nline 2',
      'content text array',
    );
    assert(extractToolError(null) === undefined, 'null');
    assert(extractToolError({}) === undefined, 'empty object');
  });

  test('extractToolError keeps the start and the end of long output', () => {
    const long = `${'x'.repeat(1000)}\nFAIL: 3 tests failed`;
    const out = extractToolError(long);
    assert(out.length <= 603, `kept to about 600 chars (${out.length})`);
    assert(out.startsWith('xxx'), 'start kept');
    assert(out.endsWith('FAIL: 3 tests failed'), 'end kept');
  });

  test('extractToolError reads MCP content blocks sent as JSON text', () => {
    const json = JSON.stringify([{ type: 'text', text: 'tool failed: not found' }]);
    assert(extractToolError(json) === 'tool failed: not found', 'JSON text blocks');
    assert(extractToolError('[not json') === '[not json', 'bracketed plain text stays as is');
  });
} finally {
  await vite.close();
}

console.log(failures ? `\n${failures} failing` : '\nall passed');
process.exit(failures ? 1 : 0);
