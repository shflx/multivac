import { useEffect, useRef, useState } from 'react';
import { UserRound } from 'lucide-react';
import { TaskFilter } from '../tasks/task-filter.js';
import { InfoTip } from '../../components/info-tip.js';
import type { McpRule, McpRuleTarget, McpScopeEntry } from '@multivac/contracts';
import { useOptionalWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { MCP_EFFECTS, MCP_EFFECT_LABELS, mcpApi, mcpCommand, mcpStateLabel } from './mcp-api.js';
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
    {/* 规则的边界说明收进标题旁 ⓘ，不占正文。 */}
    <div className="section-title"><h3>{title}</h3><InfoTip label={`${title}说明`}>{kind === 'project' ? '项目可以排除服务并明确选择账号。账号未选择时，不自动回落到其他账号。' : kind === 'agent' ? '偏好只调整顺序。效果上限与项目、会话和宿主限制共同生效。' : '临时停用持续到本会话明确重新启用；刷新、重启和归档恢复不会清除它。'} 每次实际调用仍需要单次许可。</InfoTip>{!serviceId && <button type="button" className="inline-link" onClick={() => void load()}>核对最新规则</button>}</div>
    {error && <p role="alert" className="form-error">{error}</p>}
    {!shown.length && !error && <p className="section-hint">尚无已登记服务，或正在读取。</p>}
    {shown.map(entry => <ScopeRow key={`${kind}:${id}:${entry.service.serviceId}`} entry={entry} kind={kind} ownerId={id} hideServiceName={Boolean(serviceId)} reload={load} />)}
  </section>;
}
function ScopeRow({ entry, kind, ownerId, hideServiceName, reload }: { entry: McpScopeEntry; kind: McpRuleTarget['kind']; ownerId: string; hideServiceName: boolean; reload: () => Promise<void> }) {
  const empty: McpRuleTarget = kind === 'project' ? { kind, projectId: ownerId, excluded: false, accountId: null } : kind === 'agent' ? { kind, agentId: ownerId, preferred: false, effectCeiling: [...MCP_EFFECTS] } : { kind, sessionId: ownerId, disabled: false };
  const [draft, setDraft] = useState(entry.rule?.target ?? empty), [base, setBase] = useState(entry.rule?.revision ?? 0), [busy, setBusy] = useState(false), [dirty, setDirty] = useState(false), [error, setError] = useState('');
  useEffect(() => { if (!dirty) { setDraft(entry.rule?.target ?? empty); setBase(entry.rule?.revision ?? 0); } }, [entry.rule, dirty]);
  function change(target: McpRuleTarget) { setDraft(target); setDirty(true); setError(''); }
  async function save() {
    setBusy(true); setError('');
    try { const rule = await mcpApi<McpRule>('/rule', { commandId: mcpCommand(), serviceId: entry.service.serviceId, revision: base, target: draft }); setBase(rule.revision); setDraft(rule.target); setDirty(false); await reload(); }
    catch (cause) { setError((cause as Error).message); await reload(); }
    finally { setBusy(false); }
  }
  // 规则默认允许且未收窄效果上限时保持安静，仅在受限或被排除时展示原因。
  const ceilingNarrowed = Boolean(entry.availability && entry.availability.effectCeiling.length < MCP_EFFECTS.length);
  const availabilityNote = entry.availability && (!entry.availability.available || ceilingNarrowed)
    ? [
        ...(!entry.availability.available ? [entry.availability.details.join('；')] : []),
        ...(ceilingNarrowed ? [`效果上限：${entry.availability.effectCeiling.map(effect => MCP_EFFECT_LABELS[effect]).join('、') || '无'}`] : []),
      ].filter(Boolean).join(' · ')
    : '';
  return <form className="mcp-rule-row" onSubmit={event => { event.preventDefault(); void save(); }}>
    {!hideServiceName && <strong>{entry.service.name} · {entry.service.enabled ? '已启用' : '已停用'}</strong>}
    <fieldset disabled={busy || !entry.editable}>
      {draft.kind === 'project' && <><label><input type="checkbox" checked={draft.excluded} onChange={event => change({ ...draft, excluded: event.target.checked })} />在本项目排除</label><div className="mcp-scope-field">项目账号<TaskFilter label="项目账号" name="项目账号" icon={UserRound} appearance="field" className="compact-select" portal disabled={busy || !entry.editable} value={draft.accountId ?? ''}
        options={[{ id: '', label: '未选择' }, ...entry.accounts.filter(account => account.state !== 'revoked').map(account => ({ id: account.accountId, label: `${account.label} · ${mcpStateLabel(account.state)}` }))]}
        onChange={id => change({ ...draft, accountId: id || null })} /></div></>}
      {draft.kind === 'agent' && <><label><input type="checkbox" checked={draft.preferred} onChange={event => change({ ...draft, preferred: event.target.checked })} />优先使用</label><span>效果上限</span>{MCP_EFFECTS.map(effect => <label key={effect}><input type="checkbox" checked={draft.effectCeiling.includes(effect)} onChange={event => change({ ...draft, effectCeiling: event.target.checked ? [...draft.effectCeiling, effect] : draft.effectCeiling.filter(value => value !== effect) })} />{MCP_EFFECT_LABELS[effect]}</label>)}</>}
      {draft.kind === 'session' && <label><input type="checkbox" checked={draft.disabled} onChange={event => change({ ...draft, disabled: event.target.checked })} />在本会话临时停用</label>}
    </fieldset>
    {availabilityNote && <p className="section-hint">{availabilityNote}</p>}
    {entry.reason && <p className="section-hint">{entry.reason}</p>}
    {!entry.editable && <p className="section-hint">此归属当前只读，规则仍保留。</p>}
    {base !== (entry.rule?.revision ?? 0) && dirty && <p role="status">规则已在别处变化。输入已保留，请核对最新规则后重新编辑。</p>}
    {error && <p role="alert" className="form-error">{error}</p>}
    {/* 只有改动后才出现保存与放弃，未修改的规则保持安静。 */}
    {dirty && <div className="mcp-actions"><button type="button" className="secondary-button" disabled={busy} onClick={() => { setDraft(entry.rule?.target ?? empty); setBase(entry.rule?.revision ?? 0); setDirty(false); setError(''); }}>放弃草稿并采用最新规则</button><button className="primary-button" disabled={busy || !entry.editable || base !== (entry.rule?.revision ?? 0)}>保存规则</button></div>}
  </form>;
}
