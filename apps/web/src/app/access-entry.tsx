import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { LogOut } from 'lucide-react';
import { GLOBAL_ASSISTANT_SESSION_ID } from '@multivac/contracts';
import { MultivacIcon } from '../components/multivac-icon.js';
import { ConfirmProvider } from '../components/confirm-card.js';
import { Tooltip } from '../components/tooltip.js';
import { AccessIdentityError, loginRemote, logoutRemote, readAccessIdentity, type AccessIdentity } from '../data/access-api.js';
import { AssistantSessionsProvider, useAssistantSession } from '../features/assistant/assistant-session.js';
import { AssistantView } from '../features/assistant/assistant-view.js';
import { RemoteTaskReferences } from '../features/assistant/object-links.js';
import { RemoteConversationContext } from '../features/assistant/remote-context.js';
import { GlobalEventsProvider } from '../features/events/global-events-provider.js';
import { ProposalsProvider, useProposalsStore } from '../features/proposals/proposals-provider.js';
import { InboxButton } from '../features/tasks/inbox-button.js';
import { InboxDrawer, MobileInboxView } from '../features/tasks/inbox-view.js';
import { RemoteTaskRequestsProvider, useTaskRequests } from '../features/tasks/task-requests-provider.js';
import { DailyApp } from '../features/daily/daily-app.js';

import { useNarrowViewport } from './narrow-viewport.js';
import { MobileNavigation, useMobileKeyboard } from './mobile-navigation.js';
import { MobileSettingsView } from './mobile-settings.js';

const DRAFT_KEY = 'multivac.remote.unsent-draft';

/** 身份确定后才初始化 Provider；登录前不请求任何对话或工作台数据。 */
export function AccessEntry({ children }: { children: ReactNode }) {
  const [identity, setIdentity] = useState<AccessIdentity | null>(null);
  const [error, setError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const readVersion = useRef(0);
  const mounted = useRef(true);
  const refresh = useCallback(async () => {
    const version = ++readVersion.current;
    try {
      const value = await readAccessIdentity();
      if (mounted.current && version === readVersion.current) { setIdentity(value); setConnectionError(''); }
    } catch (cause) {
      if (!mounted.current || version !== readVersion.current) return;
      setConnectionError(cause instanceof Error ? cause.message : '连接失败，请重试。');
      if (cause instanceof AccessIdentityError && cause.status === 403) setIdentity({ kind: 'remote', authenticated: false, loginEnabled: false });
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const onCheck = () => void refresh();
    window.addEventListener('multivac.access-check', onCheck);
    window.addEventListener('focus', onCheck);
    const timer = window.setInterval(onCheck, 5000);
    return () => { mounted.current = false; ++readVersion.current; window.clearInterval(timer); window.removeEventListener('multivac.access-check', onCheck); window.removeEventListener('focus', onCheck); };
  }, [refresh]);

  async function login(): Promise<void> {
    if (busy || !token) return;
    setBusy(true); setError(''); ++readVersion.current;
    try { await loginRemote(token); await refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '登录失败。'); }
    finally { setToken(''); setBusy(false); }
  }
  async function logout(): Promise<void> {
    if (busy) return;
    setBusy(true); setError(''); ++readVersion.current;
    try { await logoutRemote(); setIdentity({ kind: 'remote', authenticated: false, loginEnabled: true }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '退出失败。'); }
    finally { setBusy(false); }
  }
  if (identity?.kind === 'local') return children;
  if (identity?.authenticated) return <RemoteConversationContext.Provider value={true}>
    <GlobalEventsProvider><ConfirmProvider><ProposalsProvider><AssistantSessionsProvider><RemoteTaskRequestsProvider>
      <RemoteSurface busy={busy} error={error || connectionError} onLogout={() => void logout()} />
    </RemoteTaskRequestsProvider></AssistantSessionsProvider></ProposalsProvider></ConfirmProvider></GlobalEventsProvider>
  </RemoteConversationContext.Provider>;
  return <main className="remote-login"><form onSubmit={event => { event.preventDefault(); void login(); }}>
    <MultivacIcon /><h1>连接 Multivac</h1>
    <p>{identity ? identity.loginEnabled ? '输入本机配置的访问 token，继续你的对话。' : '外部访问已关闭或地址不匹配，请在本机检查配置。' : '正在检查访问入口。'}</p>
    {identity?.loginEnabled && <><label htmlFor="access-token">访问 token</label><input id="access-token" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={4096} value={token} onChange={event => setToken(event.target.value)} disabled={busy} /><button type="submit" disabled={busy || !token}>{busy ? '正在登录…' : '登录'}</button></>}
    {error && <p role="alert">{error}</p>}
    {connectionError && <p role="alert">{connectionError}</p>}
    {(!identity || !identity.loginEnabled) && <button type="button" onClick={() => void refresh()}>重新检查</button>}
    {identity && <p>未发送的文字草稿保留在当前浏览器标签页。</p>}
  </form></main>;
}

/** 当前可见的只有全局对话，其中的请求已就地出现，不重复提示。 */
const REMOTE_VISIBLE_SESSIONS = [GLOBAL_ASSISTANT_SESSION_ID];

function RemoteSurface({ busy, error, onLogout }: { busy: boolean; error: string; onLogout: () => void }) {
  const narrow = useNarrowViewport();
  const root = useRef<HTMLDivElement>(null);
  useMobileKeyboard(root, narrow);
  const { items } = useTaskRequests();
  const [open, setOpen] = useState(false);
  const [dailyOpen, setDailyOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const scroll = useRef<Record<string, number>>({});
  const choices = useRef<Record<string, string>>({});
  function show(): void {
    // 新一次进入时收起已处理回执；保留待处理项。
    const item = items.find(value => value.id === selected);
    if (item?.status !== 'pending') { setSelected(null); setDetailOpen(false); }
    setDailyOpen(false);
    setSettingsOpen(false);
    setOpen(true);
  }
  const mobileSettings = narrow && settingsOpen;
  const mobileInbox = narrow && open && !mobileSettings;
  const mobileDaily = narrow && dailyOpen && !mobileInbox && !mobileSettings;
  const inbox = { selected, onSelect: setSelected, detailOpen, onDetail: setDetailOpen, scroll, choices, onClose: () => setOpen(false) };
  return <div ref={root} className={`remote-entry${narrow ? ' mobile-shell' : ''}`}>
    {!narrow && <header className="remote-header">
      <span><MultivacIcon />Multivac</span>
      <div className="remote-header-actions">
        <InboxButton open={open} inboxVisible={open} visibleSessionIds={REMOTE_VISIBLE_SESSIONS} onClick={show} />
        <Tooltip content="退出登录">
          <button className="icon-button remote-logout-button" type="button" aria-label="退出登录" disabled={busy} onClick={onLogout}>
            <LogOut aria-hidden="true" />
          </button>
        </Tooltip>
      </div>
    </header>}
    {error && !mobileSettings && <p role="alert" className="remote-error">{error}</p>}
    <RemoteConversation active={!narrow || (!open && !dailyOpen && !settingsOpen)} narrow={narrow} />
    {narrow ? <>
      <div className="remote-daily" hidden={!mobileDaily}><DailyApp active={mobileDaily} /></div>
      {mobileInbox && <MobileInboxView {...inbox} active />}
      {mobileSettings && <MobileSettingsView remote logoutBusy={busy} error={error} onLogout={onLogout} />}
      <MobileNavigation
        current={mobileSettings ? 'settings' : mobileInbox ? 'inbox' : mobileDaily ? 'daily' : 'conversation'}
        onConversation={() => { setDailyOpen(false); setSettingsOpen(false); inbox.onClose(); }}
        onDaily={() => { setOpen(false); setSettingsOpen(false); setDailyOpen(true); }}
        onInbox={() => { if (!mobileInbox) show(); }}
        onSettings={() => { setOpen(false); setDailyOpen(false); setSettingsOpen(true); }}
      />
    </> : <InboxDrawer {...inbox} open={open} active={open} />}
  </div>;
}

function RemoteConversation({ active, narrow }: { active: boolean; narrow: boolean }) {
  const entry = useAssistantSession();
  const proposals = useProposalsStore();
  const restored = useRef(false);
  useLayoutEffect(() => {
    if (entry?.session.status !== 'ready') return;
    try {
      if (!restored.current) {
        restored.current = true;
        const draft = sessionStorage.getItem(DRAFT_KEY);
        if (draft !== null && draft !== entry.session.pageState.draft) { entry.session.updateDraft(draft); return; }
      }
      sessionStorage.setItem(DRAFT_KEY, entry.session.pageState.draft);
    } catch { /* 存储不可用时不阻断发送；保留会话原有保存错误反馈。 */ }
  }, [entry]);
  useEffect(() => {
    let disposed = false; let reading = false;
    const refresh = async () => {
      if (disposed || reading) return;
      reading = true;
      try { await proposals.refresh(); } catch { /* 401/403 经统一 API 通知登录入口，网络错误保留已有卡片。 */ }
      finally { reading = false; }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 1500);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [proposals]);
  return <div className="remote-conversation" hidden={!active}>
    <RemoteTaskReferences records={entry?.session.toolExecutions}>
      <AssistantView active={active} focusOnActivate={!narrow} mobileTaskPrompts={narrow} />
    </RemoteTaskReferences>
  </div>;
}
