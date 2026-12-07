import { checkSchema as Check } from '../modules/validation.js';
import { RunsQuerySchema, isActiveRun, runDisplayState, isRunAnomaly, type RunsQuery, type RunsSnapshot, type RunSnapshot } from '@multivac/contracts';
import type { RunOverview } from '../modules/tasks/run-overview.js';
import { TaskServiceError } from '../modules/tasks/task-error.js';

const taskIdCollator = new Intl.Collator();

interface PreparedRunItem {
  base: RunSnapshot;
  startedAtMs: number | null;
  liveElapsed: boolean;
}

interface PreparedOverview {
  overview: RunOverview;
  items: PreparedRunItem[];
  highlights: PreparedRunItem[];
  counts: { running: number; queued: number; anomalies: number; waiting: number };
}

export class RunsService {
  private readonly preparedCache = new Map<boolean, PreparedOverview>();

  constructor(
    private readonly read: (activeOnly?: boolean) => RunOverview,
    private readonly now: () => number = Date.now,
    private readonly processCounts?: (activeOnly?: boolean) => { processesRunning: number; processesRecovery: number; subagentsRunning?: number; subagentsRecovery?: number },
  ) {}

  private prepare(activeOnly: boolean): PreparedOverview {
    const overview = this.read(activeOnly);
    const cached = this.preparedCache.get(activeOnly);
    // RunOverview 引用未变时复用预排序列表与统计，每次请求只实时刷新 elapsedMs 与 observedAt。
    if (cached && cached.overview === overview) return cached;
    const prepared: PreparedRunItem[] = [];
    for (const { task, run, sessionAvailable } of overview.rows) {
      const state = runDisplayState(task, run);
      if (activeOnly ? !isActiveRun({ state }) : state === 'settled') continue;
      const startedAt = run && run.hasStarted !== false ? run.startedAt ?? run.createdAt : null;
      const startedAtMs = startedAt ? Date.parse(startedAt) : null;
      const liveElapsed = Boolean(startedAt && !run?.stopConfirmed);
      prepared.push({
        startedAtMs,
        liveElapsed,
        base: {
          taskId: task.taskId, runId: run?.runId ?? null, sessionId: run?.sessionId ?? null,
          title: task.title, revision: task.revision, state, anomaly: isRunAnomaly(state) || !!run?.noProgressSince && state === 'running',
          reason: task.reason || run?.reason || '尚无可验证的过程记录。', nextStep: task.nextStep,
          startedAt, endedAt: run?.stopConfirmed ? run.updatedAt : null,
          elapsedMs: !startedAt ? null : run?.stopConfirmed ? run.elapsedMs ?? null : 0,
          lastTool: run?.lastTool ?? null, lastToolAt: run?.lastToolAt ?? null,
          canPause: ['queued', 'running', 'waiting', 'recovery'].includes(task.status) && !run?.stopIntent,
          taskAvailable: !task.deletedAt, sessionAvailable,
        },
      });
    }
    prepared.sort((a, b) => Number(b.base.anomaly) - Number(a.base.anomaly) || taskIdCollator.compare(a.base.taskId, b.base.taskId));
    const counts = { running: 0, queued: 0, anomalies: 0, waiting: 0 };
    const anomalyHighlights: PreparedRunItem[] = [];
    const activeHighlights: PreparedRunItem[] = [];
    for (const item of prepared) {
      const { anomaly, state } = item.base;
      if (anomaly) {
        counts.anomalies++;
        if (anomalyHighlights.length < 5) anomalyHighlights.push(item);
      } else if (activeHighlights.length < 5 && (state === 'preparing' || state === 'running' || state === 'stopping')) {
        activeHighlights.push(item);
      }
      if (state === 'running' || state === 'preparing' || state === 'stopping') counts.running++;
      if (state === 'queued') counts.queued++;
      if (state === 'waiting') counts.waiting++;
    }
    const entry: PreparedOverview = {
      overview,
      items: prepared,
      highlights: [...anomalyHighlights, ...activeHighlights],
      counts,
    };
    this.preparedCache.set(activeOnly, entry);
    return entry;
  }

  private materialize(entry: PreparedRunItem, now: number): RunSnapshot {
    if (!entry.liveElapsed || entry.startedAtMs === null) return entry.base;
    return { ...entry.base, elapsedMs: Math.max(0, now - entry.startedAtMs) };
  }

  list(query: RunsQuery = {}): RunsSnapshot {
    if (!Check(RunsQuerySchema, query)) throw new TaskServiceError('INVALID_REQUEST', '运行分页参数无效。');
    const activeOnly = Boolean(query.activeOnly);
    const prepared = this.prepare(activeOnly);
    const now = this.now();
    const offset = query.offset ?? 0, limit = query.limit ?? 100;
    const items = prepared.items.slice(offset, offset + limit).map(item => this.materialize(item, now));
    const highlights = prepared.highlights.map(item => this.materialize(item, now));
    return {
      version: prepared.overview.version,
      observedAt: new Date(now).toISOString(),
      items,
      highlights,
      total: prepared.items.length,
      nextOffset: offset + limit < prepared.items.length ? offset + limit : null,
      counts: { ...prepared.counts, ...this.processCounts?.(query.activeOnly) },
    };
  }
}
