import { useEffect, useRef, useState } from 'react';
import { ChevronRight, RefreshCw } from 'lucide-react';
import { HostCapabilitiesSchema, type HostCapabilities } from '@multivac/contracts';
import { fetchJson } from '../../data/assistant-api.js';

export function HostCapabilitiesPanel() {
  const [report, setReport] = useState<HostCapabilities>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => { request.current?.abort(); request.current = null; }, []);

  async function check() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setFailed(false);
    setLoading(true);
    try {
      const value = await fetchJson('/api/host/capabilities', { signal: controller.signal }, HostCapabilitiesSchema);
      if (!controller.signal.aborted) setReport(value);
    } catch {
      if (!controller.signal.aborted) { setReport(undefined); setFailed(true); }
    } finally {
      if (request.current === controller) { request.current = null; setLoading(false); }
    }
  }

  return <details className="host-capabilities" onToggle={event => { if (event.currentTarget.open) void check(); }}>
    <summary><ChevronRight aria-hidden="true" />本机运行环境</summary>
    <div className="host-check" aria-busy={loading}>
      <div className="host-check-heading">
        <span role="status">{loading ? '正在检测…' : report ? `${report.platform} · ${report.arch}` : '检测未完成'}</span>
        <button className="inline-link" type="button" disabled={loading} onClick={() => void check()}>
          <RefreshCw aria-hidden="true" />重新检测
        </button>
      </div>
      {failed && <p role="alert">无法读取本机环境，请确认服务已启动并从本机访问。</p>}
      {report && <ul>{report.capabilities.map(item => <li key={item.id}>
        <div><span>{item.label}</span><span className={item.available ? 'available' : 'unavailable'}>{item.available ? '可用' : '不可用'}</span></div>
        {!item.available && <p>{item.reason}{item.suggestion}</p>}
      </li>)}</ul>}
      {report && <p>检测结果只反映这台机器的运行条件。项目权限和提交身份在使用时单独核对。</p>}
    </div>
  </details>;
}
