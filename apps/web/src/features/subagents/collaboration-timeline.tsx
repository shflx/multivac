import type { CSSProperties } from 'react';
import { CircleAlert, CircleCheck, CornerDownRight, LoaderCircle } from 'lucide-react';
import { SUBAGENT_MAX_CONCURRENT, type SubagentListItem } from '@multivac/contracts';
import { buildAxis, clock, laneGeometry, lowBudget, modes, phase, roundElapsedMs, roundWindow, statusLabel, summarizeRound, tokens,
  type Round } from './collaboration.js';
import { isNested, levelNote, subagentHeading } from './subagent-tree.js';

type Summary = ReturnType<typeof summarizeRound>;
type Open = (id: string) => void;

const at = (pct: number): CSSProperties => ({ left: `${pct}%` });
const span = (segment: { left: number; width: number }): CSSProperties => ({ left: `${segment.left}%`, width: `${segment.width}%` });

/** 并发槽位：占用实心、空闲描边；数量另以文字给出，不只靠图形。 */
export function Slots({ busy }: { busy: number }) {
  return <span className="slots" aria-hidden="true">
    {Array.from({ length: SUBAGENT_MAX_CONCURRENT }, (_, index) => <i key={index} className={index < busy ? 'on' : undefined} />)}
  </span>;
}

/** 运行中显示主智能体与并发概况；委派全部结束后换成本轮交付汇总。 */
export function RoundOverview({ round, summary, mainLabel, nowMs }: { round: Round; summary: Summary; mainLabel: string; nowMs: number }) {
  if (summary.running.length || round.main.kind === 'task') {
    return <section className="overview" aria-label="概览">
      <span className="main"><LoaderCircle className="spin" aria-hidden="true" />主智能体{mainLabel}</span>
      <span className="clock">{clock(roundElapsedMs(round, nowMs))}</span>
      <span className="concurrency">
        <Slots busy={summary.running.length} />
        并发 {summary.running.length} / {SUBAGENT_MAX_CONCURRENT}
        <span className="counts">已完成 {summary.completed.length} · <span className="fail">失败 {summary.failed.length}</span></span>
      </span>
    </section>;
  }
  return <section className="harvest" aria-label="本轮交付">
    <div className="title"><CircleCheck aria-hidden="true" />本轮交付
      <small>{summary.total} 项委派{summary.nested > 0 && `（含第二层 ${summary.nested} 项）`}{round.main.kind === 'ended' && ` · ${clock(roundElapsedMs(round, nowMs))}`}</small>
    </div>
    <dl>
      <dt>完成</dt><dd>{summary.completed.length} 项</dd>
      {summary.failed.length > 0 && <><dt>失败</dt><dd className="fail">
        {summary.failed.map(item => <span key={item.id}>{statusLabel(item)}：{item.summary.trim() || '未记录具体原因'}</span>)}
      </dd></>}
      <dt>改动</dt><dd>{summary.changedFiles} 个文件</dd>
      {summary.commits.length > 0 && <><dt>提交</dt><dd className="commits">
        {summary.commits.map(hash => <code key={hash} title={hash}>{hash.slice(0, 7)}</code>)}
      </dd></>}
    </dl>
  </section>;
}

/** 委派泳道：第一层按 createdAt 升序，第二层紧跟所属第一层；所有泳道共用同一时间刻度与同一个 nowMs。 */
export function RoundTimeline({ round, nowMs, open }: { round: Round; nowMs: number; open: Open }) {
  const live = round.items.some(item => !item.stopConfirmed);
  const { startMs } = roundWindow(round, nowMs);
  const axis = buildAxis(roundElapsedMs(round, nowMs), live);
  return <>
    <h4>时间线</h4>
    <div className="lanes">
      <div className="axis" aria-hidden="true">
        {axis.ticks.map(tick => <span key={tick.label} className={`${tick.align}${tick.label === '现在' ? ' now' : ''}`} style={at(tick.pct)}>{tick.label}</span>)}
      </div>
      {round.items.map(item => <Lane key={item.id} item={item} level={levelNote(item, round.items)} originMs={startMs} spanMs={axis.spanMs} nowMs={nowMs} nowPct={axis.nowPct} open={open} />)}
    </div>
  </>;
}

function Lane({ item, level, originMs, spanMs, nowMs, nowPct, open }: {
  item: SubagentListItem; level: string; originMs: number; spanMs: number; nowMs: number; nowPct: number | null; open: Open;
}) {
  const state = phase(item);
  const Icon = state === 'running' ? LoaderCircle : state === 'completed' ? CircleCheck : CircleAlert;
  const heading = subagentHeading(item);
  const nested = isNested(item);
  const { queue, run, limit } = laneGeometry(item, originMs, spanMs, nowMs);
  const budget = lowBudget(item, nowMs);
  // 服务端按 createdAt 计时，只在事件时更新 elapsedMs；停止待核对时不能推算仍在执行。
  const live = item.status === 'running' && !item.stopConfirmed ? nowMs - Date.parse(item.createdAt) : 0;
  const failure = state === 'failed' ? `${statusLabel(item)}：${item.summary.trim() || '未记录具体原因'}` : '';
  const step = state === 'running' ? item.currentStep?.trim() : '';
  return <button type="button" className={`lane ${state}${nested ? ' nested' : ''}`} aria-haspopup="dialog" onClick={() => open(item.id)}
    aria-label={`查看子智能体过程：${heading}，${item.agent.name}，${level ? `${level}，` : ''}${statusLabel(item)}`}>
    {nested && <CornerDownRight className="branch" aria-hidden="true" />}
    <Icon className={`st${state === 'running' ? ' spin' : ''}`} aria-hidden="true" />
    <span className="goal" title={item.goal}>{heading}</span>
    <span className="time">{clock(Math.max(live, item.elapsedMs))}</span>
    <span className="meta">
      {nested && <span className="tag" title={level}>第二层</span>}
      <span className="agent" title={item.agent.name}>{item.agent.name}</span>
      {item.mode !== 'read' && <span className={`tag ${item.mode}`}>{modes[item.mode]}</span>}
      <span>· {item.toolCalls} 次工具{item.totalTokens !== null && ` · ${tokens(item.totalTokens)}`}</span>
      {budget && <span className="budget">剩 {clock(budget.leftMs)}</span>}
    </span>
    <span className="track" aria-hidden="true">
      {queue && <i className="seg queue" style={span(queue)} title={`排队 ${clock(queue.ms)}`} />}
      {run && <i className={`seg ${state}`} style={span(run)} />}
      {limit && <i className="limit" style={at(limit.left)} title={`时限 ${clock(item.maxMillis)}，剩 ${clock(limit.leftMs)}`} />}
      {nowPct !== null && <i className="now" style={at(nowPct)} />}
    </span>
    {step && <span className="step" title={step}>{step}</span>}
    {failure && <span className="out" title={failure}>{failure}</span>}
  </button>;
}
