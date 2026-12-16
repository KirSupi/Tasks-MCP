import { expect, test } from '@playwright/test';

test('Settings switches between English and Russian, saves the choice, and keeps it on appearance reset', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Settings', exact: true }).click();

  const english = page.getByRole('region', { name: 'Appearance', exact: true });
  const russian = page.getByRole('region', { name: 'Внешний вид', exact: true });
  const englishLanguage = english.getByRole('combobox', { name: 'Language', exact: true });
  const russianLanguage = russian.getByRole('combobox', { name: 'Язык', exact: true });
  const root = page.locator('html');

  await expect(englishLanguage).toHaveValue('en');
  await english.getByRole('radio', { name: 'Dark', exact: true }).check();
  await englishLanguage.selectOption({ label: 'Русский' });
  await expect(russianLanguage).toHaveValue('ru');
  await expect(page.getByRole('navigation', { name: 'Навигационная цепочка' }).locator('[aria-current="page"]')).toHaveText('Настройки');
  await expect(page.getByRole('link', { name: 'Настройки', exact: true })).toBeVisible();
  await expect(page).toHaveTitle('Tasks MCP — Рабочее пространство');
  await expect(root).toHaveAttribute('lang', 'ru');
  await expect(russian.getByRole('radio', { name: 'Тёмная', exact: true })).toBeChecked();

  await page.reload();
  await expect(russianLanguage).toHaveValue('ru');
  await russian.getByRole('button', { name: 'Сбросить оформление', exact: true }).click();
  await expect(russian.getByRole('radio', { name: 'Системная', exact: true })).toBeChecked();
  await expect(russianLanguage).toHaveValue('ru');
  await page.reload();
  await expect(russianLanguage).toHaveValue('ru');

  await russianLanguage.selectOption({ label: 'English' });
  await expect(englishLanguage).toHaveValue('en');
  await expect(page.getByRole('link', { name: 'Settings', exact: true })).toBeVisible();
  await expect(page).toHaveTitle('Tasks MCP — Workspace');
  await expect(root).toHaveAttribute('lang', 'en');
  expect(await page.evaluate(() => localStorage.getItem('tasks-mcp.language'))).toBe('en');
  await page.reload();
  await expect(englishLanguage).toHaveValue('en');
});
