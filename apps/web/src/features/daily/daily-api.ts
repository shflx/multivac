import { Type, type TSchema } from 'typebox';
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

/** fetch 断网时只抛出浏览器的英文 TypeError，这里换成用户看得懂的说明；取消请求等其他错误原样抛出。 */
function dailyRequest<S extends TSchema>(url: string, schema: S, init?: RequestInit, offline = '网络连接中断，请重试。') {
  return requestJson(url, schema, init, errors).catch((error: unknown) => {
    throw error instanceof TypeError ? new Error(offline, { cause: error }) : error;
  });
}

export function dailyPage(view: DailyView, zone: string, offset = 0, signal?: AbortSignal,
  options: { sinceDay?: string; beforeDay?: string; limit?: number; reads?: DailyUnassignedInput['reads'] } = {}) {
  const params = new URLSearchParams({ view, zone, offset: String(offset) });
  const { reads, ...range } = options;
  for (const [key, value] of Object.entries(range)) params.set(key, String(value));
  // 同源 GET 可能没有 Origin；桌面附阅读水位的查询用 POST，仍走完整终端门禁。
  if (reads) return dailyRequest(`/api/daily/page?${params}`, DailyPageSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(reads), ...(signal ? { signal } : {}),
  });
  return dailyRequest(`/api/daily?${params}`, DailyPageSchema, signal ? { signal } : undefined);
}

export function dailyUnassigned(input: DailyUnassignedInput, signal?: AbortSignal) {
  return dailyRequest('/api/daily/unassigned', DailyUnassignedPageSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), ...(signal ? { signal } : {}),
  });
}

export async function dailyReferenceCandidates(projectId: string, signal: AbortSignal) {
  const response = await dailyRequest(`/api/daily/reference-candidates?${new URLSearchParams({ projectId })}`, DailyReferenceCandidatesSchema, { signal });
  return response.items;
}

export async function dailyProjects(signal?: AbortSignal) {
  const response = await dailyRequest('/api/daily/projects', DailyProjectsResponseSchema,
    signal ? { signal } : undefined);
  return response.projects;
}

export function dailyCommand(command: DailyCommand) {
  return dailyRequest('/api/daily', DailyReceiptSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command),
  });
}

export function dailyLinkCommand(command: DailyLinkCommand) {
  return dailyRequest('/api/daily/links', DailyReceiptSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command),
  });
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
  return dailyRequest('/api/daily/images', DailyImageSchema, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: file.name || 'image.png', data }),
    ...(signal ? { signal } : {}),
  });
}

export async function dailyPreview({ files, ...input }: DailyAnalysisInput, signal: AbortSignal) {
  const images = await Promise.all(files.map(file => encodeImage(file, signal)));
  signal.throwIfAborted();
  return dailyRequest('/api/daily/preview', DailyPreviewSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(images.length ? { ...input, images } : input), signal,
  });
}

export function openDailySession(input: DailyOpenSession) {
  return dailyRequest('/api/daily/session', DailyOpenSessionResultSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
}

type WithoutCommand<T> = T extends unknown ? Omit<T, 'commandId'> : never;
/** 转任务的内容，不含命令身份；身份由页面统一分配和复用。 */
export type ConvertInput = WithoutCommand<DailyConvert>;

export function convertDailyItem(input: DailyConvert) {
  return dailyRequest('/api/daily/convert', DailyConvertReceiptSchema, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  }, '网络连接中断，任务可能已经创建。可以重试，不会重复创建。');
}
