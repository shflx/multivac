import { useEffect, useId, useRef, useState } from 'react';
import { CircleAlert, Pencil } from 'lucide-react';
import { splitMcpClientConfig, type McpImportPreview, type McpManagementDetail, type McpService, type McpStaticCredentials } from '@multivac/contracts';
import { InfoTip } from '../../components/info-tip.js';
import { McpImportAccount } from './mcp-import-account.js';
import { MCP_LOCAL_PROCESS_NOTICE, mcpApi, mcpCommand } from './mcp-api.js';
import { McpTransportFacts } from './mcp-transport.js';

/**
 * 配置分区：默认直接展示 JSON 代码卡片，点击标题行右侧“编辑”即可原地修改。
 * 保存时沿用 preview -> confirm ->（含私有值时）账号保存流程，不绕过版本校验与凭据分离。
 */
export function McpConfigCard({ detail, disabled, onBusy, onDirty, refresh }: {
  detail: McpManagementDetail;
  disabled: boolean;
  onBusy: (value: boolean) => void;
  onDirty: (value: boolean) => void;
  refresh: () => Promise<void>;
}) {
  const { service } = detail;
  const headingId = useId();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [baseRevision, setBaseRevision] = useState(service.revision);
  const [preview, setPreview] = useState<McpImportPreview | null>(null);
  const [registered, setRegistered] = useState<McpManagementDetail | null>(null);
  const credentialsRef = useRef<McpStaticCredentials | null>(null);
  const previewCommand = useRef(mcpCommand());

  const initialJson = JSON.stringify({ name: service.name, transport: service.transport }, null, 2);
  const dirty = editing && (draft !== initialJson || Boolean(preview) || Boolean(registered));

  useEffect(() => { onBusy(busy); return () => onBusy(false); }, [busy, onBusy]);
  useEffect(() => { onDirty(dirty); return () => onDirty(false); }, [dirty, onDirty]);

  function reset() {
    setEditing(false);
    setError('');
    setDraft('');
    setPreview(null);
    setRegistered(null);
    credentialsRef.current = null;
    previewCommand.current = mcpCommand();
  }

  function startEdit() {
    setDraft(initialJson);
    setBaseRevision(service.revision);
    setPreview(null);
    setRegistered(null);
    credentialsRef.current = null;
    previewCommand.current = mcpCommand();
    setError('');
    setEditing(true);
  }

  async function run(action: () => Promise<void>) {
    if (busy || disabled) return;
    setBusy(true);
    setError('');
    try { await action(); }
    catch (cause) { setError((cause as Error).message); }
    finally { await refresh(); setBusy(false); }
  }

  async function previewEdit() {
    if (new TextEncoder().encode(draft).length > 256000) throw new Error('MCP 配置超过上限。');
    const { publicConfig, credentials } = splitMcpClientConfig(draft);
    const result = await mcpApi<McpImportPreview[]>('/preview', {
      commandId: previewCommand.current,
      config: publicConfig,
      source: service.source,
      serviceId: service.serviceId,
      revision: baseRevision,
    });
    if (!result[0]) throw new Error('未解析出有效的 MCP 服务配置。');
    credentialsRef.current = credentials.get(result[0].name) ?? null;
    setPreview(result[0]);
  }

  async function confirmEdit() {
    if (!preview) return;
    const saved = await mcpApi<McpService>('/confirm', { commandId: `confirm-${preview.previewId}`, previewId: preview.previewId });
    if (!credentialsRef.current) { reset(); return; }
    const next = await mcpApi<McpManagementDetail>(`/detail?serviceId=${saved.serviceId}`);
    if (next.service.revision !== (preview.expectedServiceRevision ?? 0) + 1 || next.service.configVersion !== preview.configVersion || next.service.removed) {
      throw new Error('服务已变化。请核对最新配置，再导入私有凭据。');
    }
    setRegistered(next);
  }

  const working = busy || disabled;
  const revisionChanged = editing && !registered && service.revision !== baseRevision;

  return <section className="detail-section mcp-section" aria-labelledby={headingId}>
    <div className="section-title">
      <h3 id={headingId}>配置</h3>
      <InfoTip label="配置元信息" trigger={`v${service.revision}`} triggerClassName="mcp-version-badge">
        <dl className="mcp-meta-list">
          {service.source && <div><dt>来源</dt><dd>{service.source}</dd></div>}
          <div><dt>管理版本</dt><dd>{service.revision}</dd></div>
          <div><dt>配置版本</dt><dd><code>{service.configVersion.slice(0, 12)}</code></dd></div>
        </dl>
      </InfoTip>
      {!service.removed && !editing && <span className="mcp-section-tools">
        <button type="button" className="mcp-ghost-action" aria-label="编辑配置" disabled={working} onClick={startEdit}><Pencil aria-hidden="true" />编辑</button>
      </span>}
    </div>

    {error && <p role="alert" className="mcp-alert mcp-config-alert"><CircleAlert aria-hidden="true" /><span>{error}</span></p>}

    {!editing ? (
      <McpTransportFacts name={service.name} transport={service.transport} />
    ) : (
      <div className="mcp-transport-card mcp-config-editor">
        {revisionChanged && <div role="status" className="mcp-card mcp-warning">
          <p>服务版本已变化（当前版本 {service.revision}）。草稿已保留，请先核对后再保存。</p>
          <button type="button" className="secondary-button compact" disabled={working} onClick={() => { setBaseRevision(service.revision); setPreview(null); previewCommand.current = mcpCommand(); }}>采用最新版本，保留草稿</button>
        </div>}

        {!preview ? <form className="mcp-form" onSubmit={event => { event.preventDefault(); void run(previewEdit); }}>
          <fieldset disabled={working}>
            <textarea className="mcp-config-textarea" aria-label="MCP 配置 JSON" value={draft} maxLength={256000} rows={10} required spellCheck={false} autoFocus onChange={event => { setDraft(event.target.value); previewCommand.current = mcpCommand(); }} />
            <div className="mcp-config-actions">
              <button type="button" className="secondary-button compact" onClick={reset}>取消</button>
              <button className="primary-button compact" disabled={!draft.trim() || revisionChanged}>解析并预览</button>
            </div>
          </fieldset>
        </form> : (
          <section className="mcp-config-preview" aria-label={`导入预览 ${preview.name}`}>
            <McpTransportFacts name={preview.name} transport={preview.transport} />
            <p className="section-hint">
              本次修改绑定服务版本 {preview.expectedServiceRevision}；确认后服务会保持停用状态，可按需重新启用。
              {credentialsRef.current && ' 此配置含私有值，确认后可保存到指定账号。'}
            </p>
            {preview.transport.kind === 'stdio' && <p className="mcp-run-notice" role="note">{MCP_LOCAL_PROCESS_NOTICE}</p>}
            {registered && credentialsRef.current ? (
              <McpImportAccount detail={registered} credentials={credentialsRef.current} disabled={working} run={run} onFinish={reset} />
            ) : (
              <div className="mcp-config-actions">
                <button type="button" className="secondary-button compact" disabled={working} onClick={() => { setPreview(null); credentialsRef.current = null; previewCommand.current = mcpCommand(); }}>返回修改</button>
                <button type="button" className="secondary-button compact" disabled={working} onClick={reset}>取消</button>
                <button type="button" className="primary-button compact" disabled={working || revisionChanged} onClick={() => void run(confirmEdit)}>确认保存</button>
              </div>
            )}
          </section>
        )}
      </div>
    )}
    {service.transport.kind === 'legacy-sse' && <p role="status" className="section-hint">旧 HTTP+SSE 仅保留登记资料，不能连接。</p>}
  </section>;
}
