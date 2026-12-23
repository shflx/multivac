import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { DailyUnassignedPageSchema, type DailyUnassignedInput, DailyItemSchema, DailyConvertReceiptSchema, DailyReferenceCandidatesSchema, DailyImageSchema, DailyPageSchema, DailyReceiptSchema, DailyPreviewSchema, DailyOpenSessionResultSchema, type DailyImage, type DailyItem, type DailyOpenSession, type DailyConvert, type DailyPreviewInput, type DailyCommand, type DailyLinkCommand, type DailyView } from '@multivac/contracts';
import { requestJson, type JsonRequestErrors } from '../../data/http.js';

const DailyProjectsResponseSchema = Type.Object({
  projects: Type.Array(Type.Object({ projectId: Type.String(), name: Type.String() })),
});

const DailyErrorSchema = Type.Object({ error: Type.Object({ message: Type.String(), code: Type.Optional(Type.String()), current: Type.Optional(DailyItemSchema) }) });

export class DailyConfirmationRequired extends Error {}

export class DailyConflict extends Error {
  constructor(message: string, readonly current: DailyItem) { super(message); }
}

const errors: JsonRequestErrors = {
  unreadable: () => new Error('无法读取日常服务的响应。'),
  invalid: () => new Error('日常服务的响应格式无效。'),
  failed: (body, status) => {
    if (!Check(DailyErrorSchema, body)) return new Error(`日常请求失败（${status}）。`);
    const { message, current, code } = body.error;
    if (status === 409 && code === 'DAILY_CONFIRM_RUNNING') return new DailyConfirmationRequired(message);
    return status === 409 && current ? new DailyConflict(message, current) : new Error(message);
  },
};

export function dailyPage(view: DailyView, zone: string, offset = 0, signal?: AbortSignal,
  options: { sinceDay?: string; beforeDay?: string; limit?: number; reads?: DailyUnassignedInput['reads'] } = {}) {
  const params = new URLSearchParams({ view, zone, offset: String(offset) });
  const { reads, ...range } = options;
  for (const [key, value] of Object.entries(range)) params.set(key, String(value));
  // 同源 GET 可能没有 Origin；桌面附阅读水位的查询用 POST，仍走完整终端门禁。
  if (reads) return requestJson(`/api/daily/page?${params}`, DailyPageSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(reads), ...(signal ? { signal } : {}),
  }, errors);
  return requestJson(`/api/daily?${params}`, DailyPageSchema, signal ? { signal } : undefined, errors);
}

export function dailyUnassigned(input: DailyUnassignedInput, signal?: AbortSignal) {
  return requestJson('/api/daily/unassigned', DailyUnassignedPageSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), ...(signal ? { signal } : {}),
  }, errors);
}

export async function dailyReferenceCandidates(projectId: string, signal: AbortSignal) {
  const response = await requestJson(`/api/daily/reference-candidates?${new URLSearchParams({ projectId })}`, DailyReferenceCandidatesSchema, { signal }, errors);
  return response.items;
}

export async function dailyProjects(signal?: AbortSignal) {
  const response = await requestJson('/api/daily/projects', DailyProjectsResponseSchema,
    signal ? { signal } : undefined, errors);
  return response.projects;
}

export function dailyCommand(command: DailyCommand) {
  return requestJson('/api/daily', DailyReceiptSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command),
  }, errors);
}

export function dailyLinkCommand(command: DailyLinkCommand) {
  return requestJson('/api/daily/links', DailyReceiptSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command),
  }, errors);
}

export type DailyAnalysisInput = Omit<DailyPreviewInput, 'images'> & { files: readonly File[] };

function encodeImage(file: File, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => reader.abort();
    reader.onload = () => resolve(String(reader.result).split(',', 2)[1]!);
    reader.onerror = () => reject(new Error('无法读取图片，请重新选择。'));
    reader.onabort = () => reject(signal?.reason);
    reader.onloadend = () => signal?.removeEventListener('abort', abort);
    reader.readAsDataURL(file);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function uploadDailyImage(file: File, signal?: AbortSignal): Promise<DailyImage> {
  const data = await encodeImage(file, signal);
  signal?.throwIfAborted();
  return requestJson('/api/daily/images', DailyImageSchema, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: file.name || 'image.png', data }),
    ...(signal ? { signal } : {}),
  }, errors);
}

export async function dailyPreview({ files, ...input }: DailyAnalysisInput, signal: AbortSignal) {
  const images = await Promise.all(files.map(file => encodeImage(file, signal)));
  signal.throwIfAborted();
  return requestJson('/api/daily/preview', DailyPreviewSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(images.length ? { ...input, images } : input), signal,
  }, errors);
}

export function openDailySession(input: DailyOpenSession) {
  return requestJson('/api/daily/session', DailyOpenSessionResultSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  }, errors);
}

export function convertDailyItem(input: DailyConvert) {
  return requestJson('/api/daily/convert', DailyConvertReceiptSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  }, errors);
}
