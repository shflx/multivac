import { type ComponentProps, lazy, Suspense, useEffect, useReducer, useState } from 'react';
import { PageSkeleton } from '../../components/page-skeleton.js';
import { loadEditor } from './load-editor.js';
import { openBoard, type SaveController } from './save-controller.js';

const Editor = lazy(loadEditor);
let opening: Promise<SaveController> | undefined;
export default function WhiteboardApp({ active, onShortcut }: {
  active: boolean;
  onShortcut: ComponentProps<typeof Editor>['onShortcut'];
}) {
  const [board, setBoard] = useState<SaveController>();
  const [error, setError] = useState('');
  const [, render] = useReducer(n => n + 1, 0);
  useEffect(() => {
    if (error || board || !active) return;
    opening ??= openBoard();
    opening.then(setBoard, reason => { opening = undefined; setError(String(reason)); });
  }, [error, board, active]);
  useEffect(() => {
    if (!board) return;
    board.changed = render;
    const leave = () => void board.flush();
    const refresh = () => { if (active) void board.refresh(); };
    const visibility = () => document.hidden ? leave() : refresh();
    const before = (event: BeforeUnloadEvent) => { if (!board.durable) event.preventDefault(); };
    if (!active) leave(); else refresh();
    window.addEventListener('beforeunload', before);
    window.addEventListener('pagehide', leave);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      board.changed = () => {};
      window.removeEventListener('beforeunload', before);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', visibility);
      leave();
    };
  }, [board, active]);
  if (error) return <p role="alert">白板读取失败：{error} <button onClick={() => setError('')}>重试</button></p>;
  if (!active) return null;
  return (
    <Suspense fallback={<PageSkeleton variant="canvas" label="正在打开白板…" />}>
      {board ? <Editor key={board.generation} board={board} onShortcut={onShortcut} /> : <PageSkeleton variant="canvas" label="正在读取白板…" />}
    </Suspense>
  );
}
