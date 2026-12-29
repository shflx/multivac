import { useMemo, useState } from 'react';
import { ChevronDown, LoaderCircle, Search, Settings, ShieldAlert, X } from 'lucide-react';
import { ScrollArea } from '../../components/scroll-area.js';
import { useDeviceSessions } from '../../data/device-sessions.js';
import { useMobileWritable } from '../../data/mobile-runtime.js';
import { pendingAuthorizations } from '../../features/assistant/tool-authorizations.js';
import { useTaskRequests } from '../../features/tasks/task-requests-provider.js';
import { activityTime, groupSessions, lastActivity, projectTitles, type SessionGroupId } from './chat-model.js';
import { ChatSheet } from './chat-sheet.js';
import type { DevicePageProps } from './ports.js';

const ROW_STATUS: Record<SessionGroupId, string> = {
  attention: '等待授权', running: '运行中', today: '空闲', earlier: '空闲',
};

export function SessionList({ active, nav }: DevicePageProps) {
  const { sessions, error, refresh } = useDeviceSessions(active);
  const { items } = useTaskRequests();
  const writable = useMobileWritable() && nav.writable;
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
    <section className="device-chat-page" aria-label="工作会话">
      <header className="device-chat-list-header">
        <div className="device-chat-list-title">
          <h1>会话</h1>
          <button type="button" className="device-chat-icon" aria-label="设置" onClick={() => nav.open({ kind: 'settings' })}>
            <Settings aria-hidden="true" />
          </button>
        </div>
        <div className="device-chat-filters">
          <label className="device-chat-search">
            <Search aria-hidden="true" />
            <input type="search" value={query} placeholder="搜索会话" aria-label="搜索会话" enterKeyHint="search"
              onChange={event => setQuery(event.target.value)} />
            {query && <button type="button" className="device-chat-icon" aria-label="清除搜索" onClick={() => setQuery('')}><X aria-hidden="true" /></button>}
          </label>
          {(projects.length > 0 || project !== null) && (
            <button type="button" className="device-chat-filter" aria-haspopup="dialog"
              aria-label={`项目筛选：${project ?? '全部项目'}`} onClick={() => setChoosing(true)}>
              <span>{project ?? '全部项目'}</span><ChevronDown aria-hidden="true" />
            </button>
          )}
        </div>
      </header>

      <ScrollArea className="device-chat-list" aria-label="会话列表">
        {error && sessions && (
          <p className="device-chat-list-error" role="alert">
            <span>{error}</span>
            <button type="button" disabled={!writable} onClick={() => void refresh()}>重试</button>
          </p>
        )}

        {sessions === null ? error || !writable ? (
          <div className="device-chat-empty" role="alert">
            <strong>会话列表未读取</strong>
            <p>{error || '连接恢复后会自动读取。'}</p>
            <button type="button" className="secondary-button" disabled={!writable} onClick={() => void refresh()}>重试</button>
          </div>
        ) : (
          <div className="device-chat-list-skeleton" role="status">
            <span className="sr-only">正在读取会话列表</span><i /><i /><i /><i />
          </div>
        ) : sessions.length === 0 ? (
          <div className="device-chat-empty">
            <strong>还没有工作会话</strong>
            <p>在电脑上新建会话后，可以在这里继续对话、停止运行和处理授权。</p>
          </div>
        ) : groups.length === 0 ? (
          <div className="device-chat-empty">
            <strong>没有找到</strong>
            <p>换个关键词，或查看全部项目。</p>
            <button type="button" className="secondary-button" onClick={clear}>清除条件</button>
          </div>
        ) : groups.map(group => (
          <section key={group.id} className="device-chat-group" aria-label={group.title}>
            <h2>{group.title}<span>{group.sessions.length}</span></h2>
            <ul>
              {group.sessions.map(session => (
                <li key={session.sessionId}>
                  <button type="button" className="device-chat-row" onClick={() => nav.open({ kind: 'work', id: session.sessionId })}>
                    <span className="device-chat-row-text">
                      <strong>{session.title}</strong>
                      <small>{[session.projectTitle, ROW_STATUS[group.id]].filter(Boolean).join(' · ')}</small>
                    </span>
                    {group.id === 'attention' ? <ShieldAlert className="attention" aria-hidden="true" />
                      : group.id === 'running' ? <LoaderCircle className="spin" aria-hidden="true" />
                        : <time dateTime={lastActivity(session)}>{activityTime(lastActivity(session), now)}</time>}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </ScrollArea>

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
