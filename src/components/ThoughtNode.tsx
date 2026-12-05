import { useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { describeModel } from '../lib/use-models';
import { toolFingerprint, turnComposition, footprint, conclusionOf } from '../lib/turn-insight';
import { Handle, Position, useReactFlow, useUpdateNodeInternals, type NodeProps } from '@xyflow/react';
import { AlertTriangle, Archive, BookOpen, Check, ChevronDown, ChevronLeft, ChevronRight, Copy, Eye, GitBranch, Globe, Hourglass, Minimize2, Paperclip, RefreshCw, Send, Split, Square, Star, Trash2, UserRound, X, Pencil } from 'lucide-react';
import 'katex/dist/katex.min.css';

/** A tool's status line standing in for the answer while it runs (see
 *  store/streaming.ts onToolCall): an icon, the query, an ellipsis. */
const TOOL_PLACEHOLDER = /^(?:🔍|📚|🎓|🔧) [\s\S]*…$/;
import type { ThoughtNode as ThoughtNodeType } from '../types';
import { useStore } from '../store';
import { staleHiddenByJudge, currentStaleVerdict } from '../lib/stale-judge';
import { CONCLUSIVE_SETTLED } from '../lib/judge';
import { generateId, isImeComposing , activeSummary, activeTopic, awaitingInput, formatStamp } from '../utils';
import { processFile } from '../lib/attachments';
import { copyText } from '../lib/export';
import { isRunLocked } from '../lib/paradigm';
import { collectExploreMarksKey, type ExploreMark } from '../lib/explore-marks';
import { withinOneCodeBlock } from '../lib/highlight-match';
import { useUiStore, toast } from '../lib/ui-store';
import SearchToggles from './ui/SearchToggles';
import { Markdown, HighlightedMarkdown } from './Markdown';
import FanOutModal from './FanOutModal';
import ReasoningDisclosure from './ui/ReasoningDisclosure';
import ZoomText from './ZoomText';
import { useLocalLadder } from '../lib/local-ladder-cache';
import {
  estimateNodeHeight,
  getCachedWorkHeight,
  getSharedZoomTier,
  isZoomedOutThought,
  setCachedWorkHeight,
  subscribeSharedZoomTier,
  workHeightSignature,
} from '../lib/layout';
import { COLLAPSED_LAYOUT_HEIGHT, QUESTION_MAX_HEIGHT } from '../lib/constants';
import { levelText } from '../lib/ladder-core';
import { usePlaqueClip } from '../lib/use-plaque-clip';
import { scrollKey } from '../lib/scroll-memory';
import { useScrollMemory } from '../lib/use-scroll-memory';
import { ApprovalCard } from './ui/ApprovalCard';
import { AgentTrace } from './ui/AgentTrace';
import { AgentRerunButton } from './ui/AgentRerunButton';
import { SquareTerminal } from 'lucide-react';
import { useT, fmt } from '../i18n';
import MentionSurface from './ui/NodeMention';
import { useMentions } from '../lib/mentions';
import { isViewerMode } from '../lib/viewer';

export default function ThoughtNode({ id, data }: NodeProps<ThoughtNodeType>) {
  // Actions are stable references: selecting them one by one (instead of a
  // bare useStore() destructure) means this card no longer re-renders on
  // EVERY store change — with N cards mounted that multiplied every
  // streamed chunk into N markdown re-renders.
  const deleteNode = useStore((s) => s.deleteNode);
  const toggleCollapse = useStore((s) => s.toggleCollapse);
  const setEditing = useStore((s) => s.setEditing);
  const editQuestion = useStore((s) => s.editQuestion);
  const submitHumanTurn = useStore((s) => s.submitHumanTurn);
  const stopGeneration = useStore((s) => s.stopGeneration);
  const setEditingResponse = useStore((s) => s.setEditingResponse);
  const editResponse = useStore((s) => s.editResponse);
  const addHighlight = useStore((s) => s.addHighlight);
  const navigateVersion = useStore((s) => s.navigateVersion);
  const deleteVersion = useStore((s) => s.deleteVersion);
  const setSelectedNodeId = useStore((s) => s.setSelectedNodeId);
  const selectedNodeId = useStore((s) => s.selectedNodeId);
  const addAttachment = useStore((s) => s.addAttachment);
  const rerunNode = useStore((s) => s.rerunNode);
  const t = useT();
  const [isDropTarget, setIsDropTarget] = useState(false);
  const [fanoutOpen, setFanoutOpen] = useState(false);
  // fan-out placeholder shows its expand button until branches exist
  const hasFanoutChildren = useStore((s) => s.edges.some((e) => e.source === id && e.data?.isBranchFromSelection));
  const [selectedText, setSelectedText] = useState('');
  const [selectionPos, setSelectionPos] = useState<{ x: number; y: number; inCode: boolean } | null>(null);
  const inlineDraftKey = `inline:${id}`;
  const [inputValue, setInputValueState] = useState(() => useUiStore.getState().drafts[inlineDraftKey] ?? '');
  const mention = useMentions(id);
  const setInputValue = (v: string) => {
    setInputValueState(v);
    useUiStore.getState().setDraft(inlineDraftKey, v);
  };
  const [branchFromText, setBranchFromText] = useState('');
  const [branchYRatio, setBranchYRatio] = useState(0.5);
  // An ask node's first question lives in the shared drafts until sent, like
  // the follow-up box: undoing the node and redoing it brings the words back.
  const askDraftKey = `ask:${id}`;
  const [editValue, setEditValueState] = useState(() => data.question || useUiStore.getState().drafts[askDraftKey] || '');
  const setEditValue = (v: string) => {
    setEditValueState(v);
    if (!data.question) useUiStore.getState().setDraft(askDraftKey, v);
  };
  const [editResponseValue, setEditResponseValue] = useState(data.response);
  const questionRef = useRef<HTMLDivElement>(null);
  const responseRef = useRef<HTMLDivElement>(null);
  const nodeRef = useRef<HTMLDivElement>(null);
  const questionTaRef = useRef<HTMLTextAreaElement>(null);
  const addQuestion = useStore((s) => s.addQuestion);
  const rf = useReactFlow();
  const zoomTier = useSyncExternalStore(subscribeSharedZoomTier, getSharedZoomTier, getSharedZoomTier);

  // ── Paradigm run semantics (instantiated human/prompt steps) ──
  const isHuman = data.stepKind === 'human';
  // Awaiting its own question (empty ask node / human turn): shared
  // predicate — the focus panel derives the same state from it.
  const awaiting = awaitingInput(data);
  const isAwaitingHuman = awaiting === 'human';
  // A prompt step that hasn't started yet — the cascade runs it once all its
  // structural parents complete (triggerParadigmCascade in store/streaming).
  const isWaitingUpstream = data.stepKind === 'prompt' && !data.response && !data.isLoading && !data.generationFailed;
  const isParadigmNode = isHuman || data.stepKind === 'prompt';
  const isAwaitingAsk = awaiting === 'ask';
  // isEditing is node-level state shared with the focus panel. When the
  // panel is open on THIS node, the panel owns the editor: rendering a
  // second textarea here made the two fight over focus, and the loser's
  // blur-submit closed both within one frame (the "double-click does
  // nothing" bug). Pending asks / human turns keep their card box — the
  // panel renders those read-only.
  const panelOwnsEditor = useUiStore((s) => s.panelOpen) && selectedNodeId === id && !isParadigmNode;
  // The panel renders the node's ONE follow-up composer while it shows THIS
  // node. Hiding the card's inline box on mere selection (panel closed)
  // unmounted it under the cursor: a click looked like the card folding, and
  // only a pane click (which clears the selection) brought it back.
  const panelOwnsComposer = useUiStore((s) => s.panelOpen) && selectedNodeId === id;
  // While any paradigm step is incomplete the run is in progress: structure
  // is fixed (no follow-ups, no deletion) until the performance finishes.
  const runLocked = useStore((s) => isParadigmNode && isRunLocked(s.nodes));
  // Map labels represent completed steps (their takeaway). A node WAITING
  // for human input has nothing to summarize — its identity is the input
  // box. And while a paradigm run is in progress the canvas is a DASHBOARD
  // (waiting/running states are what the human watches), not a map. Both
  // keep their working form at every zoom.
  // a running agent waiting on the person keeps its card open at any zoom
  const zoomedOut = isZoomedOutThought(data, zoomTier, runLocked);
  // Glyph tier: the node collapses to one seal — the thinking's skeleton
  const glyphTier = zoomTier === 'glyph' && zoomedOut;
  const workSig = workHeightSignature(data);
  const canMeasureWork = zoomTier === 'work' && !data.isCollapsed && !data.isEditing && !data.isEditingResponse && !isAwaitingAsk && !isAwaitingHuman;

  // Record exact work-tier outer height so map & glyph tiers lock to the same bounding box.
  useLayoutEffect(() => {
    if (!canMeasureWork) return;
    const el = nodeRef.current;
    if (!el) return;
    const record = () => {
      const h = el.offsetHeight;
      if (h > 0) setCachedWorkHeight(id, h, workSig, panelOwnsComposer);
    };
    record();
    const ro = new ResizeObserver(record);
    ro.observe(el);
    return () => ro.disconnect();
  }, [canMeasureWork, id, workSig, panelOwnsComposer]);

  let lockedHeight: number | undefined;
  if (zoomedOut) {
    if (data.isCollapsed) {
      lockedHeight = COLLAPSED_LAYOUT_HEIGHT;
    } else {
      const cached = getCachedWorkHeight(id, workSig);
      if (cached !== undefined) {
        lockedHeight = cached;
      } else {
        const measured = rf.getNode(id)?.measured?.height ?? 0;
        lockedHeight = Math.max(measured, estimateNodeHeight({ id, data } as ThoughtNodeType));
      }
    }
  }

  // Re-measure handles when zoom folding or lockedHeight changes
  const updateNodeInternals = useUpdateNodeInternals();
  const sealHalf = (data.isEvaluator || data.digestOf || (data.summaryTypes?.[data.responseIndex] || activeSummary(data))) ? 56 : 32;
  useEffect(() => { updateNodeInternals(id); }, [zoomedOut, glyphTier, lockedHeight, sealHalf, id, updateNodeInternals]);
  // Upstream changed since this answer was written (see recomputeStaleness)
  const isStale = useStore((s) => s.staleIds.includes(id) && !staleHiddenByJudge(s, id));
  const staleVerdict = useStore((s) => currentStaleVerdict(s, id));
  const staleTitle = staleVerdict ? fmt(t('node.staleJudged'), { p: staleVerdict.p.toFixed(2) }) : t('node.staleTitle');
  // Lit while its condense-dialog segment row is hovered — the list points,
  // the canvas answers.
  const condenseLit = useUiStore((s) => s.condenseHighlightIds.includes(id));
  // Page-anchored questions wear a p.N chip that reopens the reader right
  // there — the material node this question grew from is the reader target
  const anchorMaterialId = useStore((s) => {
    if (!data.anchor) return null;
    const e = s.edges.find((e) =>
      e.target === id && !e.data?.isCrossLink &&
      s.nodes.some((n) => n.id === e.source && (n.data.stepKind === 'file' || n.data.stepKind === 'link' || n.data.stepKind === 'note')));
    return e?.source ?? null;
  });
  const openReaderAtAnchor = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!data.anchor || !anchorMaterialId) return;
    useUiStore.getState().setReaderNodeId(anchorMaterialId, { page: data.anchor.page, threadId: id });
  };

  // Sync local edit buffers when question/response change externally (streaming, undo, focus panel)
  const [prevQuestion, setPrevQuestion] = useState(data.question);
  if (prevQuestion !== data.question) {
    setPrevQuestion(data.question);
    setEditValueState(data.question || useUiStore.getState().drafts[askDraftKey] || '');
  }
  const [prevResponse, setPrevResponse] = useState(data.response);
  if (prevResponse !== data.response) {
    setPrevResponse(data.response);
    setEditResponseValue(data.response);
  }

  // React Flow mounts new nodes visibility:hidden until measured, so the
  // textarea's autoFocus fires against a hidden element and is dropped.
  // Re-focus a fresh ask / human slot shortly after mount instead.
  useEffect(() => {
    if (!isAwaitingAsk && !isAwaitingHuman) return;
    const timer = setTimeout(() => questionTaRef.current?.focus(), 80);
    return () => clearTimeout(timer);
    // mount-only: a node awaits input exactly once, at creation
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleTextSelection = useCallback(() => {
    const selection = window.getSelection();
    if (selection && selection.toString().trim().length > 0 && responseRef.current?.contains(selection.anchorNode)) {
      const text = selection.toString().trim();
      setSelectedText(text);
      const range = selection.getRangeAt(0);
      const rangeRect = range.getBoundingClientRect();
      const nodeRect = nodeRef.current?.getBoundingClientRect();
      if (nodeRect) {
        setSelectionPos({
          x: rangeRect.left + rangeRect.width / 2 - nodeRect.left,
          y: rangeRect.top - nodeRect.top - 48,
          inCode: withinOneCodeBlock(range),
        });
      }
    } else {
      setSelectedText('');
      setSelectionPos(null);
    }
  }, []);

  useEffect(() => {
    if (isViewerMode) return; // no selection menu (branch/highlight are writes)
    document.addEventListener('mouseup', handleTextSelection);
    return () => document.removeEventListener('mouseup', handleTextSelection);
  }, [handleTextSelection]);

  const handleBranch = () => {
    setBranchFromText(selectedText);
    const selection = window.getSelection();
    if (selection && selection.rangeCount > 0 && nodeRef.current) {
      const range = selection.getRangeAt(0);
      const selRect = range.getBoundingClientRect();
      const nodeRect = nodeRef.current.getBoundingClientRect();
      const ratio = Math.max(0.1, Math.min(0.9, (selRect.top + selRect.height / 2 - nodeRect.top) / nodeRect.height));
      setBranchYRatio(ratio);
    }
    setInputValue('');
    setSelectedText('');
    setSelectionPos(null);
  };

  const handleHighlight = () => {
    if (!selectedText) return;
    addHighlight(id, { id: generateId(), text: selectedText });
    setSelectedText('');
    setSelectionPos(null);
    window.getSelection()?.removeAllRanges();
  };

  const handleSubmitBranch = () => {
    if (!inputValue.trim()) return;
    addQuestion(inputValue.trim(), {
      parentId: id,
      branchContext: branchFromText || undefined,
      branchYRatio: branchFromText ? branchYRatio : undefined,
      mentions: mention.mentions.map((x) => x.nodeId),
    });
    mention.clear();
    setInputValue('');
    setBranchFromText('');
    setSelectedText('');
    setSelectionPos(null);
  };

  const handleDoubleClickQuestion = (e: React.MouseEvent) => {
    e.stopPropagation(); // inline edit, not the panel
    if (isViewerMode) return;
    // Editing mid-generation is ambiguous by design: stop first, then edit.
    if (data.isLoading) { toast('info', t('question.lockedWhileGenerating')); return; }
    setEditValue(data.question);
    setEditing(id, true);
  };

  // Editing an answer is a BUTTON, not a double-click: double-click is the
  // system's select-a-word gesture, and hijacking it made selecting text
  // inside answers a trap. The button lives with regenerate/copy.
  const startEditResponse = () => {
    if (isViewerMode) return;
    setEditResponseValue(data.response);
    setEditingResponse(id, true);
  };

  const handleEditSubmit = () => {
    if (!editValue.trim()) return;
    // Unchanged question = the user opened the editor to read or copy, not
    // to regenerate — closing must never cost them their answer.
    if (editValue.trim() === data.question) { setEditing(id, false); return; }
    if (isHuman) {
      // Human turn: record the question only — no generation on this node;
      // downstream prompt steps answer (and the cascade advances).
      submitHumanTurn(id, editValue.trim());
    } else {
      editQuestion(id, editValue.trim());
    }
    useUiStore.getState().setDraft(askDraftKey, '');
  };

  const handleResponseEditSubmit = () => {
    editResponse(id, editResponseValue);
  };

  const handleEditKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      // a new question left empty goes away: a wire dropped by mistake costs one key (#90); undo brings it back
      if (isAwaitingAsk && !editValue.trim() && !data.attachments?.length && !useStore.getState().edges.some((ed) => ed.source === id)) {
        e.preventDefault();
        useUiStore.getState().setDraft(askDraftKey, '');
        deleteNode(id);
        return;
      }
      setEditing(id, false);
      return;
    }
    if (e.key !== 'Enter' || isImeComposing(e)) return;
    // First-input surfaces (human turn, empty ask node) keep Enter-to-send.
    // REVISING an existing question confirms explicitly — a regeneration is
    // never one accidental keystroke away: Enter breaks the line; submit is
    // the ✓ button, ⌘/Ctrl+Enter or Shift+Enter.
    if (isHuman || isAwaitingAsk) {
      if (!e.shiftKey) { e.preventDefault(); handleEditSubmit(); }
      return;
    }
    if (e.metaKey || e.ctrlKey || e.shiftKey) { e.preventDefault(); handleEditSubmit(); }
  };

  // Click-away must NEVER fire a generation: mid-edit trips to copy text
  // elsewhere used to submit the half-written question. Unchanged drafts
  // close silently (the editor was opened to read); changed drafts stay
  // open and wait for an explicit Enter.
  // the side panel edits the same question in its own box: focus passing between the two is not a click-away
  const handleEditBlur = (e: React.FocusEvent<HTMLTextAreaElement>) => {
    if (e.relatedTarget instanceof HTMLTextAreaElement) return;
    if (editValue.trim() === data.question) setEditing(id, false);
  };

  const autoGrowTa = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(QUESTION_MAX_HEIGHT, el.scrollHeight)}px`;
  };

  const handleResponseEditKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') setEditingResponse(id, false);
  };

  const handleInputKeyDown = (e: React.KeyboardEvent) => {
    if (mention.invokeKey(e)) return; // @-picker owns the key
    if (e.key === 'Enter' && !e.shiftKey && !isImeComposing(e)) { e.preventDefault(); handleSubmitBranch(); }
    if (e.key === 'Escape') { setBranchFromText(''); }
  };

  const isRoot = data.isRoot;
  const isBranch = data.isBranch;
  const hasMultipleVersions = data.responses.length > 1;

  const highlightedTexts = new Set(data.highlights.map((h) => h.text));
  // Passages child branches explore from, marked in this answer (derived
  // from the children — nothing stored here). Click jumps to the branch.
  const exploreMarksKey = useStore((s) => collectExploreMarksKey(id, s.nodes, s.edges));
  const exploreMarks = useMemo(() => JSON.parse(exploreMarksKey) as ExploreMark[], [exploreMarksKey]);
  const exploreSpecs = exploreMarks.map((m) => ({
    text: m.text,
    nodeId: m.nodeId,
    title: `${t('node.exploredHere')} · ${m.question.slice(0, 80)}`,
  }));
  const handleResponseClick = (e: React.MouseEvent) => {
    const m = (e.target as HTMLElement).closest?.('mark[data-explore-target]');
    if (!m) return;
    if (window.getSelection()?.toString()) return; // a drag-select, not a click
    e.stopPropagation();
    const childId = m.getAttribute('data-explore-target');
    const child = childId ? rf.getNode(childId) : undefined;
    if (!child || !childId) return;
    setSelectedNodeId(childId);
    rf.setCenter(child.position.x + 260, child.position.y + 110, { zoom: rf.getZoom(), duration: 300 });
  };
  // The self-explaining chain (imported turns): action fingerprint + token
  // split, both computed from data the import already carries — free.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the exact fields read
  const toolMarks = useMemo(() => toolFingerprint(data), [data.attachments]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the exact fields read
  const composition = useMemo(() => turnComposition(data), [data.question, data.response, data.attachments, data.excludedAttachmentIds, data.reasonings, data.reasoningTokens, data.responseIndex]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the exact fields read
  const prints = useMemo(() => footprint(data), [data.attachments]);
  const marksLine = toolMarks.map((m) => `${m.glyph}${m.count > 1 ? m.count : ''}`).join(' ');
  const marksTitle = toolMarks.map((m) => `${m.name}×${m.count}`).join(' · ');
  // solid segments are what this card hands downstream, hatched ones stay
  // on it: the tool record follows its switch, thinking never goes
  const toolState = composition && (composition.toolForwarded === 'all' ? t('insight.toolStateAll')
    : composition.toolForwarded === 'none' ? t('insight.toolStateNone')
    : fmt(t('insight.toolStateSome'), { k: composition.toolStepsForwarded, n: composition.toolSteps }));
  const compBar = composition && (
    <span
      className={`inline-flex h-1.5 ${composition.think > 0 ? 'w-20' : 'w-14'} rounded-full overflow-hidden shrink-0 self-center gap-px`}
      title={[
        fmt(t('insight.compTitle'), { q: composition.q, a: composition.a, tool: composition.tool, state: toolState ?? '', pct: Math.round(composition.toolShare * 100) }),
        composition.think > 0 ? fmt(t('insight.compThink'), { think: composition.think }) : '',
        t('insight.barKey'),
      ].filter(Boolean).join('\n')}
      data-comp-bar
      data-tool-forwarded={composition.toolForwarded}
    >
      <span style={{ flex: Math.max(composition.q, 1) }} className="bg-accent/50" />
      <span style={{ flex: Math.max(composition.a, 1) }} className="bg-ink/25" />
      {composition.toolForwardedTokens > 0 && (
        <span style={{ flex: Math.max(composition.toolForwardedTokens, 1) }} className={composition.toolShare > 0.6 ? 'bg-amber-500' : 'bg-warm/60'} data-seg="tool" />
      )}
      {composition.tool > composition.toolForwardedTokens && (
        <span style={{ flex: Math.max(composition.tool - composition.toolForwardedTokens, 1) }} className="comp-held-tool" data-seg="tool-held" />
      )}
      {composition.think > 0 && <span style={{ flex: composition.think }} className="comp-held-think" data-seg="think" />}
    </span>
  );
  // Map layer: the display summary for the ACTIVE version. Long answers wear
  // it instead of raw text; the full answer lives one double-click away.
  const versionSummary = activeSummary(data);
  // the zoom ladder of the ACTIVE version: the one its answering model selected, else
  // an instant local one from the takeaway and the answer's own sentences (older
  // nodes, failed builds); computed only while the card is folded
  const storedLadder = data.summaryLadders?.[data.responseIndex] ?? undefined;
  const versionTopic = activeTopic(data);
  const localLadder = useLocalLadder((zoomedOut || data.isCollapsed) && !storedLadder, id, data.question, data.response, versionSummary, versionTopic);
  const versionLadder = storedLadder ?? localLadder ?? undefined;
  const plaqueLine = useRef<HTMLDivElement>(null);
  usePlaqueClip(plaqueLine, zoomedOut && !glyphTier && !!versionLadder, lockedHeight ?? COLLAPSED_LAYOUT_HEIGHT, versionLadder);
  const takeawayType = data.summaryTypes?.[data.responseIndex] ?? undefined;
  const takeawayConfidence = data.summaryTypeConfidences?.[data.responseIndex] ?? undefined;
  const conclusive = data.summaryConclusiveness?.[data.responseIndex] ?? undefined;
  const settled = conclusive !== undefined && conclusive >= CONCLUSIVE_SETTLED;
  const conclusiveNote = conclusive !== undefined ? fmt(t('takeaway.conclusive'), { l: t(`takeaway.level${conclusive}` as Parameters<typeof t>[0]) }) : undefined;
  // Reasoning of the ACTIVE version (models that emit it); display only
  const versionReasoning = data.reasonings?.[data.responseIndex] ?? undefined;
  // Only the rare, high-signal moves wear a badge — a map where every node
  // has one is a map where none do. insight = the unmarked default.
  const TYPE_BADGE: Record<string, { glyph: string; cls: string; solid: string; key: string; nudge?: string }> = {
    ruleout: { glyph: '✕', cls: 'text-red-500 bg-red-50', solid: 'bg-red-500 text-white', key: 'takeaway.ruleout' },
    // ⚖'s ink sits low in its em box (tall ascent, glyph rides the baseline),
    // so a centered line box leaves it optically LOW — nudge up to visual
    // center (pixel-measured on macOS system fonts; em unit tracks font size)
    decision: { glyph: '⚖', cls: 'text-accent bg-accent/10', solid: 'bg-accent text-white', key: 'takeaway.decision', nudge: 'block -translate-y-[0.08em]' },
    pivot: { glyph: '↩', cls: 'text-warm bg-warm/10', solid: 'bg-warm text-white', key: 'takeaway.pivot' },
    open: { glyph: '?', cls: 'text-amber-600 bg-amber-500/10', solid: 'bg-amber-500 text-white', key: 'takeaway.open' },
    // glyph tier only: steps WITH a takeaway spark; plain steps stay dots
    insight: { glyph: '✦', cls: 'text-sky-600 bg-sky-500/10', solid: 'bg-sky-500 text-white', key: 'takeaway.insight' },
  };
  const badge = takeawayType && takeawayType !== 'insight' && TYPE_BADGE[takeawayType] ? TYPE_BADGE[takeawayType] : null;
  const badgeTitle = badge ? [takeawayConfidence !== undefined ? `${t(badge.key as Parameters<typeof t>[0])} · ${fmt(t('takeaway.judged'), { p: takeawayConfidence.toFixed(2) })}` : t(badge.key as Parameters<typeof t>[0]), conclusiveNote].filter(Boolean).join(' · ') : undefined;
  // The glyph seal: typed moves keep their seal; insight sparks; evaluators
  // wear their red eye; everything else is a neutral waypoint dot
  const glyphSeal = takeawayType && TYPE_BADGE[takeawayType]
    ? TYPE_BADGE[takeawayType]
    : (versionSummary ? TYPE_BADGE.insight : null);
  // Stale at glyph tier: the seal itself wears the amber ring — there is no
  // card corner left to pin the dot to
  const staleRing = isStale && glyphTier ? ' ring-4 ring-amber-400' : '';
  // "Continue last thread" hover: this node is the flight destination
  const isBeacon = useUiStore((s) => s.beaconNodeId === id);
  const showSummaryCard = !!versionSummary && data.response.length > 400 && !data.isLoading && !data.isEditingResponse;
  const questionActive = !zoomedOut && !data.isCollapsed && !((data.isEditing && !panelOwnsEditor) || isAwaitingHuman || isAwaitingAsk);
  const responseActive = !zoomedOut && !data.isCollapsed && !(isHuman || isAwaitingAsk) && !isWaitingUpstream && !data.isLoading && !data.isEditingResponse && !showSummaryCard;
  useScrollMemory(questionRef, scrollKey.cardQuestion(id), { active: questionActive, restoreTrigger: data.question });
  useScrollMemory(responseRef, data.responseIndex >= 0 ? scrollKey.cardResponse(id, data.responseIndex) : null, { active: responseActive, restoreTrigger: data.responses?.length ?? 0 });

  return (
    <div
      ref={nodeRef}
      style={lockedHeight !== undefined ? { height: lockedHeight } : undefined}
      className={glyphTier
        ? `relative w-[520px] animate-fade-in transition-opacity duration-200 ${isBeacon ? 'beacon-node ' : ''}${data.archived ? 'opacity-35 saturate-50 ' : ''}${selectedNodeId === id ? 'glyph-selected ' : ''}`
        : `thought-node relative rounded-xl w-[520px] animate-fade-in ${isBeacon ? 'beacon-node ' : ''}${zoomedOut ? 'map-node ' : ''}${condenseLit ? 'condense-lit ' : ''}${data.archived ? 'opacity-35 saturate-50 ' : ''}${isWaitingUpstream ? 'opacity-60 ' : ''}${
        data.isEvaluator ? 'evaluator-node' : isHuman ? 'human-node' : isBranch ? 'orange-node' : isRoot ? 'root-node' : 'branch-node'
      } ${data.isLoading ? 'loading-border' : ''} ${selectedNodeId === id ? 'ring-2 ring-accent !border-accent selected-glow' : ''} ${isDropTarget ? 'ring-2 ring-accent/50 ring-dashed' : ''}`}
      onClick={() => setSelectedNodeId(id)}
      onDoubleClick={() => {
        // Double-click opens the panel (single click only selects); inner
        // editors (question/response) stop propagation to stay inline
        setSelectedNodeId(id);
        useUiStore.getState().setPanelOpen(true);
      }}
      onDrop={async (e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDropTarget(false);
        for (const file of Array.from(e.dataTransfer.files)) {
          await processFile(file, {
            add: (att) => addAttachment(id, att),
            update: (attId, patch) => useStore.getState().setAttachmentData(id, attId, patch),
          });
        }
        setSelectedNodeId(id);
      }}
      onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); setIsDropTarget(true); }}
      onDragLeave={() => setIsDropTarget(false)}
    >
      {data.focusRole === 'down' && !glyphTier && (
        // Context Focus: floating corner tag — the card may have no meta
        // row yet (unanswered follow-up), so it cannot live there
        <span className="absolute -top-2.5 right-4 z-10 text-2xs text-accent/80 bg-card border border-line rounded-full px-2 py-px shadow-sm whitespace-nowrap" data-focus-down>
          {t('focus.downstream')}
        </span>
      )}
      <Handle
        type="target"
        position={Position.Top}
        id="top"
        style={glyphTier ? { top: `calc(50% - ${sealHalf + 8}px)` } : undefined}
        className={glyphTier
          ? '!bg-transparent !border-0 !w-6 !h-6 tdag-handle tdag-handle-lg tdag-handle-glyph'
          : `!bg-accent !border-2 !border-white tdag-handle ${zoomedOut ? '!w-6 !h-6 tdag-handle-lg' : '!w-3.5 !h-3.5'}`}
      />
      {/* Side anchors: NOT interaction targets — the system routes dashed
          reference edges through them so cross-chain lines never cut across
          the vertical chain grammar. Two handles for people (top in, bottom
          out); four anchors for the layout. */}
      <Handle type="target" position={Position.Left} id="left" isConnectable={false} className="!bg-transparent !w-0 !h-0 !border-0 !pointer-events-none" style={glyphTier ? { top: '50%', left: `calc(50% - ${sealHalf}px)` } : { top: '40%' }} />

      {/* Stale dot pins to the CARD's corner — at glyph tier the card is
          gone (one centered seal), so the seal wears an amber ring instead
          of a dot floating where the card used to be */}
      {isStale && zoomedOut && !glyphTier && (
        <span className="absolute top-2.5 right-2.5 w-3.5 h-3.5 rounded-full bg-amber-500 z-10" title={staleTitle} data-stale-dot />
      )}
      {zoomedOut && !glyphTier && badge && (
        // The cognitive move owns the plaque's top-left corner: a solid seal
        // (no translucency — edges passing behind must not bleed through),
        // glyph sized for map distance
        <span
          title={badgeTitle}
          className={`absolute -top-5 -left-5 w-14 h-14 rounded-2xl text-4xl font-bold flex items-center justify-center border-2 border-card shadow-md z-10 ${badge.solid}`}
          data-map-badge
        >
          <span className={badge.nudge}>{badge.glyph}</span>
        </span>
      )}
      {glyphTier ? (
        // Glyph tier: the node IS one seal — the skeleton of the thinking.
        // Outer wrapper stays at lockedHeight so bounding box never shifts
        // across zoom tiers, while top/bottom/side handles hug the centered
        // seal directly so edges run cleanly dot-to-dot.
        <div
          className="drag-handle cursor-grab active:cursor-grabbing relative w-full h-full flex items-center justify-center"
          onDoubleClick={(e) => {
            e.stopPropagation();
            setSelectedNodeId(id);
            if (e.metaKey || e.ctrlKey) {
              useUiStore.getState().setPanelOpen(true);
              return;
            }
            // Glyph dot is a map overview marker: double-click dives smoothly to working scale
            const n = rf.getNode(id);
            if (n) rf.setCenter(n.position.x + 260, n.position.y + 120, { zoom: 1, duration: 300 });
          }}
          title={[
            data.isEvaluator
              ? t('evaluator.badge')
              : data.digestOf
                ? t('reader.viewDigest')
                : glyphSeal
                  ? t(glyphSeal.key as Parameters<typeof t>[0])
                  : null,
            data.question ? `${t('panel.question')}: ${data.question.replace(/\s+/g, ' ').slice(0, 120)}` : null,
            versionSummary ? `${t('panel.response')}: ${versionSummary}` : null,
          ].filter(Boolean).join('\n')}
          data-glyph-node
        >
          {data.isEvaluator ? (
            <span className={`relative z-10 w-28 h-28 rounded-[2rem] bg-watch text-white flex items-center justify-center border-4 border-card shadow-lg${staleRing}`}>
              <Eye size={60} strokeWidth={2} />
            </span>
          ) : data.digestOf ? (
            <span className={`relative z-10 w-28 h-28 rounded-[2rem] bg-teal-500 text-white flex items-center justify-center border-4 border-card shadow-lg${staleRing}`}>
              <BookOpen size={60} strokeWidth={2} />
            </span>
          ) : glyphSeal ? (
            <span title={takeawayType && takeawayType !== 'insight' ? badgeTitle : undefined} data-map-seal={takeawayType ?? 'insight'} className={`relative z-10 w-28 h-28 rounded-[2rem] text-7xl font-bold flex items-center justify-center border-4 border-card shadow-lg ${glyphSeal.solid}${staleRing}`}>
              <span className={glyphSeal.nudge}>{glyphSeal.glyph}</span>
            </span>
          ) : (
            <span className={`relative z-10 w-16 h-16 rounded-full bg-ink-faint border-4 border-card shadow-md${staleRing}`} />
          )}
        </div>
      ) : zoomedOut ? (
        // Map label: the TAKEAWAY is the headline (what this step yielded),
        // the question a readable eyebrow — the zoomed-out canvas reads like
        // a lab notebook's table of contents, not a pile of shrunken
        // documents. EXCEPT the root: its opening question IS the map's
        // title — the reader's entry point — so there question leads and
        // the takeaway is the subtitle.
        <div
          className="drag-handle cursor-grab active:cursor-grabbing px-6 py-5 relative flex flex-col h-full overflow-hidden rounded-[23px]"
          onDoubleClick={(e) => {
            e.stopPropagation();
            // a plaque is a map label: double-click dives to working scale
            const n = rf.getNode(id);
            if (n) rf.setCenter(n.position.x + 260, n.position.y + 120, { zoom: 1, duration: 300 });
          }}
        >
          {(versionSummary || data.response) ? (
            isRoot ? (
              <>
                <div className="text-2xl font-semibold text-ink leading-snug line-clamp-3 shrink-0">
                  {data.question}
                </div>
                {versionLadder ? (
                  <div ref={plaqueLine} className="mt-1.5 min-h-0 shrink overflow-hidden" data-plaque-line><ZoomText ladder={versionLadder} /></div>
                ) : (
                <div className="text-lg text-ink-muted leading-snug line-clamp-2 mt-1.5">
                  {versionSummary || data.response.replace(/[#*`>-]/g, '').slice(0, 140)}
                </div>
                )}
              </>
            ) : (
              // Thinning by signal: badged turns (ruled out / decided /
              // pivoted / open) keep the full takeaway in full ink — the
              // map's landmarks. Unbadged waypoints shrink to their micro
              // topic (when the judge wrote one) in muted ink, so the
              // turning points read first.
              <>
                <div className="text-lg text-ink-muted leading-snug line-clamp-2 shrink-0">
                  {data.question}
                </div>
                {versionLadder ? (
                  <div ref={plaqueLine} className="mt-1.5 min-h-0 shrink overflow-hidden" title={!badge && conclusiveNote ? conclusiveNote : undefined} data-plaque-line>
                    <ZoomText ladder={versionLadder} />
                  </div>
                ) : (
                <div className={`text-2xl font-semibold leading-snug line-clamp-3 mt-1.5 ${badge || settled ? 'text-ink' : 'text-ink-muted'}`} title={!badge && conclusiveNote ? conclusiveNote : undefined} data-plaque-line={badge ? 'badge' : settled ? 'settled' : 'topic'}>
                  {(badge || settled ? versionSummary : (activeTopic(data) ?? versionSummary)) || data.response.replace(/[#*`>-]/g, '').slice(0, 140)}
                </div>
                )}
              </>
            )
          ) : (
            <div className="text-2xl font-semibold text-ink leading-snug line-clamp-3">
              {data.question}
            </div>
          )}
          {toolMarks.length > 0 && (
            <div className="mt-1.5 text-lg text-ink-faint tracking-wide select-none shrink-0" title={marksTitle} data-map-tool-marks>{marksLine}</div>
          )}
        </div>
      ) : (
      <>
      {/* Header */}
      <div className="flex items-center justify-between px-6 py-3 border-b border-line cursor-grab active:cursor-grabbing drag-handle">
        <div className="flex items-center gap-2">
          <button onClick={() => toggleCollapse(id)} className={`hover:bg-wash rounded-lg w-7 h-7 flex items-center justify-center transition-all text-sm font-bold ${data.isCollapsed ? 'text-accent bg-accent/10' : 'text-ink-faint'}`}>
            {data.isCollapsed ? <ChevronRight size={18} strokeWidth={1.75} /> : <ChevronDown size={18} strokeWidth={1.75} />}
          </button>
          <span className="text-xs text-ink-faint font-mono">{data.tokenCount} tok</span>
          {toolMarks.length > 0 && (
            <span className="text-2xs text-ink-muted shrink-0 select-none" title={marksTitle} data-tool-marks>{marksLine}</span>
          )}
          {compBar}
          {data.condensedFrom && data.condensedFrom.length > 0 && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                // provenance travels by chip, context by wires: highlight the
                // original run and glide the viewport onto it
                const src = useStore.getState().nodes.filter((n) => data.condensedFrom!.includes(n.id));
                if (src.length === 0) return;
                useUiStore.getState().setCondenseHighlightIds(data.condensedFrom!);
                const xs = src.map((n) => n.position.x), ys = src.map((n) => n.position.y);
                rf.fitBounds({ x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) + 520 - Math.min(...xs), height: Math.max(...ys) + 240 - Math.min(...ys) }, { duration: 350, padding: 0.2 });
                window.setTimeout(() => useUiStore.getState().setCondenseHighlightIds([]), 2600);
              }}
              title={t('node.condensedFromTitle')}
              data-condensed-from
              className="text-2xs bg-accent/10 text-accent hover:bg-accent/20 px-1.5 py-0.5 rounded-md flex items-center gap-1 font-medium transition-colors"
            >
              <Minimize2 size={11} strokeWidth={1.75} /> {fmt(t('node.condensedFrom'), { n: String(data.condensedFrom.length) })}
            </button>
          )}
          {isStale && !data.isLoading && (
            <button
              onClick={(e) => { e.stopPropagation(); if (!isViewerMode) void rerunNode(id, {}); }}
              title={staleTitle}
              data-stale-badge
              className="text-2xs bg-amber-500/10 text-amber-600 hover:bg-amber-500/25 px-1.5 py-0.5 rounded-md flex items-center gap-1 font-medium transition-colors"
            >
              <RefreshCw size={11} strokeWidth={1.75} /> {t('node.staleBadge')}
            </button>
          )}
          {data.archived && (
            <span className="text-2xs bg-amber-500/10 text-amber-600 px-1.5 py-0.5 rounded-md flex items-center gap-1 font-medium" title={t('archive.badgeTitle')}>
              <Archive size={11} strokeWidth={1.75} /> {t('archive.badge')}
            </span>
          )}
          {isHuman && (
            <span className="text-2xs bg-warm/10 text-warm px-1.5 py-0.5 rounded-md flex items-center gap-1 font-medium">
              <UserRound size={11} strokeWidth={1.75} /> {isAwaitingHuman ? t('paradigm.yourTurn') : t('paradigm.kind.human')}
            </span>
          )}
          {isWaitingUpstream && (
            <span className="text-2xs bg-wash text-ink-faint px-1.5 py-0.5 rounded-md flex items-center gap-1 font-medium">
              <Hourglass size={11} strokeWidth={1.75} /> {t('paradigm.waitingUpstream')}
            </span>
          )}
          {data.isEvaluator ? (
            <span className="text-2xs bg-watch/10 text-watch px-1.5 py-0.5 rounded-md flex items-center gap-1 font-medium">
              <Eye size={12} strokeWidth={1.75} /> {t('evaluator.badge')}
            </span>
          ) : data.appliedRole && (
            <span className="text-2xs bg-accent/10 text-accent px-1.5 py-0.5 rounded-md truncate max-w-[120px]" title={data.appliedRole}>
              {data.appliedRole.slice(0, 20)}{data.appliedRole.length > 20 ? '…' : ''}
            </span>
          )}
          {(() => {
            // The chip answers "who wrote THIS answer" — the actual model
            // recorded at generation time, following version paging. The
            // per-node pin (data.model) is only the fallback before any
            // answer exists; when both are known and differ, the tooltip
            // names the pin so the next generation holds no surprise.
            const gen = data.generatedBy?.[data.responseIndex] ?? undefined;
            const label = gen ?? data.model;
            if (!label) return null;
            const pinNote = gen && data.model && data.model !== gen
              ? `\n${fmt(t('node.pinnedModel'), { m: data.model })}`
              : '';
            return (
              <span className="text-2xs bg-wash text-ink-muted px-1.5 py-0.5 rounded-md font-mono truncate max-w-[130px]" title={`${label}${pinNote}`}>
                {label.split('/').pop()}
              </span>
            );
          })()}
        </div>
        <div className="flex items-center gap-0.5">
          {data.isLoading && (
            <button
              onClick={(e) => { e.stopPropagation(); stopGeneration(id); }}
              title={t('actions.stop')}
              className="text-white bg-red-500 hover:bg-red-600 rounded-full w-7 h-7 flex items-center justify-center transition-colors"
            >
              <Square size={10} strokeWidth={1.75} fill="currentColor" />
            </button>
          )}
          {!(isParadigmNode && runLocked) && !isViewerMode && (
            <button onClick={() => deleteNode(id)} className="text-ink-faint hover:text-red-500 hover:bg-red-50 rounded-full w-7 h-7 flex items-center justify-center transition-colors" title={t('common.delete')}>
              <X size={16} strokeWidth={1.75} />
            </button>
          )}
        </div>
      </div>

      {!data.isCollapsed && (
        <div className="px-5 py-4">
          {/* The passage this branch explores: without it the user loses
              the thread that spawned the node. Page-anchored ones carry a
              p.N chip that reopens the reader at that page, thread open —
              the same provenance grammar as the digest's page buttons. */}
          {data.branchContext && (
            <div className="mb-2.5 text-xs pl-3 py-1.5 pr-2 border-l-2 border-warm bg-warm/10 rounded-r text-ink-muted flex items-start gap-1.5">
              <GitBranch size={13} strokeWidth={1.75} className="text-warm shrink-0 mt-0.5" />
              <span className="italic leading-relaxed min-w-0">
                “{(data.anchor ? data.branchContext.replace(/^\(p\.\s?\d+\)\s*/, '') : data.branchContext).slice(0, 180)}{data.branchContext.length > 180 ? '…' : ''}”
              </span>
              {data.anchor && anchorMaterialId && (
                <button
                  onClick={openReaderAtAnchor}
                  title={fmt(t('node.openAtPage'), { n: data.anchor.page })}
                  className="ml-auto shrink-0 text-2xs font-mono text-accent bg-accent/10 hover:bg-accent/20 rounded-full px-1.5 py-0.5 transition-colors"
                >
                  p.{data.anchor.page}
                </button>
              )}
            </div>
          )}
          {/* Question */}
          {(data.isEditing && !panelOwnsEditor) || isAwaitingHuman || isAwaitingAsk ? (
            <div>
              <textarea
                value={editValue}
                onChange={(e) => setEditValue(e.target.value)}
                onKeyDown={handleEditKeyDown}
                onBlur={isHuman || isAwaitingAsk ? undefined : handleEditBlur} // click-away keeps the draft, never generates
                onInput={(e) => autoGrowTa(e.currentTarget)}
                ref={(el) => { questionTaRef.current = el; autoGrowTa(el); }}
                placeholder={data.instruction || (isAwaitingAsk ? t('node.askPlaceholder') : undefined)}
                className={`w-full bg-wash border rounded-xl p-3 text-sm text-ink resize-none focus:outline-none focus:ring-2 max-h-[180px] overflow-y-auto nowheel nopan nodrag ${
                  isHuman ? 'border-warm focus:ring-warm/20' : 'border-accent focus:ring-accent/20'
                }`}
                rows={2}
                autoFocus
              />
              {/* A fresh node is a landing page in a card: the same per-ask
                  switches (web, scholar, recall) sit under its question, so
                  the first ask can open a door without leaving the card.
                  The click must not select the node (that swaps the card
                  for the panel). */}
              {isAwaitingAsk && (
                <div className="flex items-center justify-end gap-1 mt-1.5 nodrag nopan" onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()} data-ask-toggles>
                  <SearchToggles size={15} />
                </div>
              )}
              {/* Revision confirms explicitly: visible exits instead of an
                  invisible Enter contract. mousedown-preventDefault keeps the
                  textarea's blur from racing the click. */}
              {!isHuman && !isAwaitingAsk && (
                <div className="flex items-center justify-end gap-2 mt-1.5">
                  {/* the node's own switches (what a re-ask runs with), editable
                      here; mousedown is defaulted away so the textarea keeps
                      focus, and stopped so the click never selects the node */}
                  <div className="mr-auto flex items-center gap-1 nodrag nopan" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }} onClick={(e) => e.stopPropagation()} data-edit-toggles>
                    <SearchToggles nodeId={id} size={15} />
                  </div>
                  <button
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setEditing(id, false)}
                    className="text-xs text-ink-muted hover:text-red-500 hover:bg-wash px-3 py-1.5 rounded-lg transition-colors flex items-center gap-1"
                    data-edit-cancel
                  >
                    <X size={12} strokeWidth={2} /> {t('question.editCancel')}
                  </button>
                  <button
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={handleEditSubmit}
                    disabled={!editValue.trim()}
                    className="text-xs bg-accent hover:bg-accent-strong disabled:opacity-30 disabled:cursor-not-allowed text-white px-3.5 py-1.5 rounded-lg transition-colors flex items-center gap-1.5"
                    data-edit-submit
                  >
                    <Check size={12} strokeWidth={2.25} /> {t('question.editSubmit')}
                  </button>
                </div>
              )}
              {isHuman && (
                <div className="flex justify-end mt-1.5">
                  <button
                    onClick={handleEditSubmit}
                    disabled={!editValue.trim()}
                    className="text-xs bg-warm hover:opacity-85 disabled:opacity-30 disabled:cursor-not-allowed text-white px-4 py-1.5 rounded-lg transition-all flex items-center gap-1.5"
                  >
                    <Send size={12} strokeWidth={1.75} /> {t('paradigm.start')}
                  </button>
                </div>
              )}
            </div>
          ) : (
            // Long pasted questions must not stretch the card: same pattern
            // as the answer block — cap the height, scroll inside (nowheel
            // keeps the wheel on the text, not the canvas zoom).
            <div
              ref={questionRef}
              onDoubleClick={handleDoubleClickQuestion}
              className="question-md markdown-body text-sm text-ink font-semibold mb-3 cursor-pointer hover:bg-wash rounded-xl px-2 py-1.5 -mx-1 transition-colors max-h-[180px] overflow-y-auto nowheel nopan"
            >
              {/* a question is markdown like an answer (lists, code, emphasis), set compact; the plaques above keep the plain text */}
              <Markdown diagrams="placeholder">{data.question}</Markdown>
            </div>
          )}

          {/* Highlights */}
          {data.highlights.length > 0 && (
            <div className="mb-3 flex flex-wrap gap-1">
              {data.highlights.map((h) => (
                <span key={h.id} className="inline-flex items-center gap-1 text-xs bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full">
                  <Star size={14} strokeWidth={1.75} />
                  {h.text.slice(0, 30)}{h.text.length > 30 ? '…' : ''}
                </span>
              ))}
            </div>
          )}

          {/* Response — a human turn / pending ask has none by design; a
              waiting prompt step shows its pending state instead of an empty box */}
          {isHuman || isAwaitingAsk ? null : isWaitingUpstream ? (
            <div className="border-2 border-dashed border-line rounded-xl py-3 px-3 text-xs text-ink-faint flex items-center gap-2">
              <Hourglass size={13} strokeWidth={1.75} /> {t('paradigm.waitingUpstream')}
            </div>
          ) : data.isLoading ? (
            data.pendingApprovals?.length ? (
              <div className="flex flex-col gap-1.5">
                {data.pendingApprovals.map((req) => <ApprovalCard key={req.id} nodeId={id} request={req} compact />)}
              </div>
            ) : data.agentTrace && data.agentTrace.length > 0 && (!data.response || data.restreaming) ? (
              // An agent's steps and, between them, the model's thinking: the
              // trace alone reads as a tool log; the thinking says what it is
              // for. Live tail only — the whole text opens on the finished node.
              <div className="flex flex-col gap-1.5">
                <AgentTrace entries={data.agentTrace} compact />
                {data.reasoning && (
                  <div className="px-3 py-2 bg-wash/70 rounded-xl max-h-[96px] overflow-hidden flex flex-col justify-end" data-node-reasoning-live>
                    <div className="text-2xs text-ink-faint mb-0.5">💭 {t('node.reasoningLive')}</div>
                    <div className="text-xs text-ink-faint italic leading-relaxed whitespace-pre-wrap break-words">
                      {data.reasoning.length > 200 ? '…' + data.reasoning.slice(-200) : data.reasoning}
                    </div>
                  </div>
                )}
              </div>
            ) : data.response && !data.restreaming ? (
              // Streaming: show the live tail of the response on the canvas.
              // While the "response" is still a tool's placeholder line
              // (the answer has not started), the thinking that led to the
              // tool stays visible beneath it.
              <div className="flex flex-col gap-1.5">
                <div className="text-sm text-ink-muted leading-relaxed px-3 py-2.5 bg-surface rounded-xl max-h-[180px] overflow-hidden flex flex-col justify-end whitespace-pre-wrap break-words">
                  {data.response.length > 400 ? '…' + data.response.slice(-400) : data.response}
                  <span className="inline-block w-2 h-4 bg-accent animate-pulse rounded-sm" />
                </div>
                {data.reasoning && TOOL_PLACEHOLDER.test(data.response) && (
                  <div className="px-3 py-2 bg-wash/70 rounded-xl max-h-[96px] overflow-hidden flex flex-col justify-end" data-node-reasoning-live>
                    <div className="text-2xs text-ink-faint mb-0.5">💭 {t('node.reasoningLive')}</div>
                    <div className="text-xs text-ink-faint italic leading-relaxed whitespace-pre-wrap break-words">
                      {data.reasoning.length > 200 ? '…' + data.reasoning.slice(-200) : data.reasoning}
                    </div>
                  </div>
                )}
              </div>
            ) : data.reasoning ? (
              // Reasoning models think before they answer — show the live
              // tail of the thinking, visually quieter than an answer
              <div className="px-3 py-2.5 bg-wash/70 rounded-xl max-h-[140px] overflow-hidden flex flex-col justify-end" data-node-reasoning-live>
                <div className="text-2xs text-ink-faint mb-1">💭 {t('node.reasoningLive')}</div>
                <div className="text-xs text-ink-faint italic leading-relaxed whitespace-pre-wrap break-words">
                  {data.reasoning.length > 300 ? '…' + data.reasoning.slice(-300) : data.reasoning}
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2 text-sm text-ink-muted">
                <span className="animate-pulse text-accent">●</span> {t('common.thinking')}
              </div>
            )
          ) : data.isEditingResponse ? (
            <div>
              <textarea
                value={editResponseValue}
                onChange={(e) => setEditResponseValue(e.target.value)}
                onKeyDown={handleResponseEditKeyDown}
                className="w-full bg-wash border border-accent rounded-xl p-3 text-sm text-ink resize-y focus:outline-none focus:ring-2 focus:ring-accent/20 min-h-[100px]"
                rows={6}
                autoFocus
              />
              <div className="flex justify-end gap-2 mt-2">
                <button onClick={() => setEditingResponse(id, false)} className="text-xs text-ink-muted hover:text-ink px-3 py-1.5 rounded-lg hover:bg-wash transition-colors">{t('common.cancel')}</button>
                <button onClick={handleResponseEditSubmit} className="text-xs bg-accent hover:bg-accent-strong text-white px-4 py-1.5 rounded-lg transition-colors">{t('common.save')}</button>
              </div>
            </div>
          ) : (
            showSummaryCard ? (
              // the map shows the landmark, not the terrain photo: an auto
              // summary of THIS version (display only — the model reads the
              // full text; double-click opens the panel for humans)
              <div className="px-3 py-2.5 bg-surface rounded-xl nopan" title={t('node.summaryTitle')}>
                <span className="text-2xs bg-wash text-ink-faint px-1.5 py-0.5 rounded-full">{t('node.summaryLabel')}</span>
                {badge && (
                  <span title={badgeTitle} data-takeaway-badge className={`text-2xs px-1.5 py-0.5 rounded-full ml-1.5 font-medium ${badge.cls}`}>
                    {badge.glyph} {t(badge.key as Parameters<typeof t>[0])}
                  </span>
                )}
                <div className="text-sm text-ink-muted leading-relaxed mt-1.5">{versionSummary}</div>
              </div>
            ) : (
            <>
            {versionReasoning && (
              <ReasoningDisclosure text={versionReasoning} />
            )}
            <div
              ref={responseRef}
              onClick={handleResponseClick}
              className="markdown-body text-sm text-ink leading-relaxed max-h-[400px] overflow-y-auto cursor-text nopan nodrag nowheel px-3 py-2.5 bg-surface rounded-xl"
            >
              {highlightedTexts.size > 0 || exploreSpecs.length > 0 ? (
                <HighlightedMarkdown content={data.response} highlights={highlightedTexts} exploreMarks={exploreSpecs} diagrams="placeholder" />
              ) : (
                <Markdown base={data.importSource?.cwd} diagrams="placeholder">{data.response}</Markdown>
              )}
            </div>
            </>
            )
          )}

          {/* Fan-out placeholder: the human decides when to expand */}
          {data.stepKind === 'fanout' && !hasFanoutChildren && !data.isLoading && (
            <div className="mt-2">
              <button
                onClick={(e) => { e.stopPropagation(); setFanoutOpen(true); }}
                title={t('paradigm.expandTitle')}
                className="w-full border-2 border-dashed border-warm/50 hover:border-warm hover:bg-warm/5 text-warm rounded-xl py-3 flex items-center justify-center gap-2 text-sm font-medium transition-colors"
              >
                <Split size={16} strokeWidth={1.75} />
                {fmt(t('paradigm.expand'), { n: data.fanoutRoles?.length ?? 0 })}
              </button>
              {fanoutOpen && (
                <FanOutModal
                  parentId={id}
                  initialQuestion={data.question}
                  initialRoles={data.fanoutRoles}
                  onClose={() => setFanoutOpen(false)}
                />
              )}
            </div>
          )}

          {/* Web references consulted for this response (compact) */}
          {(data.references?.length ?? 0) > 0 && !data.isLoading && !data.isEditingResponse && (
            <div className="mt-2 px-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-ink-faint">
              <Globe size={11} strokeWidth={1.75} className="shrink-0" />
              {data.references!.slice(0, 3).map((r, i) =>
                r.url ? (
                  <a key={i} href={r.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="text-accent/80 hover:text-accent hover:underline nopan">
                    [{i + 1}] {r.title.length > 44 ? r.title.slice(0, 44) + '…' : r.title}
                  </a>
                ) : (
                  <span key={i}>[{i + 1}] {r.title.slice(0, 44)}</span>
                )
              )}
              {data.references!.length > 3 && <span>+{data.references!.length - 3}</span>}
            </div>
          )}

          {/* Response action row — LLM-chat convention: the actions that act
              on THIS answer live right under it (regenerate = new version in
              place; the sibling-branch variant lives in the panel's ⋯ menu) */}
          {data.response && !data.isLoading && !data.isEditingResponse && !isHuman && !isAwaitingAsk && !data.generationFailed && (
            <div className="mt-1.5 flex items-center gap-0.5 text-ink-faint">
              {!isViewerMode && (
                <button
                  onClick={(e) => { e.stopPropagation(); void rerunNode(id, {}); }}
                  className={`rounded-full w-6 h-6 flex items-center justify-center transition-colors ${data.isEvaluator ? 'hover:text-watch hover:bg-red-50' : 'hover:text-accent hover:bg-wash'}`}
                  title={data.isEvaluator ? t('evaluator.rerun') : t('common.regenerate')}
                >
                  <RefreshCw size={14} strokeWidth={1.75} />
                </button>
              )}
              <button
                onClick={(e) => { e.stopPropagation(); void copyText(data.response); }}
                className="rounded-full w-6 h-6 flex items-center justify-center hover:text-accent hover:bg-wash transition-colors"
                title={t('actions.copyResponse')}
              >
                <Copy size={13} strokeWidth={1.75} />
              </button>
              {!isViewerMode && (
                <button
                  onClick={(e) => { e.stopPropagation(); startEditResponse(); }}
                  className="rounded-full w-6 h-6 flex items-center justify-center hover:text-accent hover:bg-wash transition-colors"
                  title={t('actions.editResponse')}
                  data-edit-response
                >
                  <Pencil size={13} strokeWidth={1.75} />
                </button>
              )}
              <AgentRerunButton nodeId={id} data={data} />
              {data.focusRole === 'ctx' && (
                <span className="w-[7px] h-[7px] rounded-full bg-accent inline-block ml-1 shrink-0" title={t('focus.inContext')} data-focus-dot />
              )}
              {(data.generatedBy?.[data.responseIndex]) && (
                <span
                  className="text-2xs text-ink-faint font-mono ml-1 truncate flex-1 min-w-0 max-w-[260px]"
                  title={`${t('node.generatedByTitle')} · ${describeModel(data.generatedBy[data.responseIndex], data.generatedEfforts?.[data.responseIndex])}`}
                >
                  {describeModel(data.generatedBy[data.responseIndex], data.generatedEfforts?.[data.responseIndex], { compact: true })}
                </span>
              )}
              {data.agentSession?.continued && (
                <span className="text-2xs text-ink-faint ml-1 shrink-0" title={t(data.agentSession.forked ? 'agent.forkedTitle' : 'agent.continuedTitle')} data-agent-continued={data.agentSession.forked ? 'forked' : 'same'}>{data.agentSession.forked ? `↳ ${t('agent.forked')}` : `↩ ${t('agent.continued')}`}</span>
              )}
              {data.importSource?.runner === 'pi' && window.desktopSessions && (
                <button
                  onClick={(e) => { e.stopPropagation(); void window.desktopSessions!.openInCli('pi', data.importSource!.cwd ?? '', data.importSource!.sessionId, 'terminal'); }}
                  className="rounded-full w-6 h-6 flex items-center justify-center hover:text-accent hover:bg-wash transition-colors"
                  title={t('agent.openInTerminal')}
                  data-open-in-terminal
                >
                  <SquareTerminal size={13} strokeWidth={1.75} />
                </button>
              )}
              {data.gatewaySearches?.[data.responseIndex] && (
                <span className="text-2xs text-ink-faint ml-1 shrink-0" title={t('node.gatewaySearchedTitle')} data-gateway-searched>
                  🌐 {t('node.gatewaySearched')}
                </span>
              )}
              {data.generatedAts?.[data.responseIndex] && (
                <span className="text-2xs text-ink-faint font-mono ml-1 shrink-0" title={t('node.generatedAtTitle')} data-generated-at>
                  {formatStamp(data.generatedAts[data.responseIndex]!)}
                </span>
              )}
              {hasMultipleVersions && (
                <div className="flex items-center gap-1 text-xs text-ink-muted ml-1">
                  <button onClick={(e) => { e.stopPropagation(); navigateVersion(id, 'prev'); }} className="hover:text-accent hover:bg-wash rounded-full w-5 h-5 flex items-center justify-center transition-colors"><ChevronLeft size={14} strokeWidth={1.75} /></button>
                  <span className="text-accent font-medium">v{data.responseIndex + 1}/{data.responses.length}</span>
                  <button onClick={(e) => { e.stopPropagation(); navigateVersion(id, 'next'); }} className="hover:text-accent hover:bg-wash rounded-full w-5 h-5 flex items-center justify-center transition-colors"><ChevronRight size={14} strokeWidth={1.75} /></button>
                  {!isViewerMode && (
                    <button
                      onClick={(e) => { e.stopPropagation(); deleteVersion(id, data.responseIndex); }}
                      className="text-ink-faint hover:text-red-500 hover:bg-red-50 rounded-full w-5 h-5 flex items-center justify-center transition-colors"
                      title={t('common.deleteVersion')}
                    >
                      <Trash2 size={13} strokeWidth={1.75} />
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Failed generation: retry in place */}
          {data.generationFailed && !data.isLoading && (
            <div className="mt-2 flex flex-col gap-1.5 text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 border border-red-100 dark:border-red-900/50 rounded-lg px-3 py-2">
              <div className="flex items-center gap-2">
                <AlertTriangle size={14} strokeWidth={1.75} className="shrink-0" />
                <span>{t('common.generationFailed')}</span>
                {hasMultipleVersions && (
                  <span className="flex items-center gap-1 text-ink-muted shrink-0" title={t('node.backToVersionTitle')}>
                    <button onClick={(e) => { e.stopPropagation(); navigateVersion(id, 'prev'); }} className="hover:text-accent rounded-full w-5 h-5 flex items-center justify-center"><ChevronLeft size={14} strokeWidth={1.75} /></button>
                    v{data.responseIndex + 1}/{data.responses.length}
                    <button onClick={(e) => { e.stopPropagation(); navigateVersion(id, 'next'); }} className="hover:text-accent rounded-full w-5 h-5 flex items-center justify-center"><ChevronRight size={14} strokeWidth={1.75} /></button>
                  </span>
                )}
                {!isViewerMode && (
                  <button
                    onClick={(e) => { e.stopPropagation(); editQuestion(id, data.question); }}
                    className="ml-auto bg-card border border-red-200 dark:border-red-800/70 hover:bg-red-100 dark:hover:bg-red-900/40 text-red-600 dark:text-red-300 px-2.5 py-1 rounded-lg transition-colors flex items-center gap-1 shrink-0"
                  >
                    <RefreshCw size={12} strokeWidth={1.75} /> {t('common.retry')}
                  </button>
                )}
              </div>
              {data.generationError && (
                <p
                  className="text-2xs text-red-700/90 dark:text-red-300/90 leading-relaxed break-words line-clamp-3 select-text"
                  title={data.generationError}
                  data-generation-error
                >
                  {data.generationError}
                </p>
              )}
            </div>
          )}

          {/* Branch context indicator when branching from selection */}
          {branchFromText && (
            <div className="mt-3 text-xs pl-3 py-2 pr-2 border-l-3 border-accent bg-accent/5 rounded-r">
              <span className="text-accent font-medium"><GitBranch size={14} strokeWidth={1.75} className="inline" /> {t('node.exploringFrom')}</span>
              <p className="text-ink-muted mt-1 leading-relaxed">&ldquo;{branchFromText.slice(0, 150)}{branchFromText.length > 150 ? '...' : ''}&rdquo;</p>
            </div>
          )}

          {/* Inline continue input — hidden while a paradigm run is in
              progress (the structure IS the paradigm); returns on unlock.
              Clicks stop at the composer: an inner editor selects nothing
              (that used to swap the card for the panel) and a word
              double-click keeps selecting text instead of opening the panel. */}
          {!data.isLoading && !data.isEditingResponse && !isAwaitingAsk && !(isParadigmNode && runLocked) && !isViewerMode && !panelOwnsComposer && (
            <div
              className="mt-3 pt-3 border-t border-line relative"
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <MentionSurface m={mention} text={inputValue} setText={setInputValue} />
              <div className="flex items-end gap-2 bg-wash rounded-xl px-4 py-2.5 transition-shadow focus-within:ring-1 focus-within:ring-accent/40">
                <textarea
                  rows={1}
                  ref={mention.bindAnchor}
                  value={inputValue}
                  onChange={(e) => {
                    setInputValue(e.target.value);
                    mention.track(e.target.value, e.target.selectionStart ?? e.target.value.length);
                    e.target.style.height = 'auto';
                    e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`;
                  }}
                  onKeyDown={handleInputKeyDown}
                  placeholder={t('common.followUp')}
                  className="flex-1 bg-transparent text-sm text-ink placeholder-ink-faint focus:outline-none resize-none leading-relaxed max-h-[120px] overflow-y-auto nowheel nopan nodrag"
                />
                <SearchToggles size={15} />
                <button
                  onClick={handleSubmitBranch}
                  disabled={!inputValue.trim()}
                  className="text-ink-faint hover:text-accent disabled:opacity-30 disabled:hover:text-ink-faint transition-colors shrink-0 rounded-full w-7 h-7 flex items-center justify-center hover:bg-line"
                >
                  <Send size={18} strokeWidth={1.75} />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Collapsed view — question + summary */}
      {data.isCollapsed && (
        <div className="px-5 py-3">
          <div className="text-sm text-ink font-semibold truncate flex items-center gap-1.5">
            {data.question.slice(0, 80)}{data.question.length > 80 ? '…' : ''}
            {(data.attachments?.length > 0) && (
              <span className="text-2xs bg-wash text-ink-muted px-1.5 py-0.5 rounded-full shrink-0"><Paperclip size={12} strokeWidth={1.75} className="inline" />{data.attachments.length}</span>
            )}
            {(data.references?.length ?? 0) > 0 && (
              <span className="text-2xs bg-wash text-ink-muted px-1.5 py-0.5 rounded-full shrink-0"><Globe size={12} strokeWidth={1.75} className="inline" /> {data.references!.length}</span>
            )}
            {toolMarks.length > 0 && (
              <span className="text-2xs text-ink-muted shrink-0 select-none" title={marksTitle}>{marksLine}</span>
            )}
            {compBar}
          </div>
          {prints.length > 0 && (
            <div
              className="text-2xs text-ink-faint font-mono mt-1 truncate select-none"
              title={`${t('node.footprint')}\n${prints.map((f) => `${f.op === 'read' ? '📖' : '✏️'} ${f.path}`).join('\n')}`}
              data-footprint
            >
              {prints.slice(0, 3).map((f) => `${f.op === 'read' ? '📖' : '✏️'} ${f.name}`).join('   ')}{prints.length > 3 ? `   +${prints.length - 3}` : ''}
            </div>
          )}
          {versionLadder ? (
            // the same abstract the map plaque shows, at strip size: zooming
            // in from the plaque changes the type, not the words, and the
            // strip fills the 240px the layout keeps for a folded node
            <div className="text-xs text-ink-faint mt-1.5 leading-relaxed line-clamp-6" data-folded-abstract>
              {levelText(versionLadder, 3)}
            </div>
          ) : versionSummary ? (
            <div className="text-xs text-ink-faint mt-1.5 leading-relaxed line-clamp-2">
              {versionSummary}
            </div>
          ) : data.response ? (
            <div className="text-xs text-ink-faint mt-1.5 leading-relaxed line-clamp-2 italic">
              {data.importSource ? conclusionOf(data.response) : `${data.response.replace(/[#*`>-]/g, '').slice(0, 120)}${data.response.length > 120 ? '…' : ''}`}
            </div>
          ) : null}
        </div>
      )}

      </>
      )}

      <Handle
        type="source"
        position={Position.Bottom}
        id="continue"
        style={glyphTier ? { top: `calc(50% + ${sealHalf}px)`, bottom: 'auto' } : undefined}
        className={glyphTier
          ? '!bg-transparent !border-0 !w-6 !h-6 tdag-handle tdag-handle-lg tdag-handle-glyph'
          : `!bg-accent !border-2 !border-white tdag-handle ${zoomedOut ? '!w-6 !h-6 tdag-handle-lg' : '!w-3.5 !h-3.5'}`}
      />
      <Handle
        type="source"
        position={Position.Right}
        id="branch"
        isConnectable={false}
        className="!bg-transparent !w-0 !h-0 !border-0 !pointer-events-none"
        style={glyphTier ? { top: '50%', left: `calc(50% + ${sealHalf}px)`, right: 'auto' } : { top: '50%' }}
      />

      {/* Floating toolbar for text selection */}
      {selectedText && selectionPos && (
        <div
          style={{
            position: 'absolute',
            left: Math.max(0, Math.min(selectionPos.x, 400)),
            top: Math.max(-40, selectionPos.y),
            transform: 'translateX(-50%)',
            zIndex: 9999,
          }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <div className="flex gap-1 bg-card border border-line rounded-xl shadow-lg p-1 animate-fade-in">
            <button
              onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); handleBranch(); }}
              className="bg-accent hover:bg-accent-strong text-white text-xs px-3 py-1.5 rounded-lg transition-all whitespace-nowrap cursor-pointer"
            >
              <GitBranch size={14} strokeWidth={1.75} className="inline" /> {t('common.explore')}
            </button>
            {!selectionPos.inCode && (
              <button
                onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); handleHighlight(); }}
                className="bg-amber-500 hover:bg-amber-400 text-white text-xs px-3 py-1.5 rounded-lg transition-all whitespace-nowrap cursor-pointer"
              >
                <Star size={14} strokeWidth={1.75} className="inline" /> {t('common.highlight')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
