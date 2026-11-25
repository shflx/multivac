import type { Locator, Page } from '@playwright/test';

function escapeRegExp(text: string) { return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** 自绘下拉的触发器：无障碍名称为“名称：当前值”。 */
export function selectTrigger(scope: Locator | Page, name: string) {
  return scope.getByRole('button', { name: new RegExp(`^${escapeRegExp(name)}：`) });
}

/** 打开触发器对应的菜单；菜单可能挂在页面根部，按 aria-controls 查找。 */
async function openMenu(trigger: Locator) {
  await trigger.click();
  const id = await trigger.getAttribute('aria-controls');
  return trigger.page().locator(`[id="${id}"]`);
}

/** 打开触发器对应的菜单并返回其中的选项；检查完按 Esc 收起。 */
export async function triggerOptions(trigger: Locator) {
  return (await openMenu(trigger)).getByRole('option');
}

/** 打开触发器对应的菜单并点选一项。 */
export async function pickOption(trigger: Locator, option: string | RegExp) {
  const menu = await openMenu(trigger);
  await menu.getByRole('option', typeof option === 'string' ? { name: option, exact: true } : { name: option }).click();
}

/** 在范围内按名称找到自绘下拉并点选一项。 */
export async function chooseOption(scope: Locator | Page, name: string, option: string | RegExp) {
  await pickOption(selectTrigger(scope, name), option);
}

/** 在范围内按名称打开自绘下拉并返回其中的选项。 */
export async function openOptions(scope: Locator | Page, name: string) {
  return triggerOptions(selectTrigger(scope, name));
}
