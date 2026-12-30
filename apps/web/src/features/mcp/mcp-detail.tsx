import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronRight, CircleAlert, Globe, KeyRound, Link2, LoaderCircle, MessageSquare, Plus, Power, Search, ShieldCheck, SquareTerminal, Trash2, UserRound, X } from 'lucide-react';
import { TaskFilter } from '../tasks/task-filter.js';
import { GLOBAL_ASSISTANT_SESSION_ID, type McpAccount, type McpCall, type McpCallPolicy, type McpCatalog, type McpConnectionPreview, type McpManagementDetail, type WorkspaceSession } from '@multivac/contracts';
import { useConfirm } from '../../components/confirm-card.js';
import { Disclosure } from '../../components/disclosure.js';
import { DetailTabPanel, DetailTabs } from '../../components/detail-tabs.js';
import { InfoTip } from '../../components/info-tip.js';
import { Tooltip } from '../../components/tooltip.js';
import { listWorkspaceSessions } from '../../data/workspace-api.js';
import { McpAccountEditor } from './mcp-account.js';
import { McpConfigCard } from './mcp-config-card.js';
import { MCP_EFFECT_LABELS, MCP_POLICY_LABELS, mcpApi, mcpErrorLabel, mcpCommand, mcpStateLabel, mcpTransportLabel } from './mcp-api.js';
import './mcp-session-tools.css';

type McpTab = 'overview' | 'tools' | 'calls';

export function McpDetail({ detail, refresh, onBusy, onDirty, onOpenSession }: { detail: McpManagementDetail; refresh: () => Promise<void>; onBusy: (value: boolean) => void; onDirty: (value: boolean) => void; onOpenSession?: (id: string) => void }) {
  const confirm = useConfirm(), service = detail.service;
  const [busy, setBusy] = useState(false), [probing, setProbing] = useState(false), [accountBusy, setAccountBusy] = useState(false), [accountDirty, setAccountDirty] = useState(false), [configBusy, setConfigBusy] = useState(false), [configDirty, setConfigDirty] = useState(false), [error, setError] = useState('');
  const [accountId, setAccountId] = useState(''), [label, setLabel] = useState(''), [auth, setAuth] = useState<McpAccount['auth']>('none');
  const [sessions, setSessions] = useState<WorkspaceSession[]>([]);
  const [resourceSessionId, setResourceSessionId] = useState('');
  const [probeResult, setProbeResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [call, setCall] = useState<McpCall | null>(null), [stopId, setStopId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false), [toolQuery, setToolQuery] = useState(''), [tab, setTab] = useState<McpTab>('overview');
  const createIntent = useRef<{ commandId: string; serviceId: string; revision: number; label: string; auth: McpAccount['auth'] } | null>(null);
  const account = detail.accounts.find(value => value.accountId === accountId);
  // 手动测试优先使用账号区选中的账号，默认使用当前服务的默认账号。
  const readyAccounts = detail.accounts.filter(value => value.state === 'ready');
  const connectAccount = account ?? readyAccounts.find(value => value.accountId === detail.effectiveDefaultAccountId);
  useEffect(() => { onBusy(busy || probing || accountBusy || configBusy || Boolean(stopId)); return () => onBusy(false); }, [busy, probing, accountBusy, configBusy, stopId, onBusy]);
  useEffect(() => { onDirty(accountDirty || configDirty || Boolean(label)); return () => onDirty(false); }, [accountDirty, configDirty, label, onDirty]);
  useEffect(() => { void listWorkspaceSessions({ allWorkspaces: true }).then(value => setSessions(value.sessions.filter(item => !item.archivedAt && !item.host))).catch(cause => setError((cause as Error).message)); }, []);
  async function run(action: () => Promise<unknown>) {
    if (busy || probing || accountBusy || stopId) return;
    setBusy(true); setError('');
    try { await action(); }
    catch (cause) { setError((cause as Error).message); }
    finally { await refresh(); setBusy(false); }
  }
  async function stop(connectionId: string) {
    if (stopId) return;
    setStopId(connectionId); setError('');
    try { await mcpApi('/disconnect', { commandId: mcpCommand(), connectionId }); }
    catch (cause) { setError((cause as Error).message); }
    finally { await refresh(); setStopId(null); }
  }
  async function chooseAccount(value: string) {
    if (accountDirty && !await confirm({ title: '放弃账号草稿', description: '切换账号会清除当前私有输入。', tone: 'danger', confirmLabel: '放弃并切换' })) return;
    setAccountId(value); setProbeResult(null);
  }
  async function connectResources() {
    if (!connectAccount || !resourceSessionId) return;
    const ids = { serviceId: service.serviceId, accountId: connectAccount.accountId, sessionId: resourceSessionId };
    let preview: McpConnectionPreview | undefined;
    await run(async () => { preview = await mcpApi('/connect-preview', ids); });
    if (!preview) return;
    const proof = preview;
    if (!proof.available) { setError(proof.reasons.join('；')); return; }
    await confirm({ title: '连接以读取 MCP 资源', description: `账号 ${proof.accountLabel}。工作目录 ${proof.workingDirectory}。读取资源时仍需单独确认。`,
      confirmLabel: '建立连接', action: () => run(() => mcpApi('/connect', { ...ids, commandId: mcpCommand(), fingerprint: proof.fingerprint })) });
  }
  async function probe() {
    if (!connectAccount || busy || probing || accountBusy || stopId) return;
    setProbing(true); setError(''); setProbeResult(null);
    try {
      const result = await mcpApi<{ catalog: McpCatalog }>('/probe', { serviceId: service.serviceId, accountId: connectAccount.accountId });
      const resourceCount = result.catalog.resources.length + result.catalog.resourceTemplates.length;
      setProbeResult({ ok: true, text: `连接正常，已发现 ${result.catalog.tools.length} 个工具${resourceCount > 0 ? ` · ${resourceCount} 个资源` : ''}` });
    } catch (cause) {
      setProbeResult({ ok: false, text: (cause as Error).message });
    } finally {
      await refresh();
      setProbing(false);
    }
  }
  const working = busy || probing || accountBusy || configBusy || Boolean(stopId), disabled = working || service.removed;
  const sessionTitle = (id: string) => id === GLOBAL_ASSISTANT_SESSION_ID ? 'Multivac 对话' : sessions.find(value => value.sessionId === id)?.title ?? '工作会话';
  const authLabel = (value: McpAccount['auth']) => value === 'none' ? '无需认证' : value === 'oauth' ? 'OAuth' : service.transport.kind === 'stdio' ? '私有环境变量' : 'Bearer 令牌';
  const TransportIcon = service.transport.kind === 'stdio' ? SquareTerminal : Globe;
  // 仅展示当前未关闭的会话连接；已关闭的历史连接不占屏。
  const shownConnections = detail.connections.filter(value => value.connection.state !== 'closed');
  // 无私有环境变量的本地 stdio 服务，若仅有默认“无需认证且就绪”占位账号，则不展示账号分区。
  const showAccounts = !(service.transport.kind === 'stdio'
    && service.transport.environmentKeys.length === 0
    && detail.accounts.length === 1
    && detail.accounts[0]!.auth === 'none'
    && detail.accounts[0]!.state === 'ready');
  const connectionRow = ({ connection, usable }: McpManagementDetail['connections'][number]) => {
    const closed = connection.state === 'closed';
    const failed = connection.state === 'failed';
    const unknownClose = closed && connection.errorCode === 'result-unknown';
    const unconfirmedStop = !usable && !connection.localStopConfirmedAt && (!closed || unknownClose);
    const dotTone = connection.state === 'connected' ? 'on' : failed ? 'warn' : 'off';
    const tagTone = connection.state === 'connected' && usable ? 'success' : closed && !unconfirmedStop ? 'muted' : 'warn';
    const tagLabel = unconfirmedStop ? '未确认关闭' : failed ? '连接失败' : mcpStateLabel(connection.state);
    const accountLabel = showAccounts ? detail.accounts.find(value => value.accountId === connection.accountId)?.label : undefined;
    const hideErrorCode = unknownClose || (unconfirmedStop && connection.errorCode === 'result-unknown');
    const subParts = [
      accountLabel,
      !closed && connection.state === 'connected' && !usable ? '目录不可用' : undefined,
      connection.errorCode && !hideErrorCode ? mcpErrorLabel(connection.errorCode) : undefined,
    ].filter(Boolean);
    const tagTitle = unconfirmedStop ? '上次连接的本地传输或进程是否结束，尚未确认。'
      : unknownClose ? '本地连接已结束，远程会话状态未知。' : undefined;
    return <li key={connection.connectionId} className="mcp-row mcp-record">
      <span className={`mcp-status-dot ${dotTone}`} aria-hidden="true" />
      <span className="mcp-record-copy">
        <span className="mcp-record-head">
          <strong>{sessionTitle(connection.sessionId)}</strong>
          <span className={`mcp-tag ${tagTone}`} title={tagTitle}>{tagLabel}</span>
        </span>
        {subParts.length > 0 && <small>{subParts.join(' · ')}</small>}
      </span>
      <span className="mcp-record-actions">
        {connection.state === 'connected' && <button type="button" className="inline-link" disabled={disabled} onClick={() => void run(() => mcpApi('/refresh', { commandId: mcpCommand(), connectionId: connection.connectionId }))}>重新发现目录</button>}
        {['connecting', 'connected', 'disconnected'].includes(connection.state) && <button type="button" className="inline-link" disabled={Boolean(stopId)} onClick={() => void stop(connection.connectionId)}>关闭连接</button>}
        {onOpenSession && <button type="button" className="inline-link" onClick={() => onOpenSession(connection.sessionId)}>打开会话</button>}
      </span>
    </li>;
  };
  const toolCount = detail.catalogs.reduce((sum, value) => sum + value.catalog.tools.length, 0);
  const hasResources = detail.catalogs.some(({ catalog }) => catalog.resources.length > 0 || catalog.resourceTemplates.length > 0);
  const matchesTool = (tool: { name: string; description?: string | undefined }) => !toolQuery.trim() || `${tool.name}\n${tool.description ?? ''}`.toLowerCase().includes(toolQuery.trim().toLowerCase());
  const status = service.removed ? { label: '已移除', tone: 'muted' } : service.enabled ? { label: '已启用', tone: 'success' } : { label: '已停用', tone: 'muted' };
  return <section className="session-detail project-detail mcp-detail-pane mcp-detail" aria-label={`MCP 服务 ${service.name}`}>
    <div className="project-detail-head mcp-head">
      <div className="project-title">
        <span className="mcp-heading-icon" title={mcpTransportLabel(service.transport.kind)}><TransportIcon aria-hidden="true" /></span>
        <h2>{service.name}</h2>
        <span className={`mcp-tag ${status.tone}`}>{status.label}</span>
        {service.removed && <span className="mcp-head-kind">仅保留历史</span>}
        {!service.removed && <div className="mcp-head-actions">
          <Tooltip content={service.enabled ? '停用服务并关闭当前连接' : '启用服务'}>
            <button type="button" className={`${service.enabled ? 'secondary-button' : 'primary-button'} compact`} disabled={disabled} onClick={() => void run(() => mcpApi('/state', { commandId: mcpCommand(), serviceId: service.serviceId, revision: service.revision, action: service.enabled ? 'disable' : 'enable' }))}><Power aria-hidden="true" />{service.enabled ? '停用' : '启用服务'}</button>
          </Tooltip>
          <button type="button" className="mcp-remove-button" disabled={disabled} onClick={() => void confirm({ title: `移除「${service.name}」`, description: '停止后续使用并关闭现有连接。保留历史事实、调用与引用；不会撤销提供方的账号。', tone: 'danger', confirmLabel: '移除服务', action: () => run(() => mcpApi('/state', { commandId: mcpCommand(), serviceId: service.serviceId, revision: service.revision, action: 'remove' })) })}><Trash2 aria-hidden="true" />移除</button>
        </div>}
      </div>
    </div>
    {showAccounts && <div className="mcp-service-settings">
      <div className="mcp-setting-field">
        <span className="mcp-setting-label">默认账号</span>
        <TaskFilter
          label="默认账号"
          name="默认账号"
          icon={UserRound}
          appearance="field"
          className="compact-select"
          portal
          disabled={disabled || !readyAccounts.length}
          value={service.defaultAccountId ?? ''}
          options={[
            { id: '', label: readyAccounts.length === 1 ? `自动 · ${readyAccounts[0]!.label}` : readyAccounts.length ? '选择默认账号' : '没有就绪账号' },
            ...(service.defaultAccountId && !readyAccounts.some(account => account.accountId === service.defaultAccountId)
              ? [{ id: service.defaultAccountId, label: '原账号不可用', disabled: true }] : []),
            ...readyAccounts.map(account => ({ id: account.accountId, label: account.label })),
          ]}
          onChange={value => {
            const accountId = value || null;
            void run(() => mcpApi('/default-account', { commandId: mcpCommand(), serviceId: service.serviceId, revision: service.revision, accountId }));
          }}
        />
      </div>
    </div>}
    {readyAccounts.length > 1 && !detail.effectiveDefaultAccountId && <p className="section-hint">请选择默认账号，供未选择账号的会话使用。</p>}
    {error && <p role="alert" className="mcp-alert"><CircleAlert aria-hidden="true" /><span>{error}</span><button type="button" className="mcp-probe-dismiss" aria-label="关闭提示" onClick={() => setError('')}><X aria-hidden="true" /></button></p>}

    {/* 概览按服务信息到运行状态排列：配置、账号、连接、会话规则；工具与调用记录各自一页。 */}
    <DetailTabs label="服务详情" value={tab} onChange={setTab} tabs={[{ id: 'overview', label: '概览' }, { id: 'tools', label: '工具', count: toolCount }, { id: 'calls', label: '调用记录', count: detail.calls.length }]} />

    <DetailTabPanel label="概览" hidden={tab !== 'overview'}>
      <McpConfigCard detail={detail} disabled={busy || accountBusy || Boolean(stopId) || service.removed} onBusy={setConfigBusy} onDirty={setConfigDirty} refresh={refresh} />

      {showAccounts && <McpSection title="账号"
        action={!service.removed && detail.accounts.length > 0 && !adding && <button type="button" className="mcp-ghost-action" disabled={disabled} onClick={() => setAdding(true)}><Plus aria-hidden="true" />添加账号</button>}>
        <div className="mcp-rows">
          {detail.accounts.map(value => <button type="button" key={value.accountId} className={`mcp-row mcp-account-row ${value.accountId === accountId ? 'selected' : ''}`} aria-pressed={value.accountId === accountId} disabled={disabled} onClick={() => void chooseAccount(value.accountId === accountId ? '' : value.accountId)}>
            <KeyRound aria-hidden="true" />
            <span className="mcp-account-main"><span className="mcp-account-name">{value.label}</span><small>{authLabel(value.auth)}</small></span>
            {/* 就绪是正常默认态，只用淡色文字；需处理的异常态才用胶囊突出。 */}
            {value.state === 'ready' ? <span className="mcp-account-ready">{mcpStateLabel(value.state)}</span>
              : <span className={`mcp-tag ${value.state === 'revoked' ? 'muted' : 'warn'}`}>{mcpStateLabel(value.state)}</span>}
          </button>)}
          {/* 新建账号按需展开；还没有账号时直接显示。 */}
          {!service.removed && (adding || !detail.accounts.length) && <form className="mcp-row mcp-add-row" onSubmit={event => { event.preventDefault(); void run(async () => { const intent = createIntent.current ??= { commandId: mcpCommand(), serviceId: service.serviceId, revision: service.revision, label, auth }; const created = await mcpApi<McpAccount>('/account-create', intent); setAccountId(created.accountId); setLabel(''); setAdding(false); createIntent.current = null; }); }}>
            <fieldset disabled={disabled}>
              <Plus aria-hidden="true" />
              <input aria-label="新账号名称" placeholder="新账号名称，如“个人账号”" value={label} maxLength={128} required onChange={event => { setLabel(event.target.value); createIntent.current = null; }} />
              <TaskFilter label="认证方式" name="认证方式" icon={KeyRound} appearance="field" className="compact-select" portal disabled={disabled} value={auth}
                options={[{ id: 'none', label: '无需认证' }, { id: 'bearer', label: service.transport.kind === 'stdio' ? '私有环境变量' : '静态 Bearer' }, ...(service.transport.kind === 'streamable-http' ? [{ id: 'oauth', label: 'OAuth 公共客户端' }] : [])]}
                onChange={id => { setAuth(id as McpAccount['auth']); createIntent.current = null; }} />
              <button className="secondary-button compact" disabled={!label.trim()}>添加账号</button>
              {detail.accounts.length > 0 && <button type="button" className="inline-link" onClick={() => { setAdding(false); setLabel(''); createIntent.current = null; }}>取消</button>}
            </fieldset>
          </form>}
        </div>
        {account && !service.removed && <McpAccountEditor key={account.accountId} account={account} service={service} onRefresh={refresh} onBusy={setAccountBusy} onDirty={setAccountDirty} />}
      </McpSection>}

      <McpSection title="连接" info="测试连接会临时握手并刷新工具目录，完成后立即断开；会话内的实际连接在对应聊天页按需建立。"
        action={!service.removed && <Tooltip content={!service.enabled ? '先启用服务再测试连接' : !connectAccount ? '先在上方选择就绪账号' : '验证连接并刷新工具列表'}>
          <button type="button" className="mcp-ghost-action" disabled={disabled || !service.enabled || !connectAccount}
            onClick={() => void probe()}>
            {probing ? <LoaderCircle className="spin" aria-hidden="true" /> : <Link2 aria-hidden="true" />}
            {probing ? '测试中…' : '测试连接'}
          </button>
        </Tooltip>}>
        {probeResult && <p role={probeResult.ok ? 'status' : 'alert'} className={`mcp-probe-result ${probeResult.ok ? 'ok' : 'fail'}`}>
          {probeResult.ok ? <Check aria-hidden="true" /> : <CircleAlert aria-hidden="true" />}
          <span>{probeResult.text}</span>
          <button type="button" className="mcp-probe-dismiss" aria-label="关闭提示" onClick={() => setProbeResult(null)}><X aria-hidden="true" /></button>
        </p>}
        {service.enabled && !service.removed && connectAccount && hasResources && sessions.some(session => session.kind === 'work') && <div className="mcp-service-settings mcp-resource-connect">
          <div className="mcp-setting-field">
            <span className="mcp-setting-label">资源读取会话</span>
            <TaskFilter
              label="资源读取会话"
              name="资源读取会话"
              icon={MessageSquare}
              appearance="field"
              className="compact-select"
              portal
              disabled={working}
              value={resourceSessionId}
              options={[
                { id: '', label: '选择工作会话' },
                ...sessions.filter(session => session.kind === 'work').map(session => ({ id: session.sessionId, label: session.title })),
              ]}
              onChange={setResourceSessionId}
            />
          </div>
          <button type="button" className="secondary-button compact" disabled={working || !resourceSessionId} onClick={() => void connectResources()}>连接以读取资源</button>
        </div>}
        {shownConnections.length > 0
          ? <ul className="mcp-rows mcp-records" aria-label="当前连接">{shownConnections.map(connectionRow)}</ul>
          : <p className="mcp-empty-note">当前没有活跃连接。</p>}
      </McpSection>

      {service.removed && <Disclosure summary="移除前的作用域规则" className="mcp-fold"><pre className="mcp-json">{JSON.stringify(detail.rules, null, 2)}</pre></Disclosure>}
    </DetailTabPanel>

    <DetailTabPanel label="工具" hidden={tab !== 'tools'}>
      <McpSection title="工具与资源" info="工具可以沿用服务默认策略。只有询问策略会请求 Inbox 决定。效果提示只用于显示。"
          action={<>
            {toolCount > 8 && <label className="mcp-tool-search"><Search aria-hidden="true" /><input type="search" aria-label="筛选工具" placeholder="筛选工具" value={toolQuery} onChange={event => setToolQuery(event.target.value)} /></label>}
            <div className="mcp-setting-field mcp-default-policy">
              <span className="mcp-setting-label">默认策略</span>
              <TaskFilter
                label="默认策略"
                name="默认策略"
                icon={ShieldCheck}
                appearance="field"
                className="compact-select"
                portal
                disabled={disabled}
                value={service.defaultPolicy}
                options={Object.entries(MCP_POLICY_LABELS).map(([value, label]) => ({ id: value, label }))}
                onChange={value => {
                  const policy = value as McpCallPolicy;
                  void run(() => mcpApi('/policy', { commandId: mcpCommand(), serviceId: service.serviceId, toolId: null, revision: service.policyRevision, policy }));
                }}
              />
            </div>
          </>}>
        {!detail.catalogs.length && <p className="mcp-empty-note">账号和服务就绪后自动发现工具。也可使用「测试连接」手动刷新。</p>}
        {detail.catalogs.map(({ catalog, current }) => {
          const accountLabel = showAccounts ? detail.accounts.find(value => value.accountId === catalog.accountId)?.label : null;
          return <div key={catalog.catalogId} className="mcp-catalog">
            {(accountLabel || !current) && (
              <p className="mcp-meta">
                {accountLabel && <span>账号 {accountLabel}</span>}
                {!current && <span className="warn">旧目录，需重新测试或连接</span>}
                {!current && <span>{new Date(catalog.discoveredAt).toLocaleString('zh-CN', { hour12: false })}</span>}
              </p>
            )}
            <div className="mcp-tools">{catalog.tools.filter(matchesTool).map(tool => <McpToolRow key={`${catalog.catalogId}:${tool.toolId}`} detail={detail} catalogId={catalog.catalogId} toolId={tool.toolId} disabled={disabled} run={run} />)}{!catalog.tools.some(matchesTool) && <p className="mcp-empty-note">没有匹配的工具。</p>}</div>
            {(catalog.resources.length > 0 || catalog.resourceTemplates.length > 0) && <Disclosure summary="资源与模板" meta={`${catalog.resources.length} 个资源 · ${catalog.resourceTemplates.length} 个模板`} className="mcp-fold">
              <ul className="mcp-resources">{[...catalog.resources.map(value => ({ ...value, uri: value.uri })), ...catalog.resourceTemplates.map(value => ({ ...value, uri: value.uriTemplate }))].map((value, index) => <li key={index}><strong>{value.name}</strong><code>{value.uri}</code>{value.description && <small>{value.description}</small>}</li>)}</ul>
            </Disclosure>}
          </div>;
        })}
      </McpSection>
    </DetailTabPanel>

    <DetailTabPanel label="调用记录" hidden={tab !== 'calls'}>
      <McpSection title="最近调用">
        {detail.calls.length ? <ul className="mcp-rows mcp-records">{detail.calls.map(value => {
          const opened = call?.callId === value.callId;
          return <li key={value.callId} className="mcp-row mcp-record">
            <span className={`mcp-tag ${value.state === 'succeeded' ? 'success' : ['failed', 'unknown'].includes(value.state) ? 'warn' : 'muted'}`}>{mcpStateLabel(value.state)}</span>
            <span className="mcp-record-copy"><small>{sessionTitle(value.identity.sessionId)}{value.errorCode ? ` · ${mcpErrorLabel(value.errorCode)}` : ''}</small></span>
            <span className="mcp-record-actions">
              <button type="button" className="inline-link" disabled={working} onClick={() => opened ? setCall(null) : void run(async () => setCall(await mcpApi(`/call?callId=${value.callId}`)))}>
                {opened ? '收起结果' : '查看结果'}
              </button>
            </span>
          </li>;
        })}</ul> : <p className="mcp-empty-note">还没有调用记录。</p>}
        {call && <div className="mcp-card mcp-call-result">
          <div className="mcp-call-result-head">
            <p className="mcp-meta"><span>调用 {call.callId.slice(0, 8)}</span><span>{mcpStateLabel(call.state)}</span></p>
          </div>
          <pre className="mcp-json">{call.resultText ?? '没有已核对的结果正文。'}</pre>
        </div>}
      </McpSection>
    </DetailTabPanel>
  </section>;
}

/** 详情分区：标题旁 ⓘ 收纳低频的边界说明，不占正文；status 为标题后的简短计数，action 放在标题行右侧。 */
function McpSection({ title, info, status, action, children }: { title: string; info?: string; status?: ReactNode; action?: ReactNode; children: ReactNode }) {
  const id = useId();
  return <section className="detail-section mcp-section" aria-labelledby={id}>
    <div className="section-title"><h3 id={id}>{title}</h3>{info && <InfoTip label={`${title}说明`}>{info}</InfoTip>}{status}{action && <span className="mcp-section-tools">{action}</span>}</div>
    {children}
  </section>;
}

export function McpToolRow({ detail, catalogId, toolId, disabled, run }: { detail: McpManagementDetail; catalogId: string; toolId: string; disabled: boolean; run: (action: () => Promise<unknown>) => Promise<void> }) {
  const catalog = detail.catalogs.find(value => value.catalog.catalogId === catalogId)!.catalog;
  const tool = catalog.tools.find(value => value.toolId === toolId)!;
  const setting = detail.toolPolicies.find(value => value.toolId === toolId);
  const shownEffects = detail.toolEffects[toolId];
  const save = (patch: { policy?: McpCallPolicy | null }) => mcpApi('/policy', {
    commandId: mcpCommand(), serviceId: detail.service.serviceId, toolId, revision: setting?.revision ?? 0, ...patch,
  });

  return <div className={`mcp-tool${setting?.policy ? ' has-policy-override' : ''}`}>
    <div className="mcp-tool-row">
      <span className="mcp-tool-copy" title={tool.description}><strong>{tool.name}</strong>
        <small title="效果提示">{shownEffects?.map(effect => MCP_EFFECT_LABELS[effect]).join('、') || '无效果提示'}</small>
      </span>
      <TaskFilter
        label={`${tool.name} 调用策略`}
        name={`${tool.name} 调用策略`}
        icon={ShieldCheck}
        appearance="field"
        className="compact-select"
        portal
        disabled={disabled}
        value={setting?.policy ?? ''}
        options={[
          { id: '', label: `沿用默认 · ${MCP_POLICY_LABELS[detail.service.defaultPolicy]}` },
          ...Object.entries(MCP_POLICY_LABELS).map(([value, label]) => ({ id: value, label })),
        ]}
        onChange={value => {
          const policy = value as McpCallPolicy | '';
          void run(() => save({ policy: policy || null }));
        }}
      />
    </div>
    <details className="mcp-tool-details">
      <summary><ChevronRight aria-hidden="true" />工具详情</summary>
      <div className="mcp-tool-body">
        {tool.description && <p className="mcp-tool-desc">{tool.description}</p>}
        <div className="mcp-tool-schema">
          <p className="mcp-meta"><span>参数 Schema</span><span>定义版本 <code>{tool.definitionVersion.slice(0, 12)}</code></span></p>
          <pre className="mcp-json">{JSON.stringify({ input: tool.inputSchema, ...(tool.outputSchema ? { output: tool.outputSchema } : {}), ...(Object.keys(tool.annotations).length ? { annotations: tool.annotations } : {}) }, null, 2)}</pre>
        </div>
      </div>
    </details>
  </div>;
}
