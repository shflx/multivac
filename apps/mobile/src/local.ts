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

const CODE_STEP: Copy['steps'][number] = ['在电脑上打开配对码', '管理 → 通知渠道 → 手机设备'];
const SCAN_STEP: Copy['steps'][number] = ['用这台手机扫码', '配对码 2 分钟内有效'];

const setupCopy: Copy = {
  title: '连接你的电脑',
  lead: '配对一次，之后打开 APP 就能继续。',
  steps: [['在两台设备上连接 Tailscale', '登录同一个账号'], CODE_STEP, SCAN_STEP],
};

function networkCopy(code: string, paired: boolean): Copy {
  if (code === 'LOGIN_RATE_LIMITED') return { title: '连接过于频繁', lead: '电脑暂时拒绝了连接，请稍等一会儿再试。', steps: [] };
  if (code === 'STORAGE') return {
    title: '无法读取配对信息',
    lead: '请检查手机的存储空间后重试。仍然失败时，请解除配对并重新扫码。',
    steps: [],
  };
  return {
    title: '连不上电脑',
    lead: `请确认电脑已开机、Multivac 正在运行，两台设备都已连接 Tailscale。${paired ? '' : '配对尚未完成。'}`,
    steps: [],
  };
}

function disabledCopy(paired: boolean): Copy {
  return {
    title: '这台手机的访问已停用',
    lead: `请在电脑上重新开启远程访问并重启 Multivac。${paired ? '已有配对仍然保留。' : '再生成配对码重新扫描。'}`,
    steps: [],
  };
}

function invalidCopy(code: string, paired: boolean): Copy {
  if (paired) return {
    title: '配对已失效',
    lead: '请先确认连接的是原来的电脑，再在电脑上打开新的配对码，重新扫码。',
    steps: [],
  };
  const steps = [CODE_STEP, SCAN_STEP];
  if (code === 'PAIR_USED') return { title: '配对码已使用', lead: '每个配对码只能用一次，请重新生成后再扫。', steps };
  if (code === 'PAIR_EXPIRED') return { title: '配对码已过期', lead: '请在电脑上重新生成配对码后再扫。', steps };
  return { title: '配对码无效', lead: '它可能已被新的配对码替换，或不属于当前连接的电脑。', steps };
}

function incompatibleCopy(code: string, paired: boolean): Copy {
  const app = code === 'UPDATE_APP';
  return {
    title: app ? '需要更新 APP' : '需要更新电脑上的 Multivac',
    lead: app ? '当前 APP 不再兼容。请在电脑上获取新版安装包，直接更新，不要先卸载。'
      : '电脑上的版本较旧或网页不可用。请更新并重新启动 Multivac。',
    steps: paired ? [] : [SCAN_STEP],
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
  if (!paired) return [{ label: failure ? '重新扫码' : '扫描配对码', run: () => native.scan() }];

  const retry: Action = { label: '重试', run: () => native.reconnect() };
  if (failure?.reason === 'incompatible') return [{ ...retry, label: '更新后重试' }];
  const rescan: Action = { label: '重新扫码', run: () => native.unpair() };
  return failure?.reason === 'invalid' ? [rescan] : [retry, rescan];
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
  element('primary').classList.toggle('scan', !state.paired && !state.failure);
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
