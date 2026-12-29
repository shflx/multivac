import { Type, type Static, type TSchema } from 'typebox';
import { Check } from 'typebox/value';
import { DailyDraftSchema } from '@multivac/contracts';

// 标题编辑到一半时允许为空，不能直接用提交契约丢弃整份草稿。
const editable = Type.Object({ ...DailyDraftSchema.properties, title: Type.String() }, { additionalProperties: false });
const previewRow = Type.Object({
  id: Type.Integer(), item: editable, review: Type.Array(Type.Union([Type.Literal('quote'), Type.Literal('date'), Type.Literal('deadline')])),
  selected: Type.Boolean(), editing: Type.Boolean(), projectEdited: Type.Optional(Type.Boolean()),
  quote: Type.Optional(Type.String()), deadlineDate: Type.Optional(Type.String()), deadlineTime: Type.String(),
});
export const entrySchema = Type.Object({
  text: Type.String(), patch: Type.Partial(editable),
  preview: Type.Union([Type.Null(), Type.Object({ rows: Type.Array(previewRow), skipped: Type.Integer() })]),
});
export type PreviewDraft = NonNullable<Static<typeof entrySchema>['preview']>;
export const memoSchema = Type.Object({
  draft: editable, note: Type.String(), newItemText: Type.String(),
  checklist: Type.Array(Type.Object({ done: Type.Boolean(), text: Type.String() })),
});

type StoragePort = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** 一个对象保留一份未决草稿。基线不符时仅供核对，迟到的成功回调也不能删除其他实例的新文字。 */
export function openDailyDraft<S extends TSchema>(storage: StoragePort | null, object: string, baseline: string, schema: S) {
  const key = `daily:${object}`;
  let raw = storage?.getItem(key) ?? null;
  let value: Static<S> | null = null;
  let conflict = false;
  if (raw !== null) {
    try {
      const record = JSON.parse(raw) as { baseline: unknown; value: unknown };
      if (typeof record.baseline === 'string' && Check(schema, record.value)) {
        value = record.value as Static<S>;
        conflict = record.baseline !== baseline;
      }
    } catch { /* 损坏的数据不能进入编辑器。 */ }
  }
  function current() { return !storage || storage.getItem(key) === raw; }
  function clear() {
    if (storage && raw !== null && current()) {
      storage.removeItem(key);
      raw = null;
    }
  }
  function save(next: Static<S> | null, version = baseline) {
    if (!storage || conflict || !current()) return;
    if (next === null) { clear(); return; }
    const encoded = JSON.stringify({ baseline: version, value: next });
    if (encoded !== raw) storage.setItem(key, encoded);
    raw = encoded;
  }
  return { value, conflict, current, save, clear };
}
