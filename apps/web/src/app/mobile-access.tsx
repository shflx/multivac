import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Jump, MobileBridge, MobileFailure } from '@multivac/contracts';
import { readyMobilePage } from '../data/mobile-bridge.js';
import { readAccessIdentity } from '../data/access-api.js';
import { beginMobileSession, endMobileSession, mobileWritable, recoverMobileSession, setMobileWritable, useMobileStorageError } from '../data/mobile-runtime.js';

declare const __MOBILE_WEB_BUILD__: string;
const messages: Record<MobileFailure, string> = {
  network: '未连接，请检查网络和电脑的远程访问开关。',
  disabled: '未连接，电脑未开启远程访问。',
  invalid: '配对已失效，请核对电脑并重新配对。',
  incompatible: '版本不兼容，请更新应用或电脑上的 Multivac。',
};

export interface MobileAccessState {
  busy: boolean;
  error: string;
  onLogout: () => void;
  jump: Jump | null;
  acknowledge: (jump: Jump) => void;
}

export function MobileAccess({ bridge, children }: { bridge: MobileBridge; children: (state: MobileAccessState) => ReactNode }) {
  const [ready, setReady] = useState(false);
  const [jump, setJump] = useState<Jump | null>(null);
  const [notice, setNotice] = useState('正在连接电脑…');
  const [busy, setBusy] = useState(false);
  const [unpairError, setUnpairError] = useState('');
  const storageError = useMobileStorageError();
  const check = useRef<() => void>(() => {});
  useEffect(() => {
    let disposed = false, initialized = false, checking = false, again = false;
    let generation = 0;
    let initialGeneration: number | null = null;
    let reconnecting = false;
    let blocked = false;
    function disconnect(reason: MobileFailure) {
      generation++;
      blocked = reason === 'invalid' || reason === 'incompatible';
      setMobileWritable(false);
      setNotice(messages[reason]);
    }
    function reconnect() {
      if (!initialized || reconnecting || blocked) return;
      reconnecting = true;
      void bridge.reconnect().then(() => { if (!disposed) probe(); }, () => {}).finally(() => { reconnecting = false; });
    }
    async function probe() {
      if (disposed || blocked) return;
      if (checking) { again = true; return; }
      checking = true;
      const ticket = generation;
      const current = () => !disposed && generation === ticket;
      let authenticated = false;
      try {
        const identity = await readAccessIdentity(AbortSignal.timeout(15_000));
        if (!current()) return;
        if (identity.kind !== 'remote' || !identity.authenticated) {
          disconnect(identity.loginEnabled ? 'network' : 'disabled');
          reconnect();
          return;
        }
        authenticated = true;
        if (!initialized) {
          const response = await readyMobilePage(bridge, identity, __MOBILE_WEB_BUILD__);
          if (!current()) return;
          beginMobileSession(response.scope);
          initialized = true;
          initialGeneration = ticket;
          setJump(previous => previous ?? response.pending);
          setNotice('正在核对消息和待处理事项…');
          setReady(true);
        } else if (!mobileWritable()) {
          const initial = initialGeneration === ticket;
          initialGeneration = null;
          await recoverMobileSession(initial ? 'initial' : 'reconnect');
          if (!current()) return;
          setMobileWritable(true);
          setNotice('');
        }
      } catch (error) {
        if (!current()) return;
        disconnect(error && typeof error === 'object' && 'code' in error && error.code === 'INCOMPATIBLE' ? 'incompatible' : 'network');
        if (authenticated && initialized) setNotice('未连接，消息和待处理事项核对失败，正在自动重试。');
      } finally {
        checking = false;
        if (again) { again = false; void probe(); }
      }
    }
    check.current = probe;
    const unsubscribe = bridge.listen(event => {
      if (disposed) return;
      if (event.kind === 'open') setJump(event.jump);
      if (event.kind === 'disconnected') disconnect(event.reason);
      if (event.kind === 'connected') {
        blocked = false;
        generation++;
        setMobileWritable(false);
        setNotice('正在核对消息和待处理事项…');
        void probe();
      }
    });
    const offline = () => disconnect('network');
    const events = ['focus', 'online', 'multivac.access-check'];
    for (const event of events) window.addEventListener(event, probe);
    window.addEventListener('offline', offline);
    const timer = window.setInterval(probe, 5000);
    void probe();
    return () => {
      disposed = true;
      unsubscribe();
      window.clearInterval(timer);
      for (const event of events) window.removeEventListener(event, probe);
      window.removeEventListener('offline', offline);
      if (initialized) endMobileSession();
    };
  }, [bridge]);
  // 子树挂载、注册完补读后才开放操作。
  useEffect(() => { if (ready) check.current(); }, [ready]);
  if (!ready) return <main className="remote-login"><div><p role="status">{notice}</p><button onClick={() => check.current()}>重试</button></div></main>;
  return children({
    error: notice || unpairError || (storageError ? '手机存储不可用，未保存的文字仅在本次打开期间保留。' : ''),
    busy, jump,
    acknowledge: target => {
      setJump(previous => previous?.eventId === target.eventId ? null : previous);
      void bridge.acknowledgeOpen({ eventId: target.eventId }).catch(() => { /* 原生保留未确认的跳转。 */ });
    },
    onLogout: () => {
      if (busy) return;
      setBusy(true);
      setUnpairError('');
      // 用户在系统确认框点“取消”不算失败。
      void bridge.unpair().catch(cause => { if (cause?.code !== 'INTERRUPTED') setUnpairError('未解除配对，请重试。'); }).finally(() => setBusy(false));
    },
  });
}
