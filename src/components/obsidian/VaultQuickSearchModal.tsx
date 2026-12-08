import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FileText, Loader2, Search, X } from 'lucide-react';
import {
  fetchVaultNote,
  findCanvasNodeByVaultPath,
  searchVaultNotes,
  tierBadgeClasses,
  upsertVaultNoteCard,
  useVaultStore,
  type VaultSearchHit,
} from '../../lib/obsidian-vault';
import { toast } from '../../lib/ui-store';
import { findNonOverlappingPos } from '../../lib/vault-helpers';
import { useStore } from '../../store';
import { useT, fmt } from '../../i18n';

const QUICK_INSERT_OFFSETS: Array<{ dx: number; dy: number }> = [
  { dx: 0, dy: 0 },
  { dx: 480, dy: 0 },
  { dx: -480, dy: 0 },
  { dx: 0, dy: 340 },
  { dx: 0, dy: -340 },
  { dx: 480, dy: 340 },
  { dx: -480, dy: 340 },
  { dx: 480, dy: -340 },
  { dx: -480, dy: -340 },
  { dx: 960, dy: 0 },
  { dx: 960, dy: 340 },
  { dx: -960, dy: 0 },
  { dx: 0, dy: 680 },
];

export default function VaultQuickSearchModal({
  getDropPosition,
}: {
  getDropPosition: () => { x: number; y: number };
}) {
  const t = useT();
  const open = useVaultStore((s) => s.quickSearchOpen);
  const setOpen = useVaultStore((s) => s.setQuickSearchOpen);
  const tierPreset = useVaultStore((s) => s.tierPreset);
  const activeKbId = useVaultStore((s) => s.activeKbId);
  const topK = useVaultStore((s) => s.status?.retrieval?.topK);
  const locateNode = useVaultStore((s) => s.locateNode);

  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<VaultSearchHit[]>([]);
  const [busy, setBusy] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const reqSeq = useRef(0);

  useEffect(() => {
    if (!open) return;
    const focusTimer = setTimeout(() => inputRef.current?.focus(), 30);
    return () => clearTimeout(focusTimer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const seq = ++reqSeq.current;
    const delay = query.trim() ? 150 : 0;
    const timer = setTimeout(() => {
      setBusy(true);
      void searchVaultNotes({
        query: query.trim(),
        mode: 'hybrid',
        tierPreset,
        kbId: activeKbId,
        limit: topK ?? 16,
      })
        .then((res) => {
          if (reqSeq.current !== seq) return;
          setHits(res.results);
          setActiveIndex(0);
        })
        .catch(() => {
          if (reqSeq.current === seq) setHits([]);
        })
        .finally(() => {
          if (reqSeq.current === seq) setBusy(false);
        });
    }, delay);
    return () => clearTimeout(timer);
  }, [open, query, tierPreset, activeKbId, topK]);

  const close = () => {
    setOpen(false);
    setQuery('');
    setHits([]);
  };

  const pickHit = async (hit: VaultSearchHit) => {
    const existing = findCanvasNodeByVaultPath(hit.path, hit.page);
    if (existing) {
      toast('info', fmt(t('obsidian.noteDuplicate'), { path: hit.path }));
      locateNode?.(existing.id);
      close();
      return;
    }

    try {
      const note = await fetchVaultNote(hit.path, hit.page);
      const existingNodes = useStore.getState().nodes;
      const pos = findNonOverlappingPos(
        getDropPosition(),
        existingNodes,
        QUICK_INSERT_OFFSETS,
        () => ({
          dx: 480 * (Math.floor(existingNodes.length / 2) + 1),
          dy: (existingNodes.length % 3) * 340,
        }),
      );
      const { nodeId } = upsertVaultNoteCard(
        {
          path: note.path,
          title: note.title,
          cleanMarkdown: note.cleanMarkdown,
          mtime: note.mtime,
          startLine: hit.lineRange[0],
          endLine: hit.lineRange[1],
          page: note.page ?? hit.page,
          sourceTier: note.sourceTier,
          authorship: note.authorship,
          profileEligible: note.profileEligible,
        },
        pos,
        { reuseExisting: true },
      );
      locateNode?.(nodeId);
      close();
    } catch (err) {
      toast('error', err instanceof Error ? err.message : String(err));
    }
  };

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[85] bg-black/35 backdrop-blur-[1px] flex items-start justify-center pt-[12vh] px-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      data-vault-quick-modal
    >
      <div className="w-full max-w-[560px] bg-card border border-line rounded-2xl shadow-2xl overflow-hidden animate-fade-in">
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-line">
          <Search size={16} className="text-accent shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                close();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveIndex((i) => Math.min(Math.max(0, hits.length - 1), i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveIndex((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter' && hits[activeIndex]) {
                e.preventDefault();
                void pickHit(hits[activeIndex]);
              }
            }}
            placeholder={t('vault.quickPlaceholder')}
            data-vault-quick-input
            className="flex-1 bg-transparent text-sm text-ink placeholder-ink-faint focus:outline-none"
          />
          {busy && <Loader2 size={14} className="animate-spin text-accent shrink-0" />}
          <button
            type="button"
            onClick={close}
            className="text-ink-faint hover:text-ink rounded-lg w-7 h-7 flex items-center justify-center"
          >
            <X size={15} />
          </button>
        </div>

        <div className="max-h-[52vh] overflow-y-auto divide-y divide-line/60">
          {hits.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-ink-faint">
              {busy ? t('common.thinking') : t('vault.quickEmpty')}
            </div>
          ) : (
            hits.map((hit, idx) => {
              const badge = tierBadgeClasses(hit.sourceTier);
              const isPdfHit = hit.path.toLowerCase().endsWith('.pdf') || typeof hit.page === 'number';
              const onCanvas = Boolean(findCanvasNodeByVaultPath(hit.path, hit.page));
              return (
                <button
                  key={`${hit.path}#p${hit.page ?? ''}`}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => void pickHit(hit)}
                  data-vault-quick-item={hit.path}
                  className={`w-full text-left px-4 py-2.5 transition-colors flex flex-col gap-1 ${
                    idx === activeIndex ? 'bg-accent/8' : 'hover:bg-wash'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <FileText size={14} className="text-ink-muted shrink-0" />
                    <span className="text-xs font-semibold text-ink truncate">{hit.title}</span>
                    {isPdfHit && (
                      <span
                        data-vault-pdf-page={hit.page ?? 1}
                        className="text-2xs px-1.5 py-0.5 rounded border bg-rose-500/15 text-rose-700 border-rose-500/35 shrink-0 font-medium"
                      >
                        {typeof hit.page === 'number'
                          ? fmt(t('vault.pdfPageBadge'), { page: hit.page })
                          : t('vault.pdfBadge')}
                      </span>
                    )}
                    <span
                      data-vault-quick-tier={hit.sourceTier}
                      className={`text-2xs px-1.5 py-0.5 rounded border shrink-0 ${badge.badgeCls}`}
                    >
                      {t(badge.labelKey)}
                    </span>
                    <span className="text-2xs text-ink-faint font-mono uppercase shrink-0">
                      {hit.backend}
                    </span>
                    <span className="ml-auto text-2xs text-accent shrink-0">
                      {onCanvas ? t('vault.quickReuse') : t('vault.quickInsert')}
                    </span>
                  </div>
                  <div className="text-2xs text-ink-faint font-mono truncate pl-5">{hit.path}</div>
                  {hit.snippet && (
                    <div className="text-2xs text-ink-muted line-clamp-2 pl-5">{hit.snippet}</div>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div className="px-4 py-2 border-t border-line bg-wash/60 flex items-center justify-between text-2xs text-ink-faint">
          <span>{t('vault.quickTitle')} · {t(`vault.presetShort.${tierPreset}`)}</span>
          <span>{t('vault.quickHint')}</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
