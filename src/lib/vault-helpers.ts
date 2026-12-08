import type { ThoughtNode } from '../types';

const FRONTMATTER_BLOCK_RE = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;

/**
 * Strip leading YAML frontmatter from Markdown text, preserving internal horizontal rules.
 */
export function stripLeadingFrontmatter(raw: string): string {
  return raw.replace(FRONTMATTER_BLOCK_RE, '').trim();
}

/**
 * Format a Date in local calendar YYYY-MM-DD (matching backend vault note creation).
 */
export function formatLocalDateYmd(d: Date): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Format a Date in local YYYY-MM-DD HH:mm (matching backend append-existing headers).
 */
export function formatLocalStampHm(d: Date): string {
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${formatLocalDateYmd(d)} ${hh}:${mi}`;
}

/**
 * Determine whether a canvas node can contribute body text to an L1 user-original write-back.
 * External or unverified vault cards (L2, L3, unverified, ignore) must never be laundered into L1.
 */
export function canNodeSaveBackAsL1Body(node: ThoughtNode): boolean {
  const kind = node.data.stepKind;
  if (!kind) {
    return Boolean(node.data.response?.trim()) && !node.data.isLoading;
  }
  if (kind === 'note') {
    if (node.data.vaultSource) {
      if (node.data.vaultSource.path?.toLowerCase().endsWith('.pdf')) {
        return false;
      }
      return (
        node.data.vaultSource.sourceTier === 'L1' &&
        node.data.vaultSource.profileEligible !== false &&
        !node.data.vaultSource.externalUrl
      );
    }
    return true;
  }
  return false;
}

export interface ExternalSearchCardInput {
  title: string;
  url: string;
  snippet: string;
  engine: string;
  source?: string;
  publishedDate?: string;
  publishedAt?: string;
  authors?: string[] | string;
}

/**
 * Format an external web/academic/platform search hit into a canvas material card
 * with immutable L3 external-reference anti-pollution metadata (cannot be saved back as L1).
 */
export function buildExternalSearchCardContent(item: ExternalSearchCardInput): {
  markdown: string;
  vaultSource: NonNullable<ThoughtNode['data']['vaultSource']>;
} {
  const title = item.title.trim() || item.url || 'External Search Result';
  const sourceLabel = (item.source || item.engine || 'web').trim();
  const dateStr = (item.publishedDate || item.publishedAt || '').trim();
  const authorsStr = Array.isArray(item.authors)
    ? item.authors.filter(Boolean).join(', ')
    : (item.authors || '').trim();
  const metaBits = [sourceLabel];
  if (authorsStr) metaBits.push(authorsStr);
  if (dateStr) metaBits.push(dateStr);
  const urlLine = item.url ? `\n> URL: ${item.url}` : '';
  const body = item.snippet.trim();
  const markdown = body
    ? `# ${title}\n\n> External Reference (${metaBits.join(' · ')})${urlLine}\n\n${body}`
    : `# ${title}\n\n> External Reference (${metaBits.join(' · ')})${urlLine}`;

  return {
    markdown,
    vaultSource: {
      path: '',
      title,
      mtime: Date.now(),
      sourceTier: 'L3',
      authorship: 'external_reference',
      profileEligible: false,
      externalUrl: item.url,
      searchEngine: item.engine,
      platform: sourceLabel,
      syncedAt: new Date().toISOString(),
    },
  };
}

export function sanitizeDisplayFileName(raw: string): string {
  const clean = raw
    .replace(/[<>:"/\\|?*]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
    .trim();
  if (!clean) return 'ThoughtDAG Note.md';
  return clean.toLowerCase().endsWith('.md') ? clean : `${clean}.md`;
}

/**
 * Build the initial L1 write-back filename and Markdown body strictly from eligible L1/Q&A nodes.
 */
export function buildSaveBackDraft(nodes: ThoughtNode[]): {
  fileName: string;
  body: string;
  eligibleCount: number;
} {
  const eligible = nodes.filter(canNodeSaveBackAsL1Body);
  if (eligible.length === 0) {
    return { fileName: 'ThoughtDAG Note.md', body: '', eligibleCount: 0 };
  }
  if (eligible.length === 1) {
    const n = eligible[0];
    const titleSeed = (n.data.question || 'ThoughtDAG Note').split('\n')[0].replace(/^#+\s*/, '');
    const fileName = sanitizeDisplayFileName(titleSeed);
    const body =
      n.data.stepKind === 'note'
        ? n.data.question
        : `## ${n.data.question || 'ThoughtDAG Synthesis'}\n\n${n.data.response || ''}`;
    return { fileName, body: body.trim(), eligibleCount: 1 };
  }
  const firstSeed = (eligible[0].data.question || 'ThoughtDAG Synthesis').split('\n')[0].replace(/^#+\s*/, '');
  const sections = eligible.map((n) =>
    n.data.stepKind === 'note'
      ? n.data.question.trim()
      : `## ${n.data.question || 'Note'}\n\n${(n.data.response || '').trim()}`,
  );
  return {
    fileName: sanitizeDisplayFileName(`${firstSeed} Summary`),
    body: sections.filter(Boolean).join('\n\n---\n\n'),
    eligibleCount: eligible.length,
  };
}

/**
 * Build a save-back preview string aligned byte-for-byte with backend disk formatting.
 */
export function buildSaveBackPreview(opts: {
  mode: 'create-new' | 'append-existing';
  body: string;
  sourcePaths: string[];
  now?: Date;
}): string {
  const now = opts.now ?? new Date();
  const cleanBody = stripLeadingFrontmatter(opts.body.trim());
  const seen = new Set<string>();
  const refLines: string[] = [];
  for (const raw of opts.sourcePaths) {
    const clean = raw.trim().replace(/\\/g, '/');
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    const noExt = clean.replace(/\.md$/i, '');
    const base = noExt.split('/').pop() ?? noExt;
    refLines.push(`- ${noExt.includes('/') ? `[[${noExt}|${base}]]` : `[[${base}]]`}`);
  }
  const refsBlock = refLines.length > 0 ? `\n\n## References\n\n${refLines.join('\n')}` : '';

  if (opts.mode === 'create-new') {
    const fm = [
      '---',
      'source_tier: L1',
      'authorship: user_original',
      'profile_eligible: true',
      `created: ${formatLocalDateYmd(now)}`,
      'origin: thoughtdag-canvas',
      '---',
    ].join('\n');
    return `${fm}\n\n${cleanBody}${refsBlock}`;
  }
  return `---\n\n## ThoughtDAG Note (${formatLocalStampHm(now)})\n\n${cleanBody}${refsBlock}`;
}

export function findNonOverlappingPos(
  anchor: { x: number; y: number },
  nodes: ThoughtNode[],
  offsets: Array<{ dx: number; dy: number }>,
  fallback?: (count: number) => { dx: number; dy: number },
): { x: number; y: number } {
  const CARD_W = 420;
  const CARD_H = 300;
  const overlaps = (x: number, y: number) =>
    nodes.some((n) => {
      const nw = n.measured?.width ?? n.width ?? 440;
      const nh = n.measured?.height ?? n.height ?? 280;
      return (
        x < n.position.x + nw + 24 &&
        x + CARD_W + 24 > n.position.x &&
        y < n.position.y + nh + 24 &&
        y + CARD_H + 24 > n.position.y
      );
    });

  for (const off of offsets) {
    const cx = anchor.x + off.dx;
    const cy = anchor.y + off.dy;
    if (!overlaps(cx, cy)) return { x: cx, y: cy };
  }
  const fb = fallback ? fallback(offsets.length) : { dx: 480, dy: offsets.length * 240 };
  return { x: anchor.x + fb.dx, y: anchor.y + fb.dy };
}

const EVIDENCE_OFFSETS: Array<{ dx: number; dy: number }> = [
  { dx: -480, dy: 0 },
  { dx: -480, dy: -320 },
  { dx: 560, dy: 0 },
  { dx: 560, dy: -320 },
  { dx: -940, dy: 0 },
  { dx: -940, dy: -320 },
  { dx: 0, dy: -340 },
  { dx: -480, dy: -640 },
  { dx: 560, dy: -640 },
];

/**
 * Place retrieved evidence cards beside or above the anchor (`y <= basePos.y`)
 * so downstream context arrows never flow upward against canvas gravity.
 */
export function computeEvidenceCardPosition(
  basePos: { x: number; y: number },
  existingNodes: ThoughtNode[],
  index: number,
): { x: number; y: number } {
  const start = index % EVIDENCE_OFFSETS.length;
  const rotated = [...EVIDENCE_OFFSETS.slice(start), ...EVIDENCE_OFFSETS.slice(0, start)];
  return findNonOverlappingPos(basePos, existingNodes, rotated, () => ({
    dx: -480 - index * 460,
    dy: -320,
  }));
}
