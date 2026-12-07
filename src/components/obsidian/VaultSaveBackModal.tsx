import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, BookmarkPlus, X } from 'lucide-react';
import { useStore } from '../../store';
import {
  collectUpstreamVaultPaths,
  openVaultNote,
  saveVaultNote,
  useVaultStore,
} from '../../lib/obsidian-vault';
import { toast } from '../../lib/ui-store';
import { useT, fmt } from '../../i18n';

function sanitizeDisplayFileName(raw: string): string {
  const clean = raw
    .replace(/[<>:"/\\|?*]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
    .trim();
  if (!clean) return 'ThoughtDAG Note.md';
  return clean.toLowerCase().endsWith('.md') ? clean : `${clean}.md`;
}

function defaultDraftFromNodes(nodeIds: string[]) {
  const nodes = useStore.getState().nodes.filter((n) => nodeIds.includes(n.id));
  if (nodes.length === 0) return { fileName: 'ThoughtDAG Note.md', body: '' };
  if (nodes.length === 1) {
    const n = nodes[0];
    const titleSeed = (n.data.question || 'ThoughtDAG Note').split('\n')[0].replace(/^#+\s*/, '');
    const fileName = sanitizeDisplayFileName(titleSeed);
    const body = n.data.stepKind === 'note'
      ? n.data.question
      : `## ${n.data.question || 'ThoughtDAG Synthesis'}\n\n${n.data.response || ''}`;
    return { fileName, body: body.trim() };
  }
  const firstSeed = (nodes[0].data.question || 'ThoughtDAG Synthesis').split('\n')[0].replace(/^#+\s*/, '');
  const sections = nodes.map((n) => {
    if (n.data.stepKind === 'note') return n.data.question.trim();
    return `## ${n.data.question || 'Note'}\n\n${(n.data.response || '').trim()}`;
  });
  return {
    fileName: sanitizeDisplayFileName(`${firstSeed} Summary`),
    body: sections.filter(Boolean).join('\n\n---\n\n'),
  };
}

function VaultSaveBackForm({
  nodeIds,
  onClose,
}: {
  nodeIds: string[];
  onClose: () => void;
}) {
  const t = useT();
  const status = useVaultStore((s) => s.status);
  const initial = useMemo(() => defaultDraftFromNodes(nodeIds), [nodeIds]);
  const upstreamRefs = useMemo(() => collectUpstreamVaultPaths(nodeIds), [nodeIds]);

  const defaultFolder = status?.defaultWriteFolder || '01_Inbox';
  const folderOptions = useMemo(() => {
    const set = new Set<string>([defaultFolder, ...(status?.folders ?? [])]);
    return [...set].filter(Boolean).sort();
  }, [defaultFolder, status?.folders]);

  const [mode, setMode] = useState<'create-new' | 'append-existing'>('create-new');
  const [folder, setFolder] = useState(defaultFolder);
  const [fileName, setFileName] = useState(initial.fileName);
  const [targetPath, setTargetPath] = useState(
    upstreamRefs[0] ?? `${defaultFolder}/${initial.fileName}`,
  );
  const [body, setBody] = useState(initial.body);
  const [selectedRefs, setSelectedRefs] = useState<Set<string>>(() => new Set(upstreamRefs));
  const [saving, setSaving] = useState(false);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);

  useEffect(() => {
    void useVaultStore.getState().refreshStatus();
  }, []);

  const chosenRefs = useMemo(
    () => upstreamRefs.filter((p) => selectedRefs.has(p)),
    [upstreamRefs, selectedRefs],
  );

  const previewText = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10);
    const refLines = chosenRefs.map((p) => {
      const noExt = p.replace(/\.md$/i, '');
      const base = noExt.split('/').pop() ?? noExt;
      return `- ${noExt.includes('/') ? `[[${noExt}|${base}]]` : `[[${base}]]`}`;
    });
    const refsBlock = refLines.length > 0 ? `\n\n## References\n\n${refLines.join('\n')}` : '';
    if (mode === 'create-new') {
      const fm = [
        '---',
        'source_tier: L1',
        'authorship: user_original',
        'profile_eligible: true',
        `created: ${today}`,
        'origin: thoughtdag-canvas',
        '---',
      ].join('\n');
      return `${fm}\n\n${body.trim()}${refsBlock}`;
    }
    return `---\n\n## ThoughtDAG Note (${today})\n\n${body.trim()}${refsBlock}`;
  }, [mode, body, chosenRefs]);

  const handleConfirm = async () => {
    if (!body.trim()) {
      toast('error', t('vault.saveEmptyError'));
      return;
    }
    setSaving(true);
    setConflictMsg(null);
    const res = await saveVaultNote({
      folder,
      fileName,
      content: body,
      sourcePaths: chosenRefs,
      mode,
      targetPath: mode === 'append-existing' ? targetPath : undefined,
    });
    setSaving(false);

    if (!res.ok) {
      if (res.status === 409) {
        setConflictMsg(t('vault.saveConflict'));
        return;
      }
      toast('error', res.error);
      return;
    }

    const idSet = new Set(nodeIds);
    useStore.setState((s) => ({
      nodes: s.nodes.map((n) =>
        idSet.has(n.id) ? { ...n, data: { ...n.data, vaultSavedPath: res.path } } : n,
      ),
    }));
    void useVaultStore.getState().refreshStatus();
    toast('success', fmt(t('vault.saveSuccess'), { path: res.path }), 9000, {
      label: t('vault.openSavedNote'),
      run: () => void openVaultNote(res.path),
    });
    onClose();
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[90] bg-black/40 backdrop-blur-[1px] flex items-center justify-center px-4 py-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      data-vault-save-modal
    >
      <div className="w-full max-w-[720px] max-h-[88vh] bg-card border border-line rounded-2xl shadow-2xl flex flex-col overflow-hidden animate-fade-in">
        <div className="px-5 py-3 border-b border-line flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            <BookmarkPlus size={16} className="text-accent" />
            <span className="text-sm font-semibold text-ink">{t('vault.saveTitle')}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-ink-faint hover:text-ink rounded-lg w-7 h-7 flex items-center justify-center"
          >
            <X size={15} />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-4 flex-1">
          {conflictMsg && (
            <div
              data-vault-save-conflict
              className="flex items-start gap-2 text-xs text-red-600 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5"
            >
              <AlertTriangle size={15} className="shrink-0 mt-0.5" />
              <span>{conflictMsg}</span>
            </div>
          )}

          <div className="flex items-center gap-2">
            {(['create-new', 'append-existing'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => {
                  setMode(m);
                  setConflictMsg(null);
                }}
                data-vault-save-mode={m}
                className={`text-xs px-3 py-1.5 rounded-lg border transition-colors ${
                  mode === m
                    ? 'bg-accent text-white border-accent'
                    : 'bg-wash border-line text-ink-muted hover:text-ink'
                }`}
              >
                {t(m === 'create-new' ? 'vault.saveModeNew' : 'vault.saveModeAppend')}
              </button>
            ))}
          </div>

          {mode === 'create-new' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-2xs text-ink-muted mb-1">{t('vault.saveFolder')}</label>
                <select
                  value={folder}
                  onChange={(e) => {
                    setFolder(e.target.value);
                    setConflictMsg(null);
                  }}
                  data-vault-save-folder
                  className="w-full text-xs bg-wash border border-line rounded-lg px-2.5 py-2 text-ink focus:outline-none focus:ring-1 focus:ring-accent"
                >
                  {folderOptions.map((f) => (
                    <option key={f} value={f}>
                      {f}/
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-2xs text-ink-muted mb-1">{t('vault.saveFileName')}</label>
                <input
                  type="text"
                  value={fileName}
                  onChange={(e) => {
                    setFileName(e.target.value);
                    setConflictMsg(null);
                  }}
                  data-vault-save-filename
                  className="w-full text-xs bg-wash border border-line rounded-lg px-2.5 py-2 text-ink focus:outline-none focus:ring-1 focus:ring-accent"
                />
              </div>
            </div>
          ) : (
            <div>
              <label className="block text-2xs text-ink-muted mb-1">{t('vault.saveTargetPath')}</label>
              <input
                type="text"
                value={targetPath}
                onChange={(e) => setTargetPath(e.target.value)}
                data-vault-save-target
                className="w-full text-xs font-mono bg-wash border border-line rounded-lg px-2.5 py-2 text-ink focus:outline-none focus:ring-1 focus:ring-accent"
              />
            </div>
          )}

          {upstreamRefs.length > 0 && (
            <div>
              <div className="text-2xs text-ink-muted mb-1.5">{t('vault.saveRefs')}</div>
              <div className="flex flex-wrap gap-1.5">
                {upstreamRefs.map((refPath) => {
                  const checked = selectedRefs.has(refPath);
                  return (
                    <label
                      key={refPath}
                      className={`inline-flex items-center gap-1.5 text-2xs px-2 py-1 rounded-lg border cursor-pointer ${
                        checked
                          ? 'bg-accent/10 border-accent/40 text-accent'
                          : 'bg-wash border-line text-ink-muted'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          setSelectedRefs((prev) => {
                            const next = new Set(prev);
                            if (next.has(refPath)) next.delete(refPath);
                            else next.add(refPath);
                            return next;
                          });
                        }}
                        className="w-3 h-3 rounded"
                      />
                      <span className="font-mono">{refPath}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-2xs text-ink-muted mb-1">{t('vault.saveBody')}</label>
              <textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                rows={10}
                data-vault-save-body
                className="w-full text-xs bg-wash border border-line rounded-xl p-3 text-ink focus:outline-none focus:ring-1 focus:ring-accent resize-y leading-relaxed"
              />
            </div>
            <div>
              <label className="block text-2xs text-ink-muted mb-1">{t('vault.savePreview')}</label>
              <pre
                data-vault-save-preview
                className="w-full h-[222px] overflow-y-auto text-2xs font-mono bg-surface border border-line rounded-xl p-3 text-ink-muted whitespace-pre-wrap break-words"
              >
                {previewText}
              </pre>
            </div>
          </div>
        </div>

        <div className="px-5 py-3 border-t border-line bg-wash/40 flex items-center justify-end gap-2 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="text-xs text-ink-muted hover:text-ink px-3 py-1.5 rounded-lg hover:bg-wash transition-colors"
          >
            {t('vault.saveCancel')}
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleConfirm()}
            data-vault-save-confirm
            className="text-xs bg-accent hover:bg-accent-strong disabled:opacity-40 text-white px-4 py-1.5 rounded-lg transition-colors"
          >
            {t('vault.saveConfirm')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default function VaultSaveBackModal() {
  const saveBackNodeIds = useVaultStore((s) => s.saveBackNodeIds);
  const setSaveBackNodeIds = useVaultStore((s) => s.setSaveBackNodeIds);
  if (!saveBackNodeIds || saveBackNodeIds.length === 0) return null;
  return (
    <VaultSaveBackForm
      key={saveBackNodeIds.join(',')}
      nodeIds={saveBackNodeIds}
      onClose={() => setSaveBackNodeIds(null)}
    />
  );
}
