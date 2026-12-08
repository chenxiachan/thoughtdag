import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { BookOpen, Compass, RefreshCw, Search, ShieldAlert, ShieldCheck } from 'lucide-react';
import { IN_OBSIDIAN } from '../../lib/embedded';
import {
  useVaultStore,
  type VaultBackendPref,
  type VaultTierPreset,
} from '../../lib/obsidian-vault';
import { useT, fmt } from '../../i18n';

const PRESETS: VaultTierPreset[] = ['l1-only', 'l1-l2', 'all', 'custom'];
const BACKENDS: VaultBackendPref[] = ['auto', 'builtin', 'yolo'];

export default function VaultBadge() {
  const t = useT();
  const status = useVaultStore((s) => s.status);
  const loading = useVaultStore((s) => s.loading);
  const tierPreset = useVaultStore((s) => s.tierPreset);
  const backendPreference = useVaultStore((s) => s.backendPreference);
  const activeKbId = useVaultStore((s) => s.activeKbId);
  const autoRetrieve = useVaultStore((s) => s.autoRetrieveBeforeAsk);
  const setTierPreset = useVaultStore((s) => s.setTierPreset);
  const setBackendPreference = useVaultStore((s) => s.setBackendPreference);
  const setActiveKb = useVaultStore((s) => s.setActiveKb);
  const importPolicy = useVaultStore((s) => s.importPolicy);
  const setAutoRetrieve = useVaultStore((s) => s.setAutoRetrieveBeforeAsk);
  const triggerReindex = useVaultStore((s) => s.triggerReindex);
  const setQuickSearchOpen = useVaultStore((s) => s.setQuickSearchOpen);
  const setEvidenceTarget = useVaultStore((s) => s.setEvidenceTarget);
  const [open, setOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const updatePopoverPos = useCallback(() => {
    const btn = buttonRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const width = Math.min(296, window.innerWidth - 32);
    const left = Math.max(16, Math.min(rect.right - width, window.innerWidth - width - 16));
    const top = Math.min(rect.bottom + 6, Math.max(16, window.innerHeight - 120));
    setPopoverPos({ top, left });
  }, []);

  useEffect(() => {
    if (!open) return;
    updatePopoverPos();
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (buttonRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', updatePopoverPos);
    window.addEventListener('scroll', updatePopoverPos, true);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', updatePopoverPos);
      window.removeEventListener('scroll', updatePopoverPos, true);
    };
  }, [open, updatePopoverPos]);

  if (!IN_OBSIDIAN) return null;

  const vaultName = status?.vaultName || 'Vault';
  const kbs = status?.knowledgeBases ?? [];
  const activeKb = kbs.find((k) => k.config.id === activeKbId) ?? kbs.find((k) => k.active);
  const badgeLabel = kbs.length > 1 && activeKb ? activeKb.config.name : vaultName;
  const mounted = status?.mounted ?? true;
  const activeBackend = status?.activeBackend ?? 'builtin-bm25';
  const degraded = Boolean(status?.degradedReason);
  const policyUnimported = Boolean(status?.policyFileDetected && !status?.policyLoaded);
  const dotCls = !mounted
    ? 'bg-ink-faint'
    : degraded || policyUnimported
      ? 'bg-amber-500'
      : 'bg-green-500';

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => {
          const next = !open;
          if (next) updatePopoverPos();
          setOpen(next);
          void useVaultStore.getState().refreshStatus();
        }}
        title={t('vault.badgeTitle')}
        data-vault-badge
        className="bg-card/90 backdrop-blur border border-line rounded-lg h-8 px-2 flex items-center gap-1 shadow-sm hover:bg-wash transition-colors text-xs text-ink"
      >
        <BookOpen size={14} strokeWidth={1.75} className="text-accent shrink-0" />
        <span className={`w-2 h-2 rounded-full shrink-0 ${dotCls}`} />
        <span className="font-medium max-w-[92px] truncate">{badgeLabel}</span>
        <span className="text-ink-faint">·</span>
        <span className="text-2xs text-ink-muted whitespace-nowrap">
          {mounted ? t(`vault.backend.${activeBackend}`) : t('vault.badgeUnmounted')}
        </span>
        <span className="text-ink-faint">·</span>
        <span className="text-2xs font-medium text-accent whitespace-nowrap" data-vault-badge-tier>
          {t(`vault.presetShort.${tierPreset}`)}
        </span>
      </button>

      {open &&
        popoverPos &&
        createPortal(
          <div
            ref={popoverRef}
            style={{ top: popoverPos.top, left: popoverPos.left }}
            className="fixed w-[312px] max-w-[calc(100vw-32px)] bg-card border border-line rounded-xl shadow-2xl p-3 z-[80] space-y-3"
            data-vault-popover
          >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              {degraded || policyUnimported ? (
                <ShieldAlert size={14} className="text-amber-600 shrink-0" />
              ) : (
                <ShieldCheck size={14} className="text-green-600 shrink-0" />
              )}
              <div className="min-w-0">
                <div className="text-xs font-semibold text-ink truncate">{vaultName}</div>
                {status?.activeModelLabel && (
                  <div className="text-2xs text-ink-faint truncate">{status.activeModelLabel}</div>
                )}
              </div>
            </div>
            <span className="text-2xs text-ink-faint font-mono shrink-0">
              {fmt(t('vault.statsDocs'), { n: activeKb?.indexedDocs ?? status?.indexedCount ?? 0 })}
            </span>
          </div>

          {policyUnimported && (
            <div
              className="text-2xs text-amber-800 bg-amber-500/10 border border-amber-500/35 rounded-lg px-2.5 py-2 space-y-1.5"
              data-vault-policy-warn
            >
              <p className="leading-snug">{t('vault.policyUnimportedWarn')}</p>
              <button
                type="button"
                disabled={loading}
                onClick={() => void importPolicy()}
                data-vault-import-policy-btn
                className="text-2xs font-medium bg-amber-500/20 hover:bg-amber-500/30 text-amber-800 px-2 py-1 rounded-md transition-colors disabled:opacity-40"
              >
                {t('vault.policyImportBtn')}
              </button>
            </div>
          )}

          {degraded && status?.degradedReason && (
            <div
              className="text-2xs text-amber-700 bg-amber-500/10 border border-amber-500/30 rounded-lg px-2.5 py-1.5"
              data-vault-degraded-banner
            >
              {fmt(t('vault.degradedNotice'), { reason: status.degradedReason })}
            </div>
          )}

          {kbs.length > 0 && (
            <div>
              <div className="text-2xs text-ink-faint mb-1.5">{t('vault.kbLabel')}</div>
              <div className="space-y-1 max-h-[120px] overflow-y-auto">
                {kbs.map((kb) => {
                  const isCur = kb.config.id === activeKbId;
                  return (
                    <button
                      key={kb.config.id}
                      type="button"
                      disabled={loading}
                      onClick={() => void setActiveKb(kb.config.id)}
                      data-vault-kb-option={kb.config.id}
                      className={`w-full text-left text-2xs px-2 py-1.5 rounded-lg border flex items-center justify-between gap-2 transition-colors ${
                        isCur
                          ? 'bg-accent/10 text-accent border-accent/40 font-medium'
                          : 'border-line text-ink-muted hover:bg-wash'
                      }`}
                    >
                      <span className="truncate">{kb.config.name}</span>
                      <span className="text-2xs text-ink-faint font-mono shrink-0">{kb.indexedDocs}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div>
            <div className="text-2xs text-ink-faint mb-1.5">{t('vault.tierLabel')}</div>
            <div className="grid grid-cols-2 gap-1">
              {PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setTierPreset(preset)}
                  data-vault-preset={preset}
                  className={`text-left text-2xs px-2 py-1.5 rounded-lg border transition-colors ${
                    tierPreset === preset
                      ? 'bg-accent/10 text-accent border-accent/40 font-medium'
                      : 'border-line text-ink-muted hover:bg-wash'
                  }`}
                >
                  {t(`vault.preset.${preset}`)}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="text-2xs text-ink-faint mb-1.5">{t('vault.backendLabel')}</div>
            <div className="flex rounded-lg border border-line overflow-hidden text-2xs">
              {BACKENDS.map((pref, i) => (
                <button
                  key={pref}
                  type="button"
                  onClick={() => setBackendPreference(pref)}
                  data-vault-backend={pref}
                  className={`flex-1 py-1.5 px-1.5 transition-colors ${i > 0 ? 'border-l border-line' : ''} ${
                    backendPreference === pref
                      ? 'bg-accent/10 text-accent font-medium'
                      : 'text-ink-muted hover:bg-wash'
                  }`}
                >
                  {t(`vault.backendPref.${pref}`)}
                </button>
              ))}
            </div>
          </div>

          <label className="flex items-center gap-2 text-2xs text-ink-muted cursor-pointer select-none pt-0.5">
            <input
              type="checkbox"
              checked={autoRetrieve}
              onChange={(e) => setAutoRetrieve(e.target.checked)}
              data-vault-auto-checkbox
              className="rounded border-line text-accent focus:ring-accent w-3.5 h-3.5"
            />
            <span>{t('vault.autoRetrieveToggle')}</span>
          </label>

          <div className="flex items-center gap-1.5 pt-1 border-t border-line">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setQuickSearchOpen(true);
              }}
              data-vault-open-quick
              className="flex-1 text-2xs bg-wash hover:bg-line text-ink px-2 py-1.5 rounded-lg flex items-center justify-center gap-1 transition-colors"
            >
              <Search size={12} /> {t('vault.insertNote')}
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setEvidenceTarget({});
              }}
              data-vault-open-evidence
              className="flex-1 text-2xs bg-wash hover:bg-line text-ink px-2 py-1.5 rounded-lg flex items-center justify-center gap-1 transition-colors"
            >
              <Compass size={12} /> {t('vault.findEvidence')}
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={() => void triggerReindex(false)}
              title={t('vault.syncNow')}
              data-vault-sync-btn
              className="text-2xs bg-wash hover:bg-line text-ink-muted px-2 py-1.5 rounded-lg flex items-center justify-center transition-colors disabled:opacity-40"
            >
              <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
