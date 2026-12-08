import {
  DEFAULT_POLICY_CONFIG,
  DEFAULT_SYSTEM_IGNORE_PATHS,
  type DirectoryPolicyRule,
  type FrontmatterTierRule,
  type NoteClassification,
  type SourceTier,
  type TierPreset,
  type VaultFileMeta,
  type VaultPolicyConfig,
  type YoloRagScope,
} from './types';

function cleanFolder(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/\*$/, '');
}

function cleanTag(raw: string): string {
  return raw.trim().replace(/^#/, '').toLowerCase();
}

const FRONTMATTER_BLOCK_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const INLINE_TAG_RE = /(?:^|[\s(])#([A-Za-z0-9_/\-\u4e00-\u9fff]+)/g;

function stripQuotes(val: string): string {
  const t = val.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

/**
 * Parse simple YAML frontmatter key/value pairs and list properties from raw Markdown.
 */
export function parseSimpleFrontmatter(rawContent: string): Record<string, unknown> {
  const m = rawContent.match(FRONTMATTER_BLOCK_RE);
  if (!m) return {};
  const out: Record<string, unknown> = {};
  const lines = m[1].split(/\r?\n/);
  let activeListKey: string | null = null;
  let activeList: string[] = [];

  const flushList = () => {
    if (activeListKey && activeList.length > 0) {
      out[activeListKey] = activeList;
    }
    activeListKey = null;
    activeList = [];
  };

  for (const line of lines) {
    const listItem = line.match(/^\s+-\s+(.+?)\s*$/);
    if (listItem && activeListKey) {
      const item = stripQuotes(listItem[1]);
      if (item) activeList.push(item);
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) {
      flushList();
      continue;
    }
    flushList();
    const key = kv[1];
    const rawVal = kv[2].trim();
    if (!rawVal) {
      activeListKey = key;
      activeList = [];
      continue;
    }
    if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      const items = rawVal
        .slice(1, -1)
        .split(',')
        .map((s) => stripQuotes(s))
        .filter(Boolean);
      out[key] = items;
      continue;
    }
    const val = stripQuotes(rawVal);
    if (val === 'true') out[key] = true;
    else if (val === 'false') out[key] = false;
    else out[key] = val;
  }
  flushList();
  return out;
}

/**
 * Extract normalized tags from frontmatter properties and Markdown body inline #tags.
 */
export function extractTagsFromContent(rawContent: string, frontmatter?: Record<string, unknown>): string[] {
  const tags = new Set<string>();
  const fm = frontmatter ?? parseSimpleFrontmatter(rawContent);
  for (const field of [fm.tags, fm.tag]) {
    if (Array.isArray(field)) {
      for (const item of field) {
        if (typeof item === 'string' && cleanTag(item)) tags.add(cleanTag(item));
      }
    } else if (typeof field === 'string' && field.trim()) {
      const stripped = field.trim().replace(/^\[|\]$/g, '');
      for (const part of stripped.split(/[\s,]+/)) {
        if (cleanTag(part)) tags.add(cleanTag(part));
      }
    }
  }

  const bodyOnly = rawContent
    .replace(FRONTMATTER_BLOCK_RE, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]+`/g, ' ');
  for (const match of bodyOnly.matchAll(INLINE_TAG_RE)) {
    const cleaned = cleanTag(match[1] ?? '');
    if (cleaned) tags.add(cleaned);
  }
  return [...tags];
}

function findBestDirectoryRule(
  relPath: string,
  directoryDefaults: Record<string, DirectoryPolicyRule>,
): DirectoryPolicyRule | null {
  let bestFolder = '';
  let bestRule: DirectoryPolicyRule | null = null;
  for (const [folder, rule] of Object.entries(directoryDefaults)) {
    const cleaned = cleanFolder(folder);
    if (!cleaned) continue;
    if (pathMatchesPrefix(relPath, cleaned) && cleaned.length > bestFolder.length) {
      bestFolder = cleaned;
      bestRule = rule;
    }
  }
  return bestRule;
}

/**
 * Check whether a vault-relative path is excluded by system ignores, policy ignore/exclude rules,
 * optional include folders, or directory-level ignore defaults.
 */
export function isPathIgnoredByPolicy(
  relPath: string,
  policy: VaultPolicyConfig,
  opts?: { ignoreIncludeRules?: boolean },
): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  const ignoreList = [...new Set([...DEFAULT_SYSTEM_IGNORE_PATHS, ...policy.ignorePaths, ...policy.excludeFolders])];
  if (matchesIgnore(normalized, ignoreList)) return true;
  if (!opts?.ignoreIncludeRules && policy.includeFolders.length > 0 && !policy.includeFolders.some((f) => pathMatchesPrefix(normalized, f))) {
    return true;
  }
  return findBestDirectoryRule(normalized, policy.directoryDefaults)?.sourceTier === 'ignore';
}

/**
 * Classify a note using existing metadata enriched with frontmatter and inline tags parsed from raw Markdown.
 */
export function classifyNoteWithContent(
  note: Pick<VaultFileMeta, 'path' | 'frontmatter' | 'tags'>,
  rawContent: string | null | undefined,
  policy: VaultPolicyConfig,
): NoteClassification {
  let frontmatter = note.frontmatter;
  const parsedFm = rawContent ? parseSimpleFrontmatter(rawContent) : {};
  if ((!frontmatter || Object.keys(frontmatter).length === 0) && Object.keys(parsedFm).length > 0) {
    frontmatter = parsedFm;
  }
  const mergedTags = rawContent
    ? [...new Set([...(note.tags ?? []).map(cleanTag).filter(Boolean), ...extractTagsFromContent(rawContent, frontmatter)])]
    : note.tags;
  return classifyNote({ path: note.path, frontmatter, tags: mergedTags }, policy);
}

export function parseSourceTier(value: unknown): SourceTier | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (v === 'l1' || v === 'original' || v === 'user_original') return 'L1';
  if (v === 'l2' || v === 'annotated') return 'L2';
  if (v === 'l3' || v === 'external' || v === 'external_reference') return 'L3';
  if (v === 'unverified') return 'unverified';
  if (v === 'ignore' || v === 'ignored') return 'ignore';
  return null;
}

function defaultAuthorshipForTier(tier: SourceTier): string {
  if (tier === 'L1') return 'user_original';
  if (tier === 'L2') return 'annotated';
  if (tier === 'L3') return 'external_reference';
  if (tier === 'ignore') return 'ignored';
  return 'unverified';
}

function pathMatchesPrefix(relPath: string, prefixRaw: string): boolean {
  const prefix = cleanFolder(prefixRaw);
  if (!prefix) return false;
  const p = relPath.replace(/\\/g, '/').toLowerCase();
  const pref = prefix.toLowerCase();
  return p === pref || p.startsWith(`${pref}/`);
}

function pathContainsSegment(relPath: string, segmentRaw: string): boolean {
  const seg = cleanFolder(segmentRaw).toLowerCase();
  if (!seg || seg.includes('/')) return false;
  return relPath
    .replace(/\\/g, '/')
    .toLowerCase()
    .split('/')
    .some((part) => part === seg);
}

function matchesIgnore(relPath: string, ignorePaths: string[]): boolean {
  for (const ig of ignorePaths) {
    const cleaned = cleanFolder(ig);
    if (!cleaned) continue;
    if (pathMatchesPrefix(relPath, cleaned) || pathContainsSegment(relPath, cleaned)) {
      return true;
    }
  }
  return false;
}

function normalizeDirectoryRule(entry: unknown): DirectoryPolicyRule | null {
  if (typeof entry === 'string') {
    const tier = parseSourceTier(entry);
    if (!tier) return null;
    return {
      sourceTier: tier,
      authorship: defaultAuthorshipForTier(tier),
      profileEligible: tier === 'L1',
    };
  }
  if (!entry || typeof entry !== 'object') return null;
  const obj = entry as Record<string, unknown>;
  const tier = parseSourceTier(obj.source_tier ?? obj.sourceTier ?? obj.tier);
  if (!tier) return null;
  const authorship =
    typeof obj.authorship === 'string' && obj.authorship.trim()
      ? obj.authorship.trim()
      : defaultAuthorshipForTier(tier);
  const profileEligible =
    typeof obj.profile_eligible === 'boolean'
      ? obj.profile_eligible
      : typeof obj.profileEligible === 'boolean'
        ? obj.profileEligible
        : tier === 'L1';
  return { sourceTier: tier, authorship, profileEligible };
}

/**
 * Parse a vault-policy.json document into a strict fail-closed VaultPolicyConfig.
 */
export function parseVaultPolicyJson(raw: string): VaultPolicyConfig {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('vault-policy.json must contain a JSON object');
  }

  const rawDefaults = parsed.directory_defaults ?? parsed.directoryDefaults;
  const directoryDefaults: Record<string, DirectoryPolicyRule> = {};
  if (rawDefaults && typeof rawDefaults === 'object' && !Array.isArray(rawDefaults)) {
    for (const [folder, entry] of Object.entries(rawDefaults as Record<string, unknown>)) {
      const cleanedFolder = cleanFolder(folder);
      const rule = normalizeDirectoryRule(entry);
      if (cleanedFolder && rule) {
        directoryDefaults[cleanedFolder] = rule;
      }
    }
  }

  const rawIgnore = parsed.ignore_paths ?? parsed.ignorePaths;
  const ignoreSet = new Set<string>([...DEFAULT_SYSTEM_IGNORE_PATHS]);
  if (Array.isArray(rawIgnore)) {
    for (const item of rawIgnore) {
      if (typeof item === 'string' && cleanFolder(item)) {
        ignoreSet.add(cleanFolder(item));
      }
    }
  }

  const rawReqKeys = parsed.required_yaml_keys ?? parsed.requiredYamlKeys;
  const requiredYamlKeys = Array.isArray(rawReqKeys)
    ? rawReqKeys.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [...DEFAULT_POLICY_CONFIG.requiredYamlKeys];

  const strList = (val: unknown): string[] =>
    Array.isArray(val) ? val.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];

  const rawFmRules = parsed.frontmatter_tier_rules ?? parsed.frontmatterTierRules;
  const frontmatterTierRules: FrontmatterTierRule[] = [];
  if (Array.isArray(rawFmRules)) {
    for (const item of rawFmRules) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const tier = parseSourceTier(obj.tier ?? obj.source_tier ?? obj.sourceTier);
      if (typeof obj.key === 'string' && obj.key.trim() && tier) {
        frontmatterTierRules.push({
          key: obj.key.trim(),
          equals: typeof obj.equals === 'string' ? obj.equals : undefined,
          tier,
          authorship: typeof obj.authorship === 'string' ? obj.authorship : undefined,
          profileEligible: typeof obj.profileEligible === 'boolean' ? obj.profileEligible : undefined,
        });
      }
    }
  }

  return {
    directoryDefaults,
    ignorePaths: [...ignoreSet],
    requiredYamlKeys,
    failClosed:
      typeof parsed.fail_closed === 'boolean'
        ? parsed.fail_closed
        : typeof parsed.failClosed === 'boolean'
          ? parsed.failClosed
          : true,
    includeFolders: strList(parsed.include_folders ?? parsed.includeFolders).map(cleanFolder).filter(Boolean),
    excludeFolders: strList(parsed.exclude_folders ?? parsed.excludeFolders).map(cleanFolder).filter(Boolean),
    includeTags: strList(parsed.include_tags ?? parsed.includeTags).map(cleanTag).filter(Boolean),
    excludeTags: strList(parsed.exclude_tags ?? parsed.excludeTags).map(cleanTag).filter(Boolean),
    frontmatterTierRules,
    writeWhitelistFolders: strList(parsed.write_whitelist_folders ?? parsed.writeWhitelistFolders)
      .map(cleanFolder)
      .filter(Boolean),
  };
}

function snakeToCamel(key: string): string {
  return key.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function isNonEmptyYamlValue(val: unknown): boolean {
  if (val === null || val === undefined) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (typeof val === 'boolean') return true;
  if (typeof val === 'number') return Number.isFinite(val);
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val).length > 0;
  return false;
}

function hasRequiredYamlKeys(fm: Record<string, unknown>, requiredKeys: string[]): boolean {
  for (const key of requiredKeys) {
    if (Object.hasOwn(fm, key) && isNonEmptyYamlValue(fm[key])) continue;
    const camel = snakeToCamel(key);
    if (camel !== key && Object.hasOwn(fm, camel) && isNonEmptyYamlValue(fm[camel])) continue;
    return false;
  }
  return true;
}

/**
 * Classify a note's source tier, authorship, and ignore state under PolicyFilter.
 */
export function classifyNote(
  note: Pick<VaultFileMeta, 'path' | 'frontmatter' | 'tags'>,
  policy: VaultPolicyConfig,
): NoteClassification {
  const relPath = note.path.replace(/\\/g, '/');
  const tags = Array.from(
    new Set((note.tags ?? []).map(cleanTag).filter(Boolean)),
  );

  const ignoreList = [...new Set([...DEFAULT_SYSTEM_IGNORE_PATHS, ...policy.ignorePaths, ...policy.excludeFolders])];
  if (matchesIgnore(relPath, ignoreList)) {
    return {
      sourceTier: 'ignore',
      authorship: 'ignored',
      profileEligible: false,
      ignored: true,
      tags,
    };
  }

  if (policy.excludeTags.length > 0) {
    const excludeTagSet = new Set(policy.excludeTags.map(cleanTag));
    if (tags.some((t) => excludeTagSet.has(t))) {
      return {
        sourceTier: 'ignore',
        authorship: 'ignored',
        profileEligible: false,
        ignored: true,
        tags,
      };
    }
  }

  if (policy.includeFolders.length > 0 && !policy.includeFolders.some((f) => pathMatchesPrefix(relPath, f))) {
    return {
      sourceTier: 'ignore',
      authorship: 'ignored',
      profileEligible: false,
      ignored: true,
      tags,
    };
  }

  if (policy.includeTags.length > 0) {
    const includeTagSet = new Set(policy.includeTags.map(cleanTag));
    if (!tags.some((t) => includeTagSet.has(t))) {
      return {
        sourceTier: 'ignore',
        authorship: 'ignored',
        profileEligible: false,
        ignored: true,
        tags,
      };
    }
  }

  // Binary PDFs are external references regardless of folder defaults or frontmatter claims
  if (relPath.toLowerCase().endsWith('.pdf')) {
    if (findBestDirectoryRule(relPath, policy.directoryDefaults)?.sourceTier === 'ignore') {
      return {
        sourceTier: 'ignore',
        authorship: 'ignored',
        profileEligible: false,
        ignored: true,
        tags,
      };
    }
    return {
      sourceTier: 'L3',
      authorship: 'external_reference',
      profileEligible: false,
      ignored: false,
      tags,
    };
  }

  const fm = note.frontmatter ?? {};
  const explicitTier = parseSourceTier(fm.source_tier ?? fm.sourceTier);
  if (explicitTier) {
    if (explicitTier === 'ignore') {
      return {
        sourceTier: 'ignore',
        authorship: 'ignored',
        profileEligible: false,
        ignored: true,
        tags,
      };
    }
    if (
      explicitTier === 'L1' &&
      policy.failClosed &&
      policy.requiredYamlKeys.length > 0 &&
      !hasRequiredYamlKeys(fm, policy.requiredYamlKeys)
    ) {
      return {
        sourceTier: 'unverified',
        authorship: 'unverified',
        profileEligible: false,
        ignored: false,
        tags,
      };
    }
    const authorship =
      typeof fm.authorship === 'string' && fm.authorship.trim()
        ? fm.authorship.trim()
        : defaultAuthorshipForTier(explicitTier);
    const profileEligible =
      typeof fm.profile_eligible === 'boolean'
        ? fm.profile_eligible
        : typeof fm.profileEligible === 'boolean'
          ? fm.profileEligible
          : explicitTier === 'L1';
    return {
      sourceTier: explicitTier,
      authorship,
      profileEligible,
      ignored: false,
      tags,
    };
  }

  for (const rule of policy.frontmatterTierRules) {
    if (!(rule.key in fm)) continue;
    const val = fm[rule.key];
    if (rule.equals !== undefined && String(val) !== rule.equals) continue;
    if (rule.tier === 'ignore') {
      return {
        sourceTier: 'ignore',
        authorship: 'ignored',
        profileEligible: false,
        ignored: true,
        tags,
      };
    }
    if (
      rule.tier === 'L1' &&
      policy.failClosed &&
      policy.requiredYamlKeys.length > 0 &&
      !hasRequiredYamlKeys(fm, policy.requiredYamlKeys)
    ) {
      return {
        sourceTier: 'unverified',
        authorship: 'unverified',
        profileEligible: false,
        ignored: false,
        tags,
      };
    }
    return {
      sourceTier: rule.tier,
      authorship: rule.authorship ?? defaultAuthorshipForTier(rule.tier),
      profileEligible: rule.profileEligible ?? rule.tier === 'L1',
      ignored: false,
      tags,
    };
  }

  const bestRule = findBestDirectoryRule(relPath, policy.directoryDefaults);

  if (bestRule) {
    if (bestRule.sourceTier === 'ignore') {
      return {
        sourceTier: 'ignore',
        authorship: 'ignored',
        profileEligible: false,
        ignored: true,
        tags,
      };
    }
    return {
      sourceTier: bestRule.sourceTier,
      authorship: bestRule.authorship ?? defaultAuthorshipForTier(bestRule.sourceTier),
      profileEligible: bestRule.profileEligible ?? bestRule.sourceTier === 'L1',
      ignored: false,
      tags,
    };
  }

  if (policy.failClosed) {
    return {
      sourceTier: 'unverified',
      authorship: 'unverified',
      profileEligible: false,
      ignored: false,
      tags,
    };
  }

  return {
    sourceTier: 'L1',
    authorship: 'user_original',
    profileEligible: true,
    ignored: false,
    tags,
  };
}

/**
 * Determine whether a classified note passes the active tier preset (fail-closed).
 */
export function isAllowedByTierPreset(classification: NoteClassification, tierPreset: TierPreset): boolean {
  if (classification.ignored || classification.sourceTier === 'ignore') {
    return false;
  }
  switch (tierPreset) {
    case 'l1-only':
      return classification.sourceTier === 'L1';
    case 'l1-l2':
      return classification.sourceTier === 'L1' || classification.sourceTier === 'L2';
    case 'all':
      return true;
    case 'custom':
      return true;
  }
}

export function matchesRequestFilters(
  relPath: string,
  tags: string[],
  filters?: { folders?: string[]; tags?: string[]; excludePaths?: string[] },
): boolean {
  if (!filters) return true;
  const normalizedPath = relPath.replace(/\\/g, '/');

  if (filters.excludePaths && filters.excludePaths.length > 0) {
    for (const ex of filters.excludePaths) {
      const cleaned = ex.trim().replace(/\\/g, '/');
      if (!cleaned) continue;
      if (normalizedPath === cleaned || pathMatchesPrefix(normalizedPath, cleaned)) {
        return false;
      }
    }
  }

  if (filters.folders && filters.folders.length > 0) {
    if (!filters.folders.some((f) => pathMatchesPrefix(normalizedPath, f))) {
      return false;
    }
  }

  if (filters.tags && filters.tags.length > 0) {
    const wanted = new Set(filters.tags.map(cleanTag).filter(Boolean));
    const have = new Set(tags.map(cleanTag));
    let hit = false;
    for (const t of wanted) {
      if (have.has(t)) {
        hit = true;
        break;
      }
    }
    if (!hit) return false;
  }

  return true;
}

/**
 * Build scope hints to push down to retrieval adapters (for example YOLO),
 * while mandatory post-filtering remains authoritative.
 */
export function buildScopeForPreset(
  policy: VaultPolicyConfig,
  tierPreset: TierPreset,
  extraFolders?: string[],
  extraExclude?: string[],
): YoloRagScope {
  const exclude = new Set<string>([
    ...DEFAULT_SYSTEM_IGNORE_PATHS,
    ...policy.ignorePaths.map(cleanFolder).filter(Boolean),
    ...policy.excludeFolders.map(cleanFolder).filter(Boolean),
    ...(extraExclude ?? []).map(cleanFolder).filter(Boolean),
  ]);

  let folders: string[] | undefined =
    extraFolders && extraFolders.length > 0
      ? extraFolders.map(cleanFolder).filter(Boolean)
      : policy.includeFolders.length > 0
        ? policy.includeFolders.map(cleanFolder).filter(Boolean)
        : undefined;

  if (tierPreset === 'l1-only' || tierPreset === 'l1-l2') {
    const allowedTiers = tierPreset === 'l1-only' ? new Set<SourceTier>(['L1']) : new Set<SourceTier>(['L1', 'L2']);
    const dirEntries = Object.entries(policy.directoryDefaults);
    if (dirEntries.length > 0) {
      const matchingDirs = dirEntries
        .filter(([, rule]) => allowedTiers.has(rule.sourceTier))
        .map(([dir]) => cleanFolder(dir))
        .filter(Boolean);
      const blockedDirs = dirEntries
        .filter(([, rule]) => !allowedTiers.has(rule.sourceTier))
        .map(([dir]) => cleanFolder(dir))
        .filter(Boolean);
      for (const b of blockedDirs) exclude.add(b);
      if (!folders && matchingDirs.length > 0) {
        folders = matchingDirs;
      }
    }
  }

  return {
    files: [],
    folders: folders && folders.length > 0 ? folders : [],
    exclude: [...exclude],
  };
}
