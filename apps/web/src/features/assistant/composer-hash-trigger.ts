export interface ComposerHashTrigger { start: number; end: number; query: string }
interface ComposerHashTriggerInput { value: string; selectionStart: number; selectionEnd: number }
export interface ComposerHashTriggerReplacement { text: string; caret: number }

export function advanceComposerHashTrigger(current: ComposerHashTrigger | null, before: string, after: string, caret: number, insertedHash: boolean): ComposerHashTrigger | null {
  if (insertedHash && after[caret - 1] === '#') return { start: caret - 1, end: caret, query: '' };
  if (!current || caret <= current.start || after.slice(0, current.start + 1) !== before.slice(0, current.start + 1) || after.slice(caret) !== before.slice(current.end)) return null;
  const query = after.slice(current.start + 1, caret);
  return query.includes('\n') ? null : { start: current.start, end: caret, query };
}

export function hashTriggerAtSelection(trigger: ComposerHashTrigger, input: ComposerHashTriggerInput): boolean {
  return input.selectionStart === trigger.end && input.selectionEnd === trigger.end &&
    input.value.slice(trigger.start, trigger.end) === `#${trigger.query}`;
}

export function consumeComposerHashTrigger(input: ComposerHashTriggerInput, trigger: ComposerHashTrigger): ComposerHashTriggerReplacement | null {
  if (!hashTriggerAtSelection(trigger, input)) return null;
  return { text: input.value.slice(0, trigger.start) + input.value.slice(trigger.end), caret: trigger.start };
}
