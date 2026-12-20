import { GitBranchesSchema, GitWorkSchema, GitHistorySchema, GitDetailSchema, GitDiffSchema, SessionGitErrorSchema, type SessionGit } from '@multivac/contracts';
import { Check } from 'typebox/value';
import { requestJson, type JsonRequestErrors } from './http.js';

export class GitRequestError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
const invalid = () => new GitRequestError('READ_FAILED', '无法读取 Git 数据。');
const errors: JsonRequestErrors = {
  unreadable: invalid, invalid,
  failed: body => Check(SessionGitErrorSchema, body) ? new GitRequestError(body.error.code, body.error.message) : invalid(),
};
function url(id: string, action: keyof SessionGit, input: Record<string, string | number>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) params.set(key, String(value));
  return `/api/sessions/${encodeURIComponent(id)}/git/${action}?${params}`;
}
export const sessionGit: SessionGit = {
  branches: (id, input, signal) => requestJson(url(id, 'branches', input), GitBranchesSchema, { signal }, errors),
  work: (id, input, signal) => requestJson(url(id, 'work', input), GitWorkSchema, { signal }, errors),
  history: (id, input, signal) => requestJson(url(id, 'history', input), GitHistorySchema, { signal }, errors),
  commit: (id, input, signal) => requestJson(url(id, 'commit', input), GitDetailSchema, { signal }, errors),
  diff: (id, input, signal) => requestJson(url(id, 'diff', input), GitDiffSchema, { signal }, errors),
};
