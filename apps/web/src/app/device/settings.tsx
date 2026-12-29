import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, Bell, Fingerprint, ListChecks, MessagesSquare, Monitor, Smartphone, Unlink, X, type LucideIcon } from 'lucide-react';
import type { MobileBridge } from '@multivac/contracts';
import type { MobileConnection, MobilePush } from '../mobile-access.js';
import { TAB_VIEWS } from './navigation.js';
import type { DevicePageProps } from './ports.js';
import { visibleTabs, type OptionalTab, type OptionalTabs } from './preferences.js';

const PUSH_TEXT: Record<MobilePush, string> = {
  registered: '已开启',
  waiting: '正在登记，稍后生效',
  denied: '系统未允许通知，请在手机的系统设置中开启',
  unconfigured: '电脑尚未配置通知服务',
};

function connectionText(connection: MobileConnection): string {
  if (connection.kind === 'online') return '已连接';
  if (connection.kind !== 'offline') return '正在核对';
  if (connection.reason === 'invalid') return '配对已失效';
  if (connection.reason === 'incompatible') return '版本不兼容';
  return '未连接';
}

export interface DeviceSettingsProps extends DevicePageProps {
  connection: MobileConnection;
  push: MobilePush;
  webBuild: string;
  optionalTabs: OptionalTabs;
  onOptionalTabs: (next: OptionalTabs) => void;
  unpair: MobileBridge['unpair'];
}

/** 只放本机偏好、状态和解除本机配对；电脑的管理设置不在这里。 */
export function DeviceSettings({ nav, connection, push, webBuild, optionalTabs, onOptionalTabs, unpair }: DeviceSettingsProps) {
  const [confirming, setConfirming] = useState(false);
  const [unpairing, setUnpairing] = useState(false);
  const [error, setError] = useState('');

  async function confirmUnpair(): Promise<void> {
    setConfirming(false);
    setUnpairing(true);
    setError('');
    try { await unpair(); }
    catch (cause) {
      // 原生侧取消不算失败。
      const cancelled = cause && typeof cause === 'object' && 'code' in cause && cause.code === 'INTERRUPTED';
      if (!cancelled) setError('未解除配对，请重试。');
    } finally { setUnpairing(false); }
  }

  return <div className="device-settings">
    <header className="device-settings-header">
      <button type="button" aria-label="返回" onClick={nav.back}><ArrowLeft aria-hidden="true" /></button>
      <h1>设置</h1>
    </header>

    <div className="device-settings-body">
      <Group title="连接">
        <Row Icon={Monitor} title="电脑" text={connectionText(connection)} />
        <Row Icon={Smartphone} title="界面版本" text={webBuild} />
      </Group>

      <Group
        title="底栏"
        note="会话和任务列表只能从底栏进入。不放到底栏时，仍可从 Multivac 对话、Inbox 和日常事项打开相关的会话或任务。Multivac、日常和 Inbox 始终在底栏。"
      >
        <div className="device-tabbar-preview" aria-hidden="true">
          {visibleTabs(optionalTabs).map(tab => {
            const { label, Icon } = TAB_VIEWS[tab];
            return <span key={tab}><Icon />{label}</span>;
          })}
        </div>
        <TabSwitch tab="sessions" Icon={MessagesSquare} value={optionalTabs} onChange={onOptionalTabs} />
        <TabSwitch tab="tasks" Icon={ListChecks} value={optionalTabs} onChange={onOptionalTabs} />
      </Group>

      <Group title="通知" note="锁屏上只显示“Multivac 有新通知”，不显示内容。">
        <Row Icon={Bell} title="系统通知" text={PUSH_TEXT[push]} />
      </Group>

      <Group title="安全">
        <Row Icon={Fingerprint} title="打开时验证" text="指纹或锁屏密码，离开 5 分钟内免验" />
      </Group>

      <section className="device-settings-group">
        <div className="device-settings-card">
          <button className="device-settings-row danger" type="button" disabled={unpairing} onClick={() => setConfirming(true)}>
            <span className="device-settings-icon"><Unlink aria-hidden="true" /></span>
            <span><strong>{unpairing ? '正在解除配对…' : '解除配对'}</strong><small>清除本机登录和草稿，电脑上的内容不变</small></span>
          </button>
        </div>
        {error && <p className="device-settings-error" role="alert">{error}</p>}
      </section>

      <p className="device-settings-note">工作会话的模型、凭据、目录和长期授权请在电脑上设置。</p>
    </div>

    {confirming && <UnpairSheet onCancel={() => setConfirming(false)} onConfirm={() => { void confirmUnpair(); }} />}
  </div>;
}

function Group({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  const id = useId();
  return <section className="device-settings-group" aria-labelledby={id}>
    <h2 id={id}>{title}</h2>
    <div className="device-settings-card">{children}</div>
    {note && <p className="device-settings-note">{note}</p>}
  </section>;
}

function Row({ Icon, title, text }: { Icon: LucideIcon; title: string; text: string }) {
  return <div className="device-settings-row">
    <span className="device-settings-icon"><Icon aria-hidden="true" /></span>
    <span><strong>{title}</strong><small>{text}</small></span>
  </div>;
}

function TabSwitch({ tab, Icon, value, onChange }: {
  tab: OptionalTab;
  Icon: LucideIcon;
  value: OptionalTabs;
  onChange: (next: OptionalTabs) => void;
}) {
  const checked = value[tab];
  const { label } = TAB_VIEWS[tab];

  // 整行可点，开关语义只有一个。
  return <button
    className="device-settings-row"
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={`${label}放到底栏`}
    onClick={() => onChange({ ...value, [tab]: !checked })}
  >
    <span className="device-settings-icon"><Icon aria-hidden="true" /></span>
    <span><strong>{label}</strong><small>{checked ? '已放到底栏' : '未放到底栏，没有列表入口'}</small></span>
    <span className="device-switch" aria-hidden="true" />
  </button>;
}

/** 使用原生模态框：焦点限制、背景不可操作和 Esc 由浏览器处理。 */
function UnpairSheet({ onCancel, onConfirm }: { onCancel: () => void; onConfirm: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const textId = useId();

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    // 危险操作默认聚焦取消；移除前关闭，焦点才会回到打开它的按钮。
    cancel.current?.focus();
    return () => element.close();
  }, []);

  return <dialog
    ref={dialog}
    className="device-sheet"
    aria-labelledby={titleId}
    aria-describedby={textId}
    onCancel={event => { event.preventDefault(); onCancel(); }}
    onClick={event => { if (event.target === event.currentTarget) onCancel(); }}
  >
    <div>
      <header>
        <h2 id={titleId}>解除配对？</h2>
        <button type="button" aria-label="关闭" onClick={onCancel}><X aria-hidden="true" /></button>
      </header>
      <p id={textId}>会清除这台手机上的登录、草稿和通知。电脑上的会话与任务不受影响，重新使用需要再次扫码。</p>
      <footer>
        <button ref={cancel} type="button" onClick={onCancel}>取消</button>
        <button className="danger" type="button" onClick={onConfirm}>解除配对</button>
      </footer>
    </div>
  </dialog>;
}
