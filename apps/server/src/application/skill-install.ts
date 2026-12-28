import { GLOBAL_ASSISTANT_SESSION_ID, SKILL_INSTALL_SOURCE_PREFIX, type SkillInstall, type WorkingDirectory } from '@multivac/contracts';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { resolveRealTargetPath, resolveToolInputPath } from '../modules/sessions/tool-path.js';
import { isPathWithin } from '../modules/sessions/working-directory.js';
import type { CoordinatorToolAuthorizer } from '../modules/sessions/coordinator-adapter.js';
import { downloadSkill, type SkillNetwork } from '../modules/skills/skill-download.js';
import { type SkillFrontmatterParser, type SkillPackage, MAX_ARCHIVE, SkillError, parseSkillPackage, readSkillDirectory, readSkillUpload, unzipSkill } from '../modules/skills/skill-package.js';
import type { SkillService } from './skill-service.js';

interface InstallEnvironment {
  workingDirectory: WorkingDirectory;
  dataDir: string;
  authorize: CoordinatorToolAuthorizer;
  network?: SkillNetwork;
}
export interface InstallCall {
  toolCallId: string;
  signal: AbortSignal;
  readonly localPrompt?: boolean;
}

function checkLocal(call: InstallCall) {
  call.signal.throwIfAborted();
  if (!call.localPrompt) throw new SkillError('安装 Skill 仅限本机发起。');
}

type LocalSource =
  | { label: string; pkg: SkillPackage }
  | { label: string; bytes: Buffer; directory: undefined };

async function localSource(source: string, call: InstallCall, env: InstallEnvironment, parse: SkillFrontmatterParser): Promise<LocalSource> {
  const { workingDirectory } = env;
  const path = resolveToolInputPath(source, workingDirectory.path);
  const targetPath = await resolveRealTargetPath(path);
  const internal = realpathSync(env.dataDir);
  if (isPathWithin(internal, targetPath) || isPathWithin(targetPath, internal) || isPathWithin(env.dataDir, path))
    throw new SkillError('内部数据目录不可作为 Skill 来源。');
  const stat = lstatSync(targetPath, { bigint: true });
  checkLocal(call);
  if (!isPathWithin(realpathSync(workingDirectory.path), targetPath)) {
    const decision = await env.authorize({ assistantSessionId: GLOBAL_ASSISTANT_SESSION_ID, workingDirectory,
      toolName: 'read', toolCallId: call.toolCallId, requestedPath: source, targetPath }, call.signal);
    if (!decision.allowed) throw new SkillError(decision.reason);
  }
  checkLocal(call);
  const changed = new SkillError('等待授权期间来源发生变化，请重新提出。');
  if (realpathSync(path) !== targetPath || realpathSync(targetPath) !== targetPath) throw changed;
  if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1n && /\.zip$/iu.test(targetPath)))
    throw new SkillError('请指定本机目录或普通 ZIP 文件。');
  const fd = openSync(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.ctimeNs !== stat.ctimeNs) throw changed;
    if (opened.isDirectory()) {
      const pkg = readSkillDirectory(targetPath, parse);
      const current = lstatSync(targetPath, { bigint: true });
      if (current.ino !== stat.ino || current.dev !== stat.dev || current.ctimeNs !== stat.ctimeNs) throw changed;
      return { label: targetPath, pkg };
    }
    if (opened.size > MAX_ARCHIVE) throw new SkillError('ZIP 超过 16 MiB。');
    const bytes = Buffer.alloc(Number(opened.size));
    if (readSync(fd, bytes) !== bytes.length || fstatSync(fd, { bigint: true }).ctimeNs !== stat.ctimeNs) throw changed;
    return { label: targetPath, bytes, directory: undefined };
  } finally { closeSync(fd); }
}

export async function previewSkillInstall(service: SkillService, input: SkillInstall, call: InstallCall, env: InstallEnvironment) {
  checkLocal(call);
  if (!!input.skillId !== !!input.revision) throw new SkillError('更新必须同时提供 skillId 和 revision。');
  const source = input.source;
  if (!source.trim() || /[?#\x00-\x1f]/u.test(source)) throw new SkillError('请提供不含查询串、片段或凭据的来源。');
  const parse = service.packages.parse;
  const result = /^[a-z][\w+.-]*:/iu.test(source)
    ? await downloadSkill(source, call.signal, env.network)
    : await localSource(source, call, env, parse);
  checkLocal(call);
  let pkg: SkillPackage;
  let ignored: string[] = [];
  if ('pkg' in result) pkg = result.pkg;
  else {
    const archive = await unzipSkill(result.bytes, result.directory, call.signal);
    const { files } = archive;
    ignored = archive.ignored;
    pkg = result.directory === undefined
      ? await readSkillUpload({ kind: 'files', files }, parse)
      : parseSkillPackage(files, parse);
  }
  checkLocal(call);
  const preview = service.previewInstall({ ...input, projectId: input.projectId ?? null,
    source: SKILL_INSTALL_SOURCE_PREFIX + result.label }, pkg, ignored);
  return { previewId: preview.previewId };
}
