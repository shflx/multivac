import { normalizeSessionProgressHint, taskViewStatus, terminalIsActive, type DailyItem, type DailyRef, type DailyUnassignedInput,
  type DailyUnassignedPage, type DailyWork } from '@multivac/contracts';
import { DailyError } from '../modules/daily/repository.js';
import type { DailyWorkSource } from '../modules/daily/work.js';
import type { TerminalService } from './terminal-service.js';

type Projection = { work: DailyWork; attentionAt: string | null; progressAt: string | null };
type Reads = DailyUnassignedInput['reads'];
const types = ['session', 'terminal', 'task'] as const;
const idOf = (ref: DailyRef) => ref.type === 'task' ? ref.taskId : ref.type === 'session' ? ref.sessionId : ref.terminalId;
const key = (ref: DailyRef) => `${ref.type}:${idOf(ref)}`;
const rank = (work: DailyWork) => work.attention ? 0 : work.running ? 1 : 2;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const available = { openable: true, newResult: false };
const unknown = (ref: DailyRef): DailyWork => ({ ...ref, title: '关联不可用', openable: false, newResult: false,
  label: '状态未知', running: null, attention: null, progress: null, activityAt: null });

export class DailyQuery {
  constructor(private readonly source: DailyWorkSource, private readonly terminals?: Pick<TerminalService, 'agentActivity'>) {}

  private project(type: DailyRef['type'], ids: string[] | string | undefined, reads: Reads): Projection[] {
    if (type === 'session') {
      const cursors = new Map<string, number>();
      for (const { sessionId, cursor } of reads) cursors.set(sessionId, Math.max(cursor, cursors.get(sessionId) ?? 0));
      return this.source.sessions(ids).map(({ sessionId, title, archived, navigationRun, attempted, activityAt, progress, endedAt }) => {
        const running = navigationRun?.processing ?? (attempted ? null : false);
        const unread = navigationRun && !running && navigationRun.cursor > (cursors.get(sessionId) ?? 0);
        return { attentionAt: endedAt, progressAt: activityAt, work: { ...available, type, sessionId, title, archived,
          ...(navigationRun ? { navigationRun } : {}), activityAt, progress, running, attention: unread ? 'view' : null,
          label: running ? 'AI 处理中' : unread ? '等你查看' : navigationRun ? '已查看' : attempted ? '状态未知' : '尚未发送' } };
      });
    }
    if (type === 'terminal') {
      const service = this.terminals;
      if (!service) throw new DailyError('终端仅限本机桌面。', 403);
      return this.source.terminals(ids).map(({ terminalId, instance, title, status, activityAt, unread }) => {
        const activity = status === 'running' ? service.agentActivity(instance) : 'unknown';
        const ended = !terminalIsActive(status);
        const running = ended ? false : activity === 'unknown' ? null : activity === 'processing';
        // 结束后遗留的未读只是历史输出，不再算等你处理。
        const waiting = !ended && !running && (activity === 'waiting' || unread);
        return { attentionAt: activityAt, progressAt: null, work: { ...available, type, terminalId, title, activityAt,
          progress: null, running, attention: waiting ? 'view' : null,
          label: ended ? '已结束' : running ? 'AI 处理中' : waiting ? '等你查看' : running === null ? '状态未知' : '空闲' } };
      });
    }
    return this.source.tasks(ids).map(task => {
      const { taskId, title, progress, eventAt, activityAt, running, requests } = task;
      const view = taskViewStatus(task, requests);
      const attention = view === 'review' ? 'review' : view === 'waiting' ? 'view' : null;
      const label = { review: '等你验收', waiting: '等你查看', done: '已完成', cancelled: '已取消', paused: '已暂停',
        idle: task.status === 'queued' ? '排队中' : '未启动', running: running ? 'AI 处理中' : '状态未知' }[view];
      return { attentionAt: requests.map(request => request.createdAt).sort().at(-1) ?? task.attentionAt, progressAt: eventAt,
        work: { ...available, type, taskId, title, activityAt, progress, running, attention, label } };
    });
  }

  private candidates(zone: string, reads: Reads, ref?: DailyRef) {
    let format: Intl.DateTimeFormat;
    try { format = new Intl.DateTimeFormat('en-CA', { timeZone: zone }); }
    catch { throw new DailyError('时区无效。'); }
    const today = format.format(this.source.now());
    try {
      // 批量查询只列出可用来源。显式操作仍做权限校验，已启用的来源读失败仍须报错。
      const projections = ref ? this.project(ref.type, idOf(ref), reads) :
        types.flatMap(type => type === 'terminal' && !this.terminals ? [] : this.project(type, undefined, reads));
      return projections.map(row => row.work).filter(work => work.running || work.attention ||
        (work.activityAt && format.format(new Date(work.activityAt)) === today));
    } catch (error) {
      if (error instanceof DailyError) throw error;
      throw new DailyError('未归入列表读取不完整，请重试。', 503);
    }
  }

  isUnassigned(ref: DailyRef, zone: string, readCursor = 0): boolean {
    const reads = ref.type === 'session' ? [{ sessionId: ref.sessionId, cursor: readCursor }] : [];
    return this.candidates(zone, reads, ref).length > 0;
  }

  unassigned({ zone, reads, offset, limit }: DailyUnassignedInput): DailyUnassignedPage {
    const rows = this.candidates(zone, reads).sort((a, b) => rank(a) - rank(b) ||
      compare(b.activityAt ?? '', a.activityAt ?? '') || compare(key(a), key(b)));
    const items = rows.slice(offset, offset + limit);
    return { items, total: rows.length, nextOffset: offset + items.length < rows.length ? offset + items.length : null,
      targets: this.targets() };
  }

  /** 归入菜单把最近还在推进的事放前面：取关联工作的最近活动，没有关联时取记下的时间。 */
  private targets(): DailyUnassignedPage['targets'] {
    const rows = this.source.targets();
    if (!rows.length) return [];
    const recent = new Map(rows.map(row => [row.id, row.createdAt]));
    for (const { itemId, projection } of this.linked(rows.map(row => row.id), [])) {
      const at = projection?.work.activityAt;
      if (at && at > recent.get(itemId)!) recent.set(itemId, at);
    }
    return rows.sort((a, b) => compare(recent.get(b.id)!, recent.get(a.id)!))
      .map(({ id, title, revision }) => ({ id, title, revision }));
  }

  private linked(ids: string[], reads: Reads) {
    const links = this.source.links(ids);
    const found = new Map<string, Projection>();
    for (const type of types) {
      const targets = links.filter(link => link.ref.type === type).map(link => link.id);
      if (!targets.length) continue;
      try {
        for (const row of this.project(type, targets, reads)) found.set(key(row.work), row);
      } catch { /* 单类来源不可用时保留归属，不能把读失败当作已停止。 */ }
    }
    return links.map(link => ({ ...link, projection: found.get(key(link.ref)) }));
  }

  running(itemId: string): boolean | null {
    const states = this.linked([itemId], []).map(link => link.projection?.work.running ?? null);
    return states.includes(true) ? true : states.includes(null) ? null : false;
  }

  desktop(items: DailyItem[], reads: Reads = []) {
    const links: Record<string, DailyWork[]> = Object.create(null);
    const phases = new Map(items.filter(item => !item.completedAt).map(item => [item.id, item.phase]));
    const results = new Map<string, Projection>();
    for (const { itemId, at, ref, projection } of this.linked(items.map(item => item.id), reads)) {
      const work = projection?.work ?? unknown(ref);
      const phase = phases.get(itemId);
      if (phase?.state === 'parked' && work.attention && projection?.attentionAt) {
        work.newResult = projection.attentionAt > phase.since && projection.attentionAt > at;
      }
      (links[itemId] ??= []).push(work);
      if (!projection || !work.progress?.trim()) continue;
      const best = results.get(itemId);
      if (!best || prefer(projection, best)) results.set(itemId, projection);
    }
    const result = Object.fromEntries([...results].map(([id, row]) => [id, normalizeSessionProgressHint(row.work.progress!)]));
    return { links, result };
  }
}

function prefer(a: Projection, b: Projection) {
  if (a.work.type !== b.work.type) return a.work.type === 'task';
  return a.progressAt === b.progressAt ? idOf(a.work) < idOf(b.work) : (a.progressAt ?? '') > (b.progressAt ?? '');
}
