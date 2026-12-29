import type { ConvertExisting, DailyCommand, DailyItem } from '@multivac/contracts';
import { controlTask, pendingCommandId, readDailyTaskLinks, readTaskDetail, settleCommand } from '../../data/device-business.js';
import { mobileWritable } from '../../data/mobile-runtime.js';
import { convertDailyItem, dailyCommand, DailyConfirmationRequired, DailyConflict } from '../../features/daily/daily-api.js';

type ItemCommand = Extract<DailyCommand, { kind: 'complete' | 'sort' | 'resume' }>;
/** 对一件事的单步操作，不含命令身份与版本。 */
export type DailyAction = ItemCommand extends infer Command ? Command extends ItemCommand ? Omit<Command, 'commandId' | 'id' | 'revision'> : never : never;

/** 提交单步操作；事项关联的工作仍在执行时返回 confirm，由用户决定是否仍标为完成。 */
export async function changeDaily(item: DailyItem, action: DailyAction): Promise<'done' | 'confirm'> {
  if (!mobileWritable()) throw new Error('未连接，请连接后重试。');
  const slot = `daily:${item.id}`;
  const content = { ...action, id: item.id, revision: item.revision };
  try {
    await dailyCommand({ ...content, commandId: pendingCommandId(slot, content) } as ItemCommand);
    settleCommand(slot);
    return 'done';
  } catch (error) {
    if (error instanceof DailyConfirmationRequired) { settleCommand(slot); return 'confirm'; }
    if (!(error instanceof DailyConflict)) throw error;
    settleCommand(slot);
    throw new Error('事项已在其他地方修改，请核对后重新操作。', { cause: error });
  }
}

export const TITLE_LIMIT = 200;
export const NOTE_LIMIT = 2000;

export interface ConvertForm { projectId: string | null; title: string; note: string }
/** 任务一旦创建就固定返回 taskId；启动失败不影响创建结果，也不能再次创建。 */
export interface ConvertResult { taskId: string; start: 'not-requested' | 'started' | 'unconfirmed' }

export function convertProblem({ title, note }: ConvertForm): string {
  if (!title.trim()) return '请填写标题。';
  if (title.trim().length > TITLE_LIMIT) return `标题不超过 ${TITLE_LIMIT} 字。`;
  if (note.trim().length > NOTE_LIMIT) return `说明不超过 ${NOTE_LIMIT} 字。`;
  return '';
}

/** 把日常事项转为任务，并按需启动。 */
export async function convertDaily(item: DailyItem, form: ConvertForm, start: boolean): Promise<ConvertResult> {
  if (!mobileWritable()) throw new Error('未连接，请连接后重试。');
  const slot = `convert:${item.id}`;
  const note = form.note.trim();
  const content: Omit<ConvertExisting, 'commandId'> = {
    kind: 'convert', id: item.id, revision: item.revision, title: form.title.trim(),
    // 事项已有项目时任务沿用该归属，设备端不改动。
    projectId: item.projectId ?? form.projectId, ...(note ? { note } : {}),
  };

  let taskId: string;
  try {
    const receipt = await convertDailyItem({ ...content, commandId: pendingCommandId(slot, content) });
    settleCommand(slot);
    taskId = receipt.createdTaskId;
  } catch (error) {
    if (error instanceof DailyConflict) {
      settleCommand(slot);
      throw new Error('事项已在其他地方修改，请核对后重新操作。', { cause: error });
    }
    // 响应可能在创建之后丢失：先查事项是否已经关联任务，查到就不再创建。
    const created = await findCreatedTask(item.id);
    if (!created) throw error;
    settleCommand(slot);
    return { taskId: created, start: start ? 'unconfirmed' : 'not-requested' };
  }
  if (!start) return { taskId, start: 'not-requested' };
  return { taskId, start: await startCreated(taskId) ? 'started' : 'unconfirmed' };
}

async function findCreatedTask(itemId: string): Promise<string | null> {
  try { return (await readDailyTaskLinks([itemId]))[itemId] ?? null; }
  catch (error) { throw new Error('创建结果尚未确认。重新连接后可以重试，不会重复创建。', { cause: error }); }
}

/** 启动刚创建的任务；失败时命令标识保留，之后在任务页以相同版本启动会沿用它。 */
async function startCreated(taskId: string): Promise<boolean> {
  const slot = `control:${taskId}`;
  try {
    const { task } = await readTaskDetail(taskId);
    if (task.status !== 'idle') return true;
    await controlTask(taskId, { commandId: pendingCommandId(slot, [task.revision, 'start']), revision: task.revision, action: 'start' });
    settleCommand(slot);
    return true;
  } catch { return false; }
}
