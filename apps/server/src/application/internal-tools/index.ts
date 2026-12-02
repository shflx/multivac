import { TASK_ATTACHMENT_TOOLS } from './task-attachment-tools.js';
import { SCHEDULE_TOOLS } from './schedule-tools.js';
import { listProjectTerminalsTool, openTerminalTool } from './terminal-tools.js';
import { readTerminalScreenTool } from './terminal-screen-tools.js';
import { TERMINAL_TRANSCRIPT_TOOLS } from './terminal-transcript-tools.js';
import { readSessionHistoryTool, readSessionMessageTool } from './session-transcript-tools.js';
import { MCP_MANAGEMENT_TOOLS } from './mcp-management-tools.js';
import { MCP_EXECUTION_TOOLS } from './mcp-tools.js';
import { NOTE_TOOLS } from './note-tools.js';
import { listDailyItemsTool } from './daily-query-tool.js';
import { readGitTool } from './git-read-tools.js';
import { readProjectResourceTool } from './project-resource-tools.js';
import { getAgentTool, listAgentsTool, proposeCreateAgentTool } from './agent-tools.js';
import { INBOX_TOOLS } from './inbox-tools.js';
import { REMINDER_TOOLS } from './reminder-tools.js';
import { proposeGitPublishTool } from './external-publish-tool.js';
import { RUN_TOOLS, WORK_PROCESS_TOOLS, stopSessionProcessTool, stopSessionProcessesTool } from './run-tools.js';
import { skillTools } from './skill-tools.js';
import type { InternalToolDefinition } from './internal-tool-service.js';
import { READING_TOOLS } from './reading-tools.js';
import { listTasksTool, getTaskTool, listTaskGroupsTool } from './task-query-tools.js';
import { confirmHumanTaskTool, completeTaskTool, createTaskTool, proposeCreateTaskTool, updateTaskTool, controlTaskTool, deleteTaskTool, createTaskGroupTool } from './task-management-tools.js';
import { TASK_REVIEW_TOOLS } from './task-review-tools.js';
import {
  getCurrentViewTool,
  getSessionTool,
  listProjectsTool,
  listSessionsTool,
  listWorkspacesTool,
  readSessionRecentTool,
} from './query-tools.js';
import {
  proposeCreateProjectTool,
  proposeMountDirectoryTool,
  proposeMoveSessionToProjectTool,
  proposeSetPrimaryDirectoryTool,
  proposeUnmountDirectoryTool,
  renameProjectTool,
  updateProjectConstraintsTool,
} from './project-tools.js';
import { archiveSessionTool, createSessionTool, renameSessionTool, restoreSessionTool } from './session-tools.js';
import {
  openManagementPageTool,
  openSessionTool,
  setParallelCountTool,
  setViewModeTool,
  switchWorkspaceTool,
} from './workspace-tools.js';

export * from './internal-tool-service.js';

/**
 * 全局 Multivac 的全部内部工具。新增工具：在对应分组文件中用 defineInternalTool 定义，
 * 在契约 INTERNAL_TOOL_DISPLAY 中登记展示口径，再加到这里。提示词说明、Pi 注入与目录边界规则随之生效。
 */
export const MULTIVAC_INTERNAL_TOOLS: readonly InternalToolDefinition[] = [
  ...TASK_ATTACHMENT_TOOLS,
  ...skillTools,
  ...MCP_MANAGEMENT_TOOLS,
  ...MCP_EXECUTION_TOOLS,
  ...READING_TOOLS,
  ...NOTE_TOOLS,
  listDailyItemsTool,
  ...RUN_TOOLS, stopSessionProcessTool, stopSessionProcessesTool,
  listTasksTool, getTaskTool, listTaskGroupsTool,
  confirmHumanTaskTool, createTaskTool, proposeCreateTaskTool, updateTaskTool, controlTaskTool, deleteTaskTool, createTaskGroupTool,
  ...INBOX_TOOLS, ...REMINDER_TOOLS, ...SCHEDULE_TOOLS, ...TASK_REVIEW_TOOLS, proposeGitPublishTool,
  listProjectsTool,
  listWorkspacesTool,
  listSessionsTool,
  getSessionTool,
  getCurrentViewTool,
  readSessionRecentTool, readSessionHistoryTool, readSessionMessageTool,
  createSessionTool,
  renameSessionTool,
  archiveSessionTool,
  restoreSessionTool,
  switchWorkspaceTool,
  openSessionTool,
  openTerminalTool,
  listProjectTerminalsTool,
  ...TERMINAL_TRANSCRIPT_TOOLS, readTerminalScreenTool,
  setParallelCountTool,
  setViewModeTool,
  openManagementPageTool,
  renameProjectTool,
  updateProjectConstraintsTool,
  proposeCreateProjectTool,
  proposeMountDirectoryTool,
  proposeUnmountDirectoryTool,
  proposeSetPrimaryDirectoryTool,
  proposeMoveSessionToProjectTool,
  listAgentsTool, getAgentTool, proposeCreateAgentTool,
];

/** 仅本机界面的工作会话使用，不加入任务、定时安排或子智能体的共用集合。 */
export const WORK_SESSION_TERMINAL_TOOLS: readonly InternalToolDefinition[] = [getCurrentViewTool, listProjectTerminalsTool, ...TERMINAL_TRANSCRIPT_TOOLS, readTerminalScreenTool];

/** 工作会话可只读查询当前 Git 仓库与项目资料、查询任务、更新属性并报告手动完成；不授予后台控制、删除或人工决定能力。 */
export const WORK_SESSION_TASK_TOOLS: readonly InternalToolDefinition[] = [
  ...TASK_ATTACHMENT_TOOLS,
  ...MCP_EXECUTION_TOOLS,
  readGitTool, readProjectResourceTool,
  listTasksTool, getTaskTool, listTaskGroupsTool, updateTaskTool, completeTaskTool, confirmHumanTaskTool, proposeGitPublishTool, ...WORK_PROCESS_TOOLS,
];
