import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { MobileDevice, MobileDevices, NotificationChannel } from '@multivac/contracts';
import { SettingsCard, SettingsRow } from '../../components/settings-card.js';
import { useConfirm } from '../../components/confirm-card.js';
import { deviceChannels, getDevices, requestPairingQr, revokeDevice } from './mobile-devices.js';

const date = (time: string | null) => time ? new Date(time).toLocaleString() : '尚无';
type Pairing = { state: 'idle' | 'loading' } | { state: 'error'; message: string } |
  { state: 'ready'; image: Blob; expiresAt: string };

function PairingCode({ devices }: { devices: MobileDevice[] }) {
  const [origin, setOrigin] = useState('');
  const [qr, setQr] = useState<Pairing>({ state: 'idle' });
  const imageRef = useRef<HTMLImageElement>(null);
  const request = useRef<AbortController | null>(null);
  const known = useRef(new Set(devices.map(device => device.deviceId)));
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (devices.some(device => !known.current.has(device.deviceId))) {
      request.current?.abort();
      setQr({ state: 'idle' });
    }
    known.current = new Set(devices.map(device => device.deviceId));
  }, [devices]);
  useEffect(() => {
    if (qr.state !== 'ready' || !imageRef.current) return;
    const url = URL.createObjectURL(qr.image);
    imageRef.current.src = url;
    const timer = setTimeout(() => setQr({ state: 'error', message: '配对码已过期，请重新生成。' }), Date.parse(qr.expiresAt) - Date.now());
    return () => { clearTimeout(timer); URL.revokeObjectURL(url); };
  }, [qr]);

  async function generate() {
    const controller = new AbortController();
    request.current = controller;
    setQr({ state: 'loading' });
    try {
      const { image, expiresAt } = await requestPairingQr(origin, controller.signal);
      if (!controller.signal.aborted) setQr({ state: 'ready', image, expiresAt });
    } catch (error) {
      if (!controller.signal.aborted) setQr({ state: 'error', message: error instanceof Error ? error.message : '生成配对码失败。' });
    }
  }

  return <>
    <SettingsRow label="配对手机" hint="请核对本机 Tailscale 地址和 API 端口。仅在可信网络使用，勿分享二维码。重新生成会使旧码失效。">
      <input aria-label="本机 Tailscale 地址" placeholder="http://100.x.y.z:端口" autoComplete="off" spellCheck={false}
        disabled={qr.state === 'loading'} value={origin} onChange={event => { setOrigin(event.target.value); setQr({ state: 'idle' }); }} />
      <button className="secondary-button" disabled={!origin || qr.state === 'loading'} onClick={() => void generate()}>
        {qr.state === 'loading' ? '正在生成…' : qr.state === 'ready' ? '重新生成配对码' : '生成配对码'}
      </button>
    </SettingsRow>
    {qr.state === 'error' && <p className="notification-note form-error" role="alert">{qr.message}</p>}
    {qr.state === 'ready' && <SettingsRow label="用本人手机上的 Multivac 扫码" hint={`一次有效，${date(qr.expiresAt)} 过期。`}>
      <img className="notification-qr" ref={imageRef} draggable={false} alt="手机配对二维码" />
    </SettingsRow>}
  </>;
}

interface Props {
  active: boolean;
  channels: NotificationChannel[];
  renderPush: (device: MobileDevice, channel: NotificationChannel) => ReactNode;
}

export function MobileDevicesCard({ active, channels, renderPush }: Props) {
  const [devices, setDevices] = useState<MobileDevices | null>(null);
  const [readError, setReadError] = useState(false);
  const [revokeError, setRevokeError] = useState('');
  const [busy, setBusy] = useState(false);
  const confirm = useConfirm();
  const sequence = useRef(0);
  const load = useCallback(async () => {
    const seq = ++sequence.current;
    try {
      const result = await getDevices();
      if (seq !== sequence.current) return;
      setDevices(result);
      setReadError(false);
    } catch { if (seq === sequence.current) setReadError(true); }
  }, []);
  useEffect(() => {
    if (!active) return;
    void load();
    const timer = setInterval(() => void load(), 3000);
    return () => { clearInterval(timer); sequence.current++; };
  }, [active, load]);

  async function revoke(device: MobileDevice) {
    if (!await confirm({ title: `撤销「${device.name}」的配对？`, tone: 'danger', confirmLabel: '撤销配对',
      description: `配对时间：${date(device.pairedAt)}。撤销后该手机将断开连接并停止接收推送，再次使用需要重新扫码。` })) return;
    setBusy(true);
    setRevokeError('');
    try {
      await revokeDevice(device);
      sequence.current++;
      setDevices(current => current && { ...current, items: current.items.filter(item => item.deviceId !== device.deviceId) });
    } catch { setRevokeError('撤销结果未确认，请刷新设备列表核对。'); }
    finally { setBusy(false); void load(); }
  }

  const entries = deviceChannels(devices?.items ?? [], channels);
  return <>
    <div className="notification-channel"><SettingsCard title="手机设备" description="配对后即可连接本机。推送需按设备单独设置，不影响配对。">
      {readError ? <p role="alert" className="notification-note">读取手机设备失败。<button className="secondary-button" onClick={() => void load()}>刷新设备列表</button></p>
        : !devices ? <p className="notification-note">正在读取手机设备…</p>
        : !devices.enabled ? <p className="notification-note">远程访问已关闭，设备连接和推送已挂起。开启后可配对手机。</p>
        : active && <PairingCode devices={devices.items} />}
      {devices && !entries.length && <p className="notification-note">尚未配对手机。</p>}
      {entries.map(({ device }) => <SettingsRow key={device.deviceId} label={device.name}
        hint={`配对时间：${date(device.pairedAt)} · 最近连接：${date(device.lastConnectedAt)}`}>
        <button className="secondary-button danger" disabled={busy || readError} onClick={() => void revoke(device)}>撤销配对</button>
      </SettingsRow>)}
      {revokeError && <p className="notification-note form-error" role="alert">{revokeError}</p>}
    </SettingsCard></div>
    {entries.map(({ device, channel }) => channel ? renderPush(device, channel)
      : <p key={device.deviceId}>{device.name}：暂未读取到推送渠道。</p>)}
  </>;
}
