import type { IncomingMessage } from 'node:http';
import { GLOBAL_ASSISTANT_SESSION_ID } from '@multivac/contracts';
import { deviceRouteAllowed, markRemoteRequest, type DeviceScope } from '../../src/adapters/http/remote-policy.js';

// 仅供路由矩阵与独立 handler 测试。未列入的会话不属于该设备可见集合。
const scope: DeviceScope = {
  current: () => true,
  session: id => id === GLOBAL_ASSISTANT_SESSION_ID ? { kind: 'global' } : id === 'work' ? { kind: 'work' } : null,
};
export function allowsDevice(method: string, path: string) {
  return deviceRouteAllowed(method, new URL(path, 'http://100.64.0.8'), scope);
}
export function markDeviceRequest(request: IncomingMessage) { markRemoteRequest(request, scope); }
