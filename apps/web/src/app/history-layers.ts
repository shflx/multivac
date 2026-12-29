/**
 * 盖在页面之上、自带返回的只读视图（如子智能体会话）。
 * 导航手势先逐层关闭这些视图，全部关闭后才回放页面历史；视图本身不写入页面历史。
 */
export interface HistoryLayer {
  element: Element;
  close(): void;
}

const layers: HistoryLayer[] = [];

/** 视图打开时登记，返回注销函数；后打开的在上层。 */
export function openHistoryLayer(layer: HistoryLayer): () => void {
  layers.push(layer);
  return () => {
    const index = layers.indexOf(layer);
    if (index >= 0) layers.splice(index, 1);
  };
}

export function topHistoryLayer(): HistoryLayer | undefined { return layers.at(-1); }

export function isHistoryLayer(element: Element): boolean { return layers.some(layer => layer.element === element); }
