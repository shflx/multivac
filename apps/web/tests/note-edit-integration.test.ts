import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Editor, getSchema } from '@tiptap/core';
import { history } from '@tiptap/pm/history';
import { Plugin } from '@tiptap/pm/state';
import { noteRichTextExtensions } from '../src/features/notes/note-rich-text-schema.js';
import { parseNoteMarkdown } from '../src/features/notes/note-markdown.js';
import { prepareNoteEdit, noteEditorErrors, type NoteEditorErrors } from '../src/features/notes/note-edit-protection.js';
import { insertPastedCodeBlockTransaction, normalizeNoteMarkDoc, normalizeNoteMarkTransaction } from '../src/features/notes/note-text-formatting.js';

const schema = getSchema(noteRichTextExtensions);

// 使用真实 Tiptap 命令，但不挂载 DOM；此测试不能替代浏览器编辑和焦点验证。
test('Tiptap 注册的格式及软换行命令经过转换保护仍可连续编辑与撤销重做', () => {
  for (const mark of ['bold', 'italic'] as const) {
    let markdown = parseNoteMarkdown('前  选中文字  后\n\n\n末段 **保持**。 \n', schema);
    let errors: NoteEditorErrors = { editing: { kind: 'conversion', message: '旧转换错误' }, save: '原保存错误' };
    const editor = new Editor({ element: null, extensions: noteRichTextExtensions, content: markdown.doc.toJSON(), onUpdate({ editor }) {
      const result = prepareNoteEdit(markdown, editor.state.doc, content => editor.markdown!.serialize(content));
      assert.equal(result.ok, true);
      if (result.ok) markdown = result.markdown;
      errors = noteEditorErrors(errors, { type: 'edit-accepted' });
      assert.ok(parseNoteMarkdown(markdown.source, editor.schema).doc.eq(editor.state.doc));
    } });
    markdown = parseNoteMarkdown(markdown.source, editor.schema);
    editor.registerPlugin(history());
    try {
      editor.commands.setTextSelection({ from: 2, to: 10 });
      assert.ok(mark === 'bold' ? editor.commands.toggleBold() : editor.commands.toggleItalic());
      assert.equal(editor.state.selection.from, 2); assert.equal(editor.state.selection.to, 10);
      assert.equal(errors.editing, null); assert.equal(errors.save, '原保存错误');
      const formatted = editor.state.doc;
      assert.ok(editor.commands.undo()); assert.equal(markdown.source, '前  选中文字  后\n\n\n末段 **保持**。 \n');
      assert.ok(editor.commands.redo()); assert.ok(editor.state.doc.eq(formatted));
      // 在有格式的文字后加入换行；原格式和后续输入均保留。
      editor.commands.setTextSelection(8);
      assert.ok(editor.commands.setHardBreak());
      editor.commands.command(({ tr }) => { tr.insertText('继续'); return true; });
      assert.ok(editor.state.doc.textContent.includes('继续'));
      assert.ok(markdown.source.includes('<br />'));
      assert.ok(markdown.source.endsWith('\n\n\n末段 **保持**。 \n'));
    } finally { editor.destroy(); }
  }
});

test('行内格式末尾打空格和删除残留空白自动规范化，不报错且继续输入保持原格式', () => {
  for (const [mark, initial] of [
    ['bold', '**Hello**'],
    ['italic', '*Hello*'],
    ['strike', '~~Hello~~'],
    ['code', '`Hello`'],
  ] as const) {
    let markdown = parseNoteMarkdown(initial, schema);
    let refused = 0;
    const editor = new Editor({
      element: null,
      extensions: noteRichTextExtensions,
      content: markdown.doc.toJSON(),
      onUpdate({ editor }) {
        const result = prepareNoteEdit(markdown, editor.state.doc, content => editor.markdown!.serialize(content));
        assert.equal(result.ok, true);
        if (result.ok) markdown = result.markdown;
        assert.ok(parseNoteMarkdown(markdown.source, editor.schema).doc.eq(editor.state.doc));
      },
    });
    markdown = parseNoteMarkdown(markdown.source, editor.schema);
    editor.registerPlugin(history());
    editor.registerPlugin(new Plugin({
      filterTransaction(transaction) {
        if (!transaction.docChanged) return true;
        const result = prepareNoteEdit(markdown, normalizeNoteMarkDoc(transaction.doc), content => editor.markdown!.serialize(content));
        if (!result.ok) { refused++; return false; }
        return true;
      },
      appendTransaction(transactions, _oldState, newState) {
        if (!transactions.some(tr => tr.docChanged)) return null;
        return normalizeNoteMarkTransaction(newState);
      },
    }));
    try {
      // 在格式词末尾敲空格：不报错，空格被剥离格式，且 storedMarks 仍保留原格式。
      editor.commands.setTextSelection(6);
      editor.commands.command(({ tr }) => { tr.insertText(' '); return true; });
      assert.equal(refused, 0);
      assert.equal(editor.state.doc.textContent, 'Hello ');
      assert.ok((editor.state.storedMarks ?? []).some(m => m.type.name === mark));
      // 继续输入下一个词仍带有原格式。
      editor.commands.command(({ tr }) => { tr.insertText('world'); return true; });
      assert.equal(refused, 0);
      assert.equal(editor.state.doc.textContent, 'Hello world');
      const markedTexts: string[] = [];
      editor.state.doc.descendants(node => {
        if (node.isText && node.marks.some(m => m.type.name === mark)) markedTexts.push(node.text!);
      });
      assert.deepEqual(markedTexts, ['Hello', 'world']);
      // 删除导致只剩尾随空白或纯空白时也自动剥离格式，不报错。
      editor.commands.command(({ tr }) => { tr.delete(7, 12); return true; });
      assert.equal(refused, 0);
      assert.equal(editor.state.doc.textContent, 'Hello ');
      // 撤销能回退上一步且不触发报错。
      assert.ok(editor.commands.undo());
      assert.equal(refused, 0);
    } finally { editor.destroy(); }
  }
});

test('列表项开头粘贴围栏代码块作为独立代码块插入，缩进正确且一次撤销恢复原文', () => {
  const fenced = '```ts\nconst a = 1;\n\nconst b = 2;\n```';
  for (const initial of ['- 一项', '1. 一项']) {
    let markdown = parseNoteMarkdown(initial, schema);
    let refused = 0;
    const editor = new Editor({
      element: null,
      extensions: noteRichTextExtensions,
      content: markdown.doc.toJSON(),
      onUpdate({ editor }) {
        const result = prepareNoteEdit(markdown, editor.state.doc, content => editor.markdown!.serialize(content));
        assert.equal(result.ok, true);
        if (result.ok) markdown = result.markdown;
        assert.ok(parseNoteMarkdown(markdown.source, editor.schema).doc.eq(editor.state.doc));
      },
    });
    markdown = parseNoteMarkdown(markdown.source, editor.schema);
    editor.registerPlugin(history());
    editor.registerPlugin(new Plugin({
      filterTransaction(transaction) {
        if (!transaction.docChanged) return true;
        const result = prepareNoteEdit(markdown, normalizeNoteMarkDoc(transaction.doc), content => editor.markdown!.serialize(content));
        if (!result.ok) { refused++; return false; }
        return true;
      },
    }));
    try {
      let itemStart = 0;
      editor.state.doc.descendants((node, pos) => { if (node.isText && node.text === '一项') itemStart = pos; });
      editor.commands.setTextSelection(itemStart);
      const pasted = parseNoteMarkdown(fenced, editor.schema);
      const tr = insertPastedCodeBlockTransaction(editor.state, pasted.doc.firstChild!);
      assert.ok(tr);
      editor.view.dispatch(tr);
      assert.equal(refused, 0);
      // 同一列表项内代码块排在「一项」之前，保存重开后语言、多行内容和原列表文字均保留。
      const reopened = parseNoteMarkdown(markdown.source, editor.schema);
      assert.ok(reopened.doc.eq(editor.state.doc));
      const listItem = reopened.doc.firstChild?.firstChild;
      assert.equal(listItem?.type.name, 'listItem');
      assert.equal(listItem?.childCount, 2);
      assert.equal(listItem?.child(0).type.name, 'codeBlock');
      assert.equal(listItem?.child(0).attrs.language, 'ts');
      assert.equal(listItem?.child(0).textContent, 'const a = 1;\n\nconst b = 2;');
      assert.equal(listItem?.child(1).type.name, 'paragraph');
      assert.equal(listItem?.child(1).textContent, '一项');
      // 一次撤销撤回整次粘贴，恢复原列表。
      assert.ok(editor.commands.undo());
      assert.equal(refused, 0);
      assert.equal(markdown.source, initial);
    } finally { editor.destroy(); }
  }
});
