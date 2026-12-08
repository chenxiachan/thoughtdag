import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Copy,
  ExternalLink,
  Globe,
  Loader2,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  X,
} from 'lucide-react';
import {
  openObsidianPluginSettings,
  placeExternalSearchCardsOnCanvas,
  runAcademicSearch,
  runAgentReach,
  runWebSearch,
  useSearchStore,
  type AgentReachChannelInfo,
  type SearchResultItem,
  type WebSearchAttempt,
  type WebSearchEngineId,
} from '../../lib/obsidian-search';
import { useVaultStore } from '../../lib/obsidian-vault';
import { useStore } from '../../store';
import { toast } from '../../lib/ui-store';
import { useI18n, useT, fmt } from '../../i18n';

type WebEnginePick =
  | 'auto'
  | WebSearchEngineId
  | 'agent-reach'
  | 'arxiv'
  | 'semantic_scholar'
  | 'academic-both';

function extractHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function buildCliCommandHint(channel: string, errorCode?: string): string {
  const ch = channel && channel !== 'auto' ? channel : 'web';
  if (errorCode === 'NEED_LOGIN') return `agent-reach login ${ch}`;
  if (errorCode === 'NOT_ADDED') return `agent-reach add ${ch}`;
  return `agent-reach doctor`;
}

function WebSearchDrawerBody({
  anchorNodeId,
  onClose,
}: {
  anchorNodeId?: string;
  onClose: () => void;
}) {
  const t = useT();
  const lang = useI18n((s) => s.lang);
  const tab = useSearchStore((s) => s.drawerTab);
  const setTab = useSearchStore((s) => s.setDrawerTab);
  const config = useSearchStore((s) => s.config);
  const channelsPayload = useSearchStore((s) => s.channelsPayload);
  const loadingChannels = useSearchStore((s) => s.loadingChannels);
  const refreshConfig = useSearchStore((s) => s.refreshConfig);
  const refreshChannels = useSearchStore((s) => s.refreshChannels);

  const anchorNode = useStore((s) => (anchorNodeId ? s.nodes.find((n) => n.id === anchorNodeId) : undefined));
  const canWire = Boolean(anchorNode && !['note', 'file', 'link', 'frame'].includes(anchorNode.data.stepKind ?? ''));

  // Tab 1 state (Web & Academic)
  const [webEngine, setWebEngine] = useState<WebEnginePick>('auto');
  const [webQuery, setWebQuery] = useState('');
  const [webBusy, setWebBusy] = useState(false);
  const [webUsedEngine, setWebUsedEngine] = useState<string | null>(null);
  const [webAttempts, setWebAttempts] = useState<WebSearchAttempt[]>([]);
  const [webError, setWebError] = useState<string | null>(null);
  const [webItems, setWebItems] = useState<SearchResultItem[]>([]);

  // Tab 2 state (Multi-Platform Agent Reach)
  const [platformChannel, setPlatformChannel] = useState<string>('web');
  const [platformAction, setPlatformAction] = useState<string>('search');
  const [platformQuery, setPlatformQuery] = useState('');
  const [platformBusy, setPlatformBusy] = useState(false);
  const [platformError, setPlatformError] = useState<{
    errorCode?: string;
    error: string;
    guidance?: string;
    channel: string;
  } | null>(null);
  const [platformItems, setPlatformItems] = useState<SearchResultItem[]>([]);

  const [selectedUrls, setSelectedUrls] = useState<Set<string>>(new Set());
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    void refreshConfig();
    void refreshChannels(false);
    return () => {
      abortRef.current?.abort();
    };
  }, [refreshConfig, refreshChannels]);

  const activeItems = tab === 'web' ? webItems : platformItems;
  const activeBusy = tab === 'web' ? webBusy : platformBusy;

  const toggleUrl = (urlKey: string) => {
    setSelectedUrls((prev) => {
      const next = new Set(prev);
      if (next.has(urlKey)) next.delete(urlKey);
      else next.add(urlKey);
      return next;
    });
  };

  const handleCancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setWebBusy(false);
    setPlatformBusy(false);
  };

  const executeWeb = async () => {
    const q = webQuery.trim();
    if (!q) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    setWebBusy(true);
    setWebError(null);
    setWebUsedEngine(null);
    setWebAttempts([]);

    try {
      if (webEngine === 'arxiv' || webEngine === 'semantic_scholar' || webEngine === 'academic-both') {
        const src = webEngine === 'academic-both' ? 'both' : webEngine;
        const res = await runAcademicSearch({ query: q, source: src, limit: 8 }, ac.signal);
        if (ac.signal.aborted) return;
        setWebItems(res.items);
        setSelectedUrls(new Set(res.items.slice(0, 3).map((x) => x.url)));
        setWebUsedEngine(src === 'both' ? 'arXiv + Semantic Scholar' : src);
        if (!res.ok && res.errors.length > 0) {
          setWebError(res.errors.map((e) => `${e.engine}: ${e.error}`).join(' | '));
        }
      } else {
        const res = await runWebSearch({ query: q, engine: webEngine, limit: 8 }, ac.signal);
        if (ac.signal.aborted) return;
        setWebItems(res.items);
        setSelectedUrls(new Set(res.items.slice(0, 3).map((x) => x.url)));
        setWebUsedEngine(res.engine);
        setWebAttempts(res.attempts);
        if (!res.ok) {
          setWebError(res.error || t('search.failedGeneric'));
        }
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      setWebError(err instanceof Error ? err.message : String(err));
      setWebItems([]);
      setSelectedUrls(new Set());
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      setWebBusy(false);
    }
  };

  const channels: AgentReachChannelInfo[] = channelsPayload?.channels ?? [];
  const readyChannels = channels.filter((c) => c.available);
  const unavailableChannels = channels.filter((c) => !c.available);
  const selectedChannelInfo = channels.find((c) => c.name === platformChannel) ?? readyChannels[0];
  const allowedActions = selectedChannelInfo?.actions?.length
    ? selectedChannelInfo.actions
    : ['search', 'read'];
  const effectiveAction = allowedActions.includes(platformAction) ? platformAction : allowedActions[0];
  const needsUrlInput = effectiveAction === 'read' || effectiveAction === 'subtitle';
  const optionalQuery = effectiveAction === 'hot';

  const selectChannel = (ch: AgentReachChannelInfo) => {
    setPlatformChannel(ch.name);
    setPlatformAction(ch.actions[0] ?? 'search');
    setPlatformError(null);
  };

  const executePlatform = async () => {
    const ch = selectedChannelInfo?.name ?? platformChannel;
    const raw = platformQuery.trim();
    if (!raw && !optionalQuery) return;

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    setPlatformBusy(true);
    setPlatformError(null);

    try {
      const res = await runAgentReach(
        {
          channel: ch,
          action: effectiveAction,
          ...(needsUrlInput ? { url: raw } : raw ? { query: raw } : {}),
          limit: 8,
        },
        ac.signal,
      );
      if (ac.signal.aborted) return;
      setPlatformItems(res.items);
      setSelectedUrls(new Set(res.items.slice(0, 3).map((x) => x.url)));
      if (!res.ok) {
        setPlatformError({
          errorCode: res.errorCode,
          error: res.error || t('search.failedGeneric'),
          guidance: res.guidance,
          channel: res.channel || ch,
        });
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      setPlatformError({
        error: err instanceof Error ? err.message : String(err),
        channel: ch,
      });
      setPlatformItems([]);
      setSelectedUrls(new Set());
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      setPlatformBusy(false);
    }
  };

  const placeSelected = (wire: boolean) => {
    const picked = activeItems.filter((item) => selectedUrls.has(item.url));
    if (picked.length === 0) return;
    const placed = placeExternalSearchCardsOnCanvas(picked, anchorNodeId, wire && canWire);
    if (placed.length > 0) {
      useVaultStore.getState().locateNode?.(placed[0]);
    }
    toast('success', fmt(t('search.placedCards'), { n: placed.length }));
    onClose();
  };

  const selectedCount = activeItems.filter((item) => selectedUrls.has(item.url)).length;

  return createPortal(
    <div
      className="fixed inset-y-4 right-4 z-[82] w-[430px] max-w-[94vw] bg-card border border-line rounded-2xl shadow-2xl flex flex-col overflow-hidden animate-fade-in"
      data-web-search-drawer
    >
      {/* Header */}
      <div className="px-4 py-3 border-b border-line flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Globe size={16} className="text-accent shrink-0" />
          <span className="text-sm font-semibold text-ink truncate">{t('search.drawerTitle')}</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => openObsidianPluginSettings()}
            title={t('search.openSettings')}
            data-web-search-settings
            className="text-ink-faint hover:text-accent rounded-lg w-7 h-7 flex items-center justify-center transition-colors"
          >
            <Settings size={14} />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="text-ink-faint hover:text-ink rounded-lg w-7 h-7 flex items-center justify-center"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      {/* L3 Anti-pollution lock banner */}
      <div
        className="px-4 py-1.5 bg-amber-500/10 border-b border-amber-500/25 flex items-center gap-1.5 text-2xs text-amber-800"
        data-search-l3-lock
      >
        <ShieldAlert size={12} className="shrink-0 text-amber-600" />
        <span className="truncate">{t('search.l3LockHint')}</span>
      </div>

      {/* Tabs */}
      <div className="px-3 pt-2 border-b border-line flex items-center gap-1 bg-wash/30">
        <button
          type="button"
          onClick={() => setTab('web')}
          data-web-search-tab="web"
          className={`px-3 py-1.5 text-xs font-medium rounded-t-lg border-b-2 transition-colors ${
            tab === 'web'
              ? 'border-accent text-accent bg-card'
              : 'border-transparent text-ink-muted hover:text-ink'
          }`}
        >
          {t('search.tabWeb')}
        </button>
        <button
          type="button"
          onClick={() => setTab('platform')}
          data-web-search-tab="platform"
          className={`px-3 py-1.5 text-xs font-medium rounded-t-lg border-b-2 transition-colors ${
            tab === 'platform'
              ? 'border-accent text-accent bg-card'
              : 'border-transparent text-ink-muted hover:text-ink'
          }`}
        >
          {t('search.tabPlatform')}
        </button>
      </div>

      {/* Controls panel per tab */}
      {tab === 'web' ? (
        <div className="p-3 border-b border-line space-y-2 bg-wash/40">
          <div className="flex items-center gap-2">
            <select
              value={webEngine}
              onChange={(e) => setWebEngine(e.target.value as WebEnginePick)}
              data-web-search-engine
              className="flex-1 min-w-0 text-xs bg-card border border-line rounded-lg px-2 py-1.5 text-ink focus:outline-none focus:ring-1 focus:ring-accent"
            >
              <option value="auto">{t('search.engineAuto')}</option>
              {(config?.engines ?? []).map((eng) => {
                const name = lang === 'zh' ? eng.nameZh : eng.name;
                const statusNote = eng.configured ? ` (${eng.keyHint})` : ` (${t('search.notConfigured')})`;
                return (
                  <option key={eng.id} value={eng.id}>
                    {name}
                    {statusNote}
                  </option>
                );
              })}
              <option value="arxiv">arXiv ({t('search.keylessTag')})</option>
              <option value="semantic_scholar">Semantic Scholar ({t('search.keylessTag')})</option>
              <option value="academic-both">arXiv + Semantic Scholar</option>
              {config?.agentReach.enabled && (
                <option value="agent-reach">Agent Reach Web</option>
              )}
            </select>
          </div>

          <div className="flex items-center gap-1.5">
            <div className="flex-1 flex items-center gap-2 bg-card border border-line rounded-lg px-2.5 py-1.5">
              <Search size={14} className="text-ink-faint shrink-0" />
              <input
                type="text"
                value={webQuery}
                onChange={(e) => setWebQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !webBusy) void executeWeb();
                }}
                placeholder={t('search.webPlaceholder')}
                data-web-search-input
                className="flex-1 bg-transparent text-xs text-ink placeholder-ink-faint focus:outline-none"
              />
            </div>
            {webBusy ? (
              <button
                type="button"
                onClick={handleCancel}
                data-web-search-cancel
                className="text-xs px-3 py-1.5 rounded-lg bg-red-500/15 text-red-700 hover:bg-red-500/25 transition-colors shrink-0"
              >
                {t('common.cancel')}
              </button>
            ) : (
              <button
                type="button"
                disabled={!webQuery.trim()}
                onClick={() => void executeWeb()}
                data-web-search-submit
                className="text-xs px-3 py-1.5 rounded-lg bg-accent hover:bg-accent-strong disabled:opacity-40 text-white transition-colors shrink-0"
              >
                {t('search.runBtn')}
              </button>
            )}
          </div>

          {(webUsedEngine || webAttempts.length > 0) && (
            <div className="text-2xs text-ink-faint flex flex-wrap items-center gap-1.5">
              {webUsedEngine && (
                <span className="px-1.5 py-0.5 rounded bg-green-500/15 text-green-700 font-medium">
                  {fmt(t('search.hitEngine'), { e: webUsedEngine })}
                </span>
              )}
              {webAttempts.length > 1 && (
                <span>
                  {webAttempts.map((a) => `${a.engine}:${a.ok ? a.count : 'err'}`).join(' → ')}
                </span>
              )}
            </div>
          )}

          {webError && (
            <div className="text-2xs text-red-700 bg-red-500/10 border border-red-500/25 rounded-lg px-2.5 py-1.5 flex items-start gap-1.5">
              <AlertTriangle size={13} className="shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0 break-words">{webError}</div>
            </div>
          )}
        </div>
      ) : (
        <div className="p-3 border-b border-line space-y-2.5 bg-wash/40">
          <div className="flex items-center justify-between gap-2">
            <span className="text-2xs font-medium text-ink-muted">
              {channelsPayload?.installed
                ? `Agent Reach ${channelsPayload.version ?? ''}`.trim()
                : t('search.arUnavailable')}
            </span>
            <button
              type="button"
              disabled={loadingChannels}
              onClick={() => void refreshChannels(true)}
              data-ar-refresh-btn
              className="text-2xs px-2 py-1 rounded-md border border-line bg-card hover:bg-wash text-ink-muted flex items-center gap-1 disabled:opacity-40"
            >
              <RefreshCw size={11} className={loadingChannels ? 'animate-spin' : ''} />
              {t('search.refreshChannels')}
            </button>
          </div>

          {!channelsPayload?.installed && !loadingChannels ? (
            <div className="text-2xs text-amber-800 bg-amber-500/10 border border-amber-500/30 rounded-lg p-2.5 space-y-1.5">
              <p>{channelsPayload?.error || t('search.arInstallHint')}</p>
              <button
                type="button"
                onClick={() => openObsidianPluginSettings()}
                className="text-2xs text-accent hover:underline font-medium"
              >
                {t('search.openSettings')}
              </button>
            </div>
          ) : (
            <>
              {readyChannels.length > 0 && (
                <div className="flex items-center gap-1 flex-wrap">
                  {readyChannels.map((ch) => (
                    <button
                      key={ch.name}
                      type="button"
                      onClick={() => selectChannel(ch)}
                      data-ar-channel={ch.name}
                      title={ch.description}
                      className={`text-2xs px-2 py-0.5 rounded-md border transition-colors ${
                        (selectedChannelInfo?.name ?? platformChannel) === ch.name
                          ? 'bg-accent text-white border-accent'
                          : 'bg-card border-line text-ink-muted hover:bg-wash'
                      }`}
                    >
                      {ch.name}
                    </button>
                  ))}
                </div>
              )}

              {unavailableChannels.length > 0 && (
                <div className="flex items-center gap-1 flex-wrap">
                  <span className="text-2xs text-ink-faint">{t('search.arNotReady')}:</span>
                  {unavailableChannels.map((ch) => (
                    <button
                      key={ch.name}
                      type="button"
                      onClick={() => selectChannel(ch)}
                      title={ch.hint || `${ch.name} (${ch.status})`}
                      className={`text-2xs px-1.5 py-0.5 rounded border border-dashed transition-colors ${
                        platformChannel === ch.name
                          ? 'border-amber-500 text-amber-700 bg-amber-500/10'
                          : 'border-line text-ink-faint hover:text-ink-muted'
                      }`}
                    >
                      {ch.name} · {ch.status}
                    </button>
                  ))}
                </div>
              )}

              <div className="flex items-center gap-1 flex-wrap">
                {allowedActions.map((act) => (
                  <button
                    key={act}
                    type="button"
                    onClick={() => setPlatformAction(act)}
                    data-ar-action={act}
                    className={`text-2xs px-2 py-0.5 rounded border transition-colors ${
                      effectiveAction === act
                        ? 'bg-accent/15 text-accent border-accent/40 font-medium'
                        : 'border-line text-ink-muted hover:bg-wash'
                    }`}
                  >
                    {act}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1.5">
                <div className="flex-1 flex items-center gap-2 bg-card border border-line rounded-lg px-2.5 py-1.5">
                  <Search size={14} className="text-ink-faint shrink-0" />
                  <input
                    type="text"
                    value={platformQuery}
                    onChange={(e) => setPlatformQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !platformBusy) void executePlatform();
                    }}
                    placeholder={
                      needsUrlInput
                        ? t('search.arUrlPlaceholder')
                        : optionalQuery
                          ? t('search.arOptionalPlaceholder')
                          : t('search.arQueryPlaceholder')
                    }
                    data-ar-input
                    className="flex-1 bg-transparent text-xs text-ink placeholder-ink-faint focus:outline-none"
                  />
                </div>
                {platformBusy ? (
                  <button
                    type="button"
                    onClick={handleCancel}
                    className="text-xs px-3 py-1.5 rounded-lg bg-red-500/15 text-red-700 hover:bg-red-500/25 transition-colors shrink-0"
                  >
                    {t('common.cancel')}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!platformQuery.trim() && !optionalQuery}
                    onClick={() => void executePlatform()}
                    data-ar-submit
                    className="text-xs px-3 py-1.5 rounded-lg bg-accent hover:bg-accent-strong disabled:opacity-40 text-white transition-colors shrink-0"
                  >
                    {t('search.runBtn')}
                  </button>
                )}
              </div>

              {platformError && (
                <div
                  className="text-2xs text-amber-800 bg-amber-500/10 border border-amber-500/35 rounded-lg p-2.5 space-y-1.5"
                  data-ar-guidance
                >
                  <div className="font-medium flex items-center gap-1.5">
                    <AlertTriangle size={12} className="text-amber-600 shrink-0" />
                    <span>{platformError.guidance || platformError.error}</span>
                  </div>
                  {(platformError.errorCode === 'NEED_LOGIN' ||
                    platformError.errorCode === 'NOT_ADDED' ||
                    platformError.errorCode === 'NOT_INSTALLED') && (
                    <div className="flex items-center justify-between gap-2 bg-card border border-line rounded px-2 py-1 font-mono text-ink">
                      <span className="truncate">
                        {buildCliCommandHint(platformError.channel, platformError.errorCode)}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const cmd = buildCliCommandHint(
                            platformError.channel,
                            platformError.errorCode,
                          );
                          void navigator.clipboard.writeText(cmd).then(() => {
                            toast('success', t('toast.copied'));
                          });
                        }}
                        className="text-accent hover:underline flex items-center gap-1 shrink-0"
                      >
                        <Copy size={11} />
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Result list */}
      <div className="flex-1 overflow-y-auto divide-y divide-line/60">
        {activeItems.length === 0 ? (
          <div className="px-4 py-10 text-center text-xs text-ink-faint flex flex-col items-center gap-2">
            {activeBusy && <Loader2 size={16} className="animate-spin text-accent" />}
            <span>{activeBusy ? t('common.thinking') : t('search.emptyResults')}</span>
          </div>
        ) : (
          activeItems.map((item) => {
            const host = extractHostname(item.url);
            return (
              <label
                key={`${item.engine}:${item.url}:${item.title}`}
                data-search-result-item
                className="flex items-start gap-2.5 px-4 py-2.5 hover:bg-wash cursor-pointer transition-colors"
              >
                <input
                  type="checkbox"
                  checked={selectedUrls.has(item.url)}
                  onChange={() => toggleUrl(item.url)}
                  className="mt-1 rounded border-line text-accent focus:ring-accent"
                />
                <div className="flex-1 min-w-0 space-y-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-xs font-semibold text-ink">{item.title}</span>
                    <span className="text-2xs px-1.5 py-0.5 rounded border bg-amber-500/15 text-amber-700 border-amber-500/30">
                      {t('vault.tier.L3')}
                    </span>
                    <span className="text-2xs text-ink-faint font-mono">{item.source || item.engine}</span>
                    {item.url && (
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        title={item.url}
                        className="ml-auto text-ink-faint hover:text-accent shrink-0"
                      >
                        <ExternalLink size={12} />
                      </a>
                    )}
                  </div>
                  {(host || item.publishedAt) && (
                    <div className="text-2xs text-ink-faint font-mono truncate">
                      {[host, item.publishedAt].filter(Boolean).join(' · ')}
                    </div>
                  )}
                  {item.snippet && <div className="text-2xs text-ink-muted line-clamp-3">{item.snippet}</div>}
                </div>
              </label>
            );
          })
        )}
      </div>

      {/* Footer actions */}
      <div className="p-3 border-t border-line bg-wash/40 flex items-center gap-2">
        {canWire && (
          <button
            type="button"
            disabled={selectedCount === 0}
            onClick={() => placeSelected(true)}
            data-search-place-wire
            className="flex-1 text-xs bg-accent hover:bg-accent-strong disabled:opacity-40 text-white px-3 py-1.5 rounded-lg transition-colors"
          >
            {fmt(t('search.placeWire'), { n: selectedCount })}
          </button>
        )}
        <button
          type="button"
          disabled={selectedCount === 0}
          onClick={() => placeSelected(false)}
          data-search-place-only
          className="flex-1 text-xs bg-card border border-line hover:bg-wash disabled:opacity-40 text-ink px-3 py-1.5 rounded-lg transition-colors"
        >
          {fmt(t('search.placeOnly'), { n: selectedCount })}
        </button>
      </div>
    </div>,
    document.body,
  );
}

export default function WebSearchDrawer() {
  const open = useSearchStore((s) => s.drawerOpen);
  const anchorNodeId = useSearchStore((s) => s.anchorNodeId);
  const closeDrawer = useSearchStore((s) => s.closeDrawer);
  if (!open) return null;
  return (
    <WebSearchDrawerBody
      key={anchorNodeId ?? 'global'}
      anchorNodeId={anchorNodeId}
      onClose={closeDrawer}
    />
  );
}
