import type { NativeSearchEvidence } from '@multivac/contracts';

export function NativeSearchEvidenceView({ evidence }: { evidence: NativeSearchEvidence }) {
  const citations = evidence.citations.flatMap(({ url, title }) => {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return []; }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return [];
    return [{ url, href: parsed.href, host: parsed.host, title }];
  });

  if (evidence.queries.length === 0 && citations.length === 0 && !evidence.truncated) return null;

  return <div className="run-trace-search-evidence">
    {evidence.queries.length > 0 && (
      <div className="run-trace-search-queries">
        {evidence.queries.map(query => <div className="run-trace-search-query" key={query}>查询：{query}</div>)}
      </div>
    )}
    {citations.length > 0 && (
      <div className="run-trace-search-citations">
        {citations.map(({ url, href, host, title }) => (
          <a className="run-trace-search-citation" key={url} href={href} target="_blank" rel="noopener noreferrer">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M15 3h6v6" />
              <path d="M10 14 21 3" />
              <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
            </svg>
            <span><bdi>{host}</bdi>{title && <> · <bdi>{title}</bdi></>}</span>
          </a>
        ))}
      </div>
    )}
    {evidence.truncated && <small className="run-trace-search-truncated">部分查询或引用已截断</small>}
  </div>;
}
