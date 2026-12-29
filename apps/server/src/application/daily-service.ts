import { randomUUID } from 'node:crypto';
import type { DailyCommand, DailyLinkCommand, DailyOpenSession, DailyConvert, DailyConvertReceipt } from '@multivac/contracts';
import { DailyError, type DailyRepository } from '../modules/daily/repository.js';
import type { DailyImageService } from '../modules/daily/daily-images.js';
import { jsonSha256Fingerprint } from '../modules/fingerprint.js';
import type { TaskAttachmentService } from './task-attachment-service.js';
import type { TaskService } from './task-service.js';
import type { WorkbenchEventPublisher } from './workbench-events.js';
import type { DailyQuery } from './daily-query.js';
import type { DailySessionLifecycle } from './daily-session-lifecycle.js';

export class DailyService {
  constructor(private readonly daily: DailyRepository, private readonly events?: WorkbenchEventPublisher,
    private readonly sessions?: DailySessionLifecycle) {}

  command(input: DailyCommand | DailyLinkCommand, query?: DailyQuery) {
    return this.daily.command(input, query, () => {
      this.events?.publish({ type: 'daily.changed' });
      if (input.kind === 'complete') this.sessions?.reconcileSafely(input.id);
    });
  }

  reserveSession(input: DailyOpenSession) {
    const reservation = this.daily.reserveSession(input);
    if (reservation.created) this.events?.publish({ type: 'daily.changed' });
    return reservation;
  }

  async convert(input: DailyConvert, tasks: TaskService, images?: DailyImageService,
    attachments?: TaskAttachmentService, assertCurrent?: () => void): Promise<DailyConvertReceipt> {
    if (input.kind === 'convert' && input.note !== undefined) {
      const note = input.note.trim();
      if (note.length > 2000) throw new DailyError('任务说明不能超过 2000 字。');
      input = { ...input, note };
    }
    const replay = this.daily.conversionReceipt(input);
    if (replay) return replay;
    const item = this.daily.requireConvertible(input);
    const title = input.title.trim();
    if (!title) throw new DailyError('请输入任务标题。');
    const quote = item.source?.quote;
    const original = quote && quote !== item.title ? `${item.title}\n\n原话：${quote}` : item.title;
    const goal = input.kind === 'convert' && input.note ? `${original}\n\n说明：${input.note}` : original;
    if (goal.length > 16000) throw new DailyError('任务目标合计不能超过 16000 字。');
    const commandId = `daily-${jsonSha256Fingerprint([input.kind, input.commandId])}`;
    let draftId: string | undefined;
    try {
      if (item.images?.length) {
        if (!images || !attachments) throw new DailyError('图片或附件服务不可用。', 503);
        draftId = randomUUID();
        for (const image of item.images) {
          const { data } = await images.read(image.id);
          assertCurrent?.();
          const uploaded = await attachments.upload({ draftId }, randomUUID(), image.name, data);
          if (uploaded.sha256 !== image.id) throw new DailyError('图片内容已变化，请重新上传。');
        }
        const winner = this.daily.conversionReceipt(input);
        if (winner) return winner;
      }
      assertCurrent?.();
      tasks.create({ commandId, title, goal, projectId: input.projectId, ...(draftId ? { attachmentDraftId: draftId } : {}) },
        undefined, undefined, (task, daily) => daily.finishTaskCreation(input, task.taskId));
      const receipt = this.daily.conversionReceipt(input);
      if (!receipt) throw new DailyError('任务创建结果无法核对。', 409);
      this.events?.publish({ type: 'daily.changed' });
      return receipt;
    } finally {
      if (draftId) await attachments?.discardTemporaryDraft(draftId);
    }
  }
}
