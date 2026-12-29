import { registerPlugin } from '@capacitor/core';
import type { LocalMobileBridge, MobileFailure } from '@multivac/contracts';
import './local.css';

/** 原生端只提供事实：是否已配对，以及失败的类别和错误码。文案与操作由本页决定。 */
interface LocalState {
  paired: boolean;
  failure: { reason: MobileFailure; code: string } | null;
}
interface Copy { title: string; lead: string; steps: [title: string, detail: string][] }
interface Action { label: string; run: () => Promise<void> }

const native = registerPlugin<LocalMobileBridge>('Multivac');
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const CODE_STEP: Copy['steps'][number] = ['在电脑上生成配对码', '在电脑本机打开「管理 → 通知渠道 → 手机设备」'];
const SCAN_STEP: Copy['steps'][number] = ['扫描配对码', '两分钟内有效，只能用一次'];

const setupCopy: Copy = {
  title: '连接电脑',
  lead: '扫描电脑上的配对码，在手机上继续使用 Multivac。',
  steps: [['连接 Tailscale', '手机和电脑都要保持连接'], CODE_STEP, SCAN_STEP],
};

function networkCopy(code: string, paired: boolean): Copy {
  if (code === 'LOGIN_RATE_LIMITED') return { title: '连接过于频繁', lead: '电脑暂时拒绝了连接，请稍等一会儿再试。', steps: [] };
  if (code === 'STORAGE') return {
    title: '无法读取配对信息',
    lead: '请检查手机的存储空间后重试。仍然失败时，请解除配对并重新扫码。',
    steps: [],
  };
  return {
    title: '网络不通',
    lead: `手机暂时连不上电脑，${paired ? '配对仍然保留' : '配对没有完成'}。请依次检查：`,
    steps: [
      ['Tailscale', '手机和电脑都已连接'],
      ['电脑', '没有休眠，Multivac 正在运行'],
      ['远程访问', '已在电脑上开启'],
    ],
  };
}

function disabledCopy(paired: boolean): Copy {
  return {
    title: '远程访问未开启',
    lead: `已找到电脑，但它没有开启远程访问，${paired ? '配对仍然保留' : '配对没有完成'}。`,
    steps: [
      ['在电脑上开启远程访问', '开启后重新启动 Multivac'],
      paired ? ['回到这里重试', '不需要重新配对'] : SCAN_STEP,
    ],
  };
}

function invalidCopy(code: string, paired: boolean): Copy {
  if (paired) return {
    title: '配对已失效',
    lead: '电脑不再接受这台手机。可能是配对被撤销、访问 token 已更换，或连到了另一台电脑。',
    steps: [
      ['核对电脑', '确认连接的是原来配对的那一台'],
      ['重新配对', '确认后会清除本机的登录、草稿和通知'],
      ['扫描新的配对码', CODE_STEP[1]],
    ],
  };
  const steps = [CODE_STEP, SCAN_STEP];
  if (code === 'PAIR_USED') return { title: '配对码已使用', lead: '每个配对码只能用一次，请重新生成后再扫。', steps };
  if (code === 'PAIR_EXPIRED') return { title: '配对码已过期', lead: '请在电脑上重新生成配对码后再扫。', steps };
  return { title: '配对码无效', lead: '它可能已被新的配对码替换，或不属于当前连接的电脑。', steps };
}

function incompatibleCopy(code: string, paired: boolean): Copy {
  const next: Copy['steps'][number] = paired ? ['回到这里重试', '更新不影响已有配对'] : SCAN_STEP;
  if (code === 'UPDATE_APP') return {
    title: '版本不兼容',
    lead: '手机应用的版本较旧，无法连接这台电脑。',
    steps: [['更新手机应用', '直接安装新版本，不要先卸载'], next],
  };
  return {
    title: '版本不兼容',
    lead: '电脑上的 Multivac 版本较旧，或网页没有更新。',
    steps: [['更新电脑上的 Multivac', '更新后重新启动'], next],
  };
}

function describe({ paired, failure }: LocalState): Copy {
  if (!failure) return setupCopy;
  switch (failure.reason) {
    case 'network': return networkCopy(failure.code, paired);
    case 'disabled': return disabledCopy(paired);
    case 'invalid': return invalidCopy(failure.code, paired);
    case 'incompatible': return incompatibleCopy(failure.code, paired);
  }
}

/** 解除配对始终由原生端再次确认，本页只发起请求。 */
function actions({ paired, failure }: LocalState): [primary: Action, secondary?: Action] {
  if (!paired) return [{ label: failure ? '重新扫码' : '扫码配对', run: () => native.scan() }];

  const retry: Action = { label: '重试', run: () => native.reconnect() };
  return failure?.reason === 'invalid'
    ? [{ label: '重新配对', run: () => native.unpair() }, retry]
    : [retry, { label: '解除配对', run: () => native.unpair() }];
}

function bind(button: HTMLButtonElement, action?: Action) {
  button.hidden = !action;
  if (!action) return;
  button.textContent = action.label;
  button.onclick = () => {
    element('notice').textContent = '';
    action.run().catch(showError);
  };
}

function render(state: LocalState) {
  const copy = describe(state);
  element('badge').hidden = !state.failure;
  element('title').textContent = copy.title;
  element('lead').textContent = copy.lead;
  element('notice').textContent = '';

  const steps = element('steps');
  steps.hidden = !copy.steps.length;
  steps.replaceChildren(...copy.steps.map(([title, detail]) => {
    const item = document.createElement('li');
    const text = document.createElement('div');
    const strong = document.createElement('strong');
    const small = document.createElement('small');
    strong.textContent = title;
    small.textContent = detail;
    text.append(strong, small);
    item.append(text);
    return item;
  }));

  const [primary, secondary] = actions(state);
  bind(element<HTMLButtonElement>('primary'), primary);
  bind(element<HTMLButtonElement>('secondary'), secondary);
  window.scrollTo(0, 0);
}

/** 连接失败由原生端重新发送状态，这里只处理相机权限。 */
function showError(error: { code: string }) {
  if (error.code === 'DENIED') element('notice').textContent = '需要相机权限才能扫码，请再试一次并选择允许。';
  if (error.code === 'SETTINGS') element('notice').textContent = '相机权限已关闭。请在系统设置的应用权限中，为 Multivac 开启相机。';
}

window.addEventListener('local-state', event => render((event as CustomEvent<LocalState>).detail));
