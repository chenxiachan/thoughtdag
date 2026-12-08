import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { GitFork, Loader2, X } from 'lucide-react';
import { useStore } from '../../store';
import {
  expandVaultNeighborsOnCanvas,
  fetchVaultNeighbors,
  findCanvasNodeByVaultPath,
  tierBadgeClasses,
  useVaultStore,
  type VaultNeighborHit,
} from '../../lib/obsidian-vault';
import { toast } from '../../lib/ui-store';
import { useT, fmt } from '../../i18n';

type ExpandFilter = 'all' | 'links' | 'semantic';

export default function VaultExpandModal() {
  const t = useT();
  const targetNodeId = useVaultStore((s) => s.expandTargetNodeId);
  const setTargetNodeId = useVaultStore((s) => s.setExpandTargetNodeId);
  const tierPreset = useVaultStore((s) => s.tierPreset);
  const activeKbId = useVaultStore((s) => s.activeKbId);
  const targetNode = useStore((s) => (targetNodeId ? s.nodes.find((n) => n.id === targetNodeId) : undefined));
  const vaultPath = targetNode?.data.vaultSource?.path ?? '';

  const [filter, setFilter] = useState<ExpandFilter>('all');
  const requestKey = targetNodeId && vaultPath ? `${targetNodeId}:${vaultPath}:${filter}:${tierPreset}:${activeKbId}` : '';
  const [loaded, setLoaded] = useState<{ key: string; neighbors: VaultNeighborHit[] }>({ key: '', neighbors: [] });
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!requestKey || !vaultPath) return;
    let cancelled = false;
    void fetchVaultNeighbors({
      path: vaultPath,
      includeOutlinks: filter !== 'semantic',
      includeBacklinks: filter !== 'semantic',
      includeSemantic: filter !== 'links',
      tierPreset,
      kbId: activeKbId,
      limit: 12,
    })
      .then((res) => {
        if (cancelled) return;
        setLoaded({ key: requestKey, neighbors: res.neighbors });
        setSelectedPaths(new Set(res.neighbors.slice(0, 5).map((n) => n.path)));
      })
      .catch((err) => {
        if (!cancelled) {
          toast('error', err instanceof Error ? err.message : String(err));
          setLoaded({ key: requestKey, neighbors: [] });
          setSelectedPaths(new Set());
        }
      });
    return () => {
      cancelled = true;
    };
  }, [requestKey, vaultPath, filter, tierPreset, activeKbId]);

  const close = () => {
    setTargetNodeId(null);
    setLoaded({ key: '', neighbors: [] });
    setSelectedPaths(new Set());
  };

  if (!targetNodeId || !vaultPath) return null;

  const busy = loaded.key !== requestKey;
  const neighbors = busy ? [] : loaded.neighbors;

  const toggle = (p: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });
  };

  const confirm = async () => {
    const picked = neighbors.filter((n) => selectedPaths.has(n.path));
    await expandVaultNeighborsOnCanvas(targetNodeId, picked);
    close();
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[85] bg-black/35 backdrop-blur-[1px] flex items-center justify-center px-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      data-vault-expand-modal
    >
      <div className="w-full max-w-[540px] bg-card border border-line rounded-2xl shadow-2xl overflow-hidden animate-fade-in">
        <div className="px-4 py-3 border-b border-line flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <GitFork size={16} className="text-accent shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-ink">{t('vault.expandTitle')}</div>
              <div className="text-2xs text-ink-faint font-mono truncate">{vaultPath}</div>
            </div>
          </div>
          <button type="button" onClick={close} className="text-ink-faint hover:text-ink rounded-lg w-7 h-7 flex items-center justify-center">
            <X size={15} />
          </button>
        </div>

        <div className="px-4 py-2 border-b border-line flex items-center gap-1.5 bg-wash/40">
          {([
            ['all', 'vault.expandFilterAll'],
            ['links', 'vault.expandFilterLinks'],
            ['semantic', 'vault.expandFilterSemantic'],
          ] as const).map(([val, labelKey]) => (
            <button
              key={val}
              type="button"
              onClick={() => setFilter(val)}
              data-vault-expand-filter={val}
              className={`text-2xs px-2.5 py-1 rounded-lg border transition-colors ${
                filter === val
                  ? 'bg-accent text-white border-accent'
                  : 'bg-card border-line text-ink-muted hover:bg-wash'
              }`}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>

        <div className="max-h-[48vh] overflow-y-auto divide-y divide-line/60">
          {busy ? (
            <div className="py-10 flex items-center justify-center gap-2 text-xs text-ink-muted">
              <Loader2 size={15} className="animate-spin text-accent" /> {t('common.thinking')}
            </div>
          ) : neighbors.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-ink-faint">{t('vault.expandEmpty')}</div>
          ) : (
            neighbors.map((nb) => {
              const badge = tierBadgeClasses(nb.sourceTier);
              const onCanvas = Boolean(findCanvasNodeByVaultPath(nb.path, nb.page));
              const isPdfHit = nb.path.toLowerCase().endsWith('.pdf') || typeof nb.page === 'number';
              return (
                <label
                  key={`${nb.path}#p${nb.page ?? ''}`}
                  data-vault-expand-item={nb.path}
                  className="flex items-start gap-3 px-4 py-2.5 hover:bg-wash cursor-pointer transition-colors"
                >
                  <input
                    type="checkbox"
                    checked={selectedPaths.has(nb.path)}
                    onChange={() => toggle(nb.path)}
                    className="mt-1 rounded border-line text-accent focus:ring-accent"
                  />
                  <div className="flex-1 min-w-0 space-y-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-xs font-semibold text-ink">{nb.title}</span>
                      {isPdfHit && (
                        <span
                          data-vault-pdf-page={nb.page ?? 1}
                          className="text-2xs px-1.5 py-0.5 rounded border bg-rose-500/12 text-rose-700 border-rose-500/30 font-medium"
                        >
                          {typeof nb.page === 'number'
                            ? fmt(t('vault.pdfPageBadge'), { page: nb.page })
                            : t('vault.pdfBadge')}
                        </span>
                      )}
                      <span className="text-2xs px-1.5 py-0.5 rounded bg-accent/10 text-accent font-medium">
                        {t(`vault.rel.${nb.relation}`)}
                      </span>
                      <span className={`text-2xs px-1.5 py-0.5 rounded border ${badge.badgeCls}`}>
                        {t(badge.labelKey)}
                      </span>
                      {onCanvas && (
                        <span className="text-2xs px-1.5 py-0.5 rounded bg-wash text-ink-muted">
                          {t('vault.expandOnCanvas')}
                        </span>
                      )}
                    </div>
                    <div className="text-2xs text-ink-faint font-mono truncate">{nb.path}</div>
                    {nb.snippet && <div className="text-2xs text-ink-muted line-clamp-2">{nb.snippet}</div>}
                  </div>
                </label>
              );
            })
          )}
        </div>

        <div className="px-4 py-3 border-t border-line flex items-center justify-end gap-2 bg-wash/40">
          <button
            type="button"
            onClick={close}
            className="text-xs text-ink-muted hover:text-ink px-3 py-1.5 rounded-lg hover:bg-wash transition-colors"
          >
            {t('vault.saveCancel')}
          </button>
          <button
            type="button"
            disabled={busy || selectedPaths.size === 0}
            onClick={() => void confirm()}
            data-vault-expand-confirm
            className="text-xs bg-accent hover:bg-accent-strong disabled:opacity-40 text-white px-4 py-1.5 rounded-lg transition-colors"
          >
            {t('vault.expandConfirm').replace('{n}', String(selectedPaths.size))}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
