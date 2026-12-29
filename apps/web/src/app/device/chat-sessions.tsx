import { useMemo, useState } from 'react';
import { ChevronDown, LoaderCircle, MessagesSquare, Search, SearchX, Shield, X } from 'lucide-react';
import { useDeviceSessions } from '../../data/device-sessions.js';
import { pendingAuthorizations } from '../../features/assistant/tool-authorizations.js';
import { useTaskRequests } from '../../features/tasks/task-requests-provider.js';
import { activityTime, groupSessions, lastActivity, projectTitles, type SessionGroupId } from './chat-model.js';
import { ChatSheet } from './chat-sheet.js';
import type { DevicePageProps } from './ports.js';
import { Empty, LoadError, RootHead, Skeleton } from './tasks-ui.js';

const ROW_STATUS: Record<SessionGroupId, string> = {
  attention: '等待你授权', running: '运行中', today: '空闲', earlier: '空闲',
};

export function SessionList({ active, nav }: DevicePageProps) {
  const { sessions, error, refresh } = useDeviceSessions(active);
  const { items } = useTaskRequests();
  const [query, setQuery] = useState('');
  const [project, setProject] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);

  const waiting = useMemo(() => new Set(pendingAuthorizations(items.flatMap(item =>
    item.status === 'pending' && item.authorization ? [item.authorization] : [])).map(request => request.sessionId)), [items]);

  const now = new Date();
  const groups = groupSessions(sessions ?? [], { query, project, waiting, now });
  const projects = projectTitles(sessions ?? []);

  function clear() {
    setQuery('');
    setProject(null);
  }

  return (
    <section className="dt-page" aria-label="工作会话">
      <RootHead title="会话" nav={nav} />
      {(sessions?.length ?? 0) > 0 && (
        <div className="dt-tools">
          <label className="dt-field">
            <Search aria-hidden="true" />
            <input type="search" value={query} placeholder="搜索会话" aria-label="搜索会话" enterKeyHint="search"
              onChange={event => setQuery(event.target.value)} />
            {query && <button type="button" className="dt-icon" aria-label="清除搜索" onClick={() => setQuery('')}><X aria-hidden="true" /></button>}
          </label>
          {(projects.length > 0 || project !== null) && (
            <button type="button" className={`dt-pick${project ? ' on' : ''}`} aria-haspopup="dialog"
              aria-label={`项目筛选：${project ?? '全部项目'}`} onClick={() => setChoosing(true)}>
              <span>{project ?? '全部项目'}</span><ChevronDown aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      <div className="dt-scroll" role="region" aria-label="会话列表">
        {error && <LoadError message={error} onRetry={() => void refresh()} />}

        {sessions === null ? !error && <Skeleton label="正在读取会话列表" />
          : sessions.length === 0 ? (
            <Empty icon={<MessagesSquare aria-hidden="true" />} title="还没有工作会话">
              在电脑上新建会话后，可以在这里继续对话、停止运行和处理授权。
            </Empty>
          ) : groups.length === 0 ? (
            <Empty icon={<SearchX aria-hidden="true" />} title="没有找到"
              action={<button type="button" className="dt-button" onClick={clear}>清除条件</button>}>
              换个关键词，或查看全部项目。
            </Empty>
          ) : groups.map(group => (
            <section key={group.id} className="dt-group" aria-label={group.title}>
              <h2 data-group={group.id}>{group.title}<i>{group.sessions.length}</i></h2>
              <div className="dt-card">
                {group.sessions.map(session => (
                  <button key={session.sessionId} type="button" className="dt-row" onClick={() => nav.open({ kind: 'work', id: session.sessionId })}>
                    <span className="dt-row-text">
                      <strong>{session.title}</strong>
                      <small>
                        {session.projectTitle && `${session.projectTitle} · `}
                        <span className={`dt-tone${group.id === 'attention' ? ' warn' : ''}`}>{ROW_STATUS[group.id]}</span>
                      </small>
                    </span>
                    {group.id === 'attention' ? <Shield className="dt-waiting" aria-hidden="true" />
                      : group.id === 'running' ? <LoaderCircle className="dt-running spin" aria-hidden="true" />
                        : <time dateTime={lastActivity(session)}>{activityTime(lastActivity(session), now)}</time>}
                  </button>
                ))}
              </div>
            </section>
          ))}
      </div>

      {choosing && active && (
        <ChatSheet title="选择项目" onClose={() => setChoosing(false)}>
          {[null, ...projects].map(title => (
            <button key={title ?? ''} type="button" className="device-chat-option" aria-pressed={title === project}
              onClick={() => { setProject(title); setChoosing(false); }}>
              <span>{title ?? '全部项目'}</span>
            </button>
          ))}
        </ChatSheet>
      )}
    </section>
  );
}
