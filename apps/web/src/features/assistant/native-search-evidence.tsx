import type { NativeSearchEvidence } from '@multivac/contracts';

export function NativeSearchEvidenceView({ evidence }: { evidence: NativeSearchEvidence }) {
  return <div style={{ overflowWrap: 'anywhere' }}>
    {evidence.queries.map(query => <div key={query}>查询：{query}</div>)}
    {evidence.citations.map(({ url, title }) => {
      let parsed: URL;
      try { parsed = new URL(url); } catch { return null; }
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
      return <div key={url}><a href={parsed.href} target="_blank" rel="noopener noreferrer">
        <bdi>{parsed.host}</bdi>{title && <> · <bdi>{title}</bdi></>}
      </a></div>;
    })}
    {evidence.truncated && <small>部分查询或引用已截断</small>}
  </div>;
}
