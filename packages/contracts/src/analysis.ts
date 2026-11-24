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
