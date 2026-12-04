import type { ThinkingMode } from './thinking';

// The three looks, shared by the ask-box chip and the model list's brain
// button: a strength is the loud accent one, off is grey with no mark at all,
// and default — the model decides — is a quiet neutral outline that is neither
// of those. A model nobody declared cannot think, so it reads as off.
export function thinkingTone(mode: ThinkingMode | 'unsupported'): string {
  if (mode === 'level') return 'text-accent bg-accent/15 ring-1 ring-accent/40 hover:bg-accent/25';
  if (mode === 'off' || mode === 'unsupported') return 'text-ink-faint opacity-50 hover:opacity-80 hover:bg-line';
  return 'text-ink ring-1 ring-line-strong hover:bg-wash';
}
