import { CodeBlock } from '@tiptap/extension-code-block';
import type { Node as DocumentNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { common, createLowlight } from 'lowlight';
import { copyNoteText } from './note-clipboard.js';
import { fitNotePopover } from './note-popover.js';

const syntax = createLowlight(common);
const languages = syntax.listLanguages().sort();
const SVG_NS = 'http://www.w3.org/2000/svg';

function iconSvg(kind: 'chevron' | 'copy' | 'check'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (kind === 'chevron') {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'm6 9 6 6 6-6');
    svg.append(path);
  } else if (kind === 'check') {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M20 6 9 17l-5-5');
    svg.append(path);
  } else {
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('width', '14');
    rect.setAttribute('height', '14');
    rect.setAttribute('x', '8');
    rect.setAttribute('y', '8');
    rect.setAttribute('rx', '2');
    rect.setAttribute('ry', '2');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2');
    svg.append(rect, path);
  }
  return svg;
}

let pickerCount = 0;
const languageName = (language: string) => language || '纯文本';

/** 可搜索的语言选择器。两百余种语言放进原生下拉难以查找，系统菜单样式也与笔记不协调。 */
function createLanguagePicker(choose: (language: string) => void) {
  const root = document.createElement('div');
  root.className = 'note-code-language';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'note-code-language-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  const label = document.createElement('span');
  label.className = 'note-code-language-label';
  const chevron = iconSvg('chevron');
  chevron.classList.add('note-code-chevron');
  trigger.append(label, chevron);

  const listId = `note-code-languages-${++pickerCount}`;
  const popover = document.createElement('div');
  popover.className = 'note-code-language-popover';
  popover.hidden = true;
  const search = document.createElement('input');
  search.type = 'text';
  search.className = 'note-code-language-search';
  search.placeholder = '搜索语言';
  search.autocomplete = 'off';
  search.spellcheck = false;
  search.setAttribute('role', 'combobox');
  search.setAttribute('aria-label', '搜索代码语言');
  search.setAttribute('aria-autocomplete', 'list');
  search.setAttribute('aria-expanded', 'true');
  search.setAttribute('aria-controls', listId);
  const list = document.createElement('div');
  list.id = listId;
  list.className = 'note-code-language-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', '代码语言');
  popover.append(search, list);
  root.append(trigger, popover);

  let current = '';
  let visible: string[] = [];
  let active = 0;

  // 键盘移动时滚动到可见位置；指针悬停的项本已可见，滚动只会让列表跳动。
  const highlight = (index: number, reveal = true) => {
    active = Math.max(0, Math.min(index, visible.length - 1));
    for (const option of list.children) option.toggleAttribute('data-active', option.id === `${listId}-${active}`);
    const option = visible.length ? document.getElementById(`${listId}-${active}`) : null;
    if (option) search.setAttribute('aria-activedescendant', option.id);
    else search.removeAttribute('aria-activedescendant');
    if (reveal) option?.scrollIntoView({ block: 'nearest' });
  };
  const render = () => {
    const query = search.value.trim().toLowerCase();
    visible = ['', ...languages].filter(language => languageName(language).toLowerCase().includes(query));
    list.replaceChildren(...visible.map((language, index) => {
      const option = document.createElement('div');
      option.id = `${listId}-${index}`;
      option.className = 'note-code-language-option';
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(language === current));
      option.textContent = languageName(language);
      // 保持焦点在搜索框，点击后再统一归还给触发按钮。
      option.onmousedown = event => event.preventDefault();
      option.onpointermove = () => { if (active !== index) highlight(index, false); };
      option.onclick = () => pick(language);
      return option;
    }));
    if (!visible.length) {
      const empty = document.createElement('div');
      empty.className = 'note-code-language-empty';
      empty.textContent = '没有匹配的语言';
      list.append(empty);
    }
  };

  const fit = () => fitNotePopover(trigger, popover, 'end');
  // 浮层以 fixed 定位，正文滚动或窗口变化时跟随触发按钮；列表自身滚动无需重排。
  const refit = (event: Event) => { if (!(event.target instanceof Node && popover.contains(event.target))) fit(); };
  const dismiss = (event: PointerEvent) => { if (!(event.target instanceof Node && root.contains(event.target))) close(false); };
  const open = () => {
    search.value = '';
    render();
    popover.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    fit();
    search.focus();
    highlight(visible.indexOf(current));
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('scroll', refit, true);
    window.addEventListener('resize', fit);
  };
  const close = (restoreFocus: boolean) => {
    if (popover.hidden) return;
    popover.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', dismiss, true);
    document.removeEventListener('scroll', refit, true);
    window.removeEventListener('resize', fit);
    if (restoreFocus) trigger.focus();
  };
  const pick = (language: string) => {
    close(true);
    if (language !== current) choose(language);
  };

  trigger.onclick = () => (popover.hidden ? open() : close(true));
  trigger.onkeydown = event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    if (popover.hidden) open();
  };
  search.oninput = () => { render(); highlight(0); };
  search.onkeydown = event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') highlight(active + (event.key === 'ArrowDown' ? 1 : -1));
    else if (event.key === 'Enter' && !event.isComposing) { const language = visible[active]; if (language !== undefined) pick(language); }
    else if (event.key === 'Escape') close(true);
    else if (event.key === 'Tab') { close(false); return; }
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  return {
    root,
    trigger,
    close,
    /** 回显节点语言；旧围栏里未支持的语言标记原样显示，但不进入候选列表。 */
    show(language: string) {
      current = language;
      label.textContent = languageName(language);
      trigger.setAttribute('aria-label', `代码语言：${languageName(language)}`);
    },
  };
}

type SyntaxRange = { from: number; to: number; className: string };
type HighlightState = { blocks: Map<number, DocumentNode>; decorations: DecorationSet };
const noteCodeHighlight = new PluginKey<HighlightState>('noteCodeHighlight');

function codeBlocks(doc: DocumentNode) {
  const blocks = new Map<number, DocumentNode>();
  doc.descendants((node, pos) => {
    if (node.type.name === 'codeBlock') blocks.set(pos, node);
    return !node.isTextblock;
  });
  return blocks;
}

function syntaxRanges(node: DocumentNode): SyntaxRange[] {
  const ranges: SyntaxRange[] = [];
  const language = String(node.attrs.language ?? '').toLowerCase();
  if (!language || !syntax.registered(language)) return ranges;

  const tree = syntax.highlight(language, node.textContent);
  let offset = 0;
  const visit = (part: (typeof tree.children)[number], classes: string[]) => {
    if (part.type === 'text') {
      const end = offset + part.value.length;
      if (end > offset && classes.length) ranges.push({ from: offset, to: end, className: classes.join(' ') });
      offset = end;
    } else if (part.type === 'element') {
      const scopes = part.properties.className;
      const next = Array.isArray(scopes) ? [...classes, ...scopes.map(String)] : classes;
      for (const child of part.children) visit(child, next);
    }
  };
  for (const part of tree.children) visit(part, []);
  return ranges;
}

function createHighlightPlugin() {
  // ProseMirror 复用未编辑的节点。缓存块内偏移，移动或恢复节点时也能复用高亮结果。
  const cache = new WeakMap<DocumentNode, SyntaxRange[]>();
  function decorate(blocks: HighlightState['blocks'], kept?: Set<number>) {
    const decorations: Decoration[] = [];
    for (const [pos, node] of blocks) {
      if (kept?.has(pos)) continue;
      let ranges = cache.get(node);
      if (!ranges) {
        ranges = syntaxRanges(node);
        cache.set(node, ranges);
      }
      for (const { from, to, className } of ranges) {
        decorations.push(Decoration.inline(pos + 1 + from, pos + 1 + to, { class: className }));
      }
    }
    return decorations;
  }

  return new Plugin<HighlightState>({
    key: noteCodeHighlight,
    state: {
      init(_config, { doc }) {
        const blocks = codeBlocks(doc);
        return { blocks, decorations: DecorationSet.create(doc, decorate(blocks)) };
      },
      apply(tr, previous) {
        if (!tr.docChanged) return previous;
        const blocks = codeBlocks(tr.doc);
        const kept = new Set<number>();
        const obsolete: Decoration[] = [];
        for (const [pos, node] of previous.blocks) {
          const mapped = tr.mapping.mapResult(pos, 1);
          if (!mapped.deleted && blocks.get(mapped.pos) === node) kept.add(mapped.pos);
          else obsolete.push(...previous.decorations.find(pos + 1, pos + node.nodeSize - 1));
        }
        // 先移除已改动的块，再映射其他装饰。转换为段落时，旧高亮不会随文字保留。
        const decorations = previous.decorations.remove(obsolete).map(tr.mapping, tr.doc);
        return { blocks, decorations: decorations.add(tr.doc, decorate(blocks, kept)) };
      },
    },
    props: { decorations: state => noteCodeHighlight.getState(state)?.decorations },
    view(view) {
      let editable = view.editable;
      return { update(current) {
        if (current.editable === editable) return;
        editable = current.editable;
        for (const trigger of current.dom.querySelectorAll<HTMLButtonElement>('.note-code-language-trigger')) trigger.disabled = !editable;
        for (const input of current.dom.querySelectorAll<HTMLInputElement>('.note-code-title')) {
          input.readOnly = !editable;
          input.hidden = !editable && !input.value;
        }
      } };
    },
  });
}

function normalizeCodeTitle(value: string): string {
  return value.replace(/[\r\n`]/g, ' ').trim();
}

export const NoteCodeBlock = CodeBlock.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      title: { default: null },
    };
  },

  addKeyboardShortcuts() {
    return {
      ...this.parent?.(),
      // 代码块内 Cmd/Ctrl+A 优先全选当前代码块正文；已全选代码块时再次按下才放行全选整篇笔记。
      'Mod-a': () => {
        const { state } = this.editor;
        const { $from, $to } = state.selection;
        if ($from.parent.type.name !== this.name || !$from.sameParent($to)) return false;
        const from = $from.start();
        const to = $from.end();
        if (state.selection.from === from && state.selection.to === to && from < to) return false;
        return this.editor.commands.setTextSelection({ from, to });
      },
    };
  },

  renderMarkdown: (node, helpers) => {
    const code = helpers.renderChildren(node.content ?? []);
    let longest = 2;
    for (const run of code.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
    const fence = '`'.repeat(longest + 1);
    const language = String(node.attrs?.language ?? '').replace(/[\r\n`\s]/g, '');
    const title = normalizeCodeTitle(String(node.attrs?.title ?? ''));
    const titlePart = title ? `title="${title.replace(/([\\"])/g, '\\$1')}"` : '';
    const info = [language, titlePart].filter(Boolean).join(' ');
    return `${fence}${info}\n${code}\n${fence}`;
  },

  addProseMirrorPlugins() {
    return [...(this.parent?.() ?? []), createHighlightPlugin()];
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      const dom = document.createElement('div');
      dom.className = 'note-code-block';
      const card = document.createElement('div');
      card.className = 'note-code-card';
      const pre = document.createElement('pre');
      const contentDOM = document.createElement('code');
      pre.append(contentDOM);

      const tools = document.createElement('div');
      tools.className = 'note-code-tools';
      tools.contentEditable = 'false';

      // 左上角小标题输入框：只读模式下无标题时隐藏，有标题时以只读文本呈现。
      const titleInput = document.createElement('input');
      titleInput.type = 'text';
      titleInput.className = 'note-code-title';
      titleInput.placeholder = '添加标题';
      titleInput.maxLength = 120;
      titleInput.autocomplete = 'off';
      titleInput.spellcheck = false;
      titleInput.setAttribute('aria-label', '代码块标题');
      const showTitle = (value: string) => {
        if (document.activeElement !== titleInput) titleInput.value = value;
        titleInput.title = value;
        titleInput.readOnly = !editor.isEditable;
        titleInput.hidden = !editor.isEditable && !value;
      };
      showTitle(String(node.attrs.title ?? ''));
      let composingTitle = false;
      const commitTitle = () => {
        if (composingTitle) return;
        const pos = getPos();
        const next = normalizeCodeTitle(titleInput.value) || null;
        if (editor.isEditable && typeof pos === 'number' && next !== (node.attrs.title ?? null)) {
          editor.view.dispatch(editor.state.tr.setNodeAttribute(pos, 'title', next));
        }
      };
      titleInput.addEventListener('compositionstart', () => { composingTitle = true; });
      titleInput.addEventListener('compositionend', () => { composingTitle = false; commitTitle(); });
      titleInput.addEventListener('input', commitTitle);
      titleInput.addEventListener('blur', () => {
        commitTitle();
        titleInput.value = String(node.attrs.title ?? '');
      });
      titleInput.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) {
          event.preventDefault();
          commitTitle();
          const pos = getPos();
          if (typeof pos === 'number') {
            editor.commands.focus(pos + 1);
          } else {
            titleInput.blur();
          }
        } else if (event.key === 'Escape') {
          event.preventDefault();
          titleInput.blur();
        }
      });

      const picker = createLanguagePicker(language => {
        const pos = getPos();
        if (editor.isEditable && typeof pos === 'number') {
          editor.view.dispatch(editor.state.tr.setNodeAttribute(pos, 'language', language || null));
        }
        // 原文校验可能拒绝编辑，始终按当前节点回显。
        picker.show(String(node.attrs.language ?? ''));
      });
      picker.trigger.disabled = !editor.isEditable;
      picker.show(String(node.attrs.language ?? ''));

      const actions = document.createElement('div');
      actions.className = 'note-code-actions';
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'note-code-copy';
      copy.setAttribute('aria-label', '复制代码');
      copy.setAttribute('title', '复制代码');
      const copyIcon = iconSvg('copy');
      copyIcon.classList.add('note-code-icon-copy');
      const checkIcon = iconSvg('check');
      checkIcon.classList.add('note-code-icon-check');
      const copyLabel = document.createElement('span');
      copyLabel.textContent = '复制';
      copy.append(copyIcon, checkIcon, copyLabel);
      const feedback = document.createElement('span');
      feedback.className = 'note-code-feedback';
      feedback.setAttribute('role', 'status');
      let timer: number | undefined;
      let disposed = false;
      copy.onmousedown = event => event.preventDefault();
      copy.onclick = async () => {
        window.clearTimeout(timer);
        copy.disabled = true;
        copy.dataset.copied = '';
        feedback.textContent = '';
        const copied = await copyNoteText(node.textContent, copy);
        if (disposed) return;
        feedback.textContent = copied ? '已复制' : '复制失败，请重试';
        if (copied) copy.dataset.copied = 'true';
        copy.disabled = false;
        timer = window.setTimeout(() => {
          feedback.textContent = '';
          copy.dataset.copied = '';
        }, 2000);
      };
      actions.append(feedback, picker.root, copy);
      tools.append(titleInput, actions);
      card.append(tools, pre);
      dom.append(card);

      return {
        dom,
        contentDOM,
        update(next) {
          if (next.type !== node.type) return false;
          if (next.attrs.language !== node.attrs.language) picker.show(String(next.attrs.language ?? ''));
          if (next.attrs.title !== node.attrs.title) showTitle(String(next.attrs.title ?? ''));
          node = next;
          return true;
        },
        stopEvent: event => event.target instanceof Node && tools.contains(event.target) && !['dragover', 'drop', 'dragend'].includes(event.type),
        ignoreMutation: mutation => mutation.type !== 'selection' && !contentDOM.contains(mutation.target),
        destroy: () => { disposed = true; window.clearTimeout(timer); picker.close(false); },
      };
    };
  },
});
