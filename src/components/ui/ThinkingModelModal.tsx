import { useState } from 'react';
import { X } from 'lucide-react';
import { useUiStore } from '../../lib/ui-store';
import { useModels } from '../../lib/use-models';
import { builtinThinkingSpec, thinkingSpec, type ThinkingOff } from '../../lib/thinking';
import { useT } from '../../i18n';

// One model's thinking declaration. The built-in reading is the starting
// point; whatever the person saves here wins for that model id and survives
// provider re-probes (it lives beside the picker, keyed by id, not in the
// provider entry). Only reachable from the model picker's capability panel.
export default function ThinkingModelModal() {
  const t = useT();
  const modelId = useUiStore((s) => s.thinkingSettingsFor);
  const setOpen = useUiStore((s) => s.setThinkingSettingsFor);
  if (!modelId) return null;
  return <ThinkingSettingsCard key={modelId} modelId={modelId} onClose={() => setOpen(null)} t={t} />;
}

function ThinkingSettingsCard({ modelId, onClose, t }: { modelId: string; onClose: () => void; t: (key: Parameters<ReturnType<typeof useT>>[0]) => string }) {
  const data = useModels();
  const overrides = useUiStore((s) => s.thinkingOverrides);
  const setOverride = useUiStore((s) => s.setThinkingOverride);
  const builtin = builtinThinkingSpec(modelId);
  const current = thinkingSpec(modelId, overrides);
  const info = data?.models.find((m) => m.id === modelId);

  const [supported, setSupported] = useState<'inherit' | 'yes' | 'no'>(overrides[modelId]?.supported === undefined ? 'inherit' : overrides[modelId]!.supported ? 'yes' : 'no');
  const [levels, setLevels] = useState(current.levels.join(', '));
  const [defaultLevel, setDefaultLevel] = useState(current.defaultLevel ?? '');
  const [off, setOff] = useState<'inherit' | ThinkingOff>(overrides[modelId]?.off ?? 'inherit');

  const save = () => {
    const cleaned = levels.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    const next = {
      ...(supported === 'inherit' ? {} : { supported: supported === 'yes' }),
      ...(cleaned.length > 0 && cleaned.join(',') !== builtin.levels.join(',') ? { levels: cleaned } : {}),
      ...(defaultLevel.trim() && defaultLevel.trim() !== (builtin.defaultLevel ?? '') ? { defaultLevel: defaultLevel.trim() } : {}),
      ...(off === 'inherit' || off === builtin.off ? {} : { off }),
    };
    setOverride(modelId, Object.keys(next).length > 0 ? next : null);
    onClose();
  };
  const reset = () => { setOverride(modelId, null); onClose(); };

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/30 p-4" onClick={onClose} data-thinking-settings>
      <div className="w-full max-w-md rounded-2xl border border-line bg-card shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 px-4 pt-4 pb-2 border-b border-line">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-ink truncate">{t('thinking.settingsTitle')}</h2>
            <p className="text-2xs text-ink-faint font-mono truncate mt-0.5">{modelId}{info?.provider ? ` · ${info.provider}` : ''}</p>
          </div>
          <button onClick={onClose} className="text-ink-faint hover:text-ink transition-colors shrink-0" aria-label={t('thinking.cancel')}>
            <X size={16} strokeWidth={1.75} />
          </button>
        </div>

        <div className="px-4 py-3 space-y-3 text-xs">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-ink-muted font-medium">{t('thinking.supported')}</span>
              <select value={supported} onChange={(e) => setSupported(e.target.value as typeof supported)} className="text-2xs text-ink bg-wash border border-line rounded-md px-2 py-1 focus:outline-none focus:ring-1 focus:ring-accent/40" data-thinking-supported>
                <option value="inherit">{t('thinking.inherit')}</option>
                <option value="yes">{t('thinking.supportedYes')}</option>
                <option value="no">{t('thinking.supportedNo')}</option>
              </select>
            </div>
            <p className="text-2xs text-ink-faint mt-1">{t('thinking.supportedHint')}</p>
          </div>

          <div>
            <label className="text-ink-muted font-medium block mb-1" htmlFor="thinking-levels">{t('thinking.levels')}</label>
            <input
              id="thinking-levels"
              value={levels}
              onChange={(e) => setLevels(e.target.value)}
              placeholder="low, high, max"
              className="w-full text-2xs text-ink bg-wash border border-line rounded-lg px-2 py-1.5 font-mono focus:outline-none focus:ring-1 focus:ring-accent/40"
              data-thinking-levels
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-ink-muted font-medium">{t('thinking.defaultLevel')}</span>
            <input
              value={defaultLevel}
              onChange={(e) => setDefaultLevel(e.target.value)}
              placeholder={builtin.defaultLevel ?? '—'}
              className="w-32 text-2xs text-ink bg-wash border border-line rounded-md px-2 py-1 font-mono focus:outline-none focus:ring-1 focus:ring-accent/40"
              data-thinking-default-level
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-ink-muted font-medium">{t('thinking.offMethod')}</span>
            <select value={off} onChange={(e) => setOff(e.target.value as typeof off)} className="text-2xs text-ink bg-wash border border-line rounded-md px-2 py-1 focus:outline-none focus:ring-1 focus:ring-accent/40" data-thinking-off>
              <option value="inherit">{t('thinking.inherit')}</option>
              <option value="thinking">thinking.type = disabled</option>
              <option value="chat_template">chat_template_kwargs</option>
              <option value="effort_none">reasoning_effort = none</option>
              <option value="google_budget">thinkingBudget = 0</option>
              <option value="never">{t('thinking.offNever')}</option>
            </select>
          </div>
          <p className="text-2xs text-ink-faint leading-relaxed">{t('thinking.offHint')}</p>

          {builtin.source === 'builtin' && (
            <p className="text-2xs text-ink-faint leading-relaxed border-t border-line/70 pt-2">
              {t('thinking.builtinLine')}{' '}
              <span className="font-mono">{builtin.levels.join(' / ') || '—'}</span>
              {builtin.defaultLevel ? <> · {t('thinking.modelDefault')} <span className="font-mono">{builtin.defaultLevel}</span></> : null}
            </p>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 px-4 py-3 border-t border-line">
          <button onClick={reset} className="text-2xs text-ink-faint hover:text-accent underline decoration-dotted transition-colors" data-thinking-reset>
            {t('thinking.reset')}
          </button>
          <div className="flex items-center gap-2">
            <button onClick={onClose} className="text-xs text-ink-muted hover:bg-wash px-3 py-1.5 rounded-lg transition-colors">{t('thinking.cancel')}</button>
            <button onClick={save} className="text-xs bg-accent hover:bg-accent-strong text-white px-3.5 py-1.5 rounded-lg transition-colors" data-thinking-save>{t('thinking.save')}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
