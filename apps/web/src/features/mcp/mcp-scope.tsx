import { useEffect, useRef, useState } from 'react';
import { UserRound } from 'lucide-react';
import { TaskFilter } from '../tasks/task-filter.js';
import { InfoTip } from '../../components/info-tip.js';
import type { McpRule, McpRuleTarget, McpScopeEntry } from '@multivac/contracts';
import { useOptionalWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { mcpApi, mcpCommand, mcpStateLabel } from './mcp-api.js';
import './mcp.css';

/** 项目、智能体和会话使用同一规则入口；草稿与最新版本分开，冲突不能覆盖输入。传入 serviceId 时只展示当前服务的规则。 */
export function McpScope({ kind, id, active = true, title = 'MCP 服务与工具', serviceId }: { kind: McpRuleTarget['kind']; id: string; active?: boolean; title?: string; serviceId?: string }) {
  const [entries, setEntries] = useState<McpScopeEntry[]>([]), [error, setError] = useState('');
  const generation = useRef(0);
  async function load() {
    const read = ++generation.current;
    try { const result = await mcpApi<McpScopeEntry[]>(`/scope?kind=${kind}&id=${encodeURIComponent(id)}`); if (read === generation.current) { setEntries(result); setError(''); } }
    catch (cause) { if (read === generation.current) setError((cause as Error).message); }
  }
  useEffect(() => { setEntries([]); if (active) void load(); return () => { generation.current++; }; }, [kind, id, active]);
  useOptionalWorkbenchEvents(event => { if (active && ['mcp.changed', 'workbench.connected', 'session.changed'].includes(event.type)) void load(); });
  const shown = serviceId ? entries.filter(entry => entry.service.serviceId === serviceId) : entries;
  return <section className="detail-section mcp-scope" aria-label="MCP 服务规则">
    {/* 规则的边界说明收进标题旁 ⓘ，不占正文；规则由事件流实时同步，仅在出错时提供重试。 */}
    <div className="section-title">
      <h3>{title}</h3>
      <InfoTip label={`${title}说明`}>{kind === 'project' ? '项目可排除服务或选择账号。未选择时使用会话连接或服务默认账号。' : kind === 'agent' ? '允许时遵循服务和工具策略。禁止时此智能体无法调用该服务。' : kind === 'coordinator' ? '停用后，全局 Multivac 的会话不再提供此服务。' : '临时停用仅影响本会话。'}</InfoTip>
    </div>
    {error && <p role="alert" className="form-error">{error} <button type="button" className="inline-link" onClick={() => void load()}>重试</button></p>}
    {!shown.length && !error && <p className="section-hint">尚无已登记服务，或正在读取。</p>}
    {shown.map(entry => <ScopeRow key={`${kind}:${id}:${entry.service.serviceId}`} entry={entry} kind={kind} ownerId={id} hideServiceName={Boolean(serviceId)} reload={load} />)}
  </section>;
}

function ScopeRow({ entry, kind, ownerId, hideServiceName, reload }: { entry: McpScopeEntry; kind: McpRuleTarget['kind']; ownerId: string; hideServiceName: boolean; reload: () => Promise<void> }) {
  const empty: McpRuleTarget = kind === 'project' ? { kind, projectId: ownerId, excluded: false, accountId: null } : kind === 'agent' ? { kind, agentId: ownerId, preferred: false, enabled: true } : kind === 'coordinator' ? { kind, disabled: false } : { kind, sessionId: ownerId, disabled: false };
  const [draft, setDraft] = useState(entry.rule?.target ?? empty), [base, setBase] = useState(entry.rule?.revision ?? 0), [busy, setBusy] = useState(false), [dirty, setDirty] = useState(false), [error, setError] = useState('');
  useEffect(() => { if (!dirty) { setDraft(entry.rule?.target ?? empty); setBase(entry.rule?.revision ?? 0); } }, [entry.rule, dirty]);
  function change(target: McpRuleTarget) { setDraft(target); setDirty(true); setError(''); }
  async function save() {
    setBusy(true); setError('');
    try { const rule = await mcpApi<McpRule>('/rule', { commandId: mcpCommand(), serviceId: entry.service.serviceId, revision: base, target: draft }); setBase(rule.revision); setDraft(rule.target); setDirty(false); await reload(); }
    catch (cause) { setError((cause as Error).message); await reload(); }
    finally { setBusy(false); }
  }
  const availabilityNote = entry.availability?.details.join('；');
  const saved = entry.rule?.target;
  const prohibited = saved?.kind === 'agent' && !saved.enabled || saved?.kind === 'coordinator' && saved.disabled || saved?.kind === 'project' && saved.excluded;
  const locked = busy || !entry.editable;
  const stateText = prohibited ? '已禁止' : entry.service.enabled ? '已启用' : '已停用';
  const stateTone = prohibited ? 'danger' : entry.service.enabled ? 'enabled' : 'muted';

  return <form className="mcp-rule-row" onSubmit={event => { event.preventDefault(); void save(); }}>
    <div className="mcp-rule-head">
      {!hideServiceName && (
        <div className="mcp-rule-identity">
          <strong>{entry.service.name}</strong>
          <span className={`mcp-rule-badge ${stateTone}`}>{stateText}</span>
        </div>
      )}
      <div className="mcp-rule-controls">
        {draft.kind === 'agent' && (
          <span className="mcp-switch-pair">
            <span className="mcp-switch-label">{draft.enabled ? '允许使用' : '已禁止'}</span>
            <button
              type="button"
              role="switch"
              className="preference-switch"
              aria-label="允许此智能体使用服务"
              aria-checked={draft.enabled}
              disabled={locked}
              onClick={() => change({ ...draft, enabled: !draft.enabled })}
            >
              <span aria-hidden="true" />
            </button>
          </span>
        )}
        {draft.kind === 'project' && (
          <span className="mcp-switch-pair">
            <span className="mcp-switch-label">在本项目排除</span>
            <button
              type="button"
              role="switch"
              className="preference-switch"
              aria-label="在本项目排除"
              aria-checked={draft.excluded}
              disabled={locked}
              onClick={() => change({ ...draft, excluded: !draft.excluded })}
            >
              <span aria-hidden="true" />
            </button>
          </span>
        )}
        {draft.kind === 'coordinator' && (
          <span className="mcp-switch-pair">
            <span className="mcp-switch-label">在全局 Multivac 停用</span>
            <button
              type="button"
              role="switch"
              className="preference-switch"
              aria-label="在全局 Multivac 停用"
              aria-checked={draft.disabled}
              disabled={locked}
              onClick={() => change({ ...draft, disabled: !draft.disabled })}
            >
              <span aria-hidden="true" />
            </button>
          </span>
        )}
        {draft.kind === 'session' && (
          <span className="mcp-switch-pair">
            <span className="mcp-switch-label">在本会话临时停用</span>
            <button
              type="button"
              role="switch"
              className="preference-switch"
              aria-label="在本会话临时停用"
              aria-checked={draft.disabled}
              disabled={locked}
              onClick={() => change({ ...draft, disabled: !draft.disabled })}
            >
              <span aria-hidden="true" />
            </button>
          </span>
        )}
      </div>
    </div>
    {draft.kind === 'project' && (
      <div className="mcp-scope-field mcp-scope-account">
        <span>项目账号</span>
        <TaskFilter label="项目账号" name="项目账号" icon={UserRound} appearance="field" className="compact-select" portal disabled={locked} value={draft.accountId ?? ''}
          options={[{ id: '', label: '未选择' }, ...entry.accounts.filter(account => account.state !== 'revoked').map(account => ({ id: account.accountId, label: `${account.label} · ${mcpStateLabel(account.state)}` }))]}
          onChange={id => change({ ...draft, accountId: id || null })} />
      </div>
    )}
    {entry.disabledAgents?.map(agent => <p key={agent.agentId} className="section-hint">{agent.name} · 已禁止</p>)}
    {availabilityNote && <p className="section-hint">{availabilityNote}</p>}
    {entry.reason && <p className="section-hint">{entry.reason}</p>}
    {!entry.editable && <p className="section-hint">此归属当前只读，规则仍保留。</p>}
    {base !== (entry.rule?.revision ?? 0) && dirty && <p role="status">规则已在别处变化。输入已保留，请刷新后重新编辑。</p>}
    {error && <p role="alert" className="form-error">{error}</p>}
    {/* 只有改动后才出现保存与放弃，未修改的规则保持安静。 */}
    {dirty && <div className="mcp-actions"><button type="button" className="secondary-button" disabled={busy} onClick={() => { setDraft(entry.rule?.target ?? empty); setBase(entry.rule?.revision ?? 0); setDirty(false); setError(''); }}>放弃草稿并采用最新规则</button><button className="primary-button" disabled={locked || base !== (entry.rule?.revision ?? 0)}>保存规则</button></div>}
  </form>;
}
