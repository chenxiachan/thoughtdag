// Thinking mode: how much a model thinks before it answers, and whether it
// thinks at all. Every family spells this differently — a switch here, a chat
// template flag there, an effort level elsewhere — so one spec per model is
// resolved once (built-in knowledge, then the person's own declaration) and
// the transport layer is handed a plain, already-validated choice.

/** How the model is reached — the request shape follows from it. */
export type ThinkingTransport = 'compat' | 'deepseek' | 'openai' | 'google' | 'anthropic';

/** How this model's thinking is switched OFF on its wire. */
export type ThinkingOff = 'thinking' | 'chat_template' | 'effort_none' | 'google_budget' | 'never';

export interface ThinkingSpec {
  supported: boolean;
  /** the strengths the model accepts, in its own words */
  levels: string[];
  /** the strength the provider uses when nothing is sent */
  defaultLevel?: string;
  /** the off switch this family speaks (compat transports only) */
  off: ThinkingOff;
  source: 'builtin' | 'user' | 'unknown';
}

export type ThinkingChoice =
  | { mode: 'default' }
  | { mode: 'off' }
  | { mode: 'level'; level: string };

/** A validated choice: what actually goes on the wire. */
export type ResolvedThinking =
  | { mode: 'default' }
  | { mode: 'off' }
  | { mode: 'level'; level: string };

/** What the request carries: the proxy turns this into provider options, the
    browser-direct lane into raw body fields. `off` is already transport-aware. */
export interface ThinkingWire {
  mode: 'off' | 'level';
  level?: string;
  off?: ThinkingOff;
}

/** One model's declaration, as the person wrote it (absent fields inherit). */
export interface ThinkingOverride {
  supported?: boolean;
  levels?: string[];
  defaultLevel?: string;
  off?: ThinkingOff;
}

const BUILTINS: { test: RegExp; levels: string[]; defaultLevel: string; off: ThinkingOff }[] = [
  // DeepSeek V4 family: thinking is on by default and can be switched off;
  // strengths are low / high / max.
  { test: /(^|[/@])deepseek[-_.]?(v\d|flash|reasoner|chat|r\d)/i, levels: ['low', 'high', 'max'], defaultLevel: 'high', off: 'thinking' },
  // GLM always thinks — there is no off switch, only a strength.
  { test: /(^|[/@])glm[-_.]?(\d|v)/i, levels: ['low', 'high', 'max'], defaultLevel: 'max', off: 'never' },
  // Qwen3 thinks by default; the chat template can disable it.
  { test: /(^|[/@])qwen[-_.]?3/i, levels: ['low', 'medium', 'xhigh'], defaultLevel: 'xhigh', off: 'chat_template' },
  // GPT-5 / o-series: reasoning_effort, no separate switch.
  { test: /(^|[/@])(gpt-5|o[1-9])(\b|[-_.])/i, levels: ['low', 'medium', 'high'], defaultLevel: 'medium', off: 'effort_none' },
  // Gemini exposes a thinking level (and a 0 budget that switches it off).
  { test: /(^|[/@])gemini[-_.]?(2\.5|3)/i, levels: ['low', 'medium', 'high'], defaultLevel: 'high', off: 'google_budget' },
];

/** The built-in reading of a model id. Unknown models stay adjustable but
    offer no levels, so a request never carries a field an endpoint never
    promised to understand. */
export function builtinThinkingSpec(modelId: string): ThinkingSpec {
  const base = modelId.split('/').pop() ?? modelId;
  for (const b of BUILTINS) {
    // match the bare id and the gateway slug alike
    if (b.test.test(modelId) || b.test.test(base)) {
      return { supported: true, levels: [...b.levels], defaultLevel: b.defaultLevel, off: b.off, source: 'builtin' };
    }
  }
  return { supported: true, levels: [], off: 'never', source: 'unknown' };
}

/** Built-in knowledge overlaid with the person's declaration for this model. */
export function thinkingSpec(modelId: string | undefined, overrides: Record<string, ThinkingOverride> = {}): ThinkingSpec {
  if (!modelId) return { supported: false, levels: [], off: 'never', source: 'unknown' };
  const base = builtinThinkingSpec(modelId);
  const o = overrides[modelId];
  if (!o) return base;
  return {
    supported: o.supported ?? base.supported,
    levels: o.levels ?? base.levels,
    defaultLevel: o.defaultLevel ?? base.defaultLevel,
    off: o.off ?? base.off,
    source: 'user',
  };
}

/** The off switch actually available on this transport. */
export function effectiveOff(spec: ThinkingSpec, transport: ThinkingTransport): ThinkingOff {
  if (transport === 'deepseek') return 'thinking';
  if (transport === 'openai') return 'effort_none';
  if (transport === 'google') return 'google_budget';
  if (transport === 'anthropic') return 'never';
  return spec.off;
}

export function canDisableThinking(spec: ThinkingSpec, transport: ThinkingTransport): boolean {
  return spec.supported && effectiveOff(spec, transport) !== 'never';
}

/** Fold a choice into what this model can actually do: a level it does not
    know or an off switch it does not have falls back to its default. */
export function resolveThinking(choice: ThinkingChoice, spec: ThinkingSpec, transport: ThinkingTransport): ResolvedThinking {
  if (!spec.supported) return { mode: 'default' };
  if (choice.mode === 'off' && canDisableThinking(spec, transport)) return { mode: 'off' };
  if (choice.mode === 'level' && spec.levels.includes(choice.level)) return { mode: 'level', level: choice.level };
  return { mode: 'default' };
}

/** The validated choice as the request carries it; undefined = send nothing. */
export function thinkingWire(resolved: ResolvedThinking, spec: ThinkingSpec, transport: ThinkingTransport): ThinkingWire | undefined {
  if (resolved.mode === 'default') return undefined;
  if (resolved.mode === 'level') return { mode: 'level', level: resolved.level };
  const off = effectiveOff(spec, transport);
  return off === 'never' ? undefined : { mode: 'off', off };
}

/** Raw chat-completions body fields for the browser-direct lane. OpenRouter
    normalizes `reasoning`; every other compatible endpoint takes the family's
    own spelling (an unknown key is ignored, never fatal). */
export function thinkingBodyFields(wire: ThinkingWire | undefined, openrouter = false): Record<string, unknown> {
  if (!wire) return {};
  if (openrouter) {
    return wire.mode === 'off' ? { reasoning: { enabled: false } } : { reasoning: { effort: wire.level } };
  }
  if (wire.mode === 'level') return { reasoning_effort: wire.level };
  switch (wire.off) {
    case 'thinking': return { thinking: { type: 'disabled' } };
    case 'chat_template': return { chat_template_kwargs: { enable_thinking: false } };
    case 'effort_none': return { reasoning_effort: 'none' };
    case 'google_budget': return { thinkingConfig: { thinkingBudget: 0 } };
    default: return {};
  }
}

/** A one-line reading of the spec for the picker and menu. */
export function thinkingSummary(spec: ThinkingSpec, transport: ThinkingTransport): string {
  if (!spec.supported) return 'unsupported';
  const levels = spec.levels.length > 1 ? spec.levels.join(' / ') : '';
  const off = effectiveOff(spec, transport) !== 'never';
  if (!levels && !off) return 'fixed';
  const bits: string[] = [];
  if (spec.defaultLevel) bits.push(`default ${spec.defaultLevel}`);
  if (off) bits.push('can turn off');
  return bits.join(' · ') || levels;
}

// ── Persistence ──────────────────────────────────────────────────────────

const CHOICE_KEY = 'thoughtdag.thinking';
const OVERRIDES_KEY = 'thoughtdag.thinkingModels';

export function loadThinkingChoice(): ThinkingChoice {
  try {
    const v = JSON.parse(localStorage.getItem(CHOICE_KEY) ?? 'null');
    if (v?.mode === 'off' || v?.mode === 'default') return { mode: v.mode };
    if (v?.mode === 'level' && typeof v.level === 'string' && v.level) return { mode: 'level', level: v.level };
  } catch { /* fall through */ }
  return { mode: 'default' };
}

export function saveThinkingChoice(choice: ThinkingChoice): void {
  try { localStorage.setItem(CHOICE_KEY, JSON.stringify(choice)); } catch { /* session only */ }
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
