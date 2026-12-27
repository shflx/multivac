import type { Ref } from 'react';
import { Columns2 } from 'lucide-react';
import { MultivacIcon } from '../components/multivac-icon.js';

/**
 * 窄屏时工作区与管理的替代呈现：说明需要在桌面使用，并给出“回到 Multivac”。
 * 它只替换呈现，工作区与管理页仍在下面保持挂载（隐藏），回到宽屏即原样恢复。
 * 说明只写窄屏已开放的内容：和 Multivac 对话、管理日常与处理 Inbox。
 */
export function DesktopOnlyNotice({
  ref,
  surface,
  onGoHome,
  goHomeDisabled,
}: {
  ref: Ref<HTMLElement>;
  surface: '管理' | '工作区';
  onGoHome: () => void;
  goHomeDisabled: boolean;
}) {
  return (
    <section ref={ref} className="desktop-only" aria-labelledby="desktop-only-title">
      <Columns2 aria-hidden="true" />
      <h2 id="desktop-only-title">{surface}请在桌面使用</h2>
      <p>窄屏可以和 Multivac 对话、管理日常和处理 Inbox。并排、栈式深入和批量管理需要更宽的屏幕。</p>
      <button type="button" className="primary-button" onClick={onGoHome} disabled={goHomeDisabled}>
        <MultivacIcon aria-hidden="true" />
        回到 Multivac
      </button>
    </section>
  );
}
