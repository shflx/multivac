import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Jump, MobileBridge, MobileFailure } from '@multivac/contracts';
import { MultivacIcon } from '../components/multivac-icon.js';
import { readyMobilePage } from '../data/mobile-bridge.js';
import { AccessIdentityError, readAccessIdentity } from '../data/access-api.js';
import { beginMobileSession, endMobileSession, mobileWritable, recoverMobileSession, setMobileWritable, useMobileStorageError } from '../data/mobile-runtime.js';

declare const __MOBILE_WEB_BUILD__: string;

type MobileReady = Awaited<ReturnType<MobileBridge['ready']>>;
export type MobilePush = MobileReady['push'];
/** unverified：电脑可达，但消息和待处理事项没有核对成功。 */
export type OfflineReason = MobileFailure | 'unverified';
export type MobileConnection =
  | { kind: 'connecting' }
  | { kind: 'checking' }
  | { kind: 'online' }
  | { kind: 'offline'; reason: OfflineReason };

const FAILURES: Record<OfflineReason, { title: string; text: string }> = {
  network: { title: '连不上电脑', text: '请确认电脑已开机、Multivac 正在运行，两台设备都已连接 Tailscale。' },
  disabled: { title: '手机访问不可用', text: '电脑未开启手机访问，或访问地址已改变。请在电脑上检查。' },
  invalid: { title: '配对已失效', text: '请在电脑上生成新的配对码，然后重新配对。' },
  incompatible: { title: '需要更新', text: 'APP 与电脑上的 Multivac 版本不兼容，请更新后再打开。' },
  unverified: { title: '尚未核对完成', text: '已连上电脑，但最新状态没有读取成功，正在自动重试。' },
};

/** 换票的最小间隔：换票成功但身份仍无效时，等下一轮核对，不连续请求。 */
const RECONNECT_INTERVAL = 4000;

/** 需要重新配对或更新，自动重试没有意义。 */
export function needsRepair(reason: OfflineReason): boolean {
  return reason === 'invalid' || reason === 'incompatible';
}

interface ConnectionHandlers {
  onReady: (ready: MobileReady) => void;
  onConnection: (connection: MobileConnection) => void;
  onPush: (status: MobilePush) => void;
  onJump: (jump: Jump) => void;
}

/**
 * 维护设备身份与页面会话：身份失效由原生换票，恢复后先补读，再开放写操作。
 * check 可随时调用，同一时间只有一次核对。
 */
export function startMobileConnection(bridge: MobileBridge, webBuild: string, handlers: ConnectionHandlers) {
  let disposed = false, initialized = false, checking = false, again = false;
  let generation = 0;
  let initialGeneration: number | null = null;
  let reconnecting = false;
  let reconnectedAt = -Infinity;
  let blocked = false;

  function disconnect(reason: OfflineReason) {
    generation++;
    blocked = needsRepair(reason);
    setMobileWritable(false);
    handlers.onConnection({ kind: 'offline', reason });
  }

  function reconnect() {
    if (!initialized || reconnecting || blocked) return;
    if (performance.now() - reconnectedAt < RECONNECT_INTERVAL) return;
    reconnecting = true;
    reconnectedAt = performance.now();
    void bridge.reconnect().then(check, () => {}).finally(() => { reconnecting = false; });
  }

  async function probe(): Promise<void> {
    if (disposed || blocked) return;
    if (checking) { again = true; return; }
    checking = true;
    const ticket = generation;
    const current = () => !disposed && generation === ticket;
    let authenticated = false;
    try {
      const identity = await readAccessIdentity(AbortSignal.timeout(15_000));
      if (!current()) return;
      if (identity.kind !== 'device') {
        disconnect(identity.kind === 'remote' && !identity.remoteEnabled ? 'disabled' : 'network');
        reconnect();
        return;
      }
      authenticated = true;
      if (!initialized) {
        const ready = await readyMobilePage(bridge, identity, webBuild);
        if (!current()) return;
        beginMobileSession(ready.scope);
        initialized = true;
        initialGeneration = ticket;
        handlers.onConnection({ kind: 'checking' });
        handlers.onReady(ready);
      } else if (!mobileWritable()) {
        const initial = initialGeneration === ticket;
        initialGeneration = null;
        handlers.onConnection({ kind: 'checking' });
        await recoverMobileSession(initial ? 'initial' : 'reconnect');
        if (!current()) return;
        setMobileWritable(true);
        handlers.onConnection({ kind: 'online' });
      }
    } catch (error) {
      if (!current()) return;
      if (error && typeof error === 'object' && 'code' in error && error.code === 'INCOMPATIBLE') disconnect('incompatible');
      else if (error instanceof AccessIdentityError && error.status === 403) disconnect('disabled');
      else disconnect(authenticated && initialized ? 'unverified' : 'network');
    } finally {
      checking = false;
      if (again) { again = false; void probe(); }
    }
  }

  const check = () => { void probe(); };
  const offline = () => disconnect('network');
  const unsubscribe = bridge.listen(event => {
    if (disposed) return;
    if (event.kind === 'push') handlers.onPush(event.status);
    if (event.kind === 'open') handlers.onJump(event.jump);
    if (event.kind === 'disconnected') disconnect(event.reason);
    if (event.kind === 'connected') {
      blocked = false;
      generation++;
      setMobileWritable(false);
      handlers.onConnection({ kind: 'checking' });
      check();
    }
  });
  const events = ['focus', 'online', 'multivac.access-check'];
  for (const event of events) window.addEventListener(event, check);
  window.addEventListener('offline', offline);
  const timer = window.setInterval(check, 5000);
  check();

  return {
    check,
    stop() {
      disposed = true;
      unsubscribe();
      window.clearInterval(timer);
      for (const event of events) window.removeEventListener(event, check);
      window.removeEventListener('offline', offline);
      if (initialized) endMobileSession();
    },
  };
}

/** 业务界面挂载前的说明页，浏览器与手机共用。 */
export function AccessNotice({ title, text, busy = false, action, onAction }: {
  title: string;
  text?: string;
  busy?: boolean;
  action?: string;
  onAction?: () => void;
}) {
  return <main className="access-notice">
    <div role={busy ? 'status' : 'alert'}>
      <MultivacIcon aria-hidden="true" />
      <h1>{title}</h1>
      {text && <p>{text}</p>}
    </div>
    {action && <button className="secondary-button" type="button" onClick={onAction}>{action}</button>}
  </main>;
}

export interface MobileAccessState {
  bridge: MobileBridge;
  connection: MobileConnection;
  /** 页面就绪时原生报告的通知登记状态。 */
  push: MobilePush;
  webBuild: string;
  storageError: boolean;
  jump: Jump | null;
  acknowledge: (jump: Jump) => void;
  retry: () => void;
}

/** 设备身份、原生版本和本机存储都就绪后才挂载子树；此前不请求任何业务数据。 */
export function MobileAccess({ bridge, children }: { bridge: MobileBridge; children: (state: MobileAccessState) => ReactNode }) {
  const [push, setPush] = useState<MobilePush | null>(null);
  const [connection, setConnection] = useState<MobileConnection>({ kind: 'connecting' });
  const [jump, setJump] = useState<Jump | null>(null);
  const storageError = useMobileStorageError();
  const check = useRef<() => void>(() => {});

  useEffect(() => {
    const session = startMobileConnection(bridge, __MOBILE_WEB_BUILD__, {
      onConnection: setConnection,
      onJump: setJump,
      onPush: setPush,
      onReady: ready => {
        setJump(previous => previous ?? ready.pending);
        setPush(ready.push);
      },
    });
    check.current = session.check;
    return session.stop;
  }, [bridge]);

  // 子树挂载、注册完补读后才开放操作。
  useEffect(() => { if (push) check.current(); }, [push]);

  const retry = useCallback(() => check.current(), []);
  // 已成功和在途的确认都不重复发送；失败时原生可重投。与导航历史一样只保留最近 50 条。
  const acknowledged = useRef(new Set<string>());
  const acknowledge = useCallback((target: Jump) => {
    setJump(previous => previous?.eventId === target.eventId ? null : previous);
    const ids = acknowledged.current;
    if (ids.has(target.eventId)) return;
    ids.add(target.eventId);
    if (ids.size > 50) ids.delete(ids.values().next().value!);
    void bridge.acknowledgeOpen({ eventId: target.eventId }).catch(() => ids.delete(target.eventId));
  }, [bridge]);

  if (!push) {
    if (connection.kind !== 'offline') return <AccessNotice title="正在连接电脑" busy />;
    const { title, text } = FAILURES[connection.reason];
    return <AccessNotice title={title} text={text}
      {...(needsRepair(connection.reason) ? {} : { action: '重试', onAction: retry })} />;
  }
  return children({ bridge, connection, push, webBuild: __MOBILE_WEB_BUILD__, storageError, jump, acknowledge, retry });
}
