/** 分析本和笔记库使用不同的对象身份。 */
export interface AnalysisSummary {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  sourceCount: number;
  projectCount: number;
}

export type AnalysisSourceKind = 'pdf' | 'image' | 'text' | 'web' | 'project';
export interface AnalysisSource {
  id: string;
  kind: AnalysisSourceKind;
  name: string;
  description: string;
  checked: boolean;
  pageCount: number;
  emptyPages?: number[];
}

export interface AnalysisNoteSummary {
  id: string;
  title: string;
  revision: number;
}

export interface AnalysisNotebook extends AnalysisSummary {
  sources: AnalysisSource[];
  projectIds: string[];
  notes: AnalysisNoteSummary[];
  conversationId: string;
}

export interface AnalysisProject {
  id: string;
  name: string;
  directories: string[];
  resourceCount: number;
}

export type AnalysisEvidence =
  | { kind: 'source'; sourceId: string; page: number; name: string }
  | { kind: 'code'; projectId: string; path: string; line: number; sha: string };

export function analysisEvidenceHref(evidence: AnalysisEvidence): string {
  return `#analysis-evidence/${encodeURIComponent(JSON.stringify(evidence)).replace(/[()]/gu, char => char === '(' ? '%28' : '%29')}`;
}

export function parseAnalysisEvidence(href: string): AnalysisEvidence | undefined {
  const prefix = '#analysis-evidence/';
  if (!href.startsWith(prefix) || href.length > 12_000) return;
  try {
    const value = JSON.parse(decodeURIComponent(href.slice(prefix.length)));
    const id = (input: unknown) => typeof input === 'string' && /^[\w.:-]{1,128}$/u.test(input);
    const line = (input: unknown) => typeof input === 'number' && Number.isSafeInteger(input) && input > 0;
    if (value?.kind === 'source' && id(value.sourceId) && line(value.page) && typeof value.name === 'string' && value.name.length <= 200) return value;
    if (value?.kind === 'code' && id(value.projectId) && line(value.line) && typeof value.path === 'string' && value.path.length <= 4096 && typeof value.sha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value.sha)) return value;
  } catch { /* 非依据链接仍由普通笔记编辑器处理。 */ }
}

export function analysisEvidenceLabel(evidence: AnalysisEvidence, full = false): string {
  return evidence.kind === 'source' ? `${evidence.name} · p${evidence.page}` : full
    ? `${evidence.path}:${evidence.line} @ ${evidence.sha}`
    : `${evidence.path.split('/').at(-1)}:${evidence.line}`;
}
