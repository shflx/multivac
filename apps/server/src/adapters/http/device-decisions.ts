import type { IncomingMessage } from 'node:http';
import type { DecideToolAuthorization, InboxDecision, InboxItem } from '@multivac/contracts';
import { DeviceBusinessError } from './device-business.js';
import { deviceScope } from './remote-policy.js';

export function assertDeviceDecision(request: IncomingMessage, kind: InboxItem['kind'], input: InboxDecision | DecideToolAuthorization) {
  const device = deviceScope(request);
  if (!device) return;
  if (!device.current()) throw new DeviceBusinessError(401);
  if (kind === 'authorization' || kind === 'mcp') {
    if ((input.decision !== 'once' && input.decision !== 'deny') || ('answer' in input && input.answer !== '') ||
      Object.keys(input).some(key => !['decision', 'commandId', 'revision', 'answer'].includes(key))) {
      throw new DeviceBusinessError(403);
    }
  } else if (!['answer', 'use_scope', 'deny', 'stop', 'continue', 'restart', 'accept', 'changes', 'acknowledge'].includes(input.decision)) {
    throw new DeviceBusinessError(403);
  }
}
