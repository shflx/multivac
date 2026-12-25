import { useRef, type RefObject } from 'react';
import { RefreshCw } from 'lucide-react';
import { Tooltip } from '../../components/tooltip.js';
import { pullHint } from './inbox-pull.js';
import { useTaskRequests } from './task-requests-provider.js';

/** 列表标题栏中的拉取图标；手动拉取成功后把焦点交给列表，键盘用户可直接继续处理。 */
export function InboxPullButton({ list }: { list: RefObject<HTMLElement | null> }) {
  const { pullMeta, pulling, store } = useTaskRequests();
  const button = useRef<HTMLButtonElement>(null);
  const available = Boolean(pullMeta?.enabled && pullMeta.hasUnpulled);

  const pull = async () => {
    if (!store || !await store.pull()) return;
    // 成功后按钮随即禁用并失去焦点；焦点已移到别处时不抢回。
    const active = document.activeElement;
    if (active === button.current || active === document.body || active?.matches('dialog')) list.current?.focus({ preventScroll: true });
  };

  // 在途时用 aria-disabled 置灰而不真正禁用，避免请求期间丢失焦点；重复点击由 store 忽略。
  return <Tooltip content={pullHint(pullMeta)}>
    <button ref={button} type="button" className="icon-button inbox-pull" aria-label="拉取新内容" disabled={!pulling && !available} aria-disabled={pulling || undefined}
      onClick={() => void pull()}><RefreshCw aria-hidden="true" /></button>
  </Tooltip>;
}
