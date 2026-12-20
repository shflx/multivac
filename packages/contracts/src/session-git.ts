import { Type, type Static, type TProperties } from 'typebox';

const object = <T extends TProperties>(fields: T) => Type.Object(fields, { additionalProperties: false });
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const oid = Type.String({ pattern: '^(?:[a-f0-9]{40}|[a-f0-9]{64})$' });
export const GitPathSchema = Type.String({ minLength: 1, maxLength: 1024, pattern: '^(?!(?:.*/)?(?:\\.{1,2}|\\.[gG][iI][tT])(?:/|$))[^/\\\\\\x00-\\x1f\\x7f-\\x9f]+(?:/[^/\\\\\\x00-\\x1f\\x7f-\\x9f]+)*$' });
const path = GitPathSchema;
const root = Type.String({ minLength: 1, maxLength: 4096 });
const branch = Type.String({ minLength: 1, maxLength: 1024 });
const unborn = object({ kind: Type.Literal('unborn'), branch });
const head = object({ kind: Type.Literal('commit'), sha: oid, branch: Type.Union([branch, Type.Null()]) });
export const GitGroupSchema = Type.Union([Type.Literal('unstaged'), Type.Literal('staged'), Type.Literal('untracked')]);
export type GitGroup = Static<typeof GitGroupSchema>;
export const GitRootSchema = object({ root });
export const GitPageSchema = object({ root, offset: Type.Integer({ minimum: 0, maximum: 10000 }), limit: Type.Integer({ minimum: 1, maximum: 50 }), query: Type.String({ maxLength: 200 }), head: Type.Optional(oid) });
export const GitCommitSchema = object({ root, head: oid, sha: oid });
const workTarget = { source: Type.Literal('work'), group: GitGroupSchema, path };
const commitTarget = { source: Type.Literal('commit'), head: oid, sha: oid, path };
export const GitSelectionSchema = Type.Union([object({ root, ...workTarget }), object({ root, ...commitTarget })]);
const stat = Type.Union([
  object({ kind: Type.Literal('text'), additions: count, deletions: count }), object({ kind: Type.Literal('binary') }),
  object({ kind: Type.Literal('unknown'), reason: Type.Union([Type.Literal('limit'), Type.Literal('unsupported'), Type.Literal('unreadable')]) }),
]);
const file = Type.Union([object({ path, stat, status: Type.Union([Type.Literal('A'), Type.Literal('M'), Type.Literal('D')]) }), object({ path, stat, status: Type.Literal('R'), from: path })]);
const coverage = Type.Union([Type.Literal('complete'), Type.Literal('limited'), Type.Literal('unsupported'), Type.Literal('limitedAndUnsupported')]);
export const GitWorkSchema = object({ head: Type.Union([head, unborn]), observedAt: Type.String(), consistency: Type.Literal('bestEffort'), coverage,
  rows: Type.Array(object({ group: GitGroupSchema, file }), { maxItems: 500 }) });
const summary = { sha: oid, subject: Type.String({ maxLength: 512 }), author: Type.String({ maxLength: 320 }), email: Type.String({ maxLength: 320 }), authoredAt: Type.String() };
export const GitHistorySchema = Type.Union([object({ kind: Type.Literal('empty'), head: unborn }), object({ kind: Type.Literal('page'), head,
  commits: Type.Array(object(summary), { maxItems: 50 }), next: Type.Union([object({ kind: Type.Literal('more'), offset: count }), object({ kind: Type.Union([Type.Literal('end'), Type.Literal('limit')]) })]) })]);
export const GitDetailSchema = object({ ...summary, body: Type.String({ maxLength: 32768 }), messageLimited: Type.Boolean(), coverage,
  base: Type.Union([object({ kind: Type.Literal('emptyTree') }), object({ kind: Type.Union([Type.Literal('parent'), Type.Literal('firstParent')]), sha: oid })]), files: Type.Array(file, { maxItems: 500 }) });
const line = object({ kind: Type.Union([Type.Literal('context'), Type.Literal('add'), Type.Literal('delete')]), text: Type.String({ maxLength: 16384 }), noNewline: Type.Boolean() });
const hunk = object({ oldStart: count, oldCount: count, newStart: count, newCount: count, heading: Type.String(), lines: Type.Array(line, { maxItems: 3000 }) });
const patch = Type.Union([object({ kind: Type.Literal('text'), hunks: Type.Array(hunk, { maxItems: 200 }), truncated: Type.Boolean() }),
  object({ kind: Type.Union([Type.Literal('binary'), Type.Literal('metadataOnly'), Type.Literal('tooLarge'), Type.Literal('unsupportedEncoding')]) })]);
export const GitDiffSchema = Type.Union([object({ target: object(workTarget), file, patch, canOpenCurrent: Type.Boolean() }), object({ target: object(commitTarget), file, patch, canOpenCurrent: Type.Literal(false) })]);
export const GIT_ERRORS = {
  INVALID_REQUEST: [400, '查询参数无效。'], LOCAL_ONLY: [403, '仅限本机浏览。'], UNSAFE_TARGET: [403, '不能读取此路径。'],
  SESSION_UNAVAILABLE: [404, '普通工作会话不可用。'], NOT_REPOSITORY: [404, '当前目录不是 Git 仓库根目录或有效工作树。'], METHOD_NOT_ALLOWED: [405, '仅支持只读查询。'],
  ROOT_CHANGED: [409, '工作目录已变化，请重新打开。'], STALE: [409, '内容已变化，请刷新列表。'], BUSY: [409, '仓库正忙，请稍后重试。'], LIMIT: [413, '读取超过上限。'],
  UNSUPPORTED_REPOSITORY: [422, '不支持此仓库布局或提交。'], UNSUPPORTED_PLATFORM: [501, '当前平台不支持受控 Git。'], TIMEOUT: [504, '读取超时，请重试。'], READ_FAILED: [500, '读取失败，请重试。'],
} as const;
export const SessionGitErrorSchema = object({ error: object({ code: Type.Union(Object.keys(GIT_ERRORS).map(code => Type.Literal(code))), message: Type.String() }) });
export type GitFile = Static<typeof file>;
export type GitWork = Static<typeof GitWorkSchema>;
export type GitHistory = Static<typeof GitHistorySchema>;
export type GitDetail = Static<typeof GitDetailSchema>;
export type GitHunk = Static<typeof hunk>;
export type GitDiff = Static<typeof GitDiffSchema>;
export type GitPage = Static<typeof GitPageSchema>;
export type GitSelection = Static<typeof GitSelectionSchema>;
type Get<Input, Output> = (id: string, input: Input, signal: AbortSignal) => Promise<Output>;
export interface SessionGit {
  work: Get<Static<typeof GitRootSchema>, GitWork>;
  history: Get<GitPage, GitHistory>;
  commit: Get<Static<typeof GitCommitSchema>, GitDetail>;
  diff: Get<GitSelection, GitDiff>;
}
