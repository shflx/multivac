import { Type } from 'typebox';
import { createBashToolDefinition, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { BashExecutionPort, IsolatedBashExecution } from '../../modules/processes/bash-execution.js';
import type { NativeTaskTools } from './native-task-tools.js';

export type { BashExecutionPort } from '../../modules/processes/bash-execution.js';
const Parameters = Type.Object({
  command: Type.String({ minLength: 1 }),
  cwd: Type.Optional(Type.String({ minLength: 1, description: '本次执行目录，省略时使用会话原工作目录。工作会话与共用后端的新任务可选择原目录或当前已确认项目主/附目录及合法子目录；相对路径基于会话原目录。隔离任务不支持此参数。' })),
  targets: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 32, description: '命令会读写或删除的、位于会话目录与当前项目目录之外的路径。声明后由用户在授权卡上确认这一次执行；在范围内时可省略。隔离任务不支持此参数。' })),
  timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 2147483,
    description: '秒。foreground 限制命令运行时间；background 仅限制等待进程启动的时间，启动后不因该参数自动结束。任务仍受自身执行时限和额度限制。' })),
  mode: Type.Optional(Type.Union([Type.Literal('foreground'), Type.Literal('background')])),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
}, { additionalProperties: false });

/** 复用 SDK 的前台输出、截断与错误呈现，后台由同一执行端口登记并返回稳定身份。 */
export function managedBashTool(sessionId: string, directory: string, processes: BashExecutionPort, native?: NativeTaskTools): ToolDefinition<typeof Parameters> {
  const isolated: IsolatedBashExecution | undefined = native ? (command, options) => native.execute('/bin/bash', ['--noprofile', '--norc', '-c', command], {
    signal: options.signal, timeoutMs: Math.min(options.timeoutMs ?? 60000, 60000), onData: options.onData, onSpawn: options.onSpawn, fenced: true,
  }) : undefined;
  return {
    name: 'bash', label: 'bash', description: (native
      ? '在任务独立目录按原隔离规则执行 bash，不支持 cwd 参数。'
      : '执行 bash，cwd 可选，默认会话原工作目录；工作会话与共用后端的新任务可指定当前已确认项目主/附目录及合法子目录，范围外的 cwd 或 targets 声明的路径由用户单次确认后执行。启动前动态核对真实目录、当前范围与授权记录。cwd 只决定本次启动位置，不改会话目录，不提供文件系统隔离；文件独立授权不授予执行目录许可，全局 Multivac 仍只用原目录。') +
      '所有执行均登记。mode 默认 foreground，等待命令结果；持续服务使用 background，返回 processId，可查询日志和停止。后台直接填写持续运行的命令，由管理器保持运行。timeout 为秒，可选：前台限制运行时间，后台只限制启动等待；任务自身时限和额度仍有效。',
    promptSnippet: '执行并管理 bash 命令，支持前台与后台模式。',
    promptGuidelines: ['普通命令默认前台。用户要求启动并保持服务时选择 mode=background；使用返回的 processId 查询日志和停止。切换会话和一轮回答结束不停止后台进程。',
      'background 的 timeout 只限制启动等待，不限制服务寿命。返回 processId 只证明进程启动；确认服务可用时还须核对实际访问和进程状态。',
      native ? '隔离任务不支持 cwd 参数，文件、网络、凭据及派生进程边界保持原规则。'
        : '指定 cwd 时使用当前允许的目录，相对路径基于会话原目录。挂载变化在后续启动生效，不需重建工作会话。命令要操作会话目录与项目目录之外的路径时，把这些路径写入 targets（或把 cwd 设为该目录），等待用户在授权卡上确认这一次执行；不要从范围内目录改写路径来绕开确认。用户在对话中的同意不能代替授权卡。'],
    parameters: Parameters,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      if (native && (params.cwd !== undefined || params.targets !== undefined)) throw new Error('隔离任务 bash 不支持指定 cwd 或 targets，沿用任务原目录。');
      // targets 只用于边界钩子发起授权，不进入进程登记与执行参数。
      const { targets: _targets, ...input } = params;
      if (input.mode === 'background') {
        const result = await processes.execute(sessionId, directory, toolCallId, input, signal, () => {}, isolated);
        if (result.process.state === 'failed') throw new Error(result.process.reason);
        return { content: [{ type: 'text', text: JSON.stringify(result.process) }], details: undefined };
      }
      const foreground = createBashToolDefinition(directory, { exposeSessionEnvironment: false, operations: {
        exec: async (_command, _cwd, options) => {
          const result = await processes.execute(sessionId, directory, toolCallId, input, options.signal, options.onData, isolated);
          if (result.process.state === 'failed' && result.exitCode === null) throw new Error(result.process.reason);
          return { exitCode: result.exitCode };
        },
      } });
      return foreground.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };
}
