import type { DailyReferenceLabel } from '@multivac/contracts';

export interface DailyTrigger { start: number; end: number; query: string }
interface DailyTriggerInput { value: string; selectionStart: number; selectionEnd: number }
export interface DailyTriggerReplacement { text: string; caret: number }

export function advanceDailyTrigger(current: DailyTrigger | null, before: string, after: string, caret: number, insertedHash: boolean): DailyTrigger | null {
  if (insertedHash && after[caret - 1] === '#') return { start: caret - 1, end: caret, query: '' };
  if (!current || caret <= current.start || after.slice(0, current.start + 1) !== before.slice(0, current.start + 1) || after.slice(caret) !== before.slice(current.end)) return null;
  const query = after.slice(current.start + 1, caret);
  return query.includes('\n') ? null : { start: current.start, end: caret, query };
}

export function dailyTriggerAtSelection(trigger: DailyTrigger, input: DailyTriggerInput): boolean {
  return input.selectionStart === trigger.end && input.selectionEnd === trigger.end &&
    input.value.slice(trigger.start, trigger.end) === `#${trigger.query}`;
}

export function consumeDailyTrigger(input: DailyTriggerInput, trigger: DailyTrigger): DailyTriggerReplacement | null {
  if (!dailyTriggerAtSelection(trigger, input)) return null;
  return { text: input.value.slice(0, trigger.start) + input.value.slice(trigger.end), caret: trigger.start };
}

export function dailyMatches(items: readonly DailyReferenceLabel[], selected: readonly DailyReferenceLabel[], query: string) {
  const filter = query.trim().toLocaleLowerCase();
  return items.filter(item => !selected.some(label => label.id === item.id) && item.title.toLocaleLowerCase().includes(filter));
}
