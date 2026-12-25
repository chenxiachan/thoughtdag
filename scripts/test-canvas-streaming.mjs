// Run with CHROME_PATH pointing to Chrome, or with Playwright's Chromium installed.
// Use a disposable browser context and synthetic stream updates. No API keys.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const executablePath = process.env.CHROME_PATH || chromium.executablePath();
const skip = !process.env.CHROME_PATH && !existsSync(executablePath) && 'Set CHROME_PATH to run the canvas geometry test';

test('streaming keeps cards and wires in place until the answer settles', { skip }, async (t) => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }, logLevel: 'error' });
  t.after(() => server.close());
  await server.listen();
  const url = server.resolvedUrls.local[0];
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', (route) => route.request().url().startsWith(url) ? route.continue() : route.abort());
  await page.addInitScript(() => {
    localStorage.setItem('thoughtdag.seeded', 'yes');
    localStorage.setItem('thoughtdag.tutorialDone', '1');
  });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForFunction(() => window.__store?.persist.hasHydrated() && window.__rf);
  await page.evaluate(() => {
    window.__store.getState().setNodes([{
      id: 'stream', type: 'thought', position: { x: 0, y: 0 },
      data: {
        question: 'Check the project notes', response: '', responses: [], responseIndex: -1,
        isLoading: true, isCollapsed: false, isEditing: false, isEditingResponse: false,
        highlights: [], attachments: [], tokenCount: 0, roleMode: 'inherit',
      },
    }]);
  });
  const card = page.locator('.thought-node');
  await card.waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await page.waitForTimeout(700); // The canvas centers a newly inserted card over 400 ms.

  for (const [mode, zoom] of [['map', 0.52], ['work', 1], ['folded', 1]]) {
    await page.evaluate(async ({ mode, zoom }) => {
      const store = window.__store.getState();
      const [node] = store.nodes;
      store.setNodes([{ ...node, data: { ...node.data, isCollapsed: mode === 'folded', response: '' } }]);
      await window.__rf.setViewport({ x: 140, y: 125, zoom });
    }, { mode, zoom });
    await page.waitForFunction((zoom) => window.__rf.getViewport().zoom === zoom, zoom);
    await page.waitForTimeout(120); // Let the new zoom tier and the handles settle.
    const samples = await card.evaluate(async (el) => {
      const geometry = new Set();
      const measure = () => {
        const rect = el.getBoundingClientRect();
        const anchor = el.querySelector('.react-flow__handle-bottom').getBoundingClientRect();
        geometry.add([rect.x, rect.y, rect.height, anchor.y].map((x) => x.toFixed(2)).join(', '));
      };
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      measure();
      for (const chunk of ['Checked', ' the notes.\n', 'First review the plan. '.repeat(16), '\n\n', 'Next item.\n'.repeat(200), 'Done.']) {
        const store = window.__store.getState();
        const [node] = store.nodes;
        store.setNodes([{ ...node, data: { ...node.data, response: node.data.response + chunk } }]);
        await new Promise((resolve) => setTimeout(resolve, 110));
        measure();
      }
      observer.disconnect();
      return [...geometry];
    });
    assert.equal(samples.length, 1, mode + ' card and bottom anchor moved: ' + samples.join(' | '));
    assert.equal(await card.locator('[data-zoom-text], [data-folded-abstract]').count(), 0);
    assert.match(await card.locator('[data-stream-preview]').textContent(), mode === 'work' ? /Done\./ : /Checked/);
  }

  await page.evaluate(async () => {
    const store = window.__store.getState();
    const [node] = store.nodes;
    store.setNodes([{ ...node, data: { ...node.data, isLoading: false, responses: [node.data.response], responseIndex: 0 } }]);
    await window.__rf.setViewport({ x: 140, y: 125, zoom: 0.52 });
  });
  await card.locator('[data-zoom-text]').waitFor({ timeout: 5000 });
  assert.deepEqual(errors, []);
});
