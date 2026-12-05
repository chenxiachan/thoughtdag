// Thinking mode: how much a model thinks before it answers, and whether it
// thinks at all. Every family spells this differently — a switch here, a chat
// template flag there, an effort level elsewhere — so one spec per model is
// resolved once (built-in knowledge, then the person's own declaration) and
// the transport layer is handed a plain, already-validated choice.
//
// A declaration carries the request-body fields themselves, not a menu of
// known spellings: whatever JSON is written here is merged into the body the
// ask sends (an unknown key is ignored by an endpoint, never fatal). `{level}`
// inside a string is replaced with the strength the ask picked.

/** How the model is reached — the request shape follows from it. */
export type ThinkingTransport = 'compat' | 'deepseek' | 'openai' | 'google' | 'anthropic';

export type ThinkingMode = 'default' | 'off' | 'level';

export interface ThinkingSpec {
  supported: boolean;
  /** the strengths the model accepts, in its own words */
  levels: string[];
  /** the strength used when on and nothing narrower was declared */
  defaultLevel?: string;
  /** what this model does when the person has not chosen a mode for it */
  defaultMode: ThinkingMode;
  /** body fields merged when thinking is off; null = cannot be switched off */
  offBody: Record<string, unknown> | null;
  /** body fields merged at a strength; string values may contain {level} */
  levelBody: Record<string, unknown> | null;
  source: 'builtin' | 'user' | 'unknown';
}

export type ThinkingChoice =
  | { mode: 'default' }
  | { mode: 'off' }
  | { mode: 'level'; level: string };

/** A validated choice: what actually goes on the wire. */
export type ResolvedThinking = ThinkingChoice;

/** What the request carries: the proxy merges `body` into provider options,
    the browser-direct lane into the raw request body. */
export interface ThinkingWire {
  mode: 'off' | 'level';
  level?: string;
  body: Record<string, unknown>;
}

/** One model's declaration, as the person wrote it (absent fields inherit). */
export interface ThinkingOverride {
  supported?: boolean;
  levels?: string[];
  defaultLevel?: string;
  defaultMode?: ThinkingMode;
  offBody?: Record<string, unknown> | null;
  levelBody?: Record<string, unknown> | null;
}

const THINKING_OFF = { thinking: { type: 'disabled' } };
const CHAT_TEMPLATE_OFF = { chat_template_kwargs: { enable_thinking: false } };
const EFFORT_NONE_OFF = { reasoning_effort: 'none' };
const EFFORT_LEVEL = { reasoning_effort: '{level}' };

const BUILTINS: {
  test: RegExp; levels: string[]; defaultLevel: string;
  offBody: Record<string, unknown> | null; levelBody: Record<string, unknown>;
}[] = [
  // DeepSeek V4 family: thinking is on by default and can be switched off;
  // strengths are low / high / max.
  { test: /(^|[/@])deepseek[-_.]?(v\d|flash|reasoner|chat|r\d)/i, levels: ['low', 'high', 'max'], defaultLevel: 'high', offBody: THINKING_OFF, levelBody: EFFORT_LEVEL },
  // GLM always thinks — there is no off switch, only a strength.
  { test: /(^|[/@])glm[-_.]?(\d|v)/i, levels: ['low', 'high', 'max'], defaultLevel: 'max', offBody: null, levelBody: EFFORT_LEVEL },
  // Qwen3 thinks by default; the chat template can disable it.
  { test: /(^|[/@])qwen[-_.]?3/i, levels: ['low', 'medium', 'xhigh'], defaultLevel: 'xhigh', offBody: CHAT_TEMPLATE_OFF, levelBody: EFFORT_LEVEL },
  // GPT-5.1 and later: reasoning_effort, and 'none' switches it off.
  { test: /(^|[/@])gpt-5\.\d/i, levels: ['low', 'medium', 'high'], defaultLevel: 'medium', offBody: EFFORT_NONE_OFF, levelBody: EFFORT_LEVEL },
  // GPT-5 and its mini/nano always reason ('none' is refused); 'minimal' is their lowest.
  { test: /(^|[/@])gpt-5(\b|[-_])/i, levels: ['minimal', 'low', 'medium', 'high'], defaultLevel: 'medium', offBody: null, levelBody: EFFORT_LEVEL },
  // The o-series always reasons.
  { test: /(^|[/@])o[1-9](\b|[-_.])/i, levels: ['low', 'medium', 'high'], defaultLevel: 'medium', offBody: null, levelBody: EFFORT_LEVEL },
  // Gemini 2.5 Flash thinks on a budget and can be switched off. The effort
  // spelling is what Google's compatible endpoint takes; on the native lane
  // the proxy hands it to the SDK, which turns it into a budget.
  { test: /(^|[/@])gemini[-_.]?2\.5[-_.]?flash/i, levels: ['low', 'medium', 'high'], defaultLevel: 'medium', offBody: EFFORT_NONE_OFF, levelBody: EFFORT_LEVEL },
  // Gemini 2.5 Pro always thinks.
  { test: /(^|[/@])gemini[-_.]?2\.5/i, levels: ['low', 'medium', 'high'], defaultLevel: 'medium', offBody: null, levelBody: EFFORT_LEVEL },
  // Gemini 3 always thinks; low and high are the levels every model of it takes.
  { test: /(^|[/@])gemini[-_.]?3/i, levels: ['low', 'high'], defaultLevel: 'high', offBody: null, levelBody: EFFORT_LEVEL },
];

const clone = (v: Record<string, unknown> | null): Record<string, unknown> | null =>
  v ? JSON.parse(JSON.stringify(v)) as Record<string, unknown> : null;

/** The built-in reading of a model id. Unknown models stay adjustable but
    offer no levels, so a request never carries a field an endpoint never
    promised to understand. */
export function builtinThinkingSpec(modelId: string): ThinkingSpec {
  const base = modelId.split('/').pop() ?? modelId;
  for (const b of BUILTINS) {
    // match the bare id and the gateway slug alike
    if (b.test.test(modelId) || b.test.test(base)) {
      return {
        supported: true,
        levels: [...b.levels],
        defaultLevel: b.defaultLevel,
        // "default" means the provider's own behaviour: nothing is sent, and
        // the strength listed by the built-in reading is what it uses then
        defaultMode: 'default',
        offBody: clone(b.offBody),
        levelBody: clone(b.levelBody),
        source: 'builtin',
      };
    }
  }
  return { supported: true, levels: [], defaultMode: 'default', offBody: null, levelBody: null, source: 'unknown' };
}

/** Built-in knowledge overlaid with the person's declaration for this model. */
export function thinkingSpec(modelId: string | undefined, overrides: Record<string, ThinkingOverride> = {}): ThinkingSpec {
  if (!modelId) return { supported: false, levels: [], defaultMode: 'default', offBody: null, levelBody: null, source: 'unknown' };
  const base = builtinThinkingSpec(modelId);
  const o = overrides[modelId];
  if (!o) return base;
  const levelBody = o.levelBody !== undefined ? clone(o.levelBody) : base.levelBody;
  const offBody = o.offBody !== undefined ? clone(o.offBody) : base.offBody;
  // a strength nobody declared fields for is not offerable: the menu would
  // show a level that sends nothing
  const supported = o.supported ?? base.supported;
  const levels = supported && levelBody ? (o.levels ?? base.levels) : [];
  return {
    supported,
    levels,
    defaultLevel: o.defaultLevel ?? base.defaultLevel,
    defaultMode: o.defaultMode ?? base.defaultMode,
    offBody,
    levelBody,
    source: 'user',
  };
}

export function canDisableThinking(spec: ThinkingSpec, transport: ThinkingTransport): boolean {
  return spec.supported && spec.offBody !== null && transport !== 'anthropic';
}

/** The mode a model runs at before the person chooses one for it. */
export function defaultThinkingChoice(spec: ThinkingSpec): ThinkingChoice {
  if (!spec.supported) return { mode: 'default' };
  if (spec.defaultMode === 'off' && spec.offBody) return { mode: 'off' };
  if (spec.defaultMode === 'level' && spec.defaultLevel && spec.levels.includes(spec.defaultLevel)) {
    return { mode: 'level', level: spec.defaultLevel };
  }
  return { mode: 'default' };
}

/** Fold a choice into what this model can actually do: a level it does not
    know or an off switch it does not have falls back to its default. */
export function resolveThinking(choice: ThinkingChoice, spec: ThinkingSpec, transport: ThinkingTransport): ResolvedThinking {
  if (!spec.supported) return { mode: 'default' };
  if (choice.mode === 'off' && canDisableThinking(spec, transport)) return { mode: 'off' };
  if (choice.mode === 'level' && spec.levels.includes(choice.level)) return { mode: 'level', level: choice.level };
  return { mode: 'default' };
}

/** Replace {level} wherever it appears in a body template. */
function fillBody(body: Record<string, unknown>, level?: string): Record<string, unknown> {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return level ? v.split('{level}').join(level) : v;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  return walk(body) as Record<string, unknown>;
}

/** The validated choice as the request carries it; undefined = send nothing. */
export function thinkingWire(resolved: ResolvedThinking, spec: ThinkingSpec, transport: ThinkingTransport): ThinkingWire | undefined {
  if (resolved.mode === 'default') return undefined;
  if (resolved.mode === 'level') {
    if (!spec.levelBody) return undefined;
    const body = fillBody(spec.levelBody, resolved.level);
    return Object.keys(body).length > 0 ? { mode: 'level', level: resolved.level, body } : undefined;
  }
  if (!canDisableThinking(spec, transport) || !spec.offBody) return undefined;
  const body = fillBody(spec.offBody);
  return Object.keys(body).length > 0 ? { mode: 'off', body } : undefined;
}

const OPENROUTER_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);

/** OpenRouter reads thinking from `reasoning` alone, whatever the model
    behind it, so the choice is translated by its mode rather than by the
    family's own fields (a DeepSeek or Qwen off switch means nothing there).
    A body that already names `reasoning` is sent as written. Mirrored in
    server.mjs and the Workers function. */
export function openRouterReasoning(wire: ThinkingWire): { reasoning: Record<string, unknown> } {
  const declared = wire.body.reasoning;
  if (declared && typeof declared === 'object' && !Array.isArray(declared)) return { reasoning: declared as Record<string, unknown> };
  if (wire.mode === 'off') return { reasoning: { effort: 'none' } };
  const level = wire.level === 'max' ? 'xhigh' : wire.level;
  return { reasoning: level && OPENROUTER_EFFORTS.has(level) ? { effort: level } : { enabled: true } };
}

/** Raw chat-completions body fields for the browser-direct lane: the body as
    declared, or its OpenRouter translation. */
export function thinkingBodyFields(wire: ThinkingWire | undefined, openrouter = false): Record<string, unknown> {
  if (!wire) return {};
  return openrouter ? openRouterReasoning(wire) : wire.body;
}

// ── The person's JSON, checked before it is stored ───────────────────────
// Multi-line is fine (JSON.parse does not care about whitespace). What is not
// fine: a non-object, a body that would rewrite the call itself, or prototype
// keys — those are refused here and filtered again by the proxy.

export const THINKING_BODY_MAX = 4096;
export type ThinkingBodyError = 'syntax' | 'object' | 'dangerous' | 'reserved' | 'large';

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const RESERVED_KEYS = new Set(['model', 'messages', 'stream', 'tools', 'tool_choice', 'input', 'prompt', 'images']);

function badKey(v: unknown, top: boolean): ThinkingBodyError | null {
  if (!v || typeof v !== 'object') return null;
  if (Array.isArray(v)) {
    for (const item of v) { const e = badKey(item, false); if (e) return e; }
    return null;
  }
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (DANGEROUS_KEYS.has(k)) return 'dangerous';
    if (top && RESERVED_KEYS.has(k)) return 'reserved';
    const e = badKey(val, false);
    if (e) return e;
  }
  return null;
}

export function parseThinkingBody(text: string): { body: Record<string, unknown> | null; error: ThinkingBodyError | null } {
  if (!text.trim()) return { body: null, error: null };
  if (text.length > THINKING_BODY_MAX) return { body: null, error: 'large' };
  let v: unknown;
  try { v = JSON.parse(text); } catch { return { body: null, error: 'syntax' }; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { body: null, error: 'object' };
  const keyError = badKey(v, true);
  if (keyError) return { body: null, error: keyError };
  return { body: v as Record<string, unknown>, error: null };
}

// ── Persistence ──────────────────────────────────────────────────────────

const CHOICES_KEY = 'thoughtdag.thinkingChoices';
const OVERRIDES_KEY = 'thoughtdag.thinkingModels';

export function loadThinkingChoices(): Record<string, ThinkingChoice> {
  try {
    const v = JSON.parse(localStorage.getItem(CHOICES_KEY) ?? '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<string, ThinkingChoice> = {};
    for (const [id, c] of Object.entries(v as Record<string, unknown>)) {
      const choice = c as ThinkingChoice | null;
      if (choice?.mode === 'off' || choice?.mode === 'default') out[id] = { mode: choice.mode };
      else if (choice?.mode === 'level' && typeof choice.level === 'string' && choice.level) out[id] = { mode: 'level', level: choice.level };
    }
    return out;
  } catch { return {}; }
}

export function saveThinkingChoices(map: Record<string, ThinkingChoice>): void {
  try { localStorage.setItem(CHOICES_KEY, JSON.stringify(map)); } catch { /* session only */ }
}

export function loadThinkingOverrides(): Record<string, ThinkingOverride> {
  try {
    const v = JSON.parse(localStorage.getItem(OVERRIDES_KEY) ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, ThinkingOverride> : {};
  } catch { return {}; }
}

export function saveThinkingOverrides(map: Record<string, ThinkingOverride>): void {
  try { localStorage.setItem(OVERRIDES_KEY, JSON.stringify(map)); } catch { /* session only */ }
}
