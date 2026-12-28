import type { McpErrorCode } from '@multivac/contracts';
import { McpError } from './mcp.js';

export type McpCallStage = 'validation' | 'connection' | 'catalog' | 'authorization' | 'registration' | 'pre-send' | 'response' | 'result-recording' | 'delivery' | 'replay';
type RequestState = 'not-sent' | 'result-unknown' | 'result-recorded';

// 只使用本地固定说明，第三方错误、参数和原始异常都不进入回执。
const descriptions: Record<McpErrorCode | 'ledger-unavailable', string> = {
  'not-found': '找不到调用所需的记录。',
  conflict: '调用身份、参数或记录版本冲突。',
  'invalid-config': '参数不符合当前 Schema，或配置超出支持范围。',
  'unsupported-transport': '当前宿主不支持此传输方式。',
  'unsupported-protocol': 'MCP 协议或响应格式不受支持。',
  'credential-unavailable': '当前账号的凭据不可用。',
  'identity-changed': '原会话、服务或账号身份已变化，或本轮未开放该能力。',
  'catalog-changed': '工具目录或 Schema 已变化。',
  'rule-denied': '当前宿主权限或规则拒绝此操作。',
  'classification-required': '当前工具的效果需要用户确认。',
  'authorization-required': '本次调用需要用户许可。',
  'authorization-invalid': '本次许可被拒绝、撤销、过期或已失效。',
  'connection-failed': 'MCP 连接或调用准备失败。',
  timeout: '等待 MCP 请求超时。',
  cancelled: '本次操作已取消。',
  'result-unknown': '当前无法确认原调用结果。',
  'limit-exceeded': 'MCP 调用超过宿主或传输限制。',
  'ledger-unavailable': '调用账本当前无法读取或写入。',
};
const guidance: Record<RequestState, string> = {
  'not-sent': '工具请求未发送。请根据原因修正参数或请用户核对配置、规则和许可。',
  'result-unknown': '请求可能已发送，结果待核对。请只读核对原调用，勿自动重试或换调用身份重放。',
  'result-recorded': '结果已入账，当前无法交付给模型。请由用户核对原调用，勿再次发起请求。',
};

export class McpCallFailure extends Error {
  constructor(
    readonly errorCode: keyof typeof descriptions,
    readonly stage: McpCallStage,
    readonly requestState: RequestState,
    readonly callId?: string,
  ) {
    if (errorCode === 'catalog-changed') stage = 'catalog';
    super(JSON.stringify({ errorCode, stage, requestState, callId, message: descriptions[errorCode], nextStep: guidance[requestState] }));
    this.name = 'McpCallFailure';
  }
}

export function mcpCallErrorCode(error: unknown, fallback: McpErrorCode): McpErrorCode {
  return error instanceof McpError && Object.hasOwn(descriptions, error.code) ? error.code : fallback;
}
