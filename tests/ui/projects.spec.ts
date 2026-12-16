import { expect } from '@playwright/test';
import { test } from './russian.js';
import { createProject, createTask, expectCurrentProject, openBoard } from './tracker.js';

test('project menu supports keyboard dismissal, rename, archive and restore', async ({ page, request, baseURL }) => {
  const project = await createProject(request, baseURL!, 'Действия проекта');
  const task = await createTask(request, baseURL!, project, 'Карточка сохранится');
  await openBoard(page, project);
  await page.getByRole('link', { name: 'Проекты', exact: true }).click();
  const breadcrumb = page.getByRole('navigation', { name: 'Навигационная цепочка' });
  await expect(breadcrumb.locator('[aria-current="page"]')).toHaveText('Проекты');
  await expect(breadcrumb).not.toContainText(project.name);

  const active = page.getByRole('region', { name: 'Активные' });
  const archived = page.getByRole('region', { name: 'Архив', exact: true });
  const row = (group: typeof active, name: string) => group.getByRole('article').filter({
    has: page.getByRole('link', { name, exact: true }),
  });
  const menu = (name: string) => row(active, name).getByRole('button', { name: `Действия проекта «${name}»` });

  const actions = menu(project.name);
  const rename = page.getByRole('menuitem', { name: 'Переименовать' });
  await expect(actions).toHaveAccessibleName(`Действия проекта «${project.name}»`);
  await expect(rename).toBeHidden();
  await actions.press('Enter');
  await expect(rename).toBeVisible();
  await rename.focus();
  await rename.press('Escape');
  await expect(rename).toBeHidden();
  await expect(actions).toBeFocused();
  await actions.press('Enter');
  await rename.click();

  const renamed = `${project.name} — новый`;
  const renameDialog = page.getByRole('dialog', { name: 'Переименовать проект' });
  await expect(renameDialog.getByRole('textbox', { name: 'Название проекта' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(actions).toBeFocused();
  await actions.press('Enter');
  await rename.press('Enter');
  await renameDialog.getByRole('textbox', { name: 'Название проекта' }).fill(renamed);
  await renameDialog.getByRole('button', { name: 'Сохранить' }).click();
  await expect(row(active, renamed)).toBeVisible();
  await expect(row(active, project.name)).toHaveCount(0);
  await expectCurrentProject(page, renamed);

  await menu(renamed).click();
  await page.getByRole('menuitem', { name: 'Архивировать' }).click();
  await page.getByRole('dialog', { name: 'Архивировать проект' })
    .getByRole('button', { name: 'Архивировать' }).click();
  await expect(row(active, renamed)).toHaveCount(0);
  const archivedProject = row(archived, renamed);
  await expect(archivedProject.getByText('Только чтение')).toBeVisible();
  await archivedProject.getByRole('link', { name: renamed }).click();
  const board = page.getByRole('region', { name: 'Канбан-доска' });
  await expect(board.getByRole('button', { name: task.title })).toBeVisible();
  await expect(board.getByRole('button', { name: 'Новая задача' })).toHaveCount(0);
  await expect(board.getByRole('button', { name: 'Колонки', exact: true })).toBeVisible();
  await board.getByRole('button', { name: 'Колонки', exact: true }).click();
  const columns = page.getByRole('dialog', { name: 'Доска и статусы' });
  await expect(columns.getByText('Архивный проект · только чтение', { exact: true })).toBeVisible();
  await expect(columns.getByRole('button', { name: 'Сохранить колонки' })).toHaveCount(0);
  await columns.getByRole('button', { name: 'Закрыть колонки' }).click();

  await page.getByRole('link', { name: 'Проекты', exact: true }).click();
  await archivedProject.getByRole('button', { name: 'Восстановить' }).click();
  await page.getByRole('dialog', { name: 'Восстановить проект' })
    .getByRole('button', { name: 'Восстановить' }).click();
  await expect(archivedProject).toHaveCount(0);
  await row(active, renamed).getByRole('link', { name: renamed }).click();
  await expect(board.getByRole('heading', { name: renamed })).toBeVisible();
  await expect(board.getByRole('button', { name: task.title })).toBeVisible();
  await expect(board.getByRole('button', { name: 'Новая задача' })).toBeVisible();
});
