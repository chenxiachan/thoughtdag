import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Brain } from 'lucide-react';
import { useUiStore } from '../../lib/ui-store';
import { useStore } from '../../store';
import { useModels } from '../../lib/use-models';
import { isAgentModel } from '../../lib/agents/agent-runtime';
import { isHarnessAgentModel } from '../../lib/atlas/dsh-bridge';
import { IN_HARNESS, IN_OBSIDIAN } from '../../lib/embedded';
import {
  thinkingSpec, resolveThinking, canDisableThinking, defaultThinkingChoice,
  type ThinkingChoice, type ThinkingTransport,
} from '../../lib/thinking';
import { thinkingTone } from '../../lib/thinking-tone';
import { useT, fmt } from '../../i18n';

// Thinking, as a quiet control beside the search icons: the mode the next ask
// runs at (default / off / one of the model's own levels). The chip is a
// snapshot control like the search toggles: without a nodeId it writes that
// model's own choice; with a nodeId it edits the node, whose re-asks keep it.
// A model nobody has chosen for yet follows the mode declared in its settings.
// Only an agent's own effort hides the chip: every plain model shows it, and
// an id the app cannot read opens the model list's thinking settings instead
// of a menu of invented levels.
export default function ThinkingChip({ nodeId, modelHint, iconOnly, size = 13 }: { nodeId?: string; modelHint?: string; iconOnly?: boolean; size?: number } = {}) {
  const t = useT();
  const selectedModel = useUiStore((s) => s.selectedModel);
  const defaultModelId = useUiStore((s) => s.defaultModelId);
  const choices = useUiStore((s) => s.thinkingChoices);
  const setThinking = useUiStore((s) => s.setThinking);
  const overrides = useUiStore((s) => s.thinkingOverrides);
  const openThinkingSettings = useUiStore((s) => s.setThinkingSettingsFor);
  const data = useModels();
  const node = useStore((s) => (nodeId ? s.nodes.find((n) => n.id === nodeId)?.data : undefined));

  // null selection means the server's default model, so the chip reads that
  // model's capabilities instead of disappearing
  const effectiveModel = selectedModel ?? data?.default ?? defaultModelId ?? undefined;
  const modelId = nodeId ? (node?.model ?? effectiveModel) : (modelHint ?? effectiveModel);
  const info = modelId ? data?.models.find((m) => m.id === modelId) : undefined;
  const transport: ThinkingTransport = info?.transport ?? 'compat';
  const spec = thinkingSpec(modelId ?? undefined, overrides);
  const modelChoice: ThinkingChoice = (modelId && choices[modelId]) || defaultThinkingChoice(spec);
  const choice: ThinkingChoice = nodeId ? (node?.thinking ?? modelChoice) : modelChoice;
  const resolved = resolveThinking(choice, spec, transport);
  const canOff = canDisableThinking(spec, transport);

  // An agent runtime has its own effort step; every plain model shows the
  // chip. An unknown id (no levels, no off switch, nothing declared) opens
  // the declaration dialog instead of a menu of invented levels. The Harness
  // and Obsidian plugins' model lanes do not carry the choice yet, so they
  // show none.
  const nothingToChoose = IN_HARNESS || IN_OBSIDIAN || !modelId || isAgentModel(modelId) || isHarnessAgentModel(modelId) || transport === 'anthropic';

  const [open, setOpen] = useState<{ left: number; bottom: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { const el = e.target as Node; if (!root.current?.contains(el) && !menu.current?.contains(el)) setOpen(null); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(null); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key); };
  }, [open]);

  if (nothingToChoose) return null;

  const apply = (next: ThinkingChoice) => {
    if (nodeId) {
      useStore.setState((s) => ({ nodes: s.nodes.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, thinking: next } } : n)) }));
    } else {
      setThinking(modelId!, next);
    }
    setOpen(null);
  };

  const declare = () => {
    setOpen(null);
    if (modelId) openThinkingSettings(modelId);
  };

  const label = resolved.mode === 'off'
    ? t('thinking.off')
    : resolved.mode === 'level'
      ? resolved.level
      : t('thinking.default');
  // Three distinguishable states: a strength is the loud one (accent), off is
  // grey and carries no mark, and default is a quiet neutral outline — the
  // person let the model decide, which is neither "off" nor a strength.
  const tone = thinkingTone(resolved.mode);
  const text = fmt(t('thinking.chip'), { v: label });
  const seg = (key: string, active: boolean, disabled: boolean, text: string, onClick: () => void, title?: string) => (
    <button
      key={key}
      type="button"
      aria-disabled={disabled || undefined}
      onClick={disabled ? undefined : onClick}
      title={title}
      className={`px-2 py-1 rounded-md text-2xs whitespace-nowrap transition-colors ${active ? 'bg-accent text-white' : disabled ? 'text-ink-faint opacity-50 cursor-default' : 'text-ink-muted hover:bg-wash'}`}
      data-thinking-option={key}
    >
      {text}
    </button>
  );

  return (
    <div ref={root} className="relative shrink-0">
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          setOpen((v) => (v ? null : { left: Math.max(8, Math.min(r.right - 288, window.innerWidth - 296)), bottom: window.innerHeight - r.top + 8 }));
        }}
        aria-expanded={!!open}
        aria-label={text}
        title={text}
        className={`transition-colors ${iconOnly ? 'w-8 h-8 rounded-full flex items-center justify-center' : 'h-8 px-2.5 rounded-full flex items-center gap-1.5 text-2xs font-medium'} ${tone}`}
        data-thinking-toggle
        data-thinking-mode={resolved.mode}
        data-thinking-level={resolved.mode === 'level' ? resolved.level : undefined}
      >
        <Brain size={size} strokeWidth={1.75} />
        {!iconOnly && <span>{text}</span>}
      </button>
      {open && createPortal(
        <div
          ref={menu}
          style={{ position: 'fixed', left: open.left, bottom: open.bottom }}
          className="w-[288px] rounded-xl border border-line bg-card shadow-lg p-3 z-[90] text-xs space-y-2.5"
          data-thinking-menu
          data-thinking-menu-scope={nodeId ? 'node' : 'ask'}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-ink-faint whitespace-nowrap">{t('thinking.menuOn')}</span>
            <div className="flex flex-wrap gap-0.5 justify-end" data-thinking-menu-options>
              {seg('off', resolved.mode === 'off', !canOff, t('thinking.menuOff'), () => apply({ mode: 'off' }), canOff ? undefined : t('thinking.alwaysOn'))}
              {seg('default', resolved.mode === 'default', false, t('thinking.default'), () => apply({ mode: 'default' }))}
              {spec.levels.map((level) => seg(level, resolved.mode === 'level' && resolved.level === level, false, level, () => apply({ mode: 'level', level })))}
            </div>
          </div>
          <div className="flex items-center justify-between gap-2 pt-2 border-t border-line/70">
            <span className="text-2xs text-ink-faint">
              {nodeId ? t('thinking.nodeScope') : t('thinking.askScope')}
            </span>
            <button
              type="button"
              onClick={declare}
              className="text-2xs text-ink-faint hover:text-accent underline decoration-dotted transition-colors"
              data-thinking-declare
            >
              {t('thinking.declare')}
            </button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
