#!/usr/bin/env node
import assert from 'node:assert/strict';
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

try {
  const { AGENT_INLINE_FILE_LIMIT, agentPointerInfo, compileForAgent } = await vite.ssrLoadModule('/src/lib/agents/agent-runtime.ts');

  console.log('agent file pointers unit tests\n');

  const smallText = 'a'.repeat(1024);
  const largeText = 'word '.repeat(2500).trim(); // > 8 KiB

  test('small PDFs (<= 8 KiB extracted text) stay inline', () => {
    const msg = `[PDF: short.pdf]\n${smallText}`;
    assert.equal(agentPointerInfo(msg), null);
    const { context } = compileForAgent(
      [{ role: 'user', content: msg }, { role: 'user', content: 'Summarize' }],
      new Map([['short.pdf', '/tmp/.thoughtdag/materials/short.pdf.txt']]),
    );
    assert.ok(context.includes(smallText), 'small PDF text should remain inline');
  });

  test('PDFs without extracted text stay untouched', () => {
    const msg = '[PDF: scan.pdf — no extracted text yet (scanned or still extracting).]';
    assert.equal(agentPointerInfo(msg), null);
  });

  test('large PDFs (> 8 KiB extracted text) compile to pointer pointing at extracted text file', () => {
    const msg = `[PDF: paper.pdf]\n${largeText}`;
    const info = agentPointerInfo(msg);
    assert.ok(info && info.kind === 'pdf' && info.name === 'paper.pdf' && info.bodyTokens > 0);
    const txtPath = '/ws/.thoughtdag/materials/paper.pdf.txt';
    const { context, question } = compileForAgent(
      [{ role: 'user', content: msg }, { role: 'user', content: 'What is the main finding?' }],
      new Map([['paper.pdf', txtPath]]),
    );
    assert.equal(question, 'What is the main finding?');
    assert.ok(context.includes(`read the extracted text on disk with your tools: ${txtPath}`), 'should point to extracted .txt file');
    assert.ok(!context.includes(largeText), 'oversized body should be omitted from inline prompt');
  });

  test('small non-PDF files stay inline while large non-PDF files compile to disk pointer', () => {
    assert.equal(agentPointerInfo(`[File: notes.md]\n${smallText}`), null);
    const bigFile = `[File: dataset.csv]\n${largeText}`;
    const info = agentPointerInfo(bigFile);
    assert.ok(info && info.kind === 'file' && info.name === 'dataset.csv');
    const diskPath = '/ws/.thoughtdag/materials/dataset.csv';
    const { context } = compileForAgent(
      [{ role: 'user', content: bigFile }, { role: 'user', content: 'Inspect column 2' }],
      new Map([['dataset.csv', diskPath]]),
    );
    assert.ok(context.includes(`read the file on disk with your tools: ${diskPath}`));
    assert.ok(!context.includes(largeText));
  });

  test('falls back to full inline content when disk path was not materialized', () => {
    const msg = `[PDF: paper.pdf]\n${largeText}`;
    const { context } = compileForAgent(
      [{ role: 'user', content: msg }, { role: 'user', content: 'Ask' }],
      new Map(),
    );
    assert.ok(context.includes(largeText), 'should preserve inline text when filePaths lacks entry');
    assert.equal(AGENT_INLINE_FILE_LIMIT, 8 * 1024);
  });
} finally {
  await vite.close();
}

console.log(failures ? `\n${failures} failing` : '\nall passed');
process.exit(failures ? 1 : 0);
