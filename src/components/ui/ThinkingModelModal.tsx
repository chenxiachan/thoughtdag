import { useState } from 'react';
import { X } from 'lucide-react';
import { useUiStore } from '../../lib/ui-store';
import { useModels } from '../../lib/use-models';
import {
  builtinThinkingSpec, thinkingSpec, parseThinkingBody,
  type ThinkingBodyError, type ThinkingMode, type ThinkingOverride,
} from '../../lib/thinking';
import { useT } from '../../i18n';

// One model's thinking declaration: whether it thinks, what it does by
// default, and the exact body fields that turn it on at a strength or off.
// The built-in reading is the starting point; whatever the person saves here
// wins for that model id and survives provider re-probes (it lives beside the
// provider entry, keyed by id). Reachable from the model list's brain button.
export default function ThinkingModelModal() {
  const t = useT();
  const modelId = useUiStore((s) => s.thinkingSettingsFor);
  const setOpen = useUiStore((s) => s.setThinkingSettingsFor);
  if (!modelId) return null;
  return <ThinkingSettingsCard key={modelId} modelId={modelId} onClose={() => setOpen(null)} t={t} />;
}

const asText = (body: Record<string, unknown> | null | undefined): string =>
  body && Object.keys(body).length > 0 ? JSON.stringify(body, null, 2) : '';

// The fields are the person's own JSON, so they are checked before they are
// stored: multi-line is fine, but a non-object, a body that would rewrite the
// call itself, or prototype keys are refused (and filtered again by the proxy).
function ThinkingSettingsCard({ modelId, onClose, t }: { modelId: string; onClose: () => void; t: (key: Parameters<ReturnType<typeof useT>>[0]) => string }) {
  const data = useModels();
  const overrides = useUiStore((s) => s.thinkingOverrides);
  const setOverride = useUiStore((s) => s.setThinkingOverride);
  const builtin = builtinThinkingSpec(modelId);
  const current = thinkingSpec(modelId, overrides);
  const info = data?.models.find((m) => m.id === modelId);

  const [supported, setSupported] = useState(current.supported);
  const [levels, setLevels] = useState(current.levels.join(', '));
  const [defaultMode, setDefaultMode] = useState<ThinkingMode>(current.defaultMode);
  const [defaultLevel, setDefaultLevel] = useState(current.defaultLevel ?? '');
  const [levelBody, setLevelBody] = useState(asText(current.levelBody));
  const [offBody, setOffBody] = useState(asText(current.offBody));
  const [error, setError] = useState('');

  const levelList = levels.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
  const parsedLevel = parseThinkingBody(levelBody);
  const parsedOff = parseThinkingBody(offBody);

  const bodyErrorText = (e: ThinkingBodyError): string =>
    e === 'large' ? t('thinking.bodyTooLarge')
      : e === 'dangerous' ? t('thinking.bodyDangerous')
        : e === 'reserved' ? t('thinking.bodyReserved')
          : e === 'object' ? t('thinking.bodyObject')
            : t('thinking.invalidJson');

  const save = () => {
    if (parsedLevel.error) { setError(bodyErrorText(parsedLevel.error)); return; }
    if (parsedOff.error) { setError(bodyErrorText(parsedOff.error)); return; }
    if (defaultMode === 'level') {
      if (levelList.length === 0 || !parsedLevel.body) { setError(t('thinking.needLevelBody')); return; }
      if (!defaultLevel.trim() || !levelList.includes(defaultLevel.trim())) { setError(t('thinking.needDefaultLevel')); return; }
    }
    if (defaultMode === 'off' && !parsedOff.body) { setError(t('thinking.needOffBody')); return; }
    const next: ThinkingOverride = {
      supported,
      levels: levelList,
      ...(defaultLevel.trim() ? { defaultLevel: defaultLevel.trim() } : {}),
      defaultMode: supported ? defaultMode : 'default',
      offBody: parsedOff.body,
      levelBody: parsedLevel.body,
    };
    setOverride(modelId, next);
    onClose();
  };
  const reset = () => { setOverride(modelId, null); onClose(); };

  const modeButton = (mode: ThinkingMode, label: string) => (
    <button
      key={mode}
      onClick={() => setDefaultMode(mode)}
      className={`flex-1 text-2xs px-2 py-1.5 rounded-md transition-colors ${defaultMode === mode ? 'bg-accent text-white' : 'text-ink-muted hover:bg-wash'}`}
      data-thinking-mode-option={mode}
    >
      {label}
    </button>
  );

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/30 p-4" onClick={onClose} data-thinking-settings>
      <div className="w-full max-w-md rounded-2xl border border-line bg-card shadow-2xl max-h-[88vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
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
          <label className="flex items-center justify-between gap-2 cursor-pointer">
            <span className="text-ink-muted font-medium">{t('thinking.supported')}</span>
            <input
              type="checkbox"
              checked={supported}
              onChange={(e) => setSupported(e.target.checked)}
              className="rounded border-line text-accent focus:ring-accent w-4 h-4"
              data-thinking-supported
            />
          </label>

          {supported && (<>
            <div>
              <span className="text-ink-muted font-medium block mb-1">{t('thinking.defaultMode')}</span>
              <div className="flex gap-0.5 rounded-lg border border-line bg-wash/60 p-0.5">
                {modeButton('default', t('thinking.modeDefault'))}
                {modeButton('level', t('thinking.modeOn'))}
                {modeButton('off', t('thinking.modeOff'))}
              </div>
              <p className="text-2xs text-ink-faint mt-1">{t('thinking.defaultModeHint')}</p>
            </div>

            {defaultMode === 'level' && (<>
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
                  placeholder={levelList[0] ?? 'high'}
                  className="w-36 text-2xs text-ink bg-wash border border-line rounded-md px-2 py-1 font-mono focus:outline-none focus:ring-1 focus:ring-accent/40"
                  data-thinking-default-level
                />
              </div>

              <div>
                <label className="text-ink-muted font-medium block mb-1" htmlFor="thinking-level-body">{t('thinking.levelBody')}</label>
                <textarea
                  id="thinking-level-body"
                  value={levelBody}
                  onChange={(e) => setLevelBody(e.target.value)}
                  rows={3}
                  spellCheck={false}
                  placeholder='{"reasoning_effort": "{level}"}'
                  className={`w-full text-2xs text-ink bg-wash border rounded-lg px-2 py-1.5 font-mono resize-y focus:outline-none focus:ring-1 focus:ring-accent/40 ${parsedLevel.error ? 'border-red-500' : 'border-line'}`}
                  data-thinking-level-body
                />
                <p className="text-2xs text-ink-faint leading-relaxed mt-1">{t('thinking.levelBodyHint')}</p>
              </div>
            </>)}

            {defaultMode === 'off' && (
              <div>
                <label className="text-ink-muted font-medium block mb-1" htmlFor="thinking-off-body">{t('thinking.offBody')}</label>
                <textarea
                  id="thinking-off-body"
                  value={offBody}
                  onChange={(e) => setOffBody(e.target.value)}
                  rows={3}
                  spellCheck={false}
                  placeholder='{"thinking": {"type": "disabled"}}'
                  className={`w-full text-2xs text-ink bg-wash border rounded-lg px-2 py-1.5 font-mono resize-y focus:outline-none focus:ring-1 focus:ring-accent/40 ${parsedOff.error ? 'border-red-500' : 'border-line'}`}
                  data-thinking-off-body
                />
                <p className="text-2xs text-ink-faint leading-relaxed mt-1">{t('thinking.offBodyHint')}</p>
              </div>
            )}
          </>)}

          {error && <p className="text-2xs text-red-600 leading-relaxed" data-thinking-error>{error}</p>}

          {supported && builtin.source === 'builtin' && (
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
