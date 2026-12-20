import { GitGroupSchema, GitPathSchema, GitRefSchema } from '@multivac/contracts';
import { Type, type Static } from 'typebox';

const scroll = Type.Number({ minimum: 0, maximum: 100000000 });
const spot = { top: scroll, left: scroll, listTop: scroll, query: Type.String({ maxLength: 200 }) };
const strict = { additionalProperties: false };
const ref = Type.Union([GitRefSchema, Type.Null()]);
const selected = Type.Union([Type.Null(), Type.Object({
  sha: Type.String({ pattern: '^(?:[a-f0-9]{40}|[a-f0-9]{64})$' }), path: Type.Union([GitPathSchema, Type.Null()]),
}, strict)]);
const fields = {
  scope: Type.Union([Type.Literal('work'), Type.Literal('history')]), mode: Type.Union([Type.Literal('unified'), Type.Literal('split')]), listOpen: Type.Boolean(),
  work: Type.Object({ ...spot, collapsed: Type.Array(GitGroupSchema, { maxItems: 3 }), selected: Type.Union([Type.Null(), Type.Object({ group: GitGroupSchema, path: GitPathSchema }, strict)]) }, strict),
  history: Type.Object({ ...spot, selected }, strict),
};
export const LegacyGitSceneSchema = Type.Object(fields, strict);
export const GitSceneSchema = Type.Object({ ...fields, history: Type.Object({
  ...spot, selected, ref, newOnly: Type.Boolean(), recent: Type.Array(Type.Object({ ref, selected }, strict), { maxItems: 20 }),
}, strict) }, strict);
export type GitScene = Static<typeof GitSceneSchema>;
export function emptyGit(): GitScene {
  const empty = { top: 0, left: 0, listTop: 0, query: '', selected: null };
  return { scope: 'work', mode: 'unified', listOpen: true, work: { ...empty, collapsed: [] }, history: { ...empty, ref: null, newOnly: false, recent: [] } };
}

type History = GitScene['history'];
export function switchBranch(history: History, ref: History['ref']): History {
  if (history.ref === ref) return history;
  const selected = history.recent.find(item => item.ref === ref)?.selected ?? null;
  const recent = history.recent.filter(item => item.ref !== ref && item.ref !== history.ref);
  recent.unshift({ ref: history.ref, selected: history.selected });
  return { ...history, ref, selected, recent: recent.slice(0, 20), top: 0, left: 0, listTop: 0 };
}
