import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext } from '@playwright/test';
import { fakeApiRoot } from './test-state.js';

const root = `${fakeApiRoot}/api/assistant/model-selection`;

export async function selectFixtureModel(request: APIRequestContext, profileId: string) {
  const snapshot = await (await request.get(root)).json();
  const response = await request.post(`${root}/model`, { data: {
    commandId: randomUUID(), sessionId: 'global-coordinator', revision: snapshot.selection.revision, profileId,
  } });
  expect(response.ok()).toBe(true); return response.json();
}

// 重置配置会保留全局会话的实际选模。需要验证默认配置的用例显式绑定到该模型。
export async function selectDefaultFixtureModel(request: APIRequestContext) {
  // 重置会触发原会话自动换用。等夹具恢复后再读取显式选模用的 revision。
  await expect.poll(async () => {
    const { selection } = await (await request.get(root)).json();
    return selection.profileId !== 'fixture-openai' || selection.availableThinkingLevels.length === 1;
  }).toBe(true);
  await selectFixtureModel(request, 'fixture-openai');
}
