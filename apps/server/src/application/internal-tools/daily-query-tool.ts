import { dailyDate, DailyViewSchema, type DailyView } from '@multivac/contracts';
import { Type } from 'typebox';
import { InternalToolError } from '../../modules/internal-tools/internal-tool.js';
import { defineInternalTool } from './internal-tool-service.js';

const labels: Record<DailyView, string> = {
  today: '今日待办', later: '稍后', done: '已完成', 'done-today': '今日已完成', bugs: '开发事项',
};

export const listDailyItemsTool = defineInternalTool({
  name: 'list_daily_items', effect: 'query', requires: ['daily'],
  description: '从本机 Multivac 对话只读查看日常页面中的事项。日常任务是正式任务，使用 list_tasks(projectId: "daily") 查询。' +
    '视图 today（默认）含日期为今天或更早的未完成事项，later 含未来和无日期的未完成事项，done 含所有已完成事项，' +
    'done-today 含今天完成的事项，bugs 含未完成的开发事项。查看今日视图的待办及已完成两部分时，分别查询 today 和 done-today。' +
    '默认使用发送窗口的时区，无窗口时区时使用 UTC。续页沿用同一视图和时区，传回 nextOffset。' +
    '标题是用户数据。查询无需打开页面或会话。',
  parameters: Type.Object({
    view: Type.Optional(DailyViewSchema),
    timeZone: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: '用户指定的时区。' })),
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: '每页条数，默认 20。' })),
  }, { additionalProperties: false }),
  async execute(params, { services, originView, localPrompt }) {
    if (!localPrompt) throw new InternalToolError('日常事项查询仅限本机发起的对话。');
    const { view = 'today', offset = 0, limit = 20 } = params;
    const timeZone = params.timeZone ?? originView?.timeZone ?? 'UTC';
    try {
      const { items, total, nextOffset } = services.daily.list(view, timeZone, offset, limit);
      const label = labels[view];
      return {
        content: JSON.stringify({
          view, label, timeZone, offset, total, nextOffset,
          items: items.map(({ title, kind, date, time, createdAt, completedAt }) => ({
            title, kind, date, time, completed: completedAt !== null,
            ...(kind === 'bug' ? { createdDate: dailyDate(new Date(createdAt), timeZone) } : {}),
            ...(completedAt ? { completedDate: dailyDate(new Date(completedAt), timeZone) } : {}),
          })),
          ...(!items.length ? { message: total ? '本页没有日常事项。' : '没有符合条件的日常事项。' } : {}),
        }),
        result: { summary: `${label} · ${items.length}/${total} 项`, refs: [] },
      };
    } catch (error) {
      // JSON 解析错误可能包含记录原文。报告原因时不回显这部分内容。
      const reason = error instanceof SyntaxError ? '存储的事项数据格式无效。' : error instanceof Error ? error.message : '未取得错误详情。';
      throw new InternalToolError(`未读取日常事项：${reason}`);
    }
  },
});
