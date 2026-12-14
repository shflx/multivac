export interface MemoChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export interface ParsedMemo {
  checklist: MemoChecklistItem[];
  note: string;
}

const CHECKLIST_LINE = /^- \[([ xX])\] (.*)$/;

let nextItemId = 1;
export function newChecklistItemId(): string {
  return `memo-item-${nextItemId++}`;
}

/**
 * 将便签纯文本解析为「子项清单 + 自由笔记」两部分。
 * 约定：顶部连续的 `- [ ] ` / `- [x] ` 行作为子项，其后跳过至多一个分隔空行，其余原文作为笔记。
 */
export function parseMemoContent(raw: string | null | undefined): ParsedMemo {
  if (!raw) return { checklist: [], note: '' };
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const checklist: MemoChecklistItem[] = [];
  let index = 0;

  while (index < lines.length) {
    const match = CHECKLIST_LINE.exec(lines[index]!);
    if (!match) break;
    checklist.push({
      id: newChecklistItemId(),
      done: match[1]!.toLowerCase() === 'x',
      text: match[2]!,
    });
    index++;
  }

  // 子项与笔记之间默认用一个空行分隔，解析时去掉这一行避免反复保存产生多余空行。
  if (checklist.length > 0 && index < lines.length && lines[index] === '') {
    index++;
  }

  return {
    checklist,
    note: lines.slice(index).join('\n'),
  };
}

/**
 * 将「子项清单 + 自由笔记」序列化回后端 memo 字符串；两者均为空时返回 null。
 */
export function serializeMemoContent(checklist: readonly MemoChecklistItem[], note: string): string | null {
  const validItems = checklist
    .map(item => ({ ...item, text: item.text.replace(/\r?\n/g, ' ').trim() }))
    .filter(item => item.text.length > 0);

  const checklistBlock = validItems
    .map(item => `- [${item.done ? 'x' : ' '}] ${item.text}`)
    .join('\n');

  const hasNote = note.trim().length > 0;
  if (!checklistBlock && !hasNote) return null;
  if (!checklistBlock) return note;
  if (!hasNote) return checklistBlock;
  return `${checklistBlock}\n\n${note}`;
}

export function memoPreview(text: string): string {
  const chars = Array.from(text);
  return chars.length > 120 ? `${chars.slice(0, 120).join('')}…` : text;
}
