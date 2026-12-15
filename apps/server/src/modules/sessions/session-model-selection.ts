import type { CoordinatorModelConfig, SessionModelCommandResult } from '@multivac/contracts';
import { equalModelEndpoints } from './model-selection-recovery.js';

function sameEndpoint(left: string | null | undefined, right: string | null | undefined): boolean {
  if (left == null || right == null) return (left ?? null) === (right ?? null);
  try { return equalModelEndpoints(left, right); } catch { return false; }
}

/** 比较公开配置快照；URL 等价形式不能被误判为新端点。 */
export function sameSessionModelConfig(left: CoordinatorModelConfig, right: CoordinatorModelConfig): boolean {
  return left.provider === right.provider && left.modelId === right.modelId &&
    (left.source ?? 'base') === (right.source ?? 'base') && left.profileId === right.profileId &&
    left.protocol === right.protocol && sameEndpoint(left.endpoint, right.endpoint) &&
    sameEndpoint(left.resolvedEndpoint, right.resolvedEndpoint) &&
    (left.endpointMode ?? 'fixed') === (right.endpointMode ?? 'fixed') &&
    Boolean(left.nativeWebSearch) === Boolean(right.nativeWebSearch) &&
    left.reasoning === right.reasoning && left.imageInput === right.imageInput && left.contextWindow === right.contextWindow;
}

/** 未保存新的接入配置时，认证解析出的地址仍须匹配原地址。 */
export function hasUnexpectedEndpointChange(current: CoordinatorModelConfig, target: CoordinatorModelConfig): boolean {
  return current.provider === target.provider && current.modelId === target.modelId && current.protocol === target.protocol &&
    sameEndpoint(current.endpoint, target.endpoint) && !sameEndpoint(current.resolvedEndpoint, target.resolvedEndpoint);
}

export interface StoredSessionSelection {
  sessionId: string;
  runtimeSessionId: string;
  runtimeSessionRef: string;
  revision: number;
  model: CoordinatorModelConfig;
  /** false 跟随配置默认等级。手动设置、继承及缺少来源标记的旧记录保留当前等级。 */
  thinkingOverride?: boolean;
  pending: null | { commandId: string; previous: CoordinatorModelConfig; target: CoordinatorModelConfig; thinkingOverride?: boolean };
  recoveryError: string | null;
}
export interface StoredSelectionCommand {
  commandId: string;
  fingerprint: string;
  result: SessionModelCommandResult | null;
}
export interface SessionSelectionRepository {
  getSelection(sessionId: string): StoredSessionSelection | undefined;
  saveSelection(selection: StoredSessionSelection): void;
  getSelectionCommand(commandId: string): StoredSelectionCommand | undefined;
  /** 意图与命令消费同一事务；Pi setter 只能发生在该提交之后。 */
  beginSelection(selection: StoredSessionSelection, command: StoredSelectionCommand): void;
  finishSelection(selection: StoredSessionSelection, command: StoredSelectionCommand): void;
}
