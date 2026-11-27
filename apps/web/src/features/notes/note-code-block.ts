import { CodeBlock } from '@tiptap/extension-code-block';
import type { Node as DocumentNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { common, createLowlight } from 'lowlight';
import { copyNoteText } from './note-clipboard.js';

const syntax = createLowlight(common);
const languages = syntax.listLanguages().sort();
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
        for (const select of current.dom.querySelectorAll<HTMLSelectElement>('.note-code-language')) select.disabled = !editable;
      } };
    },
  });
}

export const NoteCodeBlock = CodeBlock.extend({
  renderMarkdown: (node, helpers) => {
    const code = helpers.renderChildren(node.content ?? []);
    let longest = 2;
    for (const run of code.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
    const fence = '`'.repeat(longest + 1);
    return `${fence}${String(node.attrs?.language ?? '').replace(/[\r\n`]/g, '')}\n${code}\n${fence}`;
  },

  addProseMirrorPlugins() {
    return [...(this.parent?.() ?? []), createHighlightPlugin()];
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      const dom = document.createElement('div');
      dom.className = 'note-code-block';
      const pre = document.createElement('pre');
      const contentDOM = document.createElement('code');
      pre.append(contentDOM);

      const tools = document.createElement('div');
      tools.className = 'note-code-tools';
      tools.contentEditable = 'false';
      const select = document.createElement('select');
      select.className = 'note-code-language';
      select.setAttribute('aria-label', '代码语言');
      select.disabled = !editor.isEditable;
      select.add(new Option('纯文本', ''));
      for (const language of languages) select.add(new Option(language, language));
      // 保留旧围栏的语言标记，允许用户主动换成已支持的语言或纯文本。
      const original = new Option('');
      original.hidden = true;
      original.disabled = true;
      const showLanguage = (language: string) => {
        if (language && !languages.includes(language)) {
          original.text = original.value = language;
          select.add(original);
        } else original.remove();
        select.value = language;
      };
      showLanguage(String(node.attrs.language ?? ''));
      select.onchange = () => {
        const pos = getPos();
        if (editor.isEditable && typeof pos === 'number') {
          editor.view.dispatch(editor.state.tr.setNodeAttribute(pos, 'language', select.value || null));
        }
        // 原文校验可能拒绝编辑，始终按当前节点回显。
        showLanguage(String(node.attrs.language ?? ''));
      };

      const copy = document.createElement('button');
      copy.type = 'button';
      copy.textContent = '复制';
      copy.setAttribute('aria-label', '复制代码');
      const feedback = document.createElement('span');
      feedback.setAttribute('role', 'status');
      let timer: number | undefined;
      let disposed = false;
      copy.onmousedown = event => event.preventDefault();
      copy.onclick = async () => {
        window.clearTimeout(timer);
        copy.disabled = true;
        feedback.textContent = '';
        const copied = await copyNoteText(node.textContent, copy);
        if (disposed) return;
        feedback.textContent = copied ? '已复制' : '复制失败，请重试';
        copy.disabled = false;
        timer = window.setTimeout(() => { feedback.textContent = ''; }, 2000);
      };
      tools.append(feedback, select, copy);
      dom.append(tools, pre);

      return {
        dom,
        contentDOM,
        update(next) {
          if (next.type !== node.type) return false;
          if (next.attrs.language !== node.attrs.language) showLanguage(String(next.attrs.language ?? ''));
          node = next;
          return true;
        },
        stopEvent: event => event.target instanceof Node && tools.contains(event.target) && !['dragover', 'drop', 'dragend'].includes(event.type),
        ignoreMutation: mutation => mutation.type !== 'selection' && !contentDOM.contains(mutation.target),
        destroy: () => { disposed = true; window.clearTimeout(timer); },
      };
    };
  },
});
