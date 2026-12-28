import { isDeepStrictEqual } from 'node:util';
import { isTargetInProjectDirectories, resolveRealTargetPath, resolveToolInputPath } from '../../modules/sessions/tool-path.js';
export { resolveRealTargetPath, resolveToolInputPath } from '../../modules/sessions/tool-path.js';
import { ANALYSIS_TOOL_NAMES, READING_PAGE_TOOL_NAMES, type CoordinatorRuntimeConfig } from '@multivac/contracts';
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve } from 'node:path';
import {
  createSyntheticSourceInfo,
  type Extension,
  type ExtensionContext,
  type ToolCallEvent,
  type ToolCallEventResult,
  type ToolDefinition,
  createReadToolDefinition,
  createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition,
  createEditToolDefinition,
  createWriteToolDefinition,
  detectSupportedImageMimeTypeFromFile,
} from '@earendil-works/pi-coding-agent';
import type { InternalToolEffect } from '../../modules/internal-tools/internal-tool.js';
import { isPathWithin } from '../../modules/sessions/working-directory.js';
import type {
  CoordinatorToolGuard,
  CoordinatorPathToolName,
  CoordinatorToolAuthorizationDecision,
} from '../../modules/sessions/coordinator-adapter.js';
import type { CoordinatorToolName } from './pi-session-factory.js';

/**
 * 每个开放工具的目录边界规则：
 * - target-path：按目标路径判定，工作目录内直接执行，目录外转为授权请求；
 * - working-directory：这里只核对工具可用性，bash 启动入口另按当前会话/项目校验 cwd；开启 bash 授权的会话在钩子中
 *   对范围外的 cwd 与 Agent 声明的路径发起单次授权（见 judgeBashCall）。不做 shell 命令分级或文件系统隔离。
 * Record 覆盖 COORDINATOR_TOOL_ALLOWLIST 的全部工具：新开放的工具必须先在这里声明规则，
 * 运行时遇到未声明的工具一律拦截。
 */
const TOOL_BOUNDARY_RULES: Record<CoordinatorToolName, 'target-path' | 'working-directory'> = {
  read: 'target-path',
  edit: 'target-path',
  write: 'target-path',
  bash: 'working-directory',
};

/**
 * 全局 Multivac 内部工具的规则：不走路径判定（只调用限定的业务接口，不接受任意文件读写），按效果类别处理：
 * - query、manage：直接放行执行；
 * - propose：放行，但它的执行函数只能生成待用户确认的提议，放行本身不带来任何权限扩大。
 * 只有本会话实际注入的内部工具才有规则；未注入的工具调用一律拦截。
 */
const INTERNAL_TOOL_BOUNDARY_RULES: Record<InternalToolEffect, 'allow'> = {
  query: 'allow',
  manage: 'allow',
  propose: 'allow',
};

/** 本会话注入的内部工具及其效果类别（工具名 → 类别）。 */
export type InternalToolBoundary = Readonly<Record<string, InternalToolEffect>>;

/** 目录外访问请求中由边界判定得出的部分；会话 id 与工作目录记录由适配器补齐。 */
export interface OutsideWorkingDirectoryAccess {
  /** 与原始 targets 逐项对应，仅供审核，不持久化。 */
  resolvedTargets?: readonly string[];
  reviewInput?: Readonly<Record<string, unknown>>;
  toolName: CoordinatorPathToolName | 'bash';
  toolCallId: string;
  /** Agent 在工具参数中给出的原始路径；bash 为给出的 cwd（省略时为 `.`）。 */
  requestedPath: string;
  /** 解析后的真实绝对路径：已展开 `~`、消去 `..`、跟随符号链接；bash 为本次启动目录。 */
  targetPath: string;
  /** 仅 bash：命令全文与声明的范围外路径。 */
  bash?: { command: string; targets: string[] };
}

export type OutsideWorkingDirectoryAuthorizer = (
  access: OutsideWorkingDirectoryAccess,
  signal: AbortSignal,
) => Promise<CoordinatorToolAuthorizationDecision>;

export type ToolBoundaryVerdict =
  /** 路径类工具附带目标的真实路径，放行时据此钉住参数；bash 与内部工具没有目标路径。 */
  | { type: 'allow'; targetPath?: string }
  | ({ type: 'outside' } & Omit<OutsideWorkingDirectoryAccess, 'toolCallId'>)
  | { type: 'block'; reason: string };

const TOOL_BOUNDARY_EXTENSION_PATH = '<inline:multivac-tool-boundary>';
const CANCELLED_REASON = '本轮已取消，操作未执行。';

/**
 * read 在路径不存在时会依次尝试 macOS 截图文件名的几种写法（AM/PM 前的窄空格、NFD、弯引号），
 * 读取第一个存在的变体。判定按同样的顺序选出实际会被读取的路径。
 */
async function resolveReadVariant(path: string): Promise<string> {
  const nfd = path.normalize('NFD');
  const variants = [
    path,
    path.replace(/ (AM|PM)\./giu, ' $1.'),
    nfd,
    path.replace(/'/gu, '’'),
    nfd.replace(/'/gu, '’'),
  ];
  for (const variant of variants) {
    try {
      await access(variant);
      return variant;
    } catch {
      // 不存在，继续尝试下一种写法。
    }
  }
  return path;
}

/**
 * 路径类工具实际会访问的真实路径：先按 Pi 的写法得到绝对路径（read 另选文件名变体），再跟随符号链接。
 * 无法解析时抛错。
 */
async function resolveToolTargetPath(toolName: string, requestedPath: string, cwd: string): Promise<string> {
  const absolutePath = resolveToolInputPath(requestedPath, cwd);
  const accessedPath = toolName === 'read' ? await resolveReadVariant(absolutePath) : absolutePath;
  return resolveRealTargetPath(accessedPath);
}

/**
 * 判定一次工具调用是否在会话工作目录的边界内。工作目录本身也取真实路径，
 * 两边在同一基准上比较；无法确认时（工作目录不可用、路径无法解析）直接拦截。
 */
export async function judgeToolCall(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  internalTools: InternalToolBoundary = {},
  projectDirectories: () => readonly string[] = () => [],
  subagent?: CoordinatorRuntimeConfig['subagent'],
): Promise<ToolBoundaryVerdict> {
  if (subagent) {
    if (['list_mcp_tools', 'call_mcp_tool', 'skill_load', 'skill_resource'].includes(toolName)) return { type: 'block', reason: '子智能体不能使用 MCP 或 Skill。' };
    if (['write', 'edit'].includes(toolName) && subagent.mode === 'read' || toolName === 'bash' && subagent.mode !== 'execute') return { type: 'block', reason: '该委派方式不能使用写入或 bash。' };
    if (toolName === 'delegate_to_subagent') return subagent.depth === 1 && internalTools[toolName] === 'manage'
      ? { type: 'allow' } : { type: 'block', reason: '仅第一层可使用已注入的委派工具。' };
    if (internalTools[toolName] && internalTools[toolName] !== 'query' && !['inspect_subagent_git', 'commit_subagent_code'].includes(toolName)) return { type: 'block', reason: '子智能体不能使用管理、授权、成果或外发工具。' };
  }
  const rule = subagent && ['grep', 'find', 'ls'].includes(toolName) ? 'target-path' : Object.hasOwn(TOOL_BOUNDARY_RULES, toolName)
    ? TOOL_BOUNDARY_RULES[toolName as CoordinatorToolName]
    : undefined;
  if (!rule) {
    const effect = Object.hasOwn(internalTools, toolName) ? internalTools[toolName] : undefined;
    if (effect && INTERNAL_TOOL_BOUNDARY_RULES[effect] === 'allow') return { type: 'allow' };
    return { type: 'block', reason: `工具 ${toolName} 没有目录边界规则，调用未执行。` };
  }
  if (rule === 'working-directory') return { type: 'allow' };

  const requestedPath = input.path ?? (subagent && ['grep', 'find', 'ls'].includes(toolName) ? '.' : undefined);
  if (typeof requestedPath !== 'string' || !requestedPath.trim()) {
    return { type: 'block', reason: `${toolName} 缺少目标路径，调用未执行。` };
  }

  let workingDirectory: string;
  try {
    workingDirectory = await realpath(cwd);
  } catch {
    return { type: 'block', reason: `会话工作目录 ${cwd} 当前不可用，${toolName} 未执行。` };
  }

  let targetPath: string;
  try {
    targetPath = await resolveToolTargetPath(toolName, requestedPath, cwd);
  } catch {
    return {
      type: 'block',
      reason: `无法确认 ${requestedPath} 是否位于会话工作目录内，${toolName} 未执行。`,
    };
  }

  if (subagent && ['write', 'edit'].includes(toolName) && !subagent.writeScope.some(scope => isPathWithin(scope, targetPath))) return { type: 'block', reason: '写入超出本次 writeScope，调用未执行。' };

  // 项目委派的 cwd 不是独立授权，必须仍属于当前挂载。
  if (!subagent?.projectOnly && isPathWithin(workingDirectory, targetPath)) return { type: 'allow', targetPath };

  if (await isTargetInProjectDirectories(targetPath, projectDirectories)) return { type: 'allow', targetPath };
  return { type: 'outside', toolName: toolName as CoordinatorPathToolName, requestedPath, targetPath };
}

/** 当前范围：会话工作目录（真实路径）或服务端提供的项目目录。 */
async function inCurrentScope(workingDirectory: string, targetPath: string, projectDirectories: () => readonly string[]): Promise<boolean> {
  return isPathWithin(workingDirectory, targetPath) || await isTargetInProjectDirectories(targetPath, projectDirectories);
}

/**
 * bash 调用中超出当前范围的部分：启动目录按启动入口相同的写法相对会话目录解析，声明路径按文件工具写法解析，
 * 都跟随符号链接后与会话目录、项目目录比较。全部在范围内时放行；启动目录无法解析时交给启动入口报错。
 * 未声明的路径不在核对之列，这里只为 Agent 提供合规的申请途径，不是 shell 沙箱。
 */
export async function judgeBashCall(
  input: Record<string, unknown>,
  cwd: string,
  projectDirectories?: () => readonly string[],
): Promise<ToolBoundaryVerdict> {
  const verdict = await inspectBashCall(input, cwd, projectDirectories);
  return verdict.type === 'inside' ? { type: 'allow' } : verdict;
}

// 仅完整解析后才返回 inside，复核时不能把交给启动入口处理的 allow 当作位置未变。
async function inspectBashCall(
  input: Record<string, unknown>,
  cwd: string,
  projectDirectories: () => readonly string[] = () => [],
): Promise<ToolBoundaryVerdict | { type: 'inside'; targetPath: string; resolvedTargets: string[] }> {
  const command = input.command;
  if (typeof command !== 'string' || !command.trim()) return { type: 'allow' };
  const requestedPath = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd : '.';
  const declared = input.targets === undefined ? [] : input.targets;
  if (!Array.isArray(declared) || declared.some(target => typeof target !== 'string' || !target.trim())) {
    return { type: 'block', reason: 'bash 的 targets 必须是非空路径列表，命令未执行。' };
  }

  let workingDirectory: string;
  let targetPath: string;
  try {
    workingDirectory = await realpath(cwd);
    targetPath = await realpath(resolve(cwd, requestedPath));
  } catch {
    return { type: 'allow' };
  }

  const targets: string[] = [];
  const resolvedTargets: string[] = [];
  for (const target of declared as string[]) {
    let real: string;
    try {
      real = await resolveRealTargetPath(resolveToolInputPath(target, cwd));
    } catch {
      return { type: 'block', reason: `无法确认声明路径 ${target} 的实际位置，命令未执行。` };
    }
    resolvedTargets.push(real);
    if (!await inCurrentScope(workingDirectory, real, projectDirectories) && !targets.includes(real)) targets.push(real);
  }
  if (targets.length === 0 && await inCurrentScope(workingDirectory, targetPath, projectDirectories)) {
    return { type: 'inside', targetPath, resolvedTargets };
  }
  return { type: 'outside', toolName: 'bash', requestedPath, targetPath, resolvedTargets, bash: { command, targets } };
}

/**
 * 放行时把工具参数中的路径改写为已核对的真实绝对路径（钉住目标）。Pi 允许在 tool_call 钩子中原地修改
 * `event.input`，执行时直接使用改写后的参数，不再重新解析原始写法中的符号链接，从而缩小“核对之后、
 * 执行之前”目标被改指的窗口。运行轨迹与 transcript 使用模型给出的原始参数（Pi 在钩子前已复制一份），
 * 展示不受影响。
 * 只在 Pi 按字面处理这个路径后仍得到它本身时改写：真实路径中含有 Pi 会改写的字符（如 Unicode 空格）时，
 * 改写反而会让 Pi 访问别的位置，这时保持原参数。
 */
function pinTargetPath(input: Record<string, unknown>, targetPath: string, cwd: string): void {
  if (resolveToolInputPath(targetPath, cwd) === targetPath) input.path = targetPath;
}

/**
 * 没有接入授权通道时的决定：目录外的访问一律不执行，并告诉 Agent 原因。
 */
export function denyOutsideWorkingDirectory(cwd: string): OutsideWorkingDirectoryAuthorizer {
  return async (access) => ({
    allowed: false,
    reason: `目标路径 ${access.targetPath} 位于会话工作目录 ${cwd} 之外，访问需要用户授权。` +
      `本次 ${access.toolName} 未获授权，没有执行。如确需访问，请向用户说明路径与用途。`,
  });
}

export interface ToolBoundaryExtensionOptions {
  subagent?: CoordinatorRuntimeConfig['subagent'];
  guard?: { sessionId: string; tools: CoordinatorToolGuard };
  readingOnly?: boolean | undefined;
  analysisOnly?: boolean | undefined;
  /** 任务运行检查与文件权限分开，授权等待后及每次 I/O 前复核原 Run。 */
  assertExecution?: () => void;
  /** 会话工作目录（绝对路径），取自 Multivac 会话记录。 */
  cwd: string;
  /** 服务端当前项目目录来源，每次文件执行重新读取，两类工作会话共用。 */
  projectDirectories?: () => readonly string[];
  /** 普通 Pi 文件工具已有执行入口校验时，钩子不提前授予可能过期的许可。 */
  fileExecutionGuarded?: boolean;
  /** 目录外访问的授权决定；缺省时一律拒绝。 */
  authorizeOutsideAccess?: OutsideWorkingDirectoryAuthorizer;
  /** 可选择 bash 启动目录的工作会话：范围外的 cwd 或声明路径在钩子中发起单次授权。 */
  bashAuthorization?: boolean;
  /** 本会话注入的内部工具；缺省时没有内部工具，调用一律拦截。 */
  internalTools?: InternalToolBoundary;
}

/**
 * 服务端内置的目录边界扩展：只挂 tool_call 钩子，在工具执行前判定并决定是否放行。
 * 以内存中的 Extension 对象直接提供给受控 ResourceLoader，不经过 Pi 的扩展发现与加载。
 */
export function createToolBoundaryExtension(options: ToolBoundaryExtensionOptions): Extension {
  const authorize = options.authorizeOutsideAccess ?? denyOutsideWorkingDirectory(options.cwd);

  const onToolCall = async (
    event: ToolCallEvent,
    context: ExtensionContext,
  ): Promise<ToolCallEventResult | undefined> => {
    if (options.readingOnly && !((options.analysisOnly ? ANALYSIS_TOOL_NAMES : READING_PAGE_TOOL_NAMES).includes(event.toolName) && options.internalTools?.[event.toolName] === 'query')) {
      return { block: true, reason: options.analysisOnly
        ? '分析助手仅可调用已注入的只读工具。'
        : '书伴仅可调用已注入的相邻页只读工具，不具备文件、命令或工作工具权限。' };
    }
    if (options.fileExecutionGuarded && TOOL_BOUNDARY_RULES[event.toolName as CoordinatorToolName] === 'target-path') return undefined;
    if (context.signal?.aborted) return { block: true, reason: CANCELLED_REASON };
    const verdict = event.toolName === 'bash' && options.bashAuthorization && !options.subagent
      ? await judgeBashCall(event.input, options.cwd, options.projectDirectories)
      : await judgeToolCall(event.toolName, event.input, options.cwd, options.internalTools, options.projectDirectories, options.subagent);
    if (verdict.type === 'allow') {
      if (!options.fileExecutionGuarded && options.guard) { const release = options.guard.tools.acquire(options.guard.sessionId, event.toolName, verdict.targetPath); release(); }
      // 工作目录内的访问同样钉住：判定之后工具不一定立即执行（同批调用要等全部放行才一起执行，
      // 其间可能等待其他调用的授权），目录内的链接在此期间被改指到目录外时，仍访问判定时的位置。
      if (verdict.targetPath) pinTargetPath(event.input, verdict.targetPath, options.cwd);
      return undefined;
    }
    if (verdict.type === 'block') return { block: true, reason: verdict.reason };

    // 等待授权期间 Turn 保持运行；取消本轮时 Pi 中止这个 signal，授权方应随之结束等待。
    const signal = context.signal ?? new AbortController().signal;
    if (signal.aborted) return { block: true, reason: CANCELLED_REASON };
    let decision: CoordinatorToolAuthorizationDecision;
    try {
      const reviewInput = structuredClone(event.input);
      decision = await authorize({
        reviewInput,
        toolName: verdict.toolName,
        toolCallId: event.toolCallId,
        requestedPath: verdict.requestedPath,
        targetPath: verdict.targetPath,
        ...(verdict.bash ? { bash: verdict.bash, resolvedTargets: verdict.resolvedTargets } : {}),
      }, signal);
      if (!isDeepStrictEqual(reviewInput, event.input)) return { block: true, reason: '等待授权期间参数已变化。' };
    } catch {
      decision = { allowed: false, reason: `授权请求没有完成，${verdict.toolName} 未执行。` };
    }
    if (signal.aborted) return { block: true, reason: CANCELLED_REASON };
    if (!decision.allowed) return { block: true, reason: decision.reason };

    // bash 的批准记录由启动入口按工具调用与命令全文核对；这里复核等待期间启动目录与声明路径没有改指。
    if (verdict.toolName === 'bash') {
      const current = await inspectBashCall(event.input, options.cwd, options.projectDirectories);
      if (signal.aborted) return { block: true, reason: CANCELLED_REASON };
      const unchanged = (current.type === 'inside' || current.type === 'outside') &&
        current.targetPath === verdict.targetPath && isDeepStrictEqual(current.resolvedTargets, verdict.resolvedTargets) &&
        (current.type === 'inside' || current.bash?.targets.every(target => verdict.bash?.targets.includes(target)));
      return unchanged ? undefined : {
        block: true,
        reason: 'bash 的启动目录或声明路径在等待授权期间发生了变化，命令未执行。如仍需执行，请重新发起这次调用，由用户按新的目标确认。',
      };
    }

    // 批准（包括仅这一次与按记住的授权自动放行）之后重新核对：等待期间路径中的符号链接可能已被改指，
    // Pi 执行时按原始参数重新解析，会访问到用户没有批准的位置。目标与授权时不一致就不执行。
    const currentTarget = await resolveToolTargetPath(verdict.toolName, verdict.requestedPath, options.cwd)
      .catch(() => null);
    if (signal.aborted) return { block: true, reason: CANCELLED_REASON };
    if (currentTarget !== verdict.targetPath) {
      return {
        block: true,
        reason: `${verdict.requestedPath} 的实际目标在等待授权期间发生了变化（授权的是 ${verdict.targetPath}` +
          `${currentTarget ? `，现在指向 ${currentTarget}` : '，现在无法确认'}），${verdict.toolName} 未执行。` +
          '如仍需访问，请重新发起这次调用，由用户按新的目标确认。',
      };
    }
    pinTargetPath(event.input, verdict.targetPath, options.cwd);
    return undefined;
  };

  return {
    path: TOOL_BOUNDARY_EXTENSION_PATH,
    resolvedPath: TOOL_BOUNDARY_EXTENSION_PATH,
    sourceInfo: createSyntheticSourceInfo(TOOL_BOUNDARY_EXTENSION_PATH, { source: 'inline' }),
    handlers: new Map([['tool_call', [onToolCall as (...args: unknown[]) => Promise<unknown>]]]),
    tools: new Map(),
    messageRenderers: new Map(),
    entryRenderers: new Map(),
    commands: new Map(),
    flags: new Map(),
    shortcuts: new Map(),
  };
}

/** 文件队列出队后、首次 I/O 前才授予调用许可；预先解析目标只用于钉住，不保留挂载许可。 */
export function createBoundaryFileTools(options: ToolBoundaryExtensionOptions): ToolDefinition[] {
  const boundary = createToolBoundaryExtension({ ...options, fileExecutionGuarded: false });
  const check = boundary.handlers.get('tool_call')![0]!;
  const definitions = [createReadToolDefinition(options.cwd), createEditToolDefinition(options.cwd), createWriteToolDefinition(options.cwd)] as unknown as ToolDefinition[];
  return definitions.map(definition => ({
    ...definition,
    async execute(toolCallId, params, signal, onUpdate, context) {
      options.assertExecution?.();
      const event = { type: 'tool_call', toolName: definition.name, toolCallId, input: structuredClone(params) } as ToolCallEvent;
      const planned = await judgeToolCall(definition.name, event.input, options.cwd, options.internalTools, options.projectDirectories, options.subagent);
      if (planned.type === 'block') throw new Error(planned.reason);
      const target = planned.targetPath;
      if (!target) throw new Error('无法确认文件目标。');
      const executionInput = { ...event.input };
      pinTargetPath(executionInput, target, options.cwd);
      let started = false;
      let releaseWrite: ((succeeded?: boolean) => void) | undefined;
      const beforeIo = async (filePath?: string) => {
        if (signal?.aborted) throw new Error(CANCELLED_REASON);
        options.assertExecution?.();
        const current = await resolveToolTargetPath(definition.name, (event.input as Record<string, unknown>).path as string, options.cwd);
        if (current !== target || (filePath && await resolveRealTargetPath(filePath) !== target)) {
          throw new Error('文件实际目标在执行前发生了变化，调用未执行，请按新目标重新确认。');
        }
        if (started) return;
        const result = await check(event, { ...context, signal }) as ToolCallEventResult | undefined;
        if (result?.block) throw new Error(result.reason);
        if (signal?.aborted) throw new Error(CANCELLED_REASON);
        options.assertExecution?.();
        releaseWrite = options.guard?.tools.acquire(options.guard.sessionId, definition.name, target);
        started = true;
      };
      // 每个调用独立持有状态；复用 Pi 的队列、替换算法、图片与截断处理。
      const operations = {
        readFile: async (path: string) => { await beforeIo(path); return readFile(path); },
        detectImageMimeType: async (path: string) => { await beforeIo(path); return detectSupportedImageMimeTypeFromFile(path); },
        writeFile: async (path: string, content: string) => { await beforeIo(path); await writeFile(path, content, 'utf8'); },
        access: async (path: string) => { await beforeIo(); await access(path, definition.name === 'edit' ? constants.R_OK | constants.W_OK : constants.R_OK); },
        mkdir: async (path: string) => { await beforeIo(); await mkdir(path, { recursive: true }); },
      };
      const guarded = (definition.name === 'read' ? createReadToolDefinition(options.cwd, { operations })
        : definition.name === 'edit' ? createEditToolDefinition(options.cwd, { operations })
          : createWriteToolDefinition(options.cwd, { operations })) as unknown as ToolDefinition;
      let succeeded = false;
      try { const result = await guarded.execute(toolCallId, executionInput, signal, onUpdate, context); succeeded = true; return result; }
      finally { releaseWrite?.(succeeded); }
    },
  }));
}

/** 检索工具仅给子智能体；根目录按真实路径核对，SDK 检索不跟随目录中的符号链接。 */
export function createBoundarySearchTools(options: ToolBoundaryExtensionOptions): ToolDefinition[] {
  return [createGrepToolDefinition(options.cwd), createFindToolDefinition(options.cwd), createLsToolDefinition(options.cwd)].map(definition => ({
    ...definition,
    async execute(toolCallId, params, signal, onUpdate, context) {
      options.assertExecution?.();
      signal?.throwIfAborted();
      const verdict = await judgeToolCall(definition.name, params as Record<string, unknown>, options.cwd, options.internalTools, options.projectDirectories, options.subagent);
      if (verdict.type !== 'allow' || !verdict.targetPath) throw new Error(verdict.type === 'block' ? verdict.reason : '检索目录超出当前许可范围，不发起授权。');
      return definition.execute(toolCallId, { ...params as object, path: verdict.targetPath } as never, signal, onUpdate, context);
    },
  } as ToolDefinition));
}
