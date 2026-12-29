import { registerPlugin } from '@capacitor/core';
import type { LocalMobileBridge } from '@multivac/contracts';
import './local.css';

const native = registerPlugin<LocalMobileBridge>('Multivac');
const connect = document.querySelector<HTMLButtonElement>('#connect')!;
const remove = document.querySelector<HTMLButtonElement>('#remove')!;
const message = document.querySelector('p')!;

window.addEventListener('local-state', event => {
  const { paired, error } = (event as CustomEvent<{paired: boolean; error: string}>).detail;
  document.querySelector('h1')!.textContent = error ? '连接失败' : '连接电脑';
  message.textContent = error || '打开电脑端「设置 → 通知渠道 → 手机设备」，扫描配对二维码。请保持两端的 Tailscale 已连接。';
  connect.textContent = paired ? '重试' : '扫码配对';
  connect.onclick = () => (paired ? native.reconnect() : native.scan()).catch(showError);
  remove.hidden = !paired;
});
remove.onclick = () => native.unpair().catch(showError);
function showError(error: { code: string }) {
  if (error.code === 'SETTINGS' || error.code === 'DENIED') message.textContent = '请在应用权限设置中开启相机权限。';
}
