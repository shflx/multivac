import { useEffect, useState } from 'react';
import { Check, X } from 'lucide-react';
import { ArtifactContentSchema, type ArtifactVersion } from '@multivac/contracts';
import { fetchJson } from '../../data/assistant-api.js';
import { MarkdownBody } from '../assistant/markdown-body.js';
import { Disclosure } from '../../components/disclosure.js';
import { ExpandableContent } from '../../components/expandable-content.js';
import { formatBytes } from '../workspace/temp-retention.js';

/**
 * 成果预览：标题、版本与自检结论在前，正文限高可展开；运行、版本哈希等核对信息收进版本信息。
 * embedded 用于任务详情中已展开的成果行：用户已主动展开，直接展示全文，不再重复标题，也不再嵌套折叠，只留一行大小与哈希摘要。
 * url 缺省按版本读取；Inbox 改用请求绑定入口，避免远程开放任意成果读取。
 */
export function ArtifactPreview({ versionId, url = `/api/artifacts/${encodeURIComponent(versionId)}`, embedded = false }: {
  versionId: string; url?: string; embedded?: boolean;
}) {
  const [value, setValue] = useState<{ version: ArtifactVersion; content: string } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    setValue(null); setError('');
    void fetchJson(url, undefined, ArtifactContentSchema).then((result) => { if (active) setValue(result); }).catch((failure) => { if (active) setError(failure instanceof Error ? failure.message : '成果未读取。'); });
    return () => { active = false; };
  }, [url]);
  if (error) return <p role="alert" className="proposal-error">{error}</p>;
  if (!value) return <p className="muted loading-reveal">正在读取成果…</p>;
  const { version } = value;

  return <div className="task-artifact-preview">
    {!embedded && <div className="task-artifact-meta"><strong>{version.title}</strong><span>版本 {version.version} · {formatBytes(version.size)}</span></div>}
    {version.checks.length === 0
      ? <p className="task-artifact-unchecked">没有服务端自检证据，请按验收要求人工核对。</p>
      : <ul className="task-artifact-checks">{version.checks.map((check) => <li key={check.name} className={check.passed ? 'success' : 'danger'} title={check.evidence || undefined}>{check.passed ? <Check aria-hidden="true" /> : <X aria-hidden="true" />}{check.name}{check.passed ? '' : '未通过'}</li>)}</ul>}
    {embedded ? <>
      <MarkdownBody identity={`artifact:${versionId}`} text={value.content} />
      <p className="task-artifact-digest" title={`SHA-256：${version.sha256}`}>{formatBytes(version.size)} · SHA-256 {version.sha256.slice(0, 12)}</p>
    </> : <>
    <ExpandableContent><MarkdownBody identity={`artifact:${versionId}`} text={value.content} /></ExpandableContent>
    <Disclosure summary="版本信息">
      <dl className="task-artifact-facts">
        <div><dt>来源运行</dt><dd><code>{version.runId}</code></dd></div>
        <div><dt>固定版本</dt><dd><code>{version.versionId}</code></dd></div>
        <div><dt>SHA-256</dt><dd><code>{version.sha256}</code></dd></div>
        {version.checks.map((check) => <div key={check.name}><dt>{check.name}</dt><dd>{check.passed ? '通过' : '未通过'}{check.evidence && ` · ${check.evidence}`}</dd></div>)}
      </dl>
    </Disclosure>
    </>}
  </div>;
}
