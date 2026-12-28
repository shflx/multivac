import { assertWindowsPath, checkLocalPath } from '../host/paths.js';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { GLOBAL_ASSISTANT_SESSION_ID, type WorkingDirectory } from '@multivac/contracts';
import { isPathWithin } from '../modules/sessions/working-directory.js';
import { projectFileScope } from './project-file-scope.js';

export interface BashDirectoryPlan {
  /** 本次启动使用的真实目录，也用于进程登记与命令指纹。 */
  directory: string;
  /** 异步准备后同步复核，不在复核与交给启动器之间让出执行权。 */
  revalidate: () => void;
}

/** 用户在授权卡上批准的这次调用；只放行批准记录中的那个启动目录。 */
export interface BashCallApproval {
  toolCallId: string;
  command: string;
}

/**
 * bash 目录来源是会话 cwd、当前项目目录，以及用户对这次调用单独批准的范围外目录；
 * 不接收文件独立授权，批准不扩展到子目录或后续调用。
 */
export function projectBashScope(dependencies: Parameters<typeof projectFileScope>[0] & {
  subagentScope?: (id: string) => { parentSessionId: string; directories: readonly string[] | null };
  taskExecutionMode?: (sessionId: string) => 'workspace' | 'native-isolated' | null;
  /** 服务端授权记录中已批准的这次调用的启动目录（真实路径），按工具调用与命令全文匹配。 */
  approvedDirectory?: (sessionId: string, toolCallId: string, command: string) => string | undefined;
}) {
  const projectDirectories = projectFileScope(dependencies);
  return (id: string, runtimeDirectory: WorkingDirectory, requestedCwd?: string, call?: BashCallApproval): BashDirectoryPlan => {
    if (!isAbsolute(runtimeDirectory.path)) throw new Error('会话工作目录不是有效的绝对路径。');
    if (requestedCwd !== undefined && (typeof requestedCwd !== 'string' || !requestedCwd.trim() || requestedCwd.includes('\0'))) {
      throw new Error('bash cwd 必须是有效的目录路径。');
    }
    if (process.platform === 'win32') {
      assertWindowsPath(runtimeDirectory.path);
      if (requestedCwd) assertWindowsPath(requestedCwd, false);
    }
    const requested = resolve(runtimeDirectory.path, requestedCwd ?? '.');
    const check = () => {
      const child = dependencies.subagentScope?.(id);
      const sessionId = child?.parentSessionId ?? id;
      const session = dependencies.sessions.get(sessionId);
      if (session?.archivedAt) throw new Error('会话已归档，未启动命令。');
      if (sessionId !== GLOBAL_ASSISTANT_SESSION_ID && (!session?.workingDirectory ||
        session.workingDirectory.path !== runtimeDirectory.path || session.workingDirectory.kind !== runtimeDirectory.kind)) {
        throw new Error('会话执行目录已变化。');
      }
      if (session?.host) throw new Error('此宿主没有 bash 执行权限。');
      const taskMode = dependencies.taskExecutionMode?.(sessionId);
      const ordinary = !!child?.directories || sessionId !== GLOBAL_ASSISTANT_SESSION_ID && session?.kind === 'work' &&
        (taskMode === 'workspace' || (!taskMode && !['task-isolated', 'worktree'].includes(runtimeDirectory.kind)));
      // 其他宿主只保留原 cwd，不因新增参数获得项目目录或子目录选择能力。
      if (!ordinary && requested !== resolve(runtimeDirectory.path)) throw new Error('此会话只能在原工作目录执行 bash。');
      const target = existingDirectory(requested);
      const roots = child?.directories ?? [runtimeDirectory.path, ...(ordinary ? projectDirectories(sessionId, runtimeDirectory) : [])];
      const allowed = roots.some(root => {
        try { return isPathWithin(existingDirectory(root), target); }
        catch { return false; } // 失效挂载不授予范围，其他有效来源仍可独立生效。
      });
      const approved = ordinary && call ? dependencies.approvedDirectory?.(sessionId, call.toolCallId, call.command) : undefined;
      if (!allowed && approved !== target) throw new Error('bash cwd 不在会话工作目录或当前已确认的项目目录内，且这次调用没有获得用户授权。');
      return target;
    };
    const directory = check();
    return { directory, revalidate: () => {
      if (check() !== directory) throw new Error('bash cwd 的实际目标已发生变化，未启动命令。');
    } };
  };
}

function existingDirectory(path: string): string {
  try {
    checkLocalPath(path);
    const real = realpathSync.native(path);
    if (!statSync(real).isDirectory()) throw new Error('不是目录');
    return real;
  } catch {
    throw new Error(`bash 执行目录不存在、不是目录或无法确认真实路径：${path}`);
  }
}
