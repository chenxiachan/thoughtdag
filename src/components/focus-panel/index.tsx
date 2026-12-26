import { useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useStore } from '../../store';
import { useUiStore } from '../../lib/ui-store';
import { scrollKey } from '../../lib/scroll-memory';
import { useScrollMemory } from '../../lib/use-scroll-memory';
import { partitionContext } from '../../lib/graph';
import { buildContext, resolveRoleFor } from '../../store/context-builder';
import { agentPointerInfo, isAgentModel } from '../../lib/agents/agent-runtime';
import { PANEL_WIDTH_KEY, PANEL_MIN_WIDTH, PANEL_DEFAULT_WIDTH, PANEL_INSET } from '../../lib/constants';
import { awaitingInput, countTokens } from '../../utils';
import { useT } from '../../i18n';
import { isViewerMode } from '../../lib/viewer';
import RoleLine from './RoleLine';
import RoleEditor from './RoleEditor';
import AgentSessionLine from './AgentSessionLine';
import HandoffLine from './HandoffLine';
import AttachmentsSection from './AttachmentsSection';
import RecallSection from './RecallSection';
import RelatedSection from './RelatedSection';
import QuestionSection from './QuestionSection';
import ResponseSection from './ResponseSection';
import HighlightsSection from './HighlightsSection';
import HeaderActions from './HeaderActions';
import ContextChainSection from './ContextChainSection';
import ContextOrderSection from './ContextOrderSection';
import FollowUpInput from './FollowUpInput';

// The panel does three jobs: READ (question/response), ASK (the single
// follow-up input at the bottom), INSPECT (context chain). Everything else
// is one compact strip of actions or a collapsed section.

export default function FocusPanel({ onFocusNode }: { onFocusNode?: (id: string) => void }) {
  const {
    nodes, edges, selectedNodeId, setSelectedNodeId,
    addAttachment, removeAttachment, toggleExcludeAttachment, setAttachmentRenderMode, getInheritedAttachments,
  } = useStore();
  const t = useT();

  // Selected text from the response, staged as context for the follow-up
  const [branchContext, setBranchContext] = useState('');

  // Resizable width, persisted on drag end; double-click resets the default.
  // The width lives in ui-store so the canvas toolbar can offset itself.
  const panelWidth = useUiStore((s) => s.panelWidth);
  const setPanelWidth = useUiStore((s) => s.setPanelWidth);
  // the recall switch's current default, for a node asked before it existed
  const recallEnabled = useUiStore((s) => s.recallEnabled);
  const globalModel = useUiStore((s) => s.selectedModel);
  const [resizing, setResizing] = useState(false);

  const onResizePointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    setResizing(true);
  };
  const onResizePointerMove = (e: React.PointerEvent) => {
    if (!resizing) return;
    const maxW = Math.floor(window.innerWidth * 0.7);
    setPanelWidth(Math.min(maxW, Math.max(PANEL_MIN_WIDTH, window.innerWidth - PANEL_INSET - e.clientX)));
  };
  const onResizePointerUp = (e: React.PointerEvent) => {
    if (!resizing) return;
    setResizing(false);
    (e.target as HTMLElement).releasePointerCapture(e.pointerId);
    localStorage.setItem(PANEL_WIDTH_KEY, String(useUiStore.getState().panelWidth));
  };
  const onResizeDoubleClick = () => {
    setPanelWidth(PANEL_DEFAULT_WIDTH);
    localStorage.removeItem(PANEL_WIDTH_KEY);
  };

  // Reset staged context when switching nodes (adjust-during-render).
  const [prevNodeId, setPrevNodeId] = useState(selectedNodeId);
  // the role editor's text while it is open (null = closed); it closes with the node
  const [roleEdit, setRoleEdit] = useState<string | null>(null);
  if (prevNodeId !== selectedNodeId) {
    setPrevNodeId(selectedNodeId);
    setBranchContext('');
    setRoleEdit(null);
  }

  const node = nodes.find((n) => n.id === selectedNodeId);
  const mainScrollRef = useRef<HTMLDivElement>(null);
  // Not paused while streaming: a reader who scrolls down to follow the answer stays there when it lands.
  const pauseMainScrollSave = !!(node?.data.isEditing || node?.data.isEditingResponse);
  useScrollMemory(
    mainScrollRef,
    selectedNodeId && node ? scrollKey.panelMain(selectedNodeId) : null,
    { active: !!node, pauseSave: pauseMainScrollSave, restoreTrigger: pauseMainScrollSave },
  );

  if (!node) {
    return null;
  }

  const data = node.data;
  const hasMultipleVersions = data.responses.length > 1;
  // Waiting for its own question → the question box is open and the
  // follow-up input steps aside (nothing to follow up on yet)
  const awaiting = awaitingInput(data);

  // Inherited role for the status line: the SAME resolution buildContext
  // injects (structural mainline, legacy roleMode honored) — what the panel
  // shows is by construction what the model receives.
  const inheritedRole = data.rolePrompt
    ? ''
    : resolveRoleFor(selectedNodeId!, nodes, edges, { ignoreOwn: true }) ?? '';

  // Layered context view — same partition the prompt builder uses, so the
  // tree the user reads and the prompt the model reads never drift apart.
  const partition = partitionContext(selectedNodeId!, nodes, edges);
  const { messages: ctxMessages, layerTokens } = buildContext(selectedNodeId!, nodes, edges);
  const currentGeneratedBy = data.generatedBy?.[data.responseIndex] ?? undefined;
  const isAgentContext = isAgentModel(data.model || currentGeneratedBy || globalModel);
  let pointerCount = 0;
  let omittedPointerTokens = 0;
  if (isAgentContext) {
    for (const m of ctxMessages) {
      if (m.role !== 'user') continue;
      const ptr = agentPointerInfo(m.content);
      if (ptr) {
        pointerCount += 1;
        omittedPointerTokens += Math.max(0, countTokens(m.content) - 28);
      }
    }
  }
  const totalContextTokens = Math.max(0, layerTokens.material - omittedPointerTokens) + layerTokens.reference + layerTokens.chain;
  const highlightedTexts = new Set(data.highlights.map((h) => h.text));

  return (
    <div
      data-focus-panel
      className={`absolute right-3 top-3 bottom-3 z-20 bg-wash border border-line rounded-2xl shadow-xl overflow-hidden flex flex-col ${resizing ? 'select-none' : ''}`}
      style={{ width: panelWidth, minWidth: PANEL_MIN_WIDTH, maxWidth: '70vw' }}
    >
      {/* Resize handle on the left edge */}
      <div
        onPointerDown={onResizePointerDown}
        onPointerMove={onResizePointerMove}
        onPointerUp={onResizePointerUp}
        onDoubleClick={onResizeDoubleClick}
        className={`absolute left-0 top-0 h-full w-[8px] -ml-[3px] z-20 cursor-col-resize hover:bg-accent/20 transition-colors flex items-center justify-center ${resizing ? 'bg-accent/30' : ''}`}
        title={t('panel.resizeTitle')}
        data-panel-resize
      >
        {/* a visible grip: the handle exists whether or not you hover it */}
        <div className={`w-[3px] h-9 rounded-full transition-colors ${resizing ? 'bg-accent' : 'bg-line-strong'}`} />
      </div>
      {/* Header: summary kicker (role · tokens · materials) + action strip */}
      <div className="flex items-start gap-2 pl-4 pr-3 py-1.5 border-b border-line/70 shrink-0">
        <RoleLine data={data} inheritedRole={inheritedRole} onEdit={(initial) => setRoleEdit(initial)} />
        <div className="flex items-center gap-1 shrink-0">
          {!isViewerMode && <HeaderActions nodeId={selectedNodeId!} isLoading={data.isLoading} />}
          <button
            onClick={() => { useUiStore.getState().setPanelOpen(false); setSelectedNodeId(null); }}
            title={t('panel.close')}
            className="text-ink-faint hover:text-ink transition-colors shrink-0 ml-1 h-8 flex items-center"
          >
            <X size={16} strokeWidth={1.75} />
          </button>
        </div>
      </div>
      {/* the role editor: a full-width strip under the header, the whole panel's width for the text and the presets */}
      {roleEdit !== null && !isViewerMode && (
        <RoleEditor nodeId={selectedNodeId!} initial={roleEdit} inherited={!data.rolePrompt && !!inheritedRole} hasOwn={!!data.rolePrompt} onClose={() => setRoleEdit(null)} />
      )}

      {/* Scrollable content: one card per section */}
      <div
        ref={mainScrollRef}
        className="flex-1 overflow-y-auto px-3 py-3 space-y-2.5"
      >
        <AgentSessionLine data={data} />
        <HandoffLine nodeId={selectedNodeId!} data={data} />
        <QuestionSection
          key={`q-${selectedNodeId}-${data.isEditing ? 'edit' : 'view'}`}
          nodeId={selectedNodeId!}
          question={data.question}
          isEditing={data.isEditing}
          isHuman={data.stepKind === 'human'}
          awaiting={!!awaiting}
          placeholder={awaiting ? (data.instruction || t('node.askPlaceholder')) : undefined}
          branchContext={data.branchContext}
        />

        <ResponseSection
          key={`r-${selectedNodeId}`}
          nodeId={selectedNodeId!}
          data={data}
          hasMultipleVersions={hasMultipleVersions}
          highlightedTexts={highlightedTexts}
          onExploreSelection={setBranchContext}
          onFocusNode={onFocusNode}
        />

        <AttachmentsSection
          nodeId={selectedNodeId!}
          attachments={data.attachments || []}
          excludedAttachmentIds={data.excludedAttachmentIds || []}
          includedAttachmentIds={data.includedAttachmentIds || []}
          addAttachment={addAttachment}
          removeAttachment={removeAttachment}
          toggleExcludeAttachment={toggleExcludeAttachment}
          setAttachmentRenderMode={setAttachmentRenderMode}
          getInheritedAttachments={getInheritedAttachments}
        />

        <RecallSection nodeId={selectedNodeId!} items={data.recallItems} meta={data.recallMeta} recallOn={data.recall ?? recallEnabled} progress={data.recallProgress} />
        <RelatedSection key={`rel-${selectedNodeId}`} question={data.question} answer={data.response ?? ''} />

        <HighlightsSection
          key={`h-${selectedNodeId}`}
          nodeId={selectedNodeId!}
          highlights={data.highlights}
          highlightMode={data.highlightMode}
        />

        <ContextOrderSection nodeId={node.id} />
        <ContextChainSection
          key={`c-${selectedNodeId}`}
          partition={partition}
          totalContextTokens={totalContextTokens}
          isAgentContext={isAgentContext}
          pointerCount={pointerCount}
          onFocusNode={onFocusNode}
        />
      </div>

      {/* The ONE input — pinned at bottom; selected text stages into it.
          Hidden while the node waits for its own question above. */}
      {!awaiting && !isViewerMode && (
        <FollowUpInput
          key={selectedNodeId}
          nodeId={selectedNodeId!}
          branchContext={branchContext}
          onClearBranchContext={() => setBranchContext('')}
        />
      )}
    </div>
  );
}
