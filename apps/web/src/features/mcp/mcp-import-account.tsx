import { useState } from 'react';
import { UserRound } from 'lucide-react';
import { TaskFilter } from '../tasks/task-filter.js';
import type { McpAccount, McpManagementDetail, McpStaticCredentials } from '@multivac/contracts';
import { mcpApi, mcpCommand, McpRequestError } from './mcp-api.js';

export function McpImportAccount({ detail, credentials, disabled, run, onFinish }: {
  detail: McpManagementDetail;
  credentials: McpStaticCredentials;
  disabled: boolean;
  run: (action: () => Promise<void>) => Promise<void>;
  onFinish: () => void;
}) {
  const { service } = detail;
  const [accountId, setAccountId] = useState('');
  const [label, setLabel] = useState('导入账号');
  const eligible = detail.accounts.filter(account => account.auth === 'bearer' && account.state !== 'revoked');
  const target = eligible.find(account => account.accountId === accountId);

  async function save() {
    try {
      const account = target ?? await mcpApi<McpAccount>('/account-create', {
        commandId: mcpCommand(), serviceId: service.serviceId, revision: service.revision, label: label.trim(), auth: 'bearer',
      });
      const operation = { commandId: mcpCommand(), accountId: account.accountId, revision: account.revision, serviceRevision: service.revision };
      try {
        await mcpApi('/account-configure', { ...operation, ...credentials });
      } catch (error) {
        if (!(error instanceof McpRequestError) || !error.unknown) throw error;
        // 只核对相同命令的记录，不重发私有值。
        const result = await mcpApi<McpAccount | null>('/account-configure-result', operation);
        if (result?.state !== 'ready') throw new Error('凭据保存结果待核对。请查看目标账号状态及保存结果。');
      }
    } finally { onFinish(); }
  }

  return <form className="mcp-form" aria-label={`导入账号凭据 ${service.name}`} onSubmit={event => { event.preventDefault(); void run(save); }}>
    <fieldset disabled={disabled}>
      <p className="section-hint">为「{service.name}」服务版本 {service.revision} 保存导入的私有值。{target && `这将替换「${target.label}」账号版本 ${target.revision} 的凭据。`}</p>
      <div className="mcp-field"><span>目标账号</span><TaskFilter label="目标账号" name="目标账号" icon={UserRound} appearance="field" className="compact-select" portal disabled={disabled} value={accountId}
        options={[{ id: '', label: '新建私有账号' }, ...eligible.map(account => ({ id: account.accountId, label: account.label, description: `${account.accountId} · 版本 ${account.revision}` }))]}
        onChange={setAccountId} /></div>
      {!target && <label className="mcp-field"><span>新账号名称</span><input value={label} required maxLength={128} onChange={event => setLabel(event.target.value)} /></label>}
      <div className="project-constraints-actions">
        <button type="button" className="secondary-button" onClick={onFinish}>取消账号配置</button>
        <button className="primary-button" disabled={!target && !label.trim()}>确认保存私有凭据</button>
      </div>
    </fieldset>
  </form>;
}
