import { Type, type Static, type TSchema } from 'typebox';
import { Check } from 'typebox/value';
import {
  ArtifactContentSchema, DeviceDailyLinksSchema, DeviceTaskDetailSchema, TaskListSchema, TaskReceiptSchema,
  type DeviceControl, type TaskList,
} from '@multivac/contracts';
import { AssistantApiError, fetchJson } from './assistant-api.js';
import { newCommandId } from './command-id.js';
import { mobileStorage } from './mobile-runtime.js';

/** 设备端任务与日常关联的接口；只使用配对设备已开放的路径。 */

/** 服务端单次最多接受 100 个标识。 */
const BATCH = 100;

/** 断网和超时只有浏览器的英文错误，换成可读说明；主动取消与服务端错误原样抛出。 */
function read<S extends TSchema>(url: string, schema: S, signal?: AbortSignal): Promise<Static<S>> {
  return fetchJson(url, signal ? { signal } : undefined, schema).catch((error: unknown) => {
    const disconnected = error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError');
    throw disconnected ? new Error('网络连接中断，请重试。', { cause: error }) : error;
  });
}

export type TaskPageQuery = Partial<Record<
  'viewStatus' | 'statuses' | 'ids' | 'sort' | 'includeRelations' | 'query' | 'projectId' | 'limit' | 'offset', string
>>;

export function readTaskPage(query: TaskPageQuery, signal?: AbortSignal): Promise<TaskList> {
  return read(`/api/tasks?${new URLSearchParams(Object.entries(query))}`, TaskListSchema, signal);
}

export function readTaskDetail(taskId: string, before?: number, signal?: AbortSignal) {
  return read(`/api/tasks/${encodeURIComponent(taskId)}${before === undefined ? '' : `?before=${before}`}`, DeviceTaskDetailSchema, signal);
}

export function readArtifact(versionId: string, signal?: AbortSignal) {
  return read(`/api/artifacts/${encodeURIComponent(versionId)}`, ArtifactContentSchema, signal);
}

export function controlTask(taskId: string, input: DeviceControl) {
  return fetchJson(`/api/tasks/${encodeURIComponent(taskId)}/control`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  }, TaskReceiptSchema);
}

function batches(ids: readonly string[]): string[][] {
  const unique = [...new Set(ids)];
  return Array.from({ length: Math.ceil(unique.length / BATCH) }, (_, index) => unique.slice(index * BATCH, (index + 1) * BATCH));
}

/** 读取指定任务及其父任务、依赖摘要；已删除的任务不会出现在结果中。 */
export async function readTasksByIds(ids: readonly string[], signal?: AbortSignal): Promise<Pick<TaskList, 'tasks' | 'relations'>> {
  const pages = await Promise.all(batches(ids).map(batch =>
    readTaskPage({ ids: batch.join(','), includeRelations: 'true', limit: String(BATCH) }, signal)));
  return {
    tasks: pages.flatMap(page => page.tasks),
    relations: Object.assign({}, ...pages.map(page => page.relations)),
  };
}

/** 日常事项与任务的关联，键为事项 ID。 */
export async function readDailyTaskLinks(itemIds: readonly string[], signal?: AbortSignal): Promise<Record<string, string>> {
  const pages = await Promise.all(batches(itemIds).map(batch =>
    read(`/api/daily/task-links?${new URLSearchParams({ ids: batch.join(',') })}`, DeviceDailyLinksSchema, signal)));
  return Object.fromEntries(pages.flatMap(page => page.links.map(link => [link.itemId, link.taskId])));
}

const COMMANDS_KEY = 'device-commands';
const MAX_COMMANDS = 50;
const CommandsSchema = Type.Record(Type.String(), Type.Object({ fingerprint: Type.String(), commandId: Type.String() }));
type Commands = Static<typeof CommandsSchema>;
/** 没有设备存储时（浏览器预览）只在本页面内有效。 */
let pageCommands: Commands = {};

function loadCommands(): Commands {
  const storage = mobileStorage();
  if (!storage) return pageCommands;
  try {
    const saved: unknown = JSON.parse(storage.getItem(COMMANDS_KEY) ?? '{}');
    return Check(CommandsSchema, saved) ? saved : {};
  } catch { return {}; }
}

function saveCommands(commands: Commands): void {
  // 只保留最近的未结清命令，避免长期积累。
  const recent = Object.fromEntries(Object.entries(commands).slice(-MAX_COMMANDS));
  const storage = mobileStorage();
  if (storage) storage.setItem(COMMANDS_KEY, JSON.stringify(recent));
  else pageCommands = recent;
}

/**
 * 取得一次写入的命令标识。结果未结清前，同一对象以相同内容重试沿用原标识，
 * 服务端据此返回原结果而不会重复执行；应用被系统回收后仍然有效。
 */
export function pendingCommandId(slot: string, content: unknown): string {
  const { [slot]: previous, ...others } = loadCommands();
  const fingerprint = JSON.stringify(content);
  const command = previous?.fingerprint === fingerprint ? previous : { fingerprint, commandId: newCommandId() };
  saveCommands({ ...others, [slot]: command });
  return command.commandId;
}

/** 已取得明确结果，之后的操作使用新标识。 */
export function settleCommand(slot: string): void {
  const { [slot]: _settled, ...others } = loadCommands();
  saveCommands(others);
}

/** 服务端明确拒绝时没有执行；断网、超时、响应损坏和服务端异常都不能判断是否已执行。 */
export function isRejected(error: unknown): error is AssistantApiError {
  return error instanceof AssistantApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
}
