import fs from 'node:fs';
import path from 'node:path';
import { sleep } from './harness.mjs';

export function longMarkdown(tag = 'Section', paragraphs = 18) {
  const blocks = [`## ${tag} Analysis\n`];
  for (let i = 1; i <= paragraphs; i++) {
    blocks.push(
      `### ${tag} Point ${i}\n\n` +
      `Paragraph ${i} for **${tag}** examines system invariants, memory retention, bounding-box layout coordination, ` +
      `and multi-step reasoning across branches. Consider expression $E_${i} = \\alpha \\cdot x^2 + \\beta_{${i}}$ ` +
      `with empirical convergence bounds verified over repeated trials.\n\n` +
      `- Observation ${i}.1: deterministic state preservation across transitions\n` +
      `- Observation ${i}.2: zero cross-node interference under rapid switching\n`,
    );
  }
  blocks.push('```ts\nexport function verifyInvariant(x: number): boolean {\n  return Number.isFinite(x) && x >= 0;\n}\n```\n');
  return blocks.join('\n');
}

export function longQuestion(tag = 'Question', lines = 16) {
  const parts = [`**${tag}**: Evaluate the following multi-part constraints carefully:`];
  for (let i = 1; i <= lines; i++) {
    parts.push(`${i}. Constraint ${i} for ${tag}: verify layout, scroll restoration, and decision stability across zoom levels.`);
  }
  return parts.join('\n');
}

export function buildThoughtNode(id, overrides = {}) {
  const { position, data, ...rest } = overrides;
  const response = data?.response ?? `Response for ${id}`;
  const responses = data?.responses ?? (response ? [response] : []);
  const responseIndex = data?.responseIndex ?? (responses.length > 0 ? responses.length - 1 : -1);
  return {
    id,
    type: 'thought',
    position: position ?? { x: 0, y: 0 },
    dragHandle: '.drag-handle',
    data: {
      question: `Question for ${id}`,
      response,
      responses,
      responseIndex,
      isCollapsed: false,
      isEditing: false,
      isEditingResponse: false,
      isLoading: false,
      tokenCount: Math.max(10, Math.round((response.length + 20) / 4)),
      highlights: [],
      highlightMode: 'tag',
      attachments: [],
      excludedAttachmentIds: [],
      includedAttachmentIds: [],
      roleMode: 'inherit',
      isRoot: false,
      isBranch: false,
      ...data,
    },
    ...rest,
  };
}

export function buildEdge(source, target, overrides = {}) {
  const isBranch = !!overrides.data?.isBranchFromSelection;
  return {
    id: `edge-${source}-${target}`,
    source,
    sourceHandle: isBranch ? 'branch' : 'continue',
    target,
    targetHandle: isBranch ? 'left' : 'top',
    type: 'smoothstep',
    ...overrides,
  };
}

export function buildChainFixture({
  name = 'Chain Fixture',
  count = 3,
  longContent = true,
  longQuestions = true,
  withSummaries = false,
  withLastContextHash = false,
  takeawayTypes = [],
} = {}) {
  const nodes = [];
  const edges = [];
  const stepY = longContent ? (longQuestions ? 860 : 760) : 380;
  for (let i = 0; i < count; i++) {
    const id = `n${i + 1}`;
    const q = longQuestions ? longQuestion(`Node ${id}`, 16) : `Question ${i + 1} for ${id}`;
    const r = longContent ? longMarkdown(`Node ${id}`, 18) : `Short concise answer for ${id}.`;
    const summaries = withSummaries ? [`Summary of ${id}: key finding established.`] : undefined;
    nodes.push(buildThoughtNode(id, {
      position: { x: 100, y: i * stepY },
      data: {
        question: q,
        response: r,
        responses: [r],
        responseIndex: 0,
        isRoot: i === 0,
        ...(summaries ? { summaries } : {}),
        ...(takeawayTypes[i] ? { takeawayTypes: [takeawayTypes[i]], conclusives: [3] } : {}),
        ...(withLastContextHash && i > 0
          ? {
              lastContextHash: `hash-${id}-v1`,
              lastContextParts: {
                [`n${i}`]: {
                  h: `part-n${i}-v1`,
                  head: `Q: Question ${i} for n${i} A: Initial upstream content for n${i}.`,
                },
              },
            }
          : {}),
      },
    }));
    if (i > 0) edges.push(buildEdge(`n${i}`, id));
  }
  return { version: 1, name, nodes, edges };
}

export function buildAwaitingAskFixture({ name = 'Awaiting Ask Fixture' } = {}) {
  const r1 = longMarkdown('ParentQA', 12);
  const n1 = buildThoughtNode('n1', {
    position: { x: 100, y: 0 },
    data: {
      question: 'Parent analytical question for zoom stability',
      response: r1,
      responses: [r1],
      responseIndex: 0,
      isRoot: true,
    },
  });
  const n2 = buildThoughtNode('n2', {
    position: { x: 100, y: 580 },
    data: {
      question: '',
      response: '',
      responses: [],
      responseIndex: -1,
      isRoot: false,
    },
  });
  const n3 = buildThoughtNode('n3', {
    position: { x: 760, y: 0 },
    data: {
      question: '',
      response: '',
      responses: [],
      responseIndex: -1,
      stepKind: 'human',
      instruction: 'Human input checkpoint',
      isRoot: false,
    },
  });
  const n4 = buildThoughtNode('n4', {
    position: { x: 760, y: 360 },
    data: {
      question: 'Follow-up after human turn',
      response: longMarkdown('HumanChild', 6),
      responses: [longMarkdown('HumanChild', 6)],
      responseIndex: 0,
      isRoot: false,
    },
  });
  return {
    version: 1,
    name,
    nodes: [n1, n2, n3, n4],
    edges: [buildEdge('n1', 'n2'), buildEdge('n3', 'n4')],
  };
}

export function buildMultiVersionFixture({ name = 'Multi Version Fixture' } = {}) {
  const v1 = longMarkdown('VersionOne', 18);
  const v2 = longMarkdown('VersionTwo', 20);
  const n1 = buildThoughtNode('n1', {
    position: { x: 100, y: 0 },
    data: {
      question: longQuestion('VersionedNode', 14),
      response: v1,
      responses: [v1, v2],
      responseIndex: 0,
      isRoot: true,
    },
  });
  return { version: 1, name, nodes: [n1], edges: [] };
}

export function buildMultiBranchDagFixture({ name = 'Multi-Branch DAG', count = 12 } = {}) {
  const nodes = [];
  const edges = [];

  const mk = (id, x, y, opts = {}) => {
    const r = opts.short ? `Short answer for ${id}.` : longMarkdown(`Branch-${id}`, 14);
    nodes.push(buildThoughtNode(id, {
      position: { x, y },
      data: {
        question: opts.awaiting ? '' : (opts.short ? `Short Q ${id}` : longQuestion(`Q-${id}`, 12)),
        response: opts.awaiting ? '' : r,
        responses: opts.awaiting ? [] : [r],
        responseIndex: opts.awaiting ? -1 : 0,
        isCollapsed: !!opts.collapsed,
        isRoot: !!opts.isRoot,
        isBranch: !!opts.isBranch,
        ...(opts.takeaway ? { takeawayTypes: [opts.takeaway], conclusives: [3] } : {}),
      },
    }));
  };

  // Main spine (n1 -> n2 -> n3 -> n4)
  mk('n1', 100, 0, { isRoot: true, takeaway: 'insight' });
  mk('n2', 100, 880, { collapsed: true, takeaway: 'decision' });
  mk('n3', 100, 1140, { takeaway: 'insight' });
  mk('n4', 100, 2020, { awaiting: true });
  edges.push(buildEdge('n1', 'n2'), buildEdge('n2', 'n3'), buildEdge('n3', 'n4'));

  // Branch A off n1 (explore) -> n5 -> n6 -> n7
  mk('n5', 740, 80, { isBranch: true, takeaway: 'pivot' });
  mk('n6', 740, 960, { short: true });
  mk('n7', 740, 1260, {});
  edges.push(
    buildEdge('n1', 'n5', { data: { isBranchFromSelection: true, branchFromText: 'system invariants' } }),
    buildEdge('n5', 'n6'),
    buildEdge('n6', 'n7'),
  );

  // Branch B off n2 (explore) -> n8 -> n9
  mk('n8', 1380, 560, { isBranch: true, takeaway: 'ruleout' });
  mk('n9', 1380, 1440, { collapsed: true });
  edges.push(
    buildEdge('n2', 'n8', { data: { isBranchFromSelection: true, branchFromText: 'decision' } }),
    buildEdge('n8', 'n9'),
  );

  // Merge + additional nodes up to count
  mk('n10', 100, 2320, {});
  edges.push(buildEdge('n4', 'n10'), buildEdge('n7', 'n10', { data: { isCrossLink: true } }));

  let extraIdx = 11;
  while (nodes.length < count) {
    const id = `n${extraIdx}`;
    const prevId = extraIdx === 11 ? 'n9' : `n${extraIdx - 1}`;
    mk(id, 1380, 1776 + (extraIdx - 11) * 880, {});
    edges.push(buildEdge(prevId, id));
    extraIdx++;
  }

  return { version: 1, name, nodes, edges };
}

export async function importFixtureViaUi(page, fixtureObj, tmpDir) {
  const filename = `${(fixtureObj.name || 'fixture').replace(/[^a-zA-Z0-9_-]+/g, '_')}.thoughtdag.json`;
  const filePath = path.join(tmpDir, filename);
  fs.writeFileSync(filePath, JSON.stringify(fixtureObj, null, 2), 'utf8');

  // Open ProjectSwitcher dropdown (top-left)
  const switcherBtn = page.locator('.absolute.top-4.left-4 button').first();
  await switcherBtn.click();
  const fileInput = page.locator('.absolute.top-4.left-4 input[type="file"][accept*=".json"]').first();
  await fileInput.waitFor({ state: 'attached', timeout: 5000 });
  await fileInput.setInputFiles(filePath);

  const expectedName = fixtureObj.name?.trim() || filename.replace(/\.thoughtdag\.json$|\.json$/i, '');
  const minVisible = fixtureObj.nodes.length > 0 ? 1 : 0;
  await page.waitForFunction(
    ({ name, minNodes }) => {
      const btn = document.querySelector('.absolute.top-4.left-4 button');
      const btnText = btn?.textContent ?? '';
      const nameOk = !name || btnText.includes(name);
      const nodesOk = document.querySelectorAll('.react-flow__node').length >= minNodes;
      return nameOk && nodesOk;
    },
    { name: expectedName, minNodes: minVisible },
    { timeout: 15000 },
  );
  await sleep(500);
}

export async function addCustomChatProviderViaUi(page, { name = 'MockChat', baseURL, apiKey = 'sk-mock-chat' }) {
  await page.locator('[data-top-toolbar]').waitFor({ state: 'visible', timeout: 8000 });
  const entry = page.locator('[data-apikey-entry]').first();
  if (await entry.count()) {
    await entry.click();
    if (!(await page.locator('[data-apikey-tab="slow"]').isVisible().catch(() => false))) {
      const pickerKey = page.locator('[data-picker-apikey]').first();
      if (await pickerKey.isVisible().catch(() => false)) await pickerKey.click();
    }
  } else {
    const pickerBtn = page.locator('[data-top-toolbar] button:has(svg.lucide-cpu)').first();
    await pickerBtn.click();
    await page.locator('[data-picker-apikey]').click();
  }

  await page.locator('[data-apikey-tab="slow"]').click();
  await page.locator('[data-provider-add]').click();
  await page.locator('[data-preset="custom"]').click();
  await page.locator('[data-provider-url]').fill(baseURL);
  const nameInput = page.locator('[data-provider-url]').locator('xpath=following::input[1]');
  if (await nameInput.count()) await nameInput.fill(name);
  await page.locator('[data-provider-key]').fill(apiKey);
  await page.locator('[data-provider-probe]').click();
  await page.locator('[data-provider-models]').waitFor({ state: 'visible', timeout: 8000 });
  await page.locator('[data-provider-save]').click();
  await page.locator('[data-provider-save]').waitFor({ state: 'detached', timeout: 8000 }).catch(() => {});
  await sleep(250);

  const closeBtn = page.locator('.fixed.inset-0 button:has(svg.lucide-x)').first();
  if (await closeBtn.isVisible().catch(() => false)) await closeBtn.click();
}

export async function openJudgeSettingsViaUi(page) {
  await page.locator('[data-top-toolbar]').waitFor({ state: 'visible', timeout: 8000 });
  const entry = page.locator('[data-apikey-entry]').first();
  if (await entry.count()) {
    await entry.click();
    if (!(await page.locator('[data-apikey-tab="fast"]').isVisible().catch(() => false))) {
      const pickerJudge = page.locator('[data-picker-judge]').first();
      if (await pickerJudge.isVisible().catch(() => false)) await pickerJudge.click();
    } else {
      await page.locator('[data-apikey-tab="fast"]').click();
    }
  } else {
    const modelBtn = page.locator('[data-top-toolbar] button:has(svg.lucide-cpu)').first();
    await modelBtn.click();
    await page.locator('[data-picker-judge]').click();
  }
  await page.locator('[data-judge-settings]').waitFor({ state: 'visible', timeout: 8000 });
}

export async function selectDashScopeInJudgeSettings(page, { key = 'sk-dashscope-test', model = 'qwen-plus', region = 'cn', baseUrl } = {}) {
  const otherBtn = page.locator('[data-judge-other]');
  if (await otherBtn.isVisible().catch(() => false)) {
    await otherBtn.click();
  }
  const select = page.locator('[data-judge-provider]');
  await select.waitFor({ state: 'visible', timeout: 5000 });
  const options = await select.locator('option').evaluateAll((els) => els.map((o) => ({ value: o.value, text: o.textContent })));
  const hasDash = options.some((o) => o.value === 'dashscope');
  if (!hasDash) {
    throw new Error(`Provider 'dashscope' not found in [data-judge-provider]. Options: ${JSON.stringify(options)}`);
  }
  await select.selectOption('dashscope');
  await sleep(100);

  const settingsRoot = page.locator('[data-judge-settings]');
  // Fill API key input (password input inside JudgeSettings)
  const keyInput = settingsRoot.locator('input[type="password"]').first();
  if (await keyInput.count()) {
    await keyInput.fill(key);
  }

  // Model input (text input or select inside JudgeSettings)
  if (model !== undefined) {
    const modelInput = settingsRoot.locator('input[data-judge-dashscope-model], input[placeholder*="qwen"], input[type="text"]').first();
    if (await modelInput.count()) await modelInput.fill(model);
  }

  // Region or custom baseURL if exposed
  if (region) {
    const regionSel = settingsRoot.locator('select[data-judge-dashscope-region], select').nth(1);
    if (await regionSel.count()) {
      await regionSel.selectOption(region).catch(() => {});
    }
  }
  if (baseUrl) {
    const urlInput = settingsRoot.locator('input[data-judge-dashscope-url], input[placeholder*="dashscope"], input[placeholder*="http"]').first();
    if (await urlInput.count()) await urlInput.fill(baseUrl);
  }
}
