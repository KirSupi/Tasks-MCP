import { expect, test, type Page } from '@playwright/test';
import { test as russianTest } from './russian.js';
import { expectCurrentProject, openNavigation } from './tracker.js';

// The English check must see the empty tracker before the Russian flow creates a project.
test.describe.configure({ mode: 'default' });

test.describe('with a Russian browser locale and clean storage', () => {
  test.use({ locale: 'ru-RU' });

  test('first run defaults to English', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle('Tasks MCP — Workspace');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByRole('link', { name: 'Board', exact: true })).toBeVisible();
    const onboarding = page.getByRole('region', { name: 'Create your first project', exact: true });
    await expect(onboarding.getByRole('textbox', { name: 'Project name', exact: true })).toBeVisible();
    await expect(onboarding.getByRole('button', { name: 'Create project', exact: true })).toBeDisabled();
  });
});

async function expectNoHorizontalOverflow(page: Page) {
  const dimensions = await page.evaluate(async () => {
    await document.fonts.ready;
    return {
      viewport: document.documentElement.clientWidth,
      document: document.documentElement.scrollWidth,
      body: document.body.scrollWidth,
    };
  });
  expect(Math.max(dimensions.document, dimensions.body), JSON.stringify(dimensions))
    .toBeLessThanOrEqual(dimensions.viewport);
}

russianTest('first run creates a project and populates its board at mobile width', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/');
  const onboarding = page.getByRole('region', { name: 'Создайте первый проект' });
  const picker = page.getByRole('button', { name: 'Текущий проект' });
  await expect(onboarding).toBeVisible();
  await openNavigation(page);
  await expect(picker).toBeDisabled();
  await page.getByRole('button', { name: 'Закрыть навигацию' }).click();
  await expect(page.getByRole('region', { name: 'Канбан-доска' })).toHaveCount(0);
  const createProject = onboarding.getByRole('button', { name: 'Создать проект' });
  await expect(createProject).toBeDisabled();
  await expectNoHorizontalOverflow(page);

  const projectName = 'Мой первый проект';
  await onboarding.getByRole('textbox', { name: 'Название проекта' }).fill(projectName);
  await createProject.click();
  const board = page.getByRole('region', { name: 'Канбан-доска' });
  await expect(board.getByRole('heading', { name: projectName })).toBeVisible();
  await expectCurrentProject(page, projectName);
  await expect(onboarding).toHaveCount(0);
  await expect(board.getByRole('heading', { name: 'Задач пока нет' })).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await board.getByRole('button', { name: 'Новая задача' }).click();
  const create = page.getByRole('dialog', { name: 'Новая задача' });
  const title = 'Первая задача проекта с длинным заголовком для проверки переноса';
  await create.getByRole('textbox', { name: 'Заголовок', exact: true }).fill(title);
  await expectNoHorizontalOverflow(page);
  await create.getByRole('button', { name: 'Создать задачу' }).click();
  const card = page.getByRole('dialog', { name: title });
  await card.getByRole('button', { name: 'Закрыть карточку' }).click();
  const todo = board.getByRole('region', { name: 'К выполнению' });
  await expect(todo.getByRole('button', { name: title, exact: true })).toBeVisible();
  await expect(board.getByRole('heading', { name: 'Задач пока нет' })).toBeHidden();
  await expectNoHorizontalOverflow(page);

  await page.reload();
  await expect(page.getByRole('button', { name: 'Открыть навигацию' })).toBeVisible();
  await expectCurrentProject(page, projectName);
  await expect(todo.getByRole('button', { name: title, exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});
