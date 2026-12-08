import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Compass, Loader2, Search, X } from 'lucide-react';
import {
  placeEvidenceCardsOnCanvas,
  searchVaultNotes,
  tierBadgeClasses,
  useVaultStore,
  type VaultSearchHit,
  type VaultTierPreset,
} from '../../lib/obsidian-vault';
import { useStore } from '../../store';
import { toast } from '../../lib/ui-store';
import { useT, fmt } from '../../i18n';

const EVIDENCE_SCOPES: VaultTierPreset[] = ['l1-only', 'l1-l2', 'all'];

function hitSelectionKey(hit: VaultSearchHit): string {
  return typeof hit.page === 'number' ? `${hit.path}#page=${hit.page}` : hit.path;
}

function EvidenceDrawerBody({
  anchorNodeId,
  initialQuery,
  onClose,
}: {
  anchorNodeId?: string;
  initialQuery: string;
  onClose: () => void;
}) {
  const t = useT();
  const globalTierPreset = useVaultStore((s) => s.tierPreset);
  const activeKbId = useVaultStore((s) => s.activeKbId);
  const topK = useVaultStore((s) => s.status?.retrieval?.topK);
  const autoRetrieve = useVaultStore((s) => s.autoRetrieveBeforeAsk);
  const setAutoRetrieve = useVaultStore((s) => s.setAutoRetrieveBeforeAsk);
  const anchorNode = useStore((s) => (anchorNodeId ? s.nodes.find((n) => n.id === anchorNodeId) : undefined));
  const canWire = Boolean(anchorNode && !['note', 'file', 'link', 'frame'].includes(anchorNode.data.stepKind ?? ''));

  const [localScope, setLocalScope] = useState<VaultTierPreset>(globalTierPreset);
  const [query, setQuery] = useState(initialQuery);
  const [hits, setHits] = useState<VaultSearchHit[]>([]);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      setBusy(true);
      void searchVaultNotes({
        query: query.trim(),
        mode: 'hybrid',
        tierPreset: localScope,
        kbId: activeKbId,
        limit: topK ?? 12,
      })
        .then((res) => {
          if (cancelled) return;
          setHits(res.results);
          setSelectedPaths(new Set(res.results.slice(0, 3).map(hitSelectionKey)));
        })
        .catch(() => {
          if (!cancelled) setHits([]);
        })
        .finally(() => {
          if (!cancelled) setBusy(false);
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, localScope, activeKbId, topK]);

  const toggle = (key: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const place = async (wire: boolean) => {
    const picked = hits.filter((h) => selectedPaths.has(hitSelectionKey(h)));
    if (picked.length === 0) return;
    const placed = await placeEvidenceCardsOnCanvas(picked, anchorNodeId, wire && canWire);
    if (placed.length > 0) {
      useVaultStore.getState().locateNode?.(placed[0]);
    }
    toast('success', fmt(t('vault.evidencePlaced'), { n: placed.length }));
    onClose();
  };

  return createPortal(
    <div
      className="fixed inset-y-4 right-4 z-[82] w-[390px] max-w-[92vw] bg-card border border-line rounded-2xl shadow-2xl flex flex-col overflow-hidden animate-fade-in"
      data-vault-evidence-drawer
    >
      <div className="px-4 py-3 border-b border-line flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Compass size={16} className="text-accent" />
          <span className="text-sm font-semibold text-ink">{t('vault.evidenceTitle')}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="text-ink-faint hover:text-ink rounded-lg w-7 h-7 flex items-center justify-center"
        >
          <X size={15} />
        </button>
      </div>

      <div className="p-3 border-b border-line space-y-2.5 bg-wash/40">
        <div className="flex items-center gap-2 bg-card border border-line rounded-lg px-2.5 py-1.5">
          <Search size={14} className="text-ink-faint shrink-0" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('vault.evidencePlaceholder')}
            data-vault-evidence-input
            className="flex-1 bg-transparent text-xs text-ink placeholder-ink-faint focus:outline-none"
          />
          {busy && <Loader2 size={13} className="animate-spin text-accent shrink-0" />}
        </div>

        <div className="flex items-center gap-1 flex-wrap">
          <span className="text-2xs text-ink-faint mr-1">{t('vault.evidenceScope')}:</span>
          {EVIDENCE_SCOPES.map((sc) => (
            <button
              key={sc}
              type="button"
              onClick={() => setLocalScope(sc)}
              data-vault-evidence-tier={sc}
              className={`text-2xs px-2 py-0.5 rounded-md border transition-colors ${
                localScope === sc
                  ? 'bg-accent text-white border-accent'
                  : 'bg-card border-line text-ink-muted hover:bg-wash'
              }`}
            >
              {t(`vault.presetShort.${sc}`)}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto divide-y divide-line/60">
        {hits.length === 0 ? (
          <div className="px-4 py-10 text-center text-xs text-ink-faint">
            {busy ? t('common.thinking') : t('vault.evidenceEmpty')}
          </div>
        ) : (
          hits.map((hit) => {
            const badge = tierBadgeClasses(hit.sourceTier);
            const selKey = hitSelectionKey(hit);
            const isPdfHit = hit.path.toLowerCase().endsWith('.pdf') || typeof hit.page === 'number';
            return (
              <label
                key={selKey}
                data-vault-evidence-item={hit.path}
                className="flex items-start gap-2.5 px-4 py-2.5 hover:bg-wash cursor-pointer transition-colors"
              >
                <input
                  type="checkbox"
                  checked={selectedPaths.has(selKey)}
                  onChange={() => toggle(selKey)}
                  className="mt-1 rounded border-line text-accent focus:ring-accent"
                />
                <div className="flex-1 min-w-0 space-y-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-xs font-semibold text-ink">{hit.title}</span>
                    {isPdfHit && (
                      <span
                        data-vault-pdf-page={hit.page ?? 1}
                        className="text-2xs px-1.5 py-0.5 rounded border bg-rose-500/12 text-rose-700 border-rose-500/30 font-medium"
                      >
                        {typeof hit.page === 'number'
                          ? fmt(t('vault.pdfPageBadge'), { page: hit.page })
                          : t('vault.pdfBadge')}
                      </span>
                    )}
                    <span className={`text-2xs px-1.5 py-0.5 rounded border ${badge.badgeCls}`}>
                      {t(badge.labelKey)}
                    </span>
                    <span className="text-2xs text-ink-faint font-mono uppercase">{hit.backend}</span>
                  </div>
                  <div className="text-2xs text-ink-faint font-mono truncate">{hit.path}</div>
                  {hit.snippet && <div className="text-2xs text-ink-muted line-clamp-2">{hit.snippet}</div>}
                </div>
              </label>
            );
          })
        )}
      </div>

      <div className="p-3 border-t border-line bg-wash/40 space-y-2">
        <label className="flex items-center gap-2 text-2xs text-ink-muted cursor-pointer select-none">
          <input
            type="checkbox"
            checked={autoRetrieve}
            onChange={(e) => setAutoRetrieve(e.target.checked)}
            className="rounded border-line text-accent focus:ring-accent w-3.5 h-3.5"
          />
          <span>{t('vault.autoRetrieveToggle')}</span>
        </label>
        <div className="flex items-center gap-2">
          {canWire && (
            <button
              type="button"
              disabled={selectedPaths.size === 0}
              onClick={() => void place(true)}
              data-vault-evidence-wire
              className="flex-1 text-xs bg-accent hover:bg-accent-strong disabled:opacity-40 text-white px-3 py-1.5 rounded-lg transition-colors"
            >
              {t('vault.evidencePlaceWire').replace('{n}', String(selectedPaths.size))}
            </button>
          )}
          <button
            type="button"
            disabled={selectedPaths.size === 0}
            onClick={() => void place(false)}
            data-vault-evidence-only
            className="flex-1 text-xs bg-card border border-line hover:bg-wash disabled:opacity-40 text-ink px-3 py-1.5 rounded-lg transition-colors"
          >
            {t('vault.evidencePlaceOnly').replace('{n}', String(selectedPaths.size))}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default function VaultEvidenceDrawer() {
  const evidenceTarget = useVaultStore((s) => s.evidenceTarget);
  const setEvidenceTarget = useVaultStore((s) => s.setEvidenceTarget);
  const anchorNode = useStore((s) =>
    evidenceTarget?.anchorNodeId ? s.nodes.find((n) => n.id === evidenceTarget.anchorNodeId) : undefined,
  );
  if (!evidenceTarget) return null;
  const initialQuery = evidenceTarget.initialQuery ?? anchorNode?.data.question ?? '';
  return (
    <EvidenceDrawerBody
      key={`${evidenceTarget.anchorNodeId ?? 'global'}:${initialQuery}`}
      anchorNodeId={evidenceTarget.anchorNodeId}
      initialQuery={initialQuery}
      onClose={() => setEvidenceTarget(null)}
    />
  );
}
