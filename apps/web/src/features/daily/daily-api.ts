import { DailyPageSchema, DailyReceiptSchema, DailyPreviewSchema, type DailyConvert, type DailyPreviewInput, type DailyCommand, type DailyView } from '@multivac/contracts';
import { requestJson, type JsonRequestErrors } from '../../data/http.js';

const errors: JsonRequestErrors = {
  unreadable: () => new Error('无法读取日常服务的响应。'),
  invalid: () => new Error('日常服务的响应格式无效。'),
  failed: (body, status) => {
    const error = (body as { error?: { message?: unknown } } | null)?.error;
    return new Error(typeof error?.message === 'string' ? error.message : `日常请求失败（${status}）。`);
  },
};

export function dailyPage(view: DailyView, zone: string, offset = 0, signal?: AbortSignal) {
  return requestJson(`/api/daily?${new URLSearchParams({ view, zone, offset: String(offset) })}`, DailyPageSchema,
    signal ? { signal } : undefined, errors);
}

export function dailyCommand(command: DailyCommand) {
  return requestJson('/api/daily', DailyReceiptSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command),
  }, errors);
}

export function dailyPreview(input: DailyPreviewInput, signal: AbortSignal) {
  return requestJson('/api/daily/preview', DailyPreviewSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal,
  }, errors);
}

export function convertDailyBug(input: DailyConvert) {
  return requestJson('/api/daily/convert', DailyReceiptSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  }, errors);
}
