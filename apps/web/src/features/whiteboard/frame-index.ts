export type Frame = { id: string; name: string | null; x: number; y: number; width: number; height: number; angle: number };
export type Viewport = { width: number; height: number; scrollX: number; scrollY: number; zoom: { value: number } };
export function spatialOrder(elements: readonly (Frame & { type: string; isDeleted?: boolean })[]) {
  const frames = elements.filter(e => e.type === 'frame' && !e.isDeleted);
  const rows: { middle: number; items: Frame[] }[] = [];
  for (const f of frames.sort((a, b) => a.y - b.y || a.id.localeCompare(b.id))) {
    const row = rows.at(-1);
    if (row && f.y < row.middle) row.items.push(f);
    else rows.push({ middle: f.y + f.height / 2, items: [f] });
  }
  return rows.flatMap(row => row.items.sort((a, b) => a.x - b.x || a.id.localeCompare(b.id)));
}
export const label = (frame: Frame) => frame.name?.trim() || 'Frame';
export const filterFrames = (frames: Frame[], query: string) => frames.filter(f => label(f).toLowerCase().includes(query.trim().toLowerCase()));
export function currentFrame(frames: Frame[], view: Viewport) {
  const x = view.width / 2 / view.zoom.value - view.scrollX;
  const y = view.height / 2 / view.zoom.value - view.scrollY;
  return frames.find(f => x >= f.x && x <= f.x + f.width && y >= f.y && y <= f.y + f.height);
}
