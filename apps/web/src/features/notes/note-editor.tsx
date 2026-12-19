import { NoteEncryptionActions } from './note-security.js';
import { protectedNote } from '../../data/note-access.js';
import { flushNoteVault, noteVaultStatus, retryNoteVault } from './note-vault.js';
import { createPortal } from 'react-dom';
import { Check as checkSchema } from 'typebox/value';
import { useCallback, useEffect, useId, useReducer, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { PencilLine, Trash2 } from 'lucide-react';
import { Tooltip, modShortcut } from '../../components/tooltip.js';
import {
  FocusExpandIcon,
  FocusShrinkIcon,
  HistoryClockIcon,
  SaveDiskIcon,
  SavedTickIcon,
  SavingSpinnerIcon,
} from './note-toolbar-icons.js';
import { DeleteNoteSchema, type DeleteNote, type Note, type NoteSelection } from '@multivac/contracts';
import { getNote, updateNote, deleteNote, NotesApiError } from '../../data/notes-api.js';
import { newCommandId } from '../../data/command-id.js';
import type { Editor } from '@tiptap/react';
import { Plugin, PluginKey, Selection } from '@tiptap/pm/state';
import { Slice } from '@tiptap/pm/model';
import { canSplit } from '@tiptap/pm/transform';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { parseNoteMarkdown } from './note-markdown.js';
import { NoteFormatDrawer, NoteRichText, NoteRichTextTools } from './note-rich-text.js';
import { NoteEditErrorNotice, NoteSaveErrorNotice } from './note-edit-error.js';
import { noteEditorErrors } from './note-edit-protection.js';
import { useNoteSelectionToolbar } from './note-selection-toolbar.js';
import { NoteVersions, type NoteVersionSource } from './note-versions.js';
import { useConfirm } from '../../components/confirm-card.js';
import { initialNoteDraft, noteDirty, noteSaved, noteRefreshed, NoteDraftStorage, type NoteDraft } from './note-draft.js';

export interface NoteInsertion {
  preview(position: 'cursor' | 'end', label: string): () => void;
  apply(position: 'cursor' | 'end'): Promise<Note | null>;
}
const insertionPreviewKey = new PluginKey('analysisInsertPreview');

export interface NoteEditorBridge {
  note: Note; active: boolean; busy: boolean; selection: NoteSelection | null;
  selectionToolbarRoot: HTMLDivElement | null;
  selectionToolbarKeyDown(event: KeyboardEvent<HTMLDivElement>): void;
  companionToggleRoot: HTMLSpanElement | null;
  draftBody(): string;
  prepareInsertion(markdown: string): NoteInsertion | undefined;
  clearSelection(): void; revealCompanion(): void; save(): Promise<Note | null>;
  remove(): Promise<void>; deleteDisabled: boolean; deleteLabel: string;
}
export interface NoteEditorSource extends NoteVersionSource {
  get: typeof getNote;
  update: typeof updateNote;
  remove: typeof deleteNote;
}
const libraryNotes = { get: getNote, update: updateNote, remove: deleteNote };

export function NoteEditor({ source = libraryNotes, localOnly = false, initial, latestRevision = initial.revision, active = true, onSaved, onDeleted, deleteRoot, actionsRoot, companion }: { source?: NoteEditorSource | typeof libraryNotes; localOnly?: boolean; initial: Note; latestRevision?: number; active?: boolean; onSaved(note: Note): void; onDeleted(): void; deleteRoot?: HTMLElement | null; actionsRoot?: HTMLElement | null; companion?: (bridge: NoteEditorBridge) => ReactNode }) {
  const [storage] = useState(() => new NoteDraftStorage(initial.id));
  const [draft, setDraft] = useState<NoteDraft>(() => {
    try { return storage.load(initial); } catch { return initialNoteDraft(initial); }
  });
  const current = useRef(draft); current.current = draft;
  const mounted = useRef(true);
  const [{ editing: editingError, save: error }, dispatchError] = useReducer(noteEditorErrors, { editing: null, save: '' });
  const setError = useCallback((message: string) => dispatchError({ type: 'save-error', message }), []);
  const [storageError, setStorageError] = useState('');
  const [busy, setBusy] = useState(false);
  const [securing, setSecuring] = useState(false);
  const [vaultStatus, setVaultStatus] = useState(() => noteVaultStatus(initial.id));
  useEffect(() => { const changed = () => setVaultStatus(noteVaultStatus(initial.id)); window.addEventListener('note-vault-changed', changed); return () => window.removeEventListener('note-vault-changed', changed); }, [initial.id]);
  const imageInput = useRef<((files: File[]) => void) | null>(null);
  const uploadCount = useRef(0);
  const [uploads, setUploads] = useState(0);
  const uploadsChanged = useCallback((count: number) => { uploadCount.current = count; setUploads(count); }, []);
  const deletionKey = `multivac:note-delete:${initial.id}`;
  const [pendingDeletion, setPendingDeletion] = useState<DeleteNote | null>(() => {
    try { const value: unknown = JSON.parse(sessionStorage.getItem(deletionKey) ?? 'null'); return checkSchema(DeleteNoteSchema, value) ? value : null; } catch { return null; }
  });
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const deleteLabel = pendingDeletion ? '核对并重试删除' : '删除笔记';
  const saving = useRef<Promise<Note | null> | null>(null);
  const refreshing = useRef<Promise<void> | null>(null);
  const [remote, setRemote] = useState<Note | null>(null);
  const remoteRef = useRef(remote); remoteRef.current = remote;
  const [selection, setSelection] = useState<NoteSelection | null>(null);
  const [selectionToolbarRoot, setSelectionToolbarRoot] = useState<HTMLDivElement | null>(null);
  const [companionToggleRoot, setCompanionToggleRoot] = useState<HTMLSpanElement | null>(null);
  // 取消加密是低频操作，由加密入口挂到底栏的加密状态旁。
  const [decryptRoot, setDecryptRoot] = useState<HTMLSpanElement | null>(null);
  const confirm = useConfirm();
  const dirty = noteDirty(draft);
  const saveLabel = uploads ? '图片待处理' : busy ? '保存中…' : draft.pending ? '核对并重试保存' : dirty ? '保存笔记' : '已保存';
  const titleHelpId = useId();
  const titleStart = useRef({ title: draft.title, revision: draft.base.revision });
  const bodyEditor = useRef<HTMLDivElement>(null);
  const [richEditor, setRichEditor] = useState<Editor | null>(null);
  const selectedText = useRef(selection); selectedText.current = selection;
  const dismissedSelection = useRef<NoteSelection | null>(null);
  const clearSelection = useCallback(() => { dismissedSelection.current = selectedText.current; setSelection(null); }, []);
  const selectionToolbar = useNoteSelectionToolbar({ editor: bodyEditor, toolbar: selectionToolbarRoot, selection, onDismiss: clearSelection });
  const [formatOpen, setFormatOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const paperScroll = useRef<HTMLDivElement>(null);

  function scrollContainer() {
    const paper = paperScroll.current;
    // 助手上下排列时由整篇笔记滚动，宽屏时由文档自身滚动。
    return paper && getComputedStyle(paper).overflowY === 'visible' ? paper.closest<HTMLDivElement>('.notes-detail') : paper;
  }
  function focusBody() { richEditor?.commands.focus(undefined, { scrollIntoView: false }); }

  function put(next: NoteDraft) {
    current.current = next;
    if (mounted.current) setDraft(next);
    try { storage.save(next); if (mounted.current) setStorageError(''); }
    catch (e) { if (mounted.current) setStorageError(`本机草稿未能保存：${(e as Error).message}。请保持页面打开并保存到服务端。`); }
  }
  useEffect(() => {
    mounted.current = true;
    try {
      const restored = storage.load(initial);
      put(restored);
      // 连接事件可能先于编辑器挂载；恢复旧草稿时仍须对照本次读到的服务端版本。
      if (initial.revision > restored.base.revision && (noteDirty(restored) || restored.pending)) setRemote(initial);
    }
    catch (e) { setStorageError((e as Error).message); }
    return () => { mounted.current = false; };
  }, [storage]);
  useEffect(() => {
    const before = (event: BeforeUnloadEvent) => { if (uploadCount.current || storageError && (noteDirty(current.current) || current.current.pending)) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', before);
    return () => window.removeEventListener('beforeunload', before);
  }, [storageError]);

  function refresh(): Promise<void> {
    if (refreshing.current) return refreshing.current;
    const request = source.get(initial.id).then(note => {
      if (!mounted.current) return;
      const local = current.current;
      if (note.revision <= local.base.revision || note.revision <= (remoteRef.current?.revision ?? 0)) return;
      if (noteDirty(local) || local.pending || uploadCount.current) { remoteRef.current = note; setRemote(note); }
      else { put(noteRefreshed(local, note)); onSaved(note); }
    }).finally(() => { refreshing.current = null; });
    refreshing.current = request; return request;
  }
  useEffect(() => {
    // 摘要已确认有新版本时才取正文；读取中发生的更新会在结束后按最新已知版本继续核对。
    if (latestRevision <= Math.max(current.current.base.revision, remoteRef.current?.revision ?? 0)) return;
    let attached = true;
    void refresh().then(() => {
      if (attached && latestRevision > Math.max(current.current.base.revision, remoteRef.current?.revision ?? 0)) return refresh();
    }).catch(e => { if (mounted.current) setError((e as Error).message); });
    return () => { attached = false; };
  }, [latestRevision]);
  useEffect(() => {
    if (!active) return;
    const focus = () => { void refresh().catch(e => { if (mounted.current) setError((e as Error).message); }); };
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, [initial.id, active]);

  function save(): Promise<Note | null> {
    if (deleting || pendingDeletion) return Promise.resolve(null);
    if (saving.current) return saving.current;
    if (uploadCount.current) { setError('请等待图片上传完成，或重试/移除未完成的图片后保存。'); return Promise.resolve(null); }
    if (remoteRef.current && !current.current.pending) { setError('请先核对版本冲突。'); return Promise.resolve(null); }
    const local = current.current;
    if (!noteDirty(local) && !local.pending) return Promise.resolve(local.base);
    const request = local.pending ?? { commandId: newCommandId(), expectedRevision: local.base.revision, title: local.title, body: local.body };
    put({ ...local, pending: request }); setBusy(true); setError('');
    const operation = (async () => {
      try {
        if (!localOnly) await flushNoteVault(initial.id);
        const saved = await source.update(initial.id, request);
        put(noteSaved(current.current, saved, request));
        // 原请求可能已提交并收到同步事件；回执只清除不晚于它的远端版本，不能吞掉之后的并发修改。
        const newer = remoteRef.current && remoteRef.current.revision > saved.revision ? remoteRef.current : null;
        remoteRef.current = newer;
        if (mounted.current) { setRemote(newer); onSaved(saved); }
        // 发送期间继续编辑或服务端已有更新时，助手不得使用旧正文冒充当前输入。
        return noteDirty(current.current) || uploadCount.current || newer ? null : saved;
      } catch (e) {
        if (mounted.current) {
          setError((e as Error).message);
          if (e instanceof NotesApiError && e.status === 409) { try { await refresh(); } catch {} }
        }
        return null;
      } finally { saving.current = null; if (mounted.current) setBusy(false); }
    })();
    saving.current = operation; return operation;
  }
  function prepareInsertion(markdown: string): NoteInsertion | undefined {
    const editor = richEditor;
    if (!editor || !localOnly || remoteRef.current || current.current.pending || saving.current) return;
    const before = editor.state.doc;
    const draftAtPreview = current.current;
    const cursor = editor.state.selection.head;
    const end = Selection.atEnd(before).head;
    const target = (position: 'cursor' | 'end') => position === 'end' ? end : cursor;
    return {
      preview(position, label) {
        if (editor.isDestroyed || !editor.state.doc.eq(before)) return () => {};
        editor.unregisterPlugin(insertionPreviewKey);
        const widget = Decoration.widget(target(position), () => {
          const element = document.createElement('span');
          element.className = 'an-insertion-mark';
          element.contentEditable = 'false';
          const heading = document.createElement('strong');
          heading.textContent = label;
          const excerpt = document.createElement('span');
          const parsed = parseNoteMarkdown(markdown, editor.schema);
          excerpt.textContent = parsed.doc.textBetween(0, parsed.doc.content.size, '\n').slice(0, 420);
          element.append(heading, excerpt);
          return element;
        });
        editor.registerPlugin(new Plugin({ key: insertionPreviewKey, props: { decorations: state => state.doc.eq(before) ? DecorationSet.create(state.doc, [widget]) : null } }));
        return () => { if (!editor.isDestroyed) editor.unregisterPlugin(insertionPreviewKey); };
      },
      async apply(position) {
        if (editor.isDestroyed || current.current !== draftAtPreview || !editor.state.doc.eq(before) || remoteRef.current || saving.current) throw new Error('预览后笔记已变化，请重新选择插入位置。');
        const parsed = parseNoteMarkdown(markdown, editor.schema);
        const at = target(position);
        const tr = editor.state.tr;
        const block = parsed.doc.firstChild;
        const parent = before.resolve(at).parent;
        if (position === 'end') tr.insert(before.content.size, parsed.doc.content);
        else if (parsed.doc.childCount === 1 && block?.type.name === 'paragraph' && parent.type.name === 'paragraph') {
          tr.insert(at, block.content);
        } else if (parent.isTextblock && canSplit(before, at)) {
          tr.split(at).insert(at + 1, parsed.doc.content);
        } else tr.replaceRange(at, at, new Slice(parsed.doc.content, 0, 0));
        editor.view.dispatch(tr);
        if (current.current === draftAtPreview) throw new Error('此位置无法保留回答结构，请选择笔记末尾。');
        return save();
      },
    };
  }
  async function restoreVersion(version: Note): Promise<boolean> {
    const local = current.current;
    if (uploadCount.current || deleting || pendingDeletion || version.id !== initial.id || saving.current || remote || noteDirty(local) || local.pending || version.title === local.title && version.body === local.body) return false;
    // 恢复复用普通保存的命令与草稿保护，未知结果也能按原请求重试；不改写旧快照。
    put({ ...local, title: version.title, body: version.body, edit: local.edit + 1 });
    setSelection(null);
    const saved = await save();
    if (saved) scrollContainer()?.scrollTo({ top: 0 });
    return saved !== null;
  }
  async function remove() {
    if (deleting || saving.current || current.current.pending || remoteRef.current && !pendingDeletion) return;
    const request = pendingDeletion ?? { commandId: newCommandId(), expectedRevision: current.current.base.revision };
    if (!pendingDeletion && !await confirm({ title: '删除这篇笔记？', description: `「${current.current.title || '未命名笔记'}」的正文、全部历史版本和本机未保存修改将一并清理，无法恢复。`, confirmLabel: '删除笔记', tone: 'danger' })) return;
    if (saving.current || current.current.pending) return;
    setDeleting(true); setDeleteError(''); clearSelection();
    try {
      sessionStorage.setItem(deletionKey, JSON.stringify(request)); setPendingDeletion(request);
      await source.remove(initial.id, request);
      onDeleted();
    } catch (e) {
      if (e instanceof NotesApiError && e.status === 404) { onDeleted(); return; }
      if (e instanceof NotesApiError && e.status >= 400 && e.status < 500) {
        sessionStorage.removeItem(deletionKey); setPendingDeletion(null);
        void refresh().catch(() => {});
      }
      if (mounted.current) setDeleteError((e as Error).message);
    } finally { if (mounted.current) setDeleting(false); }
  }
  async function rebase() {
    if (!remote || busy || uploadCount.current) return;
    const latest = remote;
    const accepted = await confirm({ title: '以服务端最新版本继续编辑？', description: '保留当前本机标题与正文，下一次保存将以你已核对的服务端版本为基线。请先对照内容并合并需要保留的修改。', confirmLabel: '保留本机内容并继续' });
    if (!accepted) return;
    put({ ...current.current, base: latest, pending: null }); setRemote(null); setError(''); setSelection(null);
  }
  return <div className={`notes-detail ${companion ? 'with-companion' : ''}`}>
    <section className="note-document" data-focused={focused} aria-label="笔记编辑器" onKeyDown={event => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && !event.nativeEvent.isComposing && event.key.toLowerCase() === 's') {
        event.preventDefault(); event.stopPropagation(); void save();
      }
    }}>
      {(!actionsRoot || formatOpen) && (
        <div className="note-editor-toolbar">
          {/* 编辑器就绪后重建订阅，避免工具栏保留空编辑器的初始快照。 */}
          <NoteRichTextTools
            key={richEditor ? initial.id : 'pending'}
            noteId={initial.id}
            onPreferenceError={setError}
            editor={richEditor}
            disabled={securing || deleting || !!pendingDeletion}
            formatOpen={formatOpen}
            {...(!actionsRoot ? { onToggleFormat: () => setFormatOpen(value => !value) } : {})}
            {...(!localOnly ? { onImages: (files: File[]) => imageInput.current?.(files) } : {})}
          />
          {!actionsRoot && (
            <div className="note-document-actions">
              <div className="note-tool-group" role="group" aria-label="笔记工具">
                {!localOnly && <NoteEncryptionActions note={draft.base} save={save} blocked={busy || deleting || !!pendingDeletion || uploads > 0 || !!remote} onBusy={setSecuring} decryptRoot={decryptRoot} />}
                <Tooltip content="版本历史">
                  <button type="button" className="note-history-toggle" disabled={securing || deleting || !!pendingDeletion} aria-label="版本历史" onClick={() => { clearSelection(); setHistoryOpen(true); }}>
                    <HistoryClockIcon />
                  </button>
                </Tooltip>
                <span ref={setCompanionToggleRoot} />
              </div>
              <span className="note-toolbar-divider" aria-hidden="true" />
              <Tooltip content={dirty && !draft.pending && !busy ? '保存笔记' : saveLabel} shortcut={dirty && !draft.pending && !busy ? modShortcut('S') : undefined}>
                <button
                  type="button"
                  className={`note-save ${busy ? 'busy' : dirty || draft.pending || uploads ? 'pending' : 'saved'}`}
                  aria-label={saveLabel}
                  aria-keyshortcuts="Control+s Meta+s"
                  disabled={uploads > 0 || securing || deleting || !!pendingDeletion || busy || !!remote && !draft.pending || !dirty && !draft.pending}
                  onClick={() => void save()}
                >
                  {busy
                    ? <SavingSpinnerIcon />
                    : dirty || draft.pending || uploads
                      ? <><SaveDiskIcon /><span className="note-save-dot" aria-hidden="true" /></>
                      : <SavedTickIcon />}
                </button>
              </Tooltip>
              {!localOnly && (
                <Tooltip content={focused ? '退出专注写作' : '专注写作'}>
                  <button type="button" className="note-focus-toggle" aria-pressed={focused} aria-label={focused ? '退出专注写作' : '专注写作'} onClick={() => setFocused(value => !value)}>
                    {focused ? <FocusShrinkIcon /> : <FocusExpandIcon />}
                  </button>
                </Tooltip>
              )}
            </div>
          )}
        </div>
      )}
      {formatOpen && <NoteFormatDrawer key={richEditor ? `${initial.id}:format` : 'pending-format'} editor={richEditor} disabled={securing || deleting || !!pendingDeletion} />}
      {deleteError && <div className="notes-error" role="alert">{deleteError}</div>}
      {pendingDeletion && <p className="notes-hint">删除结果待核对，请重试原删除请求；核对期间暂停编辑与保存。</p>}
      <NoteEditErrorNotice error={editingError} disabled={securing || deleting || !!pendingDeletion || !richEditor} onReturn={() => {
        focusBody(); dispatchError({ type: 'edit-dismissed' });
      }} />
      {storageError && <div className="notes-error" role="alert">{storageError}{(dirty || draft.pending) && <button type="button" disabled={busy} onClick={() => void save()}>保存到服务端</button>}</div>}
      <NoteSaveErrorNotice message={error} canRetry={!!draft.pending} busy={busy} onRetry={() => void save()} />
      {remote && <div className="note-conflict" role="alert"><strong>服务端已有 v{remote.revision}，本机草稿已保留</strong><details><summary>对照服务端最新内容</summary><h3>{remote.title}</h3><pre>{remote.body}</pre></details><button type="button" disabled={busy || uploads > 0} onClick={() => void rebase()}>核对后继续编辑本机草稿</button></div>}
      {uploads > 0 && <p className="notes-hint" role="status">还有 {uploads} 张图片未完成。上传完成后可保存；失败图片可重试或移除。关闭或刷新前请完成处理。</p>}
      {draft.pending && <p className="notes-hint">原保存命令仍待核对；重试使用原内容。新输入继续保留。</p>}
      <div className="note-document-scroll" ref={paperScroll}><div className="note-paper">
        <header className="note-document-header">
          <label className="note-title-row">
            <span className="note-title-field">
              <span className="note-title-measure" aria-hidden="true">{draft.title || '未命名笔记'}{'\u00a0'}</span>
              <textarea className="note-title" disabled={securing || deleting || !!pendingDeletion} aria-label="笔记标题" aria-describedby={titleHelpId} placeholder="未命名笔记" rows={1} maxLength={200} value={draft.title} onFocus={() => { titleStart.current = { title: current.current.title, revision: current.current.base.revision }; }} onBlur={event => { event.currentTarget.scrollTop = 0; }} onChange={event => {
                put({ ...current.current, title: event.target.value.replace(/[\r\n]+/g, ' '), edit: current.current.edit + 1 }); setSelection(null);
              }} onKeyDown={event => {
                if (event.nativeEvent.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
                event.preventDefault(); event.stopPropagation();
                // Esc 只还原本次标题输入，正文、原保存命令和新的服务端基线都保留。
                if (event.key === 'Escape' && current.current.base.revision === titleStart.current.revision && current.current.title !== titleStart.current.title) {
                  put({ ...current.current, title: titleStart.current.title, edit: current.current.edit + 1 }); setSelection(null);
                }
                focusBody();
              }} />
            </span>
            <PencilLine className="note-title-affordance" size={15} aria-hidden="true" />
          </label>
          <div className="note-document-meta"><span className="note-document-submeta"><time dateTime={draft.base.updatedAt} title={`最后保存：${new Date(draft.base.updatedAt).toLocaleString()}`}>更新于 {new Date(draft.base.updatedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}</time></span><span id={titleHelpId} className="note-title-hint">Enter 转到正文 · Esc 撤销标题</span></div>
        </header>
        <div className="note-writing-surface" onPointerDown={selectionToolbar.onPointerDown} onKeyDown={selectionToolbar.onEditorKeyDown}>
          <NoteRichText allowImageUploads={!localOnly} onPreferenceError={setError} blocksDisabled={busy || securing || deleting || !!pendingDeletion} noteId={initial.id} active={active} imageInputRef={imageInput} onUploadsChange={uploadsChanged} body={draft.body} disabled={securing || deleting || !!pendingDeletion} elementRef={bodyEditor} onReady={setRichEditor} onError={error => dispatchError({ type: 'edit-error', error })} onChange={body => {
            dispatchError({ type: 'edit-accepted' }); dismissedSelection.current = null; put({ ...current.current, body, edit: current.current.edit + 1 }); setSelection(null);
          }} onSelection={picked => {
            const dismissed = dismissedSelection.current;
            if (picked && dismissed && dismissed.start === picked.start && dismissed.end === picked.end && dismissed.text === picked.text) return;
            dismissedSelection.current = null; setSelection(picked);
          }} />
          <div className="note-selection-slot" ref={setSelectionToolbarRoot} />
        </div>
      </div></div>
      <footer className="note-editor-footer">{protectedNote(initial.id) && <span className="note-vault-status"><span role="status">{vaultStatus}{vaultStatus.includes("未保存") && <button type="button" onClick={() => void retryNoteVault(initial.id).catch(error => setStorageError((error as Error).message))}>重试加密草稿</button>}</span><span ref={setDecryptRoot} /></span>}<span>笔记<span className="note-editing-indicator"> · 正在编辑</span></span><span>{draft.body.length.toLocaleString()} 字符{dirty ? ' · 未保存' : ''}</span></footer>
    </section>
    {historyOpen && <NoteVersions {...("version" in source ? { source } : {})} current={draft.base} knownRevision={Math.max(draft.base.revision, remote?.revision ?? 0)} blocked={uploads ? '请先处理未完成的图片。' : busy ? '请等待当前保存完成。' : remote ? '请先核对笔记的版本冲突。' : draft.pending ? '请先核对原保存结果。' : dirty ? '请先保存当前草稿，再恢复历史版本。' : ''} onRestore={restoreVersion} onClose={() => setHistoryOpen(false)} />}
    {actionsRoot && createPortal(
      <div className="note-document-actions note-merged-actions">
        <Tooltip content={formatOpen ? '收起格式工具栏' : '展开格式工具栏'}>
          <button
            type="button"
            className={`note-format-toggle${formatOpen ? ' active' : ''}`}
            aria-label="格式工具栏"
            aria-expanded={formatOpen}
            disabled={securing || deleting || !!pendingDeletion}
            onClick={() => setFormatOpen(value => !value)}
          >
            Aa
          </button>
        </Tooltip>
        <Tooltip content="版本历史">
          <button type="button" className="note-history-toggle" disabled={securing || deleting || !!pendingDeletion} aria-label="版本历史" onClick={() => { clearSelection(); setHistoryOpen(true); }}>
            <HistoryClockIcon />
          </button>
        </Tooltip>
        <Tooltip content={dirty && !draft.pending && !busy ? '保存笔记' : saveLabel} shortcut={dirty && !draft.pending && !busy ? modShortcut('S') : undefined}>
          <button
            type="button"
            className={`note-save ${busy ? 'busy' : dirty || draft.pending || uploads ? 'pending' : 'saved'}`}
            aria-label={saveLabel}
            aria-keyshortcuts="Control+s Meta+s"
            disabled={uploads > 0 || securing || deleting || !!pendingDeletion || busy || !!remote && !draft.pending || !dirty && !draft.pending}
            onClick={() => void save()}
          >
            {busy
              ? <SavingSpinnerIcon />
              : dirty || draft.pending || uploads
                ? <><SaveDiskIcon /><span className="note-save-dot" aria-hidden="true" /></>
                : <SavedTickIcon />}
          </button>
        </Tooltip>
      </div>,
      actionsRoot,
    )}
    {deleteRoot && createPortal(
      <Tooltip content={draft.pending ? '请先核对原保存结果' : remote ? '请先核对版本冲突' : deleteLabel}>
        <button type="button" className="note-delete" aria-label={deleteLabel} disabled={busy || deleting || !!draft.pending || !!remote && !pendingDeletion} onClick={() => void remove()}><Trash2 size={15} aria-hidden="true" /></button>
      </Tooltip>,
      deleteRoot,
    )}
    {companion?.({ note: draft.base, active: active && !focused, busy: busy || securing || deleting || !!pendingDeletion || uploads > 0, selection, selectionToolbarRoot, selectionToolbarKeyDown: selectionToolbar.onToolbarKeyDown, companionToggleRoot, clearSelection, revealCompanion: () => setFocused(false), save, remove, deleteDisabled: busy || deleting || !!draft.pending || !!remote && !pendingDeletion, deleteLabel, draftBody: () => current.current.body, prepareInsertion })}
  </div>;
}
