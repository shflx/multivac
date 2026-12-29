import { useId, useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, Bell, Fingerprint, ListChecks, MessagesSquare, Monitor, Smartphone, Unlink, ExternalLink, Send, type LucideIcon } from 'lucide-react';
import { DevicePushSettingsSchema, type DevicePushCommand, type DevicePushSettings, type MobileBridge } from '@multivac/contracts';
import { Check } from 'typebox/value';
import { notifyAccessFailure } from '../../data/access-api.js';
import type { MobileConnection, MobilePush } from '../mobile-access.js';
import { TAB_VIEWS } from './navigation.js';
import type { DevicePageProps } from './ports.js';
import { visibleTabs, type OptionalTab, type OptionalTabs } from './preferences.js';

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
  notificationSettings: MobileBridge['notificationSettings'];
  unpair: MobileBridge['unpair'];
}

/** 只放本机偏好、状态和解除本机配对；电脑的管理设置不在这里。 */
export function DeviceSettings({ nav, connection, push, webBuild, optionalTabs, onOptionalTabs, notificationSettings, unpair }: DeviceSettingsProps) {
  const [unpairing, setUnpairing] = useState(false);
  const [error, setError] = useState('');

  async function confirmUnpair(): Promise<void> {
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
        <PushControls push={push} online={connection.kind === 'online'} open={notificationSettings} />
      </Group>

      <Group title="安全">
        <Row Icon={Fingerprint} title="打开时验证" text="指纹或锁屏密码，离开 5 分钟内免验" />
      </Group>

      <section className="device-settings-group">
        <div className="device-settings-card">
          <button className="device-settings-row danger" type="button" disabled={unpairing} onClick={() => void confirmUnpair()}>
            <span className="device-settings-icon"><Unlink aria-hidden="true" /></span>
            <span><strong>{unpairing ? '正在解除配对…' : '解除配对'}</strong><small>清除本机登录和草稿，电脑上的内容不变</small></span>
          </button>
        </div>
        {error && <p className="device-settings-error" role="alert">{error}</p>}
      </section>

      <p className="device-settings-note">工作会话的模型、凭据、目录和长期授权请在电脑上设置。</p>
    </div>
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

async function devicePush(command?: DevicePushCommand): Promise<DevicePushSettings> {
  const response = await fetch('/api/device-push', command ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command),
  } : { cache: 'no-store' });
  notifyAccessFailure(response);
  if (!response.ok && response.status !== 429) throw new Error('推送服务不可用');
  const result: unknown = await response.json();
  if (!Check(DevicePushSettingsSchema, result)) throw new Error('无法读取推送设置');
  return result;
}

function PushControls({ push, online, open }: { push: MobilePush; online: boolean; open: MobileBridge['notificationSettings'] }) {
  const [settings, setSettings] = useState<DevicePushSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const denied = push === 'denied';
  useEffect(() => {
    if (denied || !online) return;
    let active = true;
    setError('');
    void devicePush().then(value => { if (active) setSettings(value); }, () => {
      if (active) setError('读取失败，请重新打开设置。');
    });
    return () => { active = false; };
  }, [denied, online]);

  async function update(command: DevicePushCommand) {
    setBusy(true);
    setError('');
    try { setSettings(await devicePush(command)); }
    catch { setError('结果未确认，请重新打开设置核对。'); }
    finally { setBusy(false); }
  }

  if (denied) return <>
    <Row Icon={Bell} title="系统通知已关闭" text="手机收不到提醒和待处理数量" />
    <button className="device-settings-row" type="button" onClick={() => void open().catch(() => setError('请在系统设置中允许 Multivac 发送通知。'))}>
      <span className="device-settings-icon"><ExternalLink aria-hidden="true" /></span><strong>去系统设置开启</strong>
    </button>
    {error && <p role="alert" className="device-settings-error">{error}</p>}
  </>;
  if (!settings) return <Row Icon={Bell} title="推送通知" text={online ? error || '正在读取…' : '连接电脑后可设置'} />;
  const { enabled, status, channelEnabled } = settings;
  const messages = {
    unconfigured: '电脑尚未配置推送服务', waiting: push === 'unconfigured' ? '此 APP 未配置推送' : '手机尚未完成登记，请稍后重试',
    ready: '确认手机能收到', queued: '测试已排队，请查看手机通知', limited: '每分钟只能测试一次，请稍后再试',
  };
  return <>
    <button type="button" className="device-settings-row" role="switch" aria-checked={enabled} aria-label="推送通知"
      disabled={!online || busy} onClick={() => void update({ enabled: !enabled })}>
      <span className="device-settings-icon"><Bell aria-hidden="true" /></span>
      <span><strong>推送通知</strong><small>{!enabled ? '已关闭，Inbox 仍会更新' : channelEnabled ? '提醒和待处理数量会发到手机' : '请在电脑上确认并启用此手机渠道'}</small></span>
      <span className="device-switch" aria-hidden="true" />
    </button>
    {enabled && <button type="button" className="device-settings-row" disabled={!online || busy} onClick={() => void update({ test: true })}>
      <span className="device-settings-icon"><Send aria-hidden="true" /></span>
      <span><strong>发送测试通知</strong><small role="status">{messages[status]}</small></span>
    </button>}
    {error && <p role="alert" className="device-settings-error">{error}</p>}
  </>;
}
