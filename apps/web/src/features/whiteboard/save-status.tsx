import { Check, CloudOff, LoaderCircle } from 'lucide-react';
import type { SaveController } from './save-controller.js';

export function SaveStatus({ board, review }: { board: SaveController; review: () => void }) {
  const { sync, localError } = board;
  const warning = localError ? '本机草稿保存失败，请勿关闭，立即导出'
    : sync.tag === 'conflict' ? '白板已有更新'
    : sync.tag === 'failed' || sync.tag === 'unknown'
      ? `${sync.reason}，${board.durable ? '已保存在本机' : '正在保存到本机'}` : null;
  if (warning) {
    const conflict = sync.tag === 'conflict';
    return <span className="wb-save failed" role="alert" title={sync.tag === 'failed' ? sync.message : undefined}>
      <CloudOff size={13}/>{warning}
      <button onClick={conflict ? review : () => void board.retry()}>{conflict ? '查看' : '重试'}</button>
    </span>;
  }
  const clean = sync.tag === 'clean';
  return <span className="wb-save" role="status">{clean ? <Check size={13}/> : <LoaderCircle size={13} className="wb-spin"/>}
    <span className="wb-save-text">{clean ? '已保存' : '正在保存'}</span></span>;
}
