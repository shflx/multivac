import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Bot, CircleAlert, Forward, Info, LoaderCircle } from 'lucide-react';
import { SubagentProcessPageSchema, type SubagentListItem, type SubagentProcessEntry, type SubagentProcessPage } from '@multivac/contracts';
import { ToolExecutionGroup } from '../assistant/tool-execution.js';
import { fetchJson } from '../../data/assistant-api.js';
import { MarkdownBody } from '../assistant/markdown-body.js';
import { ReadonlySessionDialog } from '../assistant/readonly-session-dialog.js';
import { ScrollArea } from '../../components/scroll-area.js';
import { phase, subagentToolLinks } from './collaboration.js';
import { isNested, levelNote, subagentHeading, upperOf } from './subagent-tree.js';
import { useClock } from './use-clock.js';
import { SUBAGENT_STATES } from './subagent-labels.js';
import { delegationMarkdown, subagentOutcome, subagentTimeline } from './subagent-timeline.js';

/** 距底部多少像素以内视为贴近底部，运行中的新过程继续跟随。 */
const FOLLOW_THRESHOLD_PX = 24;

/** 子智能体的回复按普通会话的助手消息呈现。 */
function Reply({ entry, item }: { entry: SubagentProcessEntry; item: SubagentListItem }) {
  return (
    <article className="chat-row assistant">
      <span className="avatar" aria-hidden="true"><Bot /></span>
      <div className="chat-content">
        <span className="message-author">{item.agent.name}</span>
        <MarkdownBody text={entry.text} identity={`${item.id}:${entry.id}`} />
      </div>
    </article>
  );
}

/** 委派输入沿用用户气泡；来源写在气泡上方，过长时默认收起。 */
function DelegationInput({ entry, item, source }: { entry: SubagentProcessEntry; item: SubagentListItem; source: string }) {
  const body = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false), [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const element = body.current;
    if (element && !expanded) setOverflows(element.scrollHeight > element.clientHeight + 1);
  }, [entry.text, expanded]);
  return (
    <article className="chat-row user subagent-input">
      <span className="avatar" aria-hidden="true"><Forward /></span>
      <div className="chat-content">
        <span className="subagent-input-source">{source}</span>
        <div ref={body} className={`subagent-input-body${expanded ? '' : ' clamped'}`}>
          <MarkdownBody text={delegationMarkdown(entry.text)} identity={`${item.id}:${entry.id}`} />
        </div>
        {(overflows || expanded) && <button type="button" className="inline-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '展开全部'}</button>}
      </div>
    </article>
  );
}

/**
 * 子智能体的只读会话：按普通对话呈现完整过程，输入区换成只读说明。
 * 子智能体会话是一次冻结委派，只由委派器推进，这里不提供发送入口。
 * 从第一层打开的第二层叠在上面，返回时第一层保留已读内容、滚动位置与焦点。
 */
export function SubagentSessionView({ item, items, onClose, closeLabel = '关闭子智能体会话' }: {
  item: SubagentListItem; items: readonly SubagentListItem[]; onClose: () => void; closeLabel?: string;
}) {
  const [openedId, setOpenedId] = useState<string | null>(null);
  const opened = items.find(child => child.id === openedId && child.parentSessionId === item.sessionId);
  const running = !item.stopConfirmed;
  const level = levelNote(item, items);
  const upper = upperOf(item, items);
  const source = !level ? `来自「${item.parentTitle}」的委派` : upper ? `来自第一层「${subagentHeading(upper)}」的委派` : '来自第一层的委派';
  return <>
    <ReadonlySessionDialog
      label={level ? '第二层子智能体会话' : '子智能体会话'}
      closeLabel={closeLabel}
      covered={!!opened}
      contentLabel="子智能体过程"
      header={<>
        <strong className="subagent-session-title" title={`子智能体 ${item.agent.name}`}>{item.agent.name}{item.targetProject && ` · ${item.targetProject.name}`}</strong>
        {level && <span className="subagent-session-level" title={level}>{level}</span>}
        <span className={`subagent-state ${item.status}`}>{SUBAGENT_STATES[item.status]}</span>
      </>}
      notice={<>
        {running ? <LoaderCircle className="spin" aria-hidden="true" /> : <Info aria-hidden="true" />}
        {running ? `执行中，结论会交回${isNested(item) ? '上级子智能体' : '父会话'}` : '已结束'} · 子智能体会话只读，不能继续对话
      </>}
      onClose={onClose}
    >
      <ProcessStream key={item.id} item={item} items={items} source={source} onOpen={setOpenedId} />
    </ReadonlySessionDialog>
    {opened && <SubagentSessionView item={opened} items={items} closeLabel="返回第一层子智能体会话" onClose={() => setOpenedId(null)} />}
  </>;
}

const PROCESS_UNAVAILABLE = '过程暂时不可读；未重新启动执行。';

type ProcessRead = { page: SubagentProcessPage | null; offset: number };
type ProcessState =
  | (ProcessRead & { status: 'reading' })
  | (ProcessRead & { status: 'failed'; error: string; running: boolean })
  | { status: 'ready'; page: SubagentProcessPage; running: boolean };

async function readProcess(id: string, { page, offset }: ProcessRead, signal: AbortSignal): Promise<SubagentProcessPage> {
  // 续读只取下一页；轮询按原有深度刷新，整批成功后再替换，避免半途失败丢掉后面的记录。
  const items = offset > 0 && page ? [...page.items] : [];
  const loaded = page?.items.length ?? 0;
  for (;;) {
    const result = await fetchJson(`/api/subagents/${encodeURIComponent(id)}/process?offset=${offset}&limit=100`, { signal }, SubagentProcessPageSchema);
    if (!result.available && loaded > 0) throw new Error(PROCESS_UNAVAILABLE);
    const next = result.nextOffset;
    if ((!result.items.length && (loaded > 0 || next !== null)) ||
      (next !== null && (next !== offset + result.items.length || next >= result.total))) {
      throw new Error('过程分页未正常推进，请重试。');
    }
    items.push(...result.items);
    if (next === null || next >= loaded) return { ...result, items };
    offset = next;
  }
}

function ProcessStream({ item, items, source, onOpen }: {
  item: SubagentListItem; items: readonly SubagentListItem[]; source: string; onOpen: (id: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null), endRef = useRef<HTMLParagraphElement>(null), followRef = useRef(false);
  const [state, setState] = useState<ProcessState>({ status: 'reading', offset: 0, page: null });
  const running = !item.stopConfirmed;
  const { page } = state;

  useEffect(() => {
    if (state.status !== 'ready') {
      if (state.status === 'failed' && !running && !state.running) return;
      const controller = new AbortController();
      // 失败后只轮询已读范围；续读错误和重试位置保留到手动重试。
      const offset = state.status === 'failed' ? 0 : state.offset;
      const read = () => void readProcess(item.id, { page: state.page, offset }, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        if (state.status === 'failed' && state.offset > 0) setState({ ...state, page: result, running });
        else setState({ status: 'ready', page: result, running });
      }, error => {
        if (!controller.signal.aborted) setState({ ...state, status: 'failed', running, error: error instanceof Error ? error.message : '过程读取失败。' });
      });
      const timer = state.status === 'failed' && running ? setTimeout(read, 1500) : undefined;
      if (!timer) read();
      return () => { clearTimeout(timer); controller.abort(); };
    }

    // 仅空闲时调度；同一帧到达的轮询与交叉通知只有一个能取得本次快照。
    const start = (offset: number) => setState(current => current === state ? { status: 'reading', offset, page: state.page } : current);
    if (state.running !== running) { start(0); return; }
    const timer = running ? setTimeout(() => start(0), 1500) : undefined;
    const next = state.page.nextOffset;
    if (next === null || !endRef.current) return () => clearTimeout(timer);
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) start(next);
    }, { root: scrollRef.current, rootMargin: '0px 0px 120px' });
    observer.observe(endRef.current);
    return () => { clearTimeout(timer); observer.disconnect(); };
  }, [item.id, running, state]);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (scroll && state.status === 'ready' && followRef.current) scroll.scrollTop = scroll.scrollHeight;
  }, [state]);

  // 委派步骤可打开对应的第二层；所在过程页尚未读取时补在轨迹末尾，不等翻页才出现。
  const nowMs = useClock(items.some(child => child.parentSessionId === item.sessionId && phase(child) === 'running'));
  const links = subagentToolLinks(items, item.sessionId, nowMs, onOpen);
  const pendingLinks = [...links].reverse().map(([toolCallId, link]) => ({ toolCallId, link }));
  const timeline = subagentTimeline(item, page?.items ?? []);
  const outcome = subagentOutcome(item);
  return (
    <ScrollArea className="message-scroll" viewportRef={scrollRef} viewportTabIndex={0} fade onScroll={event => {
      const scroll = event.currentTarget;
      if (scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > FOLLOW_THRESHOLD_PX) followRef.current = false;
      else if (page?.nextOffset === null) followRef.current = true;
    }}>
      <div className="message-stream">
        {!page && state.status === 'reading' && <p className="subagent-session-state loading-reveal" role="status">正在读取过程…</p>}
        {page && !page.available && <p className="subagent-session-state" role="status">{PROCESS_UNAVAILABLE}</p>}
        {timeline.input && <DelegationInput entry={timeline.input} item={item} source={source} />}
        {(timeline.trace || pendingLinks.length > 0) && <ToolExecutionGroup records={timeline.records} {...(timeline.trace ? { trace: timeline.trace } : {})}
          toolLinks={links} extraToolLinks={pendingLinks} replyVisible={!!timeline.reply} />}
        {timeline.reply && <Reply entry={timeline.reply} item={item} />}
        {outcome && <p className={`subagent-outcome ${item.status}`} role="status"><CircleAlert aria-hidden="true" />{outcome}</p>}
        {state.status === 'failed' ? <>
          <p className="subagent-session-state" role="alert">{state.error}</p>
          <button type="button" className="load-earlier" onClick={() => setState({ ...state, status: 'reading' })}>重试读取过程</button>
        </> : page?.nextOffset != null && <p ref={endRef} className="subagent-session-state" role="status">
          {state.status === 'reading' ? '正在读取后续过程…' : '继续滚动读取后续过程'}
        </p>}
      </div>
    </ScrollArea>
  );
}
