import { useEffect, useId, useRef, useState } from 'react';
import { CircleAlert, LoaderCircle, Plug, Settings2 } from 'lucide-react';
import { GLOBAL_ASSISTANT_SESSION_ID, type McpScopeEntry } from '@multivac/contracts';
import { Tooltip } from '../../components/tooltip.js';
import { SessionAuthorizationsDialog } from '../authorizations/session-authorizations-dialog.js';
import { usePageOpener } from '../assistant/object-links.js';
import { useOptionalWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { mcpApi, mcpCommand } from './mcp-api.js';
import './mcp-session-tools.css';

export interface McpSessionStatusSummary {
  hasEntries: boolean;
  totalCount: number;
  activeCount: number;
  attention: boolean;
}

/** 读取并维护本会话的 MCP 服务状态，供能力面板与状态提醒点共用。 */
export function useMcpSessionTools(sessionId: string, enabled: boolean) {
  const [loading, setLoading] = useState(false), [error, setError] = useState('');
  const [entries, setEntries] = useState<McpScopeEntry[]>([]), [busy, setBusy] = useState(false);
  const generation = useRef(0);

  async function load() {
    if (!enabled) return;
    const read = ++generation.current;
    setLoading(true);
    try {
      const next = await mcpApi<McpScopeEntry[]>(`/scope?kind=session&id=${encodeURIComponent(sessionId)}`);
      if (read === generation.current) { setEntries(next); setError(''); }
    } catch (cause) {
      if (read === generation.current) setError((cause as Error).message);
    } finally {
      if (read === generation.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (!enabled) {
      setEntries([]);
      setError('');
      setLoading(false);
      return;
    }
    void load();
    return () => { generation.current++; };
  }, [sessionId, enabled]);

  useOptionalWorkbenchEvents(event => {
    if (enabled && ['mcp.changed', 'workbench.connected'].includes(event.type)) void load();
  });

  async function toggle(entry: McpScopeEntry, disabled: boolean) {
    setBusy(true);
    try {
      await mcpApi('/rule', { commandId: mcpCommand(), serviceId: entry.service.serviceId, revision: entry.rule?.revision ?? 0,
        target: { kind: 'session', sessionId, disabled } });
      await load();
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  let activeCount = 0;
  let attention = Boolean(error);
  for (const entry of entries) {
    const paused = entry.rule?.target.kind === 'session' && entry.rule.target.disabled;
    const available = Boolean(entry.availability?.available);
    if (!paused && available) activeCount += 1;
    if (paused || !available) attention = true;
  }

  const summary: McpSessionStatusSummary = {
    hasEntries: enabled && (entries.length > 0 || Boolean(error)),
    totalCount: entries.length,
    activeCount,
    attention: enabled && attention,
  };

  return { entries, loading, error, busy, summary, load, toggle };
}

const CAP_GROUP_PREVIEW_LIMIT = 5;

/** 嵌入式 MCP 服务列表：紧凑单行开关，已启用优先，超过 5 条自动折叠余项。 */
export function McpSessionPanel({ sessionId, state, onAuthorizations }: {
  sessionId: string;
  onAuthorizations?: () => void;
  state: ReturnType<typeof useMcpSessionTools>;
}) {
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { void state.load(); }, [sessionId]);

  const ordered = [
    ...state.entries.filter(entry => !(entry.rule?.target.kind === 'session' && entry.rule.target.disabled) && Boolean(entry.availability?.available)),
    ...state.entries.filter(entry => (entry.rule?.target.kind === 'session' && entry.rule.target.disabled) || !entry.availability?.available),
  ];
  const canToggle = ordered.length > CAP_GROUP_PREVIEW_LIMIT;
  const visible = canToggle && !expanded ? ordered.slice(0, CAP_GROUP_PREVIEW_LIMIT) : ordered;

  return <>
    <div className="cap-heading">
      <span>MCP</span>
      {state.summary.attention && <i className="composer-capabilities-dot" aria-hidden="true" />}
      {onAuthorizations && <button type="button" className="cap-heading-action" onClick={onAuthorizations}>会话授权</button>}
      {canToggle && (
        <button type="button" className="cap-heading-action" onClick={() => setExpanded(value => !value)}>
          {expanded ? '收起' : `全部 ${ordered.length}`}
        </button>
      )}
    </div>
    {state.error ? (
      <div className="cap-error" role="alert"><CircleAlert aria-hidden="true" /><span>{state.error}</span></div>
    ) : state.loading && !state.entries.length ? (
      <p className="cap-empty">正在读取…</p>
    ) : (
      <div className="cap-list">
        {visible.map(entry => {
          const paused = entry.rule?.target.kind === 'session' && entry.rule.target.disabled;
          const reason = entry.availability?.details.join('；') || entry.reason || '';
          const status = paused ? 'paused' : !entry.availability?.available ? 'blocked' : entry.connected ? 'ready' : 'disconnected';
          const label = { paused: '本会话已停用', blocked: reason.split('；')[0] || '不可用', ready: '已连接', disconnected: '等待按需连接' }[status];
          return <div key={entry.service.serviceId} className={`cap-row cap-row-static ${status}`} title={reason ? `${label}：${reason}` : label}>
            <span className={`mcp-session-dot ${status}`} aria-hidden="true" />
            <span className="cap-title">{entry.service.name}</span>
            {entry.editable ? <button type="button" role="switch" className="preference-switch" aria-checked={!paused}
              aria-label={`在本会话${paused ? '启用' : '停用'} ${entry.service.name}`} disabled={state.busy} onClick={() => void state.toggle(entry, !paused)}><span aria-hidden="true" /></button>
              : <span className="cap-meta">{label}</span>}
          </div>;
        })}
      </div>
    )}
  </>;
}

export function McpSessionAuthorizationsHost({ sessionId, open, onClose }: { sessionId: string; open: boolean; onClose(): void }) {
  if (!open) return null;
  return <SessionAuthorizationsDialog sessionId={sessionId} title="全局 Multivac" onClose={onClose} />;
}

export function McpSessionTools({ sessionId, disabled, open: controlledOpen, onOpenChange, hideTrigger = false, onStatusChange }: {
  sessionId: string;
  disabled: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  hideTrigger?: boolean;
  onStatusChange?: (summary: McpSessionStatusSummary) => void;
}) {
  const openPage = usePageOpener();
  const [internalOpen, setInternalOpen] = useState(false);
  const [loading, setLoading] = useState(false), [error, setError] = useState('');
  const [entries, setEntries] = useState<McpScopeEntry[]>([]), [busy, setBusy] = useState(false);
  const [showAuthorization, setShowAuthorization] = useState(false);
  const menu = useRef<HTMLDivElement>(null), generation = useRef(0);
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;
  const menuId = useId();
  const open = controlledOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  async function load() {
    const read = ++generation.current;
    setLoading(true);
    try {
      const entries = await mcpApi<McpScopeEntry[]>(`/scope?kind=session&id=${encodeURIComponent(sessionId)}`);
      if (read === generation.current) { setEntries(entries); setError(''); }
    } catch (cause) {
      if (read === generation.current) setError((cause as Error).message);
    } finally {
      if (read === generation.current) setLoading(false);
    }
  }
  useEffect(() => { void load(); return () => { generation.current++; }; }, [sessionId]);
  useOptionalWorkbenchEvents(event => { if (['mcp.changed', 'workbench.connected'].includes(event.type)) void load(); });
  useEffect(() => {
    if (open) void load();
  }, [open]);
  useEffect(() => {
    let activeCount = 0;
    let attention = Boolean(error);
    for (const entry of entries) {
      const paused = entry.rule?.target.kind === 'session' && entry.rule.target.disabled;
      const available = Boolean(entry.availability?.available);
      if (!paused && available) activeCount += 1;
      if (paused || !available) attention = true;
    }
    onStatusChangeRef.current?.({
      hasEntries: entries.length > 0 || Boolean(error),
      totalCount: entries.length,
      activeCount,
      attention,
    });
  }, [entries, error]);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      const container = hideTrigger ? menu.current : menu.current?.parentElement;
      if (!container?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open, hideTrigger]);

  async function toggle(entry: McpScopeEntry, disabled: boolean) {
    setBusy(true);
    try {
      await mcpApi('/rule', { commandId: mcpCommand(), serviceId: entry.service.serviceId, revision: entry.rule?.revision ?? 0,
        target: { kind: 'session', sessionId, disabled } });
      await load();
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  if (!entries.length && !loading && !error) return null;
  if (hideTrigger && !open && !showAuthorization) return null;
  return <div className="mcp-session-tools">
    {!hideTrigger && <Tooltip content="本会话的 MCP 服务" side="top">
      <button type="button" className="mcp-session-trigger" aria-expanded={open} aria-controls={menuId} disabled={disabled}
        onClick={() => setOpen(!open)}>
        <Plug aria-hidden="true" /><span className="mcp-session-label">MCP</span>
      </button>
    </Tooltip>}
    {open && <div ref={menu} className="mcp-session-menu" id={menuId} role="dialog" aria-label="本会话的 MCP 工具"
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false); } }}>
      <div className="mcp-session-heading"><strong>MCP 服务</strong></div>
      {error && <p className="mcp-session-error" role="alert"><CircleAlert aria-hidden="true" />{error}</p>}
      <div className="mcp-session-list">
        {loading && !entries.length && <p className="mcp-session-empty loading-reveal"><LoaderCircle className="spin" aria-hidden="true" />正在读取…</p>}
        {entries.map(entry => {
          const paused = entry.rule?.target.kind === 'session' && entry.rule.target.disabled;
          const reason = entry.availability?.details.join('；') || entry.reason || '';
          const status = paused ? 'paused' : !entry.availability?.available ? 'blocked' : entry.connected ? 'ready' : 'disconnected';
          const label = { paused: '本会话已停用', blocked: reason.split('；')[0] || '不可用', ready: '已连接', disconnected: '等待按需连接' }[status];
          return <section key={entry.service.serviceId} className={`mcp-session-service ${status}`} aria-label={entry.service.name}>
            <header title={reason || undefined}>
              <span className={`mcp-session-dot ${status}`} aria-hidden="true" />
              <span className="mcp-session-name"><strong>{entry.service.name}</strong><small>{label}</small></span>
              {entry.editable && <button type="button" role="switch" className="preference-switch" aria-checked={!paused}
                aria-label={`在本会话${paused ? '启用' : '停用'} ${entry.service.name}`} disabled={busy} onClick={() => void toggle(entry, !paused)}><span aria-hidden="true" /></button>}
            </header>
          </section>;
        })}
      </div>
      <div className="mcp-session-footer">
        {sessionId === GLOBAL_ASSISTANT_SESSION_ID && <button type="button" onClick={() => setShowAuthorization(true)}>会话授权</button>}
        {openPage && <button type="button" onClick={() => { setOpen(false); openPage('skills'); }}><Settings2 aria-hidden="true" />管理 MCP</button>}
      </div>
    </div>}
    {showAuthorization && <SessionAuthorizationsDialog sessionId={sessionId} title="全局 Multivac" onClose={() => setShowAuthorization(false)} />}
  </div>;
}
