import { expect, type Locator } from '@playwright/test';

export async function openCapabilities(scope: Locator) {
  const dialog = scope.getByRole('dialog', { name: '会话能力' });
  await scope.getByRole('button', { name: /^能力[：（]/u }).click();
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function chooseAgent(scope: Locator, name: string) {
  const dialog = await openCapabilities(scope);
  const agents = dialog.getByRole('region', { name: '智能体', exact: true });
  await expect(agents.getByRole('listbox')).toHaveAttribute('aria-busy', 'false');
  const option = agents.getByRole('option').filter({ has: scope.page().getByText(name, { exact: true }) });
  if (!await option.isVisible()) await agents.getByRole('button', { name: /^全部 / }).click();
  await expect(option).toHaveCount(1);
  await option.click();
  await expect(dialog).toHaveCount(0);
  await expect(scope.getByRole('group', { name: '本轮智能体', exact: true })).toContainText(name);
}
