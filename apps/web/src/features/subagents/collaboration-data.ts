import type { SubagentPage } from '@multivac/contracts';
import type { TaskFacts } from './collaboration.js';

/** 新委派只从首页插入；与上次记录衔接后可复用已确认结束的历史。 */
export async function readHistory(read: (offset: number) => Promise<SubagentPage>, cached: SubagentPage | null) {
  let page = await read(0);
  const items = new Map(page.items.map(item => [item.id, item]));
  while (page.nextOffset !== null) {
    const start = cached?.items.findIndex(item => item.id === page.items.at(-1)?.id) ?? -1;
    if (cached && start >= 0) {
      const tail = cached.items.slice(start + 1);
      if (items.size + tail.length === page.total && tail.every(item => item.stopConfirmed)) {
        for (const item of tail) items.set(item.id, item);
        break;
      }
    }
    page = await read(page.nextOffset);
    for (const item of page.items) items.set(item.id, item);
  }
  return { ...page, items: [...items.values()], nextOffset: null };
}

/** 重连与状态变更可能同时发起读取，只有最后一次读取可发布现场。 */
export function taskRunReader(read: (signal: AbortSignal) => Promise<TaskFacts>, publish: (detail: TaskFacts | null) => void) {
  let request: AbortController | undefined;
  return {
    async refresh() {
      request?.abort();
      request = new AbortController();
      const { signal } = request;
      const detail = await read(signal).catch(() => null);
      if (!signal.aborted) publish(detail);
    },
    stop() { request?.abort(); },
  };
}
