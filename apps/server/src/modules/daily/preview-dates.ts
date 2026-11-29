import { shiftDailyDate, validDailyDate, type DailyPreviewResult } from '@multivac/contracts';

const weekdays = '一二三四五六日';
const dayOffsets = new Map([
  ['前天', -2], ['昨天', -1], ['昨日', -1], ['今天', 0], ['今日', 0], ['当天', 0],
  ['明天', 1], ['明日', 1], ['次日', 1], ['后天', 2], ['大后天', 3],
]);
const week = /^([上本这下]?)(?:周|星期|礼拜)([一二三四五六日天])$/u;
const relative = /大后天|前天|昨天|昨日|今天|今日|当天|明天|明日|次日|后天|(?:[上本这下]?(?:周|星期|礼拜)[一二三四五六日天]|[上本这下](?:周|星期|礼拜|个?月)|月底|下月|上月|[过再等][一二两三四五六七八九十\d]+天|[一二两三四五六七八九十\d]+(?:天|周)后)/gu;

const stamp = /^(?:[^\s:：\[【]{1,24}\s+)?[\[【]?(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?=$|[\]】]|[T \t]+\d{1,2}:\d{2}(?!\d)|\s+[^\n:：]{1,24}[:：])/u;
const dateDivider = /^[\[【]?\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?[\]】]?$/u;
const undatedStamp = /^(?:[^\s:：\[【]{1,24}\s+\d{1,2}:\d{2}(?=$|\s*[:：])|[\[【]\d{1,2}:\d{2}[\]】]|\d{1,2}:\d{2}(?=$|\s+[^\n:：]{1,24}[:：]))/u;
const partialStamp = /^(?:[^\s:：\[【]{1,24}\s+)?[\[【]?\d{1,2}(?:[-/.]\d{1,2}|月\s*\d{1,2}\s*日)(?=$|[\]】]|\s+\d{1,2}:\d{2})/u;
const speaker = /^@?[\p{L}\p{N}_·]{1,24}[:：]/u;

type Message = { start: number; date: string | null };

export function previewMessages(text: string) {
  const messages: Message[] = [];
  const lines = [...text.matchAll(/[^\r\n]+/g)];
  let dividerDate: string | null = null;
  const hasSpeakers = lines.filter(line => speaker.test(line[0].trim())).length > 1;
  for (const line of lines) {
    const value = line[0].trim();
    const match = stamp.exec(value);
    if (match) {
      const date = `${match[1]}-${match[2]!.padStart(2, '0')}-${match[3]!.padStart(2, '0')}`;
      const validDate = validDailyDate(date) ? date : null;
      // 独立日期分隔行适用于后续只有钟点或发言者的消息。单条消息时间戳不向后继承。
      dividerDate = dateDivider.test(value) ? validDate : null;
      messages.push({ start: line.index, date: validDate });
    } else if (partialStamp.test(value)) {
      dividerDate = null;
      messages.push({ start: line.index, date: null });
    } else if (undatedStamp.test(value) || (hasSpeakers && speaker.test(value))) {
      messages.push({ start: line.index, date: dividerDate });
    }
  }
  return messages;
}

function relativeDates(text: string) {
  return [...new Set(text.match(relative) ?? [])];
}

function relativeBase(text: string, quote: string | null, messages: readonly Message[], today: string, historicalChat: boolean) {
  if (!messages.length) return historicalChat ? null : today;
  if (!quote) return null;

  let base: string | null = null;
  let message = -1;
  // 每个原文命中都必须落在单条有日期的消息里，且日期一致。
  for (let start = text.indexOf(quote); start >= 0; start = text.indexOf(quote, start + 1)) {
    while (messages[message + 1] && messages[message + 1]!.start <= start) message++;
    const date = messages[message]?.date;
    const next = messages[message + 1]?.start ?? text.length;
    if (!date || start + quote.length > next || (base && base !== date)) return null;
    base = date;
  }
  return base;
}

function resolveRelativeDate(base: string | null, expression: string) {
  if (!base) return null;
  const days = dayOffsets.get(expression);
  if (days !== undefined) return checkedShift(base, days);
  const match = week.exec(expression);
  if (!match) return null;
  const [, direction, day] = match;
  const target = weekdays.indexOf(day === '天' ? '日' : day!);
  const current = (new Date(`${base}T00:00:00Z`).getUTCDay() + 6) % 7;
  // 以周一为每周第一天。无前缀的星期取从基准日开始的最近一天。
  const delta = target - current;
  const offset = direction === '下' ? 7 : direction === '上' ? -7 : direction ? 0 : (delta < 0 ? 7 : 0);
  return checkedShift(base, delta + offset);
}

function checkedShift(base: string, days: number) {
  const date = shiftDailyDate(base, days);
  return validDailyDate(date) ? date : null;
}

const checkedDate = (value: unknown) => typeof value === 'string' && validDailyDate(value) ? value : null;
const checkedTime = (value: unknown) => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value) ? value : null;

type DateFields = {
  date?: unknown; deadline?: unknown; quote?: unknown;
  dateText?: string | null; deadlineDateText?: string | null; historicalChat?: boolean;
};

export function previewDates(fields: DateFields, input: { text: string; fallbackDate: string | null },
  original: string | null, messages: readonly Message[], today: string) {
  const review: DailyPreviewResult['items'][number]['review'] = [];
  const cues = relativeDates(original ?? (typeof fields.quote === 'string' ? fields.quote : ''));
  const unverifiedDate = !original && (messages.length > 0 || fields.historicalChat) && relativeDates(input.text).length > 0;
  const base = relativeBase(input.text, original, messages, today, fields.historicalChat === true);
  const hasDeadline = fields.deadline != null || !!fields.deadlineDateText;
  const rawDeadline = typeof fields.deadline === 'object' && fields.deadline !== null ? fields.deadline as Record<string, unknown> : {};
  const time = checkedTime(rawDeadline.time);

  function relativeValue(expression: string | null | undefined, other: string | null | undefined) {
    const candidates = cues.filter(cue => cue !== other || cue === expression);
    if (expression) {
      // 模型给出的日期词必须能在引用中核对。多个日期词只有能分别归属到两个字段时才自动处理。
      return original && candidates.length === 1 && candidates[0] === expression ? resolveRelativeDate(base, expression) : null;
    }
    if (!candidates.length) return undefined;
    return original && candidates.length === 1 ? resolveRelativeDate(base, candidates[0]!) : null;
  }

  const relativeDay = unverifiedDate && fields.date != null && fields.date !== input.fallbackDate
    ? null : relativeValue(fields.dateText, fields.deadlineDateText);
  const relativeDeadline = hasDeadline ? (unverifiedDate ? null : relativeValue(fields.deadlineDateText, fields.dateText)) : undefined;
  const date = relativeDay === undefined ? checkedDate(fields.date) ?? (fields.date == null ? input.fallbackDate : null) : relativeDay;
  const deadlineDate = relativeDeadline === undefined ? checkedDate(rawDeadline.date) : relativeDeadline;
  if (relativeDay === null || (fields.date != null && !date)) review.push('date');
  if (hasDeadline && (!deadlineDate || !time)) review.push('deadline');
  return { date, deadline: deadlineDate && time ? { date: deadlineDate, time } : null,
    review, deadlineTime: review.includes('deadline') ? time : null };
}
