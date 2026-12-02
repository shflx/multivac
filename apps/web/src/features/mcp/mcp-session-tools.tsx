import { useEffect, useId, useRef, useState } from 'react';
import { CircleAlert, LoaderCircle, Plug, Settings2 } from 'lucide-react';
import { GLOBAL_ASSISTANT_SESSION_ID, type McpScopeEntry } from '@multivac/contracts';
import { SessionAuthorizationsDialog } from '../authorizations/session-authorizations-dialog.js';
import { usePageOpener } from '../assistant/object-links.js';
import { useOptionalWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { mcpApi, mcpCommand } from './mcp-api.js';
import './mcp-session-tools.css';

export function McpSessionTools({ sessionId, disabled }: { sessionId: string; disabled: boolean }) {
  const openPage = usePageOpener();
  const [open, setOpen] = useState(false), [loading, setLoading] = useState(false), [error, setError] = useState('');
  const [entries, setEntries] = useState<McpScopeEntry[]>([]), [busy, setBusy] = useState(false);
  const [showAuthorization, setShowAuthorization] = useState(false);
  const menu = useRef<HTMLDivElement>(null), generation = useRef(0);
  const menuId = useId();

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
    if (!open) return;
    const close = (event: PointerEvent) => { if (!menu.current?.parentElement?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);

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
  return <div className="mcp-session-tools">
    <button type="button" className="mcp-session-trigger" aria-expanded={open} aria-controls={menuId} disabled={disabled}
      title="本会话的 MCP 服务" onClick={() => { setOpen(value => !value); if (!open) void load(); }}>
      <Plug aria-hidden="true" /><span className="mcp-session-label">MCP</span>
    </button>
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
