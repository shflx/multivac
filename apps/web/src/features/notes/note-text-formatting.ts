import type { Command } from '@tiptap/core';
import { toggleMark } from '@tiptap/pm/commands';
import type { Mark, Node as DocumentNode } from '@tiptap/pm/model';
import { EditorState, type Transaction } from '@tiptap/pm/state';

export type NoteBoundaryMarkName = 'bold' | 'italic' | 'strike' | 'code';

const BOUNDARY_MARK_NAMES = new Set<string>(['bold', 'italic', 'strike', 'code']);

/** 与 Markdown 定界符一致：选区边界空白保留为正文，只格式化其中的文字。 */
export function toggleNoteTextMark(name: NoteBoundaryMarkName): Command {
  return ({ state, dispatch }) => {
    const { from, to, empty } = state.selection;
    // 纯空白选区没有可放入格式定界符的文字；保持原文和选区。
    if (!empty && !state.doc.textBetween(from, to, '\n', '\ufffc').trim()) return true;
    return toggleMark(state.schema.marks[name]!)(state, dispatch);
  };
}

interface MarkTrim {
  from: number;
  to: number;
  mark: Mark;
}

/** 找出所有落在行内格式首尾或纯空白区间上的定界符敏感 mark，供同步剥离。 */
function collectBoundaryMarkTrims(doc: DocumentNode): MarkTrim[] {
  const trims: MarkTrim[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock || node.type.name === 'codeBlock') return;
    const base = pos + 1;
    const segments: Array<{ from: number; to: number; text: string; marks: readonly Mark[] }> = [];
    let offset = 0;
    node.forEach(child => {
      if (child.isText && child.text) {
        segments.push({ from: base + offset, to: base + offset + child.nodeSize, text: child.text, marks: child.marks });
      } else {
        // 非文本行内节点（如软换行、图片）作为分隔边界，避免跨节点误判。
        segments.push({ from: base + offset, to: base + offset + child.nodeSize, text: '', marks: [] });
      }
      offset += child.nodeSize;
    });

    const markTypes = new Map<string, Mark>();
    for (const seg of segments) {
      for (const mark of seg.marks) {
        if (BOUNDARY_MARK_NAMES.has(mark.type.name) && !markTypes.has(mark.type.name)) {
          markTypes.set(mark.type.name, mark);
        }
      }
    }

    for (const [name, mark] of markTypes) {
      let index = 0;
      while (index < segments.length) {
        if (!segments[index]!.text || !segments[index]!.marks.some(m => m.type.name === name)) {
          index++;
          continue;
        }
        let end = index;
        let combined = '';
        while (end < segments.length && segments[end]!.text && segments[end]!.marks.some(m => m.type.name === name)) {
          combined += segments[end]!.text;
          end++;
        }
        const runFrom = segments[index]!.from;
        const runTo = segments[end - 1]!.to;
        const leading = /^\s+/.exec(combined)?.[0].length ?? 0;
        const trailing = /\s+$/.exec(combined)?.[0].length ?? 0;
        if (leading >= combined.length) {
          trims.push({ from: runFrom, to: runTo, mark });
        } else {
          if (leading > 0) trims.push({ from: runFrom, to: runFrom + leading, mark });
          if (trailing > 0) trims.push({ from: runTo - trailing, to: runTo, mark });
        }
        index = end;
      }
    }
    return false;
  });
  return trims;
}

/** 预览剥离边界空白 mark 后的文档，供事务校验阶段核对无损转换。 */
export function normalizeNoteMarkDoc(doc: DocumentNode): DocumentNode {
  const trims = collectBoundaryMarkTrims(doc);
  if (!trims.length) return doc;
  const tr = EditorState.create({ doc }).tr;
  for (const trim of trims) tr.removeMark(trim.from, trim.to, trim.mark.type);
  return tr.doc;
}

/** 在同一同步周期内剥离格式边界空白上的 mark，并在末尾打空格时保留后续输入的格式。 */
export function normalizeNoteMarkTransaction(state: EditorState): Transaction | null {
  const trims = collectBoundaryMarkTrims(state.doc);
  if (!trims.length) return null;
  const tr = state.tr;
  const { selection } = state;
  // 若光标正好停在被剥离的尾随空白末尾（如粗体末尾刚敲空格），保留原格式以便继续输入下一词。
  const keepMarks = selection.empty
    ? trims.filter(trim => trim.to === selection.from).map(trim => trim.mark)
    : [];
  for (const trim of trims) tr.removeMark(trim.from, trim.to, trim.mark.type);
  if (keepMarks.length) {
    const baseMarks = state.storedMarks ?? selection.$from.marks();
    const merged = [...baseMarks];
    for (const mark of keepMarks) {
      if (!merged.some(existing => existing.type === mark.type)) merged.push(mark);
    }
    tr.setStoredMarks(merged);
  }
  return tr;
}
