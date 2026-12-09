import type { DailyReferenceLabel } from '@multivac/contracts';

export interface DailyTrigger { start: number; end: number; query: string }

export function advanceDailyTrigger(current: DailyTrigger | null, before: string, after: string, caret: number, insertedHash: boolean): DailyTrigger | null {
  if (insertedHash && after[caret - 1] === '#') return { start: caret - 1, end: caret, query: '' };
  if (!current || caret <= current.start || after.slice(0, current.start + 1) !== before.slice(0, current.start + 1) || after.slice(caret) !== before.slice(current.end)) return null;
  const query = after.slice(current.start + 1, caret);
  return query.includes('\n') ? null : { start: current.start, end: caret, query };
}

export function dailyTriggerAtSelection(trigger: DailyTrigger, input: { value: string; selectionStart: number; selectionEnd: number }): boolean {
  return input.selectionStart === trigger.end && input.selectionEnd === trigger.end &&
    input.value.slice(trigger.start, trigger.end) === `#${trigger.query}`;
}

export function removeDailyTrigger(draft: string, trigger: DailyTrigger): string {
  return draft.slice(0, trigger.start) + draft.slice(trigger.end);
}

export function dailyMatches(items: readonly DailyReferenceLabel[], selected: readonly DailyReferenceLabel[], query: string) {
  const filter = query.trim().toLocaleLowerCase();
  return items.filter(item => !selected.some(label => label.id === item.id) && item.title.toLocaleLowerCase().includes(filter));
}
