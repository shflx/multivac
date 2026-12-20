import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react';
import { Extension, type JSONContent } from '@tiptap/core';
import { noteBlockTransactionSource } from './note-block-source-step.js';
import { runNoteBlockAction } from './note-block-commands.js';
import { noteBlockExtension, noteBlocksPlugin, toggleNoteBlocks } from './note-block-extension.js';
import { noteRichTextExtensions } from './note-rich-text-schema.js';
import { NoteImageUploads } from './note-image-uploads.js';
import { noteWithoutUploads, noteUploadCount, notePositionWithoutUploads } from './note-image-editing.js';
import { ImagePreview, type ImageSource } from '../assistant/image-gallery.js';
import { Plugin, EditorState, AllSelection, Selection, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import type { Transaction } from '@tiptap/pm/state';
import { Slice } from '@tiptap/pm/model';
import { Heading } from 'lucide-react';
import { Tooltip, modShortcut } from '../../components/tooltip.js';
import {
  BlockquoteIcon,
  BlocksLayoutIcon,
  BoldIcon,
  BulletListIcon,
  CodeBlockIcon,
  FormatToggleIcon,
  ImageAddIcon,
  InlineCodeIcon,
  ItalicIcon,
  OrderedListIcon,
  RedoIcon,
  StrikeIcon,
  UndoIcon,
} from './note-toolbar-icons.js';
import { TaskFilter } from '../tasks/task-filter.js';
import type { NoteSelection } from '@multivac/contracts';
import { prepareNoteEdit, type NoteEditError } from './note-edit-protection.js';
import { parseNoteMarkdown, updateNoteMarkdown, noteMarkdownSelection, type NoteMarkdown } from './note-markdown.js';
import { insertPastedCodeBlockTransaction, normalizeNoteMarkDoc, normalizeNoteMarkTransaction } from './note-text-formatting.js';

/**
 * 点击或按键后立即粘贴时，浏览器光标已移动，但 ProseMirror 要等 selectionchange 才同步选区。
 * 粘贴前以编辑器内的原生选区为准，避免内容插到上一次的光标位置。
 */
function syncNativeSelection(view: EditorView): void {
  const native = view.dom.ownerDocument.getSelection();
  if (!native?.anchorNode || !native.focusNode || !view.dom.contains(native.anchorNode) || !view.dom.contains(native.focusNode)) return;
  let anchor: number;
  let head: number;
  try {
    anchor = view.posAtDOM(native.anchorNode, native.anchorOffset);
    head = view.posAtDOM(native.focusNode, native.focusOffset);
  } catch {
    // 选区落在节点视图的非编辑区域（如代码块语言栏）时无法换算，沿用编辑器选区。
    return;
  }
  const { selection } = view.state;
  if (selection.anchor === anchor && selection.head === head) return;
  const synced = TextSelection.between(view.state.doc.resolve(anchor), view.state.doc.resolve(head));
  if (!synced.eq(selection)) view.dispatch(view.state.tr.setSelection(synced));
}

export function NoteRichText({ allowImageUploads = true, noteId, body, disabled, blocksDisabled = disabled, blockModeAvailable = true, active = true, elementRef, imageInputRef, onUploadsChange, onReady, onChange, onSelection, onError, onPreferenceError, previewRoot }: {
  allowImageUploads?: boolean; noteId: string; body: string; disabled: boolean; blocksDisabled?: boolean; blockModeAvailable?: boolean; active?: boolean; elementRef: RefObject<HTMLDivElement | null>;
  imageInputRef?: RefObject<((files: File[]) => void) | null>; onUploadsChange?(count: number): void; previewRoot?: HTMLElement | null;
  onPreferenceError?(message: string): void; onReady(editor: Editor | null): void; onChange(body: string): void; onSelection(selection: NoteSelection | null): void; onError(error: NoteEditError): void;
}) {
  const props = useRef({ body, disabled, blocksDisabled, onChange, onSelection, onError, onUploadsChange, onPreferenceError });
  props.current = { body, disabled, blocksDisabled, onChange, onSelection, onError, onUploadsChange, onPreferenceError };
  const [preview, setPreview] = useState<ImageSource | null>(null);
  const [images] = useState(() => new NoteImageUploads(noteId, () => !props.current.disabled, setPreview, message => props.current.onError({ kind: 'image', message })));
  const source = useRef<NoteMarkdown | null>(null);
  const pending = useRef(new WeakMap<Transaction, NoteMarkdown>());
  const editor: Editor | null = useEditor({
    extensions: [...(allowImageUploads ? images.extensions() : noteRichTextExtensions), ...(blockModeAvailable ? [noteBlockExtension(noteId, (action, index, destination) => {
      try { return runNoteBlockAction(editor!, source.current, action, index, props.current.blocksDisabled, destination); }
      catch { props.current.onError({ kind: 'conversion', message: '该块边界无法无损保存为 Markdown，本次操作未写入。请先检查代码围栏或相邻列表。' }); return false; }
    }, () => props.current.blocksDisabled, () => source.current, message => props.current.onPreferenceError?.(message))] : []), Extension.create({
      name: 'noteSourceProtection',
      addKeyboardShortcuts() {
        const collapse = (end: boolean) => {
          if (!(this.editor.state.selection instanceof AllSelection)) return false;
          return this.editor.commands.command(({ tr }) => {
            tr.setSelection(end ? Selection.atEnd(tr.doc) : Selection.atStart(tr.doc));
            return true;
          });
        };
        const move = (end: boolean) => this.editor.commands.command(({ tr }) => {
          tr.setSelection(end ? Selection.atEnd(tr.doc) : Selection.atStart(tr.doc)).scrollIntoView();
          return true;
        });
        return { ArrowLeft: () => collapse(false), ArrowRight: () => collapse(true), 'Mod-Home': () => move(false), 'Mod-End': () => move(true) };
      },
      addProseMirrorPlugins() {
        const owner = this.editor;
        return [new Plugin({
          filterTransaction(transaction) {
            if (!transaction.docChanged || !source.current) return true;
            if (props.current.disabled) return false;
            const blockSource = noteBlockTransactionSource(transaction);
            const pasted = blockSource ?? transaction.getMeta('note-markdown-paste') as NoteMarkdown | undefined;
            const cleanDoc = noteWithoutUploads(transaction.doc);
            if (blockSource && !blockSource.doc.eq(cleanDoc)) { props.current.onError({ kind: 'conversion', message: '块内容无法无损转换，本次操作未写入。' }); return false; }
            const candidateDoc = blockSource ? cleanDoc : normalizeNoteMarkDoc(cleanDoc);
            const result = prepareNoteEdit(source.current, candidateDoc, content => owner.markdown!.serialize(content), pasted);
            if (!result.ok) { props.current.onError(result.error); return false; }
            pending.current.set(transaction, result.markdown);
            return true;
          },
          appendTransaction(transactions, _oldState, newState) {
            if (!transactions.some(tr => tr.docChanged) || transactions.some(tr => noteBlockTransactionSource(tr))) return null;
            return normalizeNoteMarkTransaction(newState);
          },
        })];
      },
    })],
    editable: !disabled,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { class: 'note-rich-editor markdown-body', role: 'textbox', 'aria-label': '笔记正文', 'aria-multiline': 'true', 'aria-readonly': disabled ? 'true' : 'false', spellcheck: 'false', 'data-placeholder': '从这里开始记录…' },
      clipboardTextSerializer(slice, view) {
        const node = slice.content.firstChild;
        let plain = slice.content.childCount === 1 && node?.type.name === 'paragraph';
        node?.forEach(child => { if (!child.isText || child.marks.length) plain = false; });
        if (plain) return slice.content.textBetween(0, slice.content.size, '\n\n');
        const owner = (view.dom as HTMLElement & { editor: Editor }).editor;
        return owner.markdown!.serialize({ type: 'doc', content: (slice.content.toJSON() ?? []) as JSONContent[] });
      },
      handlePaste(view, event) {
        if (props.current.disabled) return true;
        const files = Array.from(event.clipboardData?.files ?? []);
        if (files.length) { if (allowImageUploads) images.insert(files); return true; }
        const value = event.clipboardData?.getData('text/plain');
        if (!value) return !!event.clipboardData?.getData('text/html');
        syncNativeSelection(view);
        // 在代码块内粘贴时按纯文本插入，不走 Markdown 解析，避免代码被切碎。
        if (view.state.selection.$from.parent.type.name === 'codeBlock' && view.state.selection.$from.sameParent(view.state.selection.$to)) {
          view.dispatch(view.state.tr.insertText(value.replace(/\r\n?/g, '\n')).scrollIntoView());
          return true;
        }
        // 只解析纯文本 Markdown；粘贴不执行 HTML，也不自动加载外部图片。
        const parsed = parseNoteMarkdown(value, view.state.schema);
        if (parsed.doc.childCount === 1 && parsed.doc.firstChild?.type.name === 'codeBlock') {
          const codeTr = insertPastedCodeBlockTransaction(view.state, parsed.doc.firstChild);
          if (codeTr) { view.dispatch(codeTr); return true; }
        }
        view.dispatch(view.state.tr.replaceSelection(Slice.maxOpen(parsed.doc.content)).setMeta('note-markdown-paste', parsed).scrollIntoView());
        return true;
      },
      handleDrop(view, event, _slice, moved) {
        if (moved || !event.dataTransfer?.files.length) return false;
        const position = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
        if (allowImageUploads && position !== undefined) images.insert(Array.from(event.dataTransfer.files), position);
        return true;
      },
    },
    onTransaction({ editor, transaction }) {
      // 不同 Markdown 写法可解析成相同节点；Tiptap 不为这种原文变化触发 onUpdate。
      const next = pending.current.get(transaction);
      if (next && noteBlockTransactionSource(transaction) && source.current?.doc.eq(next.doc) && next.source !== source.current.source) {
        source.current = next; props.current.onChange(next.source);
        const { from, to } = editor.state.selection;
        props.current.onSelection(noteMarkdownSelection(next, from, to));
      }
    },
    onUpdate({ editor, transaction, appendedTransactions }) {
      const doc = noteWithoutUploads(editor.state.doc);
      const applied = [transaction, ...appendedTransactions].map(item => pending.current.get(item)).findLast(item => item?.doc.eq(doc));
      const next = applied ?? updateNoteMarkdown(source.current!, doc, content => editor.markdown!.serialize(content));
      source.current = next;
      props.current.onUploadsChange?.(noteUploadCount(editor.state.doc));
      props.current.onChange(next.source);
      const { from, to } = editor.state.selection;
      props.current.onSelection(noteMarkdownSelection(next, notePositionWithoutUploads(editor.state.doc, from), notePositionWithoutUploads(editor.state.doc, to)));
    },
    onSelectionUpdate({ editor }) {
      const { from, to } = editor.state.selection;
      props.current.onSelection(source.current ? noteMarkdownSelection(source.current, notePositionWithoutUploads(editor.state.doc, from), notePositionWithoutUploads(editor.state.doc, to)) : null);
    },
  });
  useLayoutEffect(() => {
    if (!editor || source.current?.source === body) return;
    const parsed = parseNoteMarkdown(body, editor.schema);
    source.current = parsed;
    // 服务端版本、历史恢复或草稿载入建立新基线；撤销不能穿过基线回到旧服务端内容。
    editor.view.updateState(EditorState.create({ doc: parsed.doc, plugins: editor.state.plugins }));
    editor.view.dispatch(editor.state.tr.setMeta('addToHistory', false));
    props.current.onSelection(null);
    props.current.onUploadsChange?.(0);
  }, [editor, body]);
  useLayoutEffect(() => {
    if (!editor) return;
    images.attach(editor);
    if (imageInputRef) imageInputRef.current = files => images.insert(files);
    elementRef.current = editor.view.dom as HTMLDivElement;
    onReady(editor);
    return () => { images.dispose(); if (imageInputRef) imageInputRef.current = null; elementRef.current = null; onReady(null); };
  }, [editor, elementRef, onReady, images, imageInputRef]);
  useLayoutEffect(() => { if (editor) { editor.setEditable(!disabled, false); editor.view.dispatch(editor.state.tr.setMeta('addToHistory', false)); } }, [editor, disabled, blocksDisabled]);
  useLayoutEffect(() => { if (!active) setPreview(null); }, [active]);
  return <><EditorContent editor={editor} />{preview && active && <ImagePreview sources={[preview]} start={0} close={() => setPreview(null)} portalRoot={previewRoot ?? null} />}</>;
}

/** 顶栏左侧：仅保留高频结构与历史控制，详细排版格式按需展开。 */
export function NoteRichTextTools({
  editor,
  disabled = false,
  onImages,
  noteId,
  onPreferenceError,
  formatOpen = false,
  onToggleFormat,
}: {
  editor: Editor | null;
  disabled?: boolean;
  noteId: string;
  onPreferenceError?(message: string): void;
  onImages?(files: File[]): void;
  formatOpen?: boolean;
  onToggleFormat?(): void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const state = useEditorState({ editor, selector: ({ editor }) => editor ? {
    undo: editor.can().undo(),
    redo: editor.can().redo(),
    editable: editor.isEditable,
    blocks: !!noteBlocksPlugin.getState(editor.state)?.enabled,
  } : null });

  return (
    <div className="note-format-tools" role="group" aria-label="编辑工具">
      <div className="note-tool-group" role="group" aria-label="视图与插入">
        {onToggleFormat && (
          <Tooltip content={formatOpen ? '收起格式栏' : '格式工具'}>
            <button
              type="button"
              aria-label="格式工具"
              aria-pressed={formatOpen}
              aria-expanded={formatOpen}
              disabled={disabled || !state?.editable}
              onMouseDown={event => event.preventDefault()}
              onClick={onToggleFormat}
            >
              <FormatToggleIcon />
            </button>
          </Tooltip>
        )}
        {onImages && (
          <>
            <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden aria-label="选择笔记图片" onChange={event => { onImages(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
            <Tooltip content="插入图片">
              <button type="button" aria-label="插入图片" disabled={disabled || !state?.editable} onMouseDown={event => event.preventDefault()} onClick={() => fileInput.current?.click()}>
                <ImageAddIcon />
              </button>
            </Tooltip>
          </>
        )}
        <Tooltip content={state?.blocks ? '关闭分块模式' : '分块模式（按分割线折叠与排序）'}>
          <button
            type="button"
            className="note-block-toggle"
            aria-label="分块模式"
            aria-pressed={!!state?.blocks}
            disabled={!editor}
            onMouseDown={event => event.preventDefault()}
            onClick={() => { if (editor && !toggleNoteBlocks(editor, noteId)) onPreferenceError?.('分块显示已切换，但本机设置未能保存。'); }}
          >
            <BlocksLayoutIcon />
          </button>
        </Tooltip>
      </div>
      <span className="note-toolbar-divider" aria-hidden="true" />
      <div className="note-tool-group" role="group" aria-label="撤销与重做">
        <Tooltip content="撤销" shortcut={modShortcut('Z')}>
          <button type="button" aria-label="撤销正文修改" disabled={disabled || !state?.editable || !state.undo} onMouseDown={event => event.preventDefault()} onClick={() => editor?.chain().focus().undo().run()}>
            <UndoIcon />
          </button>
        </Tooltip>
        <Tooltip content="重做" shortcut={modShortcut('⇧Z')}>
          <button type="button" aria-label="重做正文修改" disabled={disabled || !state?.editable || !state.redo} onMouseDown={event => event.preventDefault()} onClick={() => editor?.chain().focus().redo().run()}>
            <RedoIcon />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

/** 按需展开的排版格式抽屉：承载标题、行内样式与段落块转换。 */
export function NoteFormatDrawer({ editor, disabled = false }: { editor: Editor | null; disabled?: boolean }) {
  const state = useEditorState({ editor, selector: ({ editor }) => editor ? {
    bold: editor.isActive('bold'),
    italic: editor.isActive('italic'),
    strike: editor.isActive('strike'),
    code: editor.isActive('code'),
    codeBlock: editor.state.selection.$head.parent.type.name === 'codeBlock',
    bullet: editor.isActive('bulletList'),
    ordered: editor.isActive('orderedList'),
    quote: editor.isActive('blockquote'),
    heading: editor.isActive('heading') ? String(editor.getAttributes('heading').level) : '0',
    editable: editor.isEditable,
  } : null });

  const inlineButtons = [
    { label: '粗体', shortcut: modShortcut('B'), icon: BoldIcon, active: state?.bold, run: () => editor?.chain().focus().toggleBold().run() },
    { label: '斜体', shortcut: modShortcut('I'), icon: ItalicIcon, active: state?.italic, run: () => editor?.chain().focus().toggleItalic().run() },
    { label: '删除线', shortcut: modShortcut('⇧S'), icon: StrikeIcon, active: state?.strike, run: () => editor?.chain().focus().toggleStrike().run() },
    { label: '行内代码', shortcut: modShortcut('E'), icon: InlineCodeIcon, active: state?.code, run: () => editor?.chain().focus().toggleCode().run() },
  ];

  const blockButtons = [
    {
      label: '代码块',
      icon: CodeBlockIcon,
      active: state?.codeBlock,
      run: () => editor?.chain().focus().command(({ tr, state }) => {
        const { $head } = tr.selection;
        const { paragraph, codeBlock } = state.schema.nodes;
        if ($head.parent.type !== paragraph && $head.parent.type !== codeBlock) return false;
        // 代码块只能保存文字和换行。图片、上传占位与保留语法必须留在原段落。
        let convertible = true;
        $head.parent.forEach(node => { if (!node.isText && node.type.name !== 'hardBreak') convertible = false; });
        if (!convertible) return false;
        tr.setBlockType($head.pos, $head.pos, ($head.parent.type === codeBlock ? paragraph : codeBlock)!);
        return tr.docChanged;
      }).run(),
    },
    { label: '无序列表', icon: BulletListIcon, active: state?.bullet, run: () => editor?.chain().focus().toggleBulletList().run() },
    { label: '有序列表', icon: OrderedListIcon, active: state?.ordered, run: () => editor?.chain().focus().toggleOrderedList().run() },
    { label: '引用段落', icon: BlockquoteIcon, active: state?.quote, run: () => editor?.chain().focus().toggleBlockquote().run() },
  ];

  const renderButton = (button: { label: string; shortcut?: string; icon: typeof BoldIcon; active: boolean | undefined; run(): void }) => (
    <Tooltip key={button.label} content={button.label} shortcut={button.shortcut}>
      <button
        type="button"
        aria-label={button.label}
        aria-pressed={!!button.active}
        disabled={disabled || !state?.editable}
        onMouseDown={event => event.preventDefault()}
        onClick={button.run}
      >
        <button.icon />
      </button>
    </Tooltip>
  );

  return (
    <div className="note-format-drawer" role="toolbar" aria-label="正文排版格式">
      <TaskFilter
        label="段落样式"
        name="段落样式"
        icon={Heading}
        appearance="field"
        className="compact-select note-heading-select"
        portal
        disabled={disabled || !state?.editable}
        value={state?.heading ?? '0'}
        options={[{ id: '0', label: '正文' }, ...[1, 2, 3, 4, 5, 6].map(level => ({ id: String(level), label: `标题 ${level}` }))]}
        onChange={id => {
          const level = Number(id);
          // 下拉选完会把焦点交回触发器，等它完成后再回到正文，继续输入不用再点一次。
          queueMicrotask(() => {
            if (level === 0) editor?.chain().focus().setParagraph().run();
            else editor?.chain().focus().setHeading({ level: level as 1 | 2 | 3 }).run();
          });
        }}
      />
      <span className="note-toolbar-divider" aria-hidden="true" />
      <div className="note-tool-group" role="group" aria-label="文字样式">
        {inlineButtons.map(renderButton)}
      </div>
      <span className="note-toolbar-divider" aria-hidden="true" />
      <div className="note-tool-group" role="group" aria-label="段落样式">
        {blockButtons.map(renderButton)}
      </div>
    </div>
  );
}
