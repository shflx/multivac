import type { SessionFileReference } from '@multivac/contracts';
import { GitSceneSchema, LegacyGitSceneSchema, emptyGit } from './git-scene.js';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';

export const MAX_EXPANDED_DIRS = 200;
const Path = Type.String({ maxLength: 4096, pattern: '^(?!/)(?!.*(?:^|/)\\.\\.(?:/|$))[^\\\\\\u0000]*$' });
const PositionSchema = Type.Object({
  path: Type.Union([Path, Type.Null()]), scrollTop: Type.Number({ minimum: 0, maximum: 100000000 }), scrollLeft: Type.Number({ minimum: 0, maximum: 100000000 }),
  positioned: Type.Boolean(), query: Type.String({ maxLength: 200 }), findOpen: Type.Boolean(),
  line: Type.Optional(Type.Integer({ minimum: 1, maximum: 20000 })), endLine: Type.Optional(Type.Integer({ minimum: 1, maximum: 20000 })), section: Type.Optional(Type.String({ maxLength: 500 })),
}, { additionalProperties: false });
export type ReadingPosition = Static<typeof PositionSchema>;
const view = Type.Union([Type.Literal('auto'), Type.Literal('original'), Type.Literal('discussion')]);
const fileFields = {
  position: PositionSchema,
  directoryOpen: Type.Boolean(), expandedDirs: Type.Array(Path, { maxItems: MAX_EXPANDED_DIRS }), search: Type.String({ maxLength: 200 }), chooser: Type.Boolean(),
  recent: Type.Array(Path, { maxItems: 20 }), history: Type.Array(PositionSchema, { maxItems: 40 }), future: Type.Array(PositionSchema, { maxItems: 40 }),
  notice: Type.Optional(Type.String({ maxLength: 500 })),
};
const strict = { additionalProperties: false };
const files = Type.Object(fileFields, strict);
const legacy = Type.Object({ ...fileFields, version: Type.Literal(1), root: Type.String(), hidden: Type.Boolean(), view }, strict);
const slot = Type.Union([Type.Object({ kind: Type.Literal('closed') }, strict), Type.Object({ kind: Type.Union([Type.Literal('files'), Type.Literal('git')]), view }, strict)]);
const common = { version: Type.Literal(2), root: Type.String(), slot, files };
const SceneSchema = Type.Object({ ...common, git: GitSceneSchema }, strict);
const oldScene = Type.Object({ ...common, git: LegacyGitSceneSchema }, strict);
export type ReadingScene = Static<typeof files>;
export type SessionReading = Static<typeof SceneSchema>;

export function emptyReading(root: string): SessionReading {
  return { version: 2, root, slot: { kind: 'closed' }, git: emptyGit(), files: { position: { path: null, scrollTop: 0, scrollLeft: 0, positioned: false, query: '', findOpen: false }, directoryOpen: true, expandedDirs: [], search: '', chooser: true, recent: [], history: [], future: [] } };
}

export function readingStorageKey(workspaceId: string, sessionId: string, version: 1 | 2 = 2): string {
  return `multivac.reading.v${version}:${JSON.stringify([workspaceId, sessionId])}`;
}

export function restoreReading(raw: string | null, root: string, migrate = false): SessionReading {
  try {
    if (!raw || raw.length > 1024 * 1024) return emptyReading(root);
    let value: unknown = JSON.parse(raw);
    if (!migrate && Check(oldScene, value)) {
      value = { ...value, git: { ...value.git, history: { ...emptyGit().history, ...value.git.history } } };
    }
    if (migrate && Check(legacy, value) && value.root === root) {
      const { version, root: oldRoot, hidden, view, ...files } = value;
      return { ...emptyReading(root), files, slot: hidden ? { kind: 'closed' } : { kind: 'files', view } };
    }
    if (Check(SceneSchema, value) && !migrate && value.root === root) return value;
    const reset = emptyReading(root);
    if (migrate ? Check(legacy, value) : Check(SceneSchema, value)) reset.files.notice = '工作目录已变化，旧阅读位置已重置，请重新选择文件。';
    return reset;
  } catch { return emptyReading(root); }
}

/** 导航只替换位置，目录偏好与最近文件不会随历史回滚。 */
export function openReading(scene: ReadingScene, path: string, target: { line?: number; endLine?: number; section?: string } = {}): ReadingScene {
  if (scene.position.path === path && target.line === undefined && target.endLine === undefined && !target.section) return { ...scene, chooser: false };
  return { ...scene, chooser: false,
    position: { path, scrollTop: 0, scrollLeft: 0, positioned: false, query: '', findOpen: false, ...target },
    recent: [path, ...scene.recent.filter((item) => item !== path)].slice(0, 20),
    history: scene.position.path ? [...scene.history, scene.position].slice(-40) : scene.history, future: [],
  };
}

export function openReferencedReading(scene: ReadingScene, { path, line, endLine, section }: SessionFileReference): ReadingScene {
  const expanded = new Set(scene.expandedDirs);
  // 把已有祖先也移到末尾，避免达到上限时先淘汰目标的父目录。
  for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
    const parent = path.slice(0, i);
    expanded.delete(parent);
    expanded.add(parent);
  }
  return {
    ...openReading(scene, path, { ...(line !== undefined ? { line } : {}), ...(endLine !== undefined ? { endLine } : {}), ...(section ? { section } : {}) }),
    search: '', expandedDirs: [...expanded].slice(-MAX_EXPANDED_DIRS),
  };
}

export function navigateReading(scene: ReadingScene, direction: 'previous' | 'forward'): ReadingScene {
  if (direction === 'previous') {
    const position = scene.history.at(-1);
    return position ? { ...scene, position, chooser: false, history: scene.history.slice(0, -1), future: [scene.position, ...scene.future].slice(0, 40) } : scene;
  }
  const position = scene.future[0];
  return position ? { ...scene, position, chooser: false, history: [...scene.history, scene.position].slice(-40), future: scene.future.slice(1) } : scene;
}
