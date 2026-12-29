import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { AccessIdentity } from '@multivac/contracts';
import { AccessIdentityError, readAccessIdentity } from '../data/access-api.js';
import { getMobileBridge } from '../data/mobile-bridge.js';
import { DeviceShell, type DeviceSlots } from './device/shell.js';
import { AccessNotice, MobileAccess } from './mobile-access.js';

/**
 * 身份确定后才初始化 Provider，此前不请求任何业务数据。
 * 本机浏览器进入 children；安卓 APP 经原生桥进入设备界面；其他浏览器只有说明页。
 */
export function AccessEntry({ children, slots = null }: { children: ReactNode; slots?: DeviceSlots | null }) {
  const bridge = getMobileBridge();
  if (!bridge) return <BrowserAccess>{children}</BrowserAccess>;
  if (!slots) return <AccessNotice title="手机界面不可用" text="当前版本没有包含手机界面，请更新电脑上的 Multivac。" />;
  return <MobileAccess bridge={bridge}>{state => <DeviceShell access={state} slots={slots} />}</MobileAccess>;
}

function BrowserAccess({ children }: { children: ReactNode }) {
  const [identity, setIdentity] = useState<AccessIdentity | null>(null);
  const [error, setError] = useState('');
  const readVersion = useRef(0);

  const refresh = useCallback(async () => {
    const version = ++readVersion.current;
    try {
      const value = await readAccessIdentity();
      if (version !== readVersion.current) return;
      setIdentity(value);
      setError('');
    } catch (cause) {
      if (version !== readVersion.current) return;
      setError(cause instanceof Error ? cause.message : '连接失败，请重试。');
      if (cause instanceof AccessIdentityError && cause.status === 403) {
        setIdentity({ kind: 'remote', authenticated: false, remoteEnabled: false });
      }
    }
  }, []);

  useEffect(() => {
    const check = () => { void refresh(); };
    check();
    window.addEventListener('multivac.access-check', check);
    window.addEventListener('focus', check);
    const timer = window.setInterval(check, 5000);
    return () => {
      // 使未完成的读取失效，卸载后不再写状态。
      ++readVersion.current;
      window.clearInterval(timer);
      window.removeEventListener('multivac.access-check', check);
      window.removeEventListener('focus', check);
    };
  }, [refresh]);

  if (identity?.kind === 'local') return children;
  return <BrowserNotice identity={identity} error={error} onCheck={() => { void refresh(); }} />;
}

/** 没有原生桥时，即使浏览器持有设备身份也不提供界面。 */
export function BrowserNotice({ identity, error, onCheck }: {
  identity: Exclude<AccessIdentity, { kind: 'local' }> | null;
  error: string;
  onCheck: () => void;
}) {
  const retry = { action: '重新检查', onAction: onCheck };
  if (!identity) {
    return error
      ? <AccessNotice title="连接失败" text={error} {...retry} />
      : <AccessNotice title="正在检查访问入口" busy />;
  }
  if (identity.kind === 'remote' && !identity.remoteEnabled) {
    return <AccessNotice title="远程访问不可用" text="远程访问已关闭或访问地址不匹配，请在电脑上检查。" {...retry} />;
  }
  return <AccessNotice
    title="请使用已配对的安卓 APP"
    text="浏览器不能远程打开 Multivac。请先在电脑上配对手机，再从 APP 进入。"
    {...retry}
  />;
}
