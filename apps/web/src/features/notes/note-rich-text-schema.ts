import { Node, mergeAttributes } from '@tiptap/core';
import { ListItem } from '@tiptap/extension-list';
import { StarterKit } from '@tiptap/starter-kit';
import { NoteCodeBlock } from './note-code-block.js';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Markdown } from '@tiptap/markdown';
import { TableKit } from '@tiptap/extension-table';
import { TaskList } from '@tiptap/extension-task-list';
import { TaskItem } from '@tiptap/extension-task-item';
import { toggleNoteTextMark, type NoteBoundaryMarkName } from './note-text-formatting.js';

function encodeBoundarySpaces(text: string): string {
  const spaces = (value: string) => value.replace(/ /g, '&#32;').replace(/\t/g, '&#9;');
  let encoded = text.replace(/^[ \t]+/, spaces);
  const trailing = /[ \t]+$/.exec(encoded);
  if (trailing && trailing.index + trailing[0].length === encoded.length) {
    encoded = encoded.slice(0, trailing.index) + spaces(trailing[0]);
  }
  return encoded;
}

const TOGGLE_MARK_COMMAND: Record<NoteBoundaryMarkName, string> = {
  bold: 'toggleBold',
  italic: 'toggleItalic',
  strike: 'toggleStrike',
  code: 'toggleCode',
};

const NoteStarterKit = StarterKit.extend({
  addExtensions() {
    return (this.parent?.() ?? []).map(extension => {
      // 显式换行在段尾及空段落中也能回读；不依赖下一行必须有文字。
      if (extension.name === 'hardBreak') return extension.extend({ renderMarkdown: () => '<br />' });
      if (extension.name === 'heading') {
        return extension.extend({
          renderMarkdown: (node, helpers) => {
            const level = Number(node.attrs?.level ?? 1);
            const prefix = '#'.repeat(level);
            if (!node.content?.length) return `${prefix} `;
            // ATX 标题首尾空白及尾随 # 在解析时会被吞掉，序列化时保留字面内容。
            const text = helpers.renderChildren(node.content)
              .replace(/(^|[ \t])(#+)(?=[ \t]*$)/, '$1\\$2');
            return `${prefix} ${encodeBoundarySpaces(text)}`;
          },
        });
      }
      if (extension.name === 'bold' || extension.name === 'italic' || extension.name === 'strike' || extension.name === 'code') {
        const name = extension.name as NoteBoundaryMarkName;
        return extension.extend({ addCommands() {
          return { ...this.parent?.(), [TOGGLE_MARK_COMMAND[name]]: () => toggleNoteTextMark(name) };
        } });
      }
      return extension;
    });
  },
});

const NoteImageUpload = Node.create({
  name: 'noteImageUpload', group: 'inline', inline: true, atom: true,
  addAttributes: () => ({ id: { default: '' }, alt: { default: '' } }),
  parseHTML: () => [],
  renderHTML: () => ['span', { 'data-note-upload': '', class: 'note-image-placeholder' }, '图片上传中…'],
  renderMarkdown: () => '',
});
const NoteImage = Node.create({
  name: 'noteImage', group: 'inline', inline: true, atom: true,
  addAttributes: () => ({ src: { default: '' }, alt: { default: '' }, title: { default: null } }),
  parseHTML: () => [{ tag: 'span[data-note-image]' }],
  renderHTML: ({ node }) => ['span', { 'data-note-image': '', class: 'note-image-placeholder', role: 'img', 'aria-label': `图片：${String(node.attrs.alt)}` }, `图片 · ${String(node.attrs.alt || '未命名')}`],
  renderMarkdown: node => `![${String(node.attrs?.alt ?? '').replace(/[\\\[\]]/g, '\\$&')}](${String(node.attrs?.src ?? '').replace(/[()\s]/g, character => encodeURIComponent(character))}${node.attrs?.title ? ` "${String(node.attrs.title).replace(/["\\]/g, '\\$&')}"` : ''})`,
});
function rawMarkdown(inline: boolean) {
  return Node.create({
    name: inline ? 'noteRawInline' : 'noteRawBlock', group: inline ? 'inline' : 'block', inline, atom: true,
    addAttributes: () => ({ source: { default: '' } }),
    parseHTML: () => [{ tag: inline ? 'span[data-note-raw]' : 'pre[data-note-raw]' }],
    renderHTML: ({ node, HTMLAttributes }) => [inline ? 'span' : 'pre', mergeAttributes(HTMLAttributes, { 'data-note-raw': '', class: 'note-raw-markdown', title: '保留的 Markdown 原文' }), String(node.attrs.source)],
    renderMarkdown: node => String(node.attrs?.source ?? ''),
  });
}
export const noteRichTextExtensions = [
  NoteStarterKit.configure({ paragraph: false, codeBlock: false, listItem: false, underline: false, trailingNode: false, link: { openOnClick: false, autolink: false, linkOnPaste: false, HTMLAttributes: { target: null, rel: 'noopener noreferrer' } } }),
  Paragraph.extend({ renderMarkdown: (node, helpers) => {
    if (!node.content?.length) return '&nbsp;';
    // 文本节点中的块级符号尚未触发输入规则时，必须作为字面文字保存。
    const text = helpers.renderChildren(node.content)
      .replace(/^([ \t]{0,3})(#{1,6}|[>+\-])(?=[ \t]|$)/gm, '$1\\$2')
      .replace(/^([ \t]{0,3}\d{1,9})([.)])(?=[ \t]|$)/gm, '$1\\$2')
      .replace(/^([ \t]{0,3})(=+|-+)(?=[ \t]*$)/gm, '$1\\$2');
    return encodeBoundarySpaces(text);
  } }),
  NoteCodeBlock,
  ListItem.extend({
    content: 'block+',
    renderMarkdown: (node, helpers, context) => {
      const start = Number((context?.meta?.parentAttrs as { start?: number } | undefined)?.start ?? 1);
      const prefix = context?.parentType === 'orderedList' ? `${start + (context.index ?? 0)}. ` : '- ';
      const indent = ' '.repeat(prefix.length);
      const children = node.content ?? [];
      if (!children.length) return prefix;
      const parts: string[] = [];
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        const rendered = helpers.renderChild ? helpers.renderChild(child, i) : helpers.renderChildren([child]);
        const lines = rendered.split('\n');
        if (i === 0) {
          // 首块多行内容（如围栏代码块）的后续非空行同样需要按列表标记宽度缩进。
          parts.push(lines.map((line, lineIndex) => lineIndex === 0 ? `${prefix}${line}` : (line ? `${indent}${line}` : '')).join('\n'));
        } else {
          const isNestedList = child.type === 'bulletList' || child.type === 'orderedList' || child.type === 'taskList';
          const indented = lines.map(line => (line ? `${indent}${line}` : '')).join('\n');
          parts.push((isNestedList ? '\n' : '\n\n') + indented);
        }
      }
      return parts.join('');
    },
  }),
  Markdown, TableKit.configure({ table: { resizable: false } }), TaskList, TaskItem.extend({ content: 'block+' }).configure({ nested: true }), NoteImage, NoteImageUpload, rawMarkdown(false), rawMarkdown(true),
];
