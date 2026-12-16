import { expect } from '@playwright/test';
import { test } from './russian.js';
import { createProject, createTask, openBoard, openCard, operation, type Terms } from './tracker.js';

test('review conflict recovery keeps answers only for unchanged criteria', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Конфликт проверки');
  const task = await createTask(request, url, project, 'Проверить выгрузку', {
    criteria: [{ text: 'Сверить формат' }, { text: 'Проверить кодировку' }, { text: 'Проверить архив' }],
  });
  const scope = { project_id: project.id, task_id: task.id };
  const { terms } = await operation<{ terms: Terms }>(request, url, 'task_get', scope);
  const [format, encoding] = terms.criteria;
  await openBoard(page, project);
  const dialog = await openCard(page, task.title);
  await dialog.getByRole('combobox', { name: 'Статус' }).selectOption('review');
  const submit = dialog.getByRole('button', { name: 'Передать на проверку' });
  await submit.click();

  const results = dialog.getByRole('combobox', { name: 'Результат' });
  const notes = dialog.getByRole('textbox', { name: 'Пояснение' });
  await results.nth(0).selectOption('passed');
  await notes.nth(0).fill('Формат совпадает');
  await results.nth(1).selectOption('passed');
  await notes.nth(1).fill('Кодировка UTF-8');
  await results.nth(2).selectOption('passed');
  await notes.nth(2).fill('Архив открывается');

  const changedText = 'Сверить формат и заголовки';
  await operation(request, url, 'task_terms_set', {
    ...scope, expected_version: task.version,
    criteria: [{ id: format.id, text: changedText }, encoding], out_of_scope: terms.out_of_scope,
  });

  const conflict = page.waitForResponse('**/api/v1/operations/task_move');
  await submit.click();
  expect((await conflict).status()).toBe(409);
  await dialog.getByRole('button', { name: 'Обновить карточку' }).click();

  await expect(dialog.getByRole('heading', { name: `1. ${changedText}` })).toBeVisible();
  await expect(results.nth(0)).toHaveValue('');
  await expect(notes.nth(0)).toHaveValue('');
  await expect(results.nth(1)).toHaveValue('passed');
  await expect(notes.nth(1)).toHaveValue('Кодировка UTF-8');
  await expect(results).toHaveCount(2);
  await submit.click();
  await expect(results.nth(0)).toBeFocused();
  await results.nth(0).selectOption('passed');
  await notes.nth(0).fill('Формат и заголовки совпадают');
  await submit.click();
  await expect(dialog.getByText('Задача передана на проверку.')).toBeVisible();
});

test('dismissing a project dialog invalidates an outstanding board review preflight', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Отложенная проверка');
  const task = await createTask(request, url, project, 'Отложенная карточка', { criteria: [{ text: 'Сверить итог' }] });
  await openBoard(page, project);

  let releasePreflight!: () => void;
  const holdPreflight = new Promise<void>(resolve => { releasePreflight = resolve; });
  await page.route('**/api/v1/operations/task_get', async route => {
    await holdPreflight;
    await route.continue();
  }, { times: 1 });

  const move = page.getByRole('button', { name: `Переместить задачу #${task.number}` });
  async function requestReview() {
    await move.click();
    await page.getByRole('menuitem', { name: 'На проверке', exact: true }).click();
  }
  try {
    await requestReview();
    await expect(move).toBeDisabled();
    await page.getByRole('button', { name: 'Добавить проект' }).click();
    const projectDialog = page.getByRole('dialog', { name: 'Новый проект' });
    await projectDialog.getByRole('button', { name: 'Отмена' }).click();
    await expect(projectDialog).toBeHidden();
  } finally {
    releasePreflight();
  }

  await expect(move).toBeEnabled();
  await expect(page.getByRole('dialog', { name: task.title })).toBeHidden();
  await expect(page.getByRole('region', { name: 'К выполнению', exact: true })
    .getByRole('button', { name: task.title })).toBeVisible();

  await requestReview();
  await expect(page.getByRole('dialog', { name: task.title })
    .getByRole('heading', { name: 'Результаты проверки' })).toBeVisible();
});

test('moving a task with criteria to review from the board opens results directly', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Проверка с доски');
  const task = await createTask(request, url, project, 'Отправить сводку', { criteria: [{ text: 'Сверить итог' }] });
  await openBoard(page, project);
  await page.getByRole('button', { name: `Переместить задачу #${task.number}` }).click();
  await page.getByRole('menuitem', { name: 'На проверке', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: task.title });
  await expect(dialog.getByRole('heading', { name: 'Результаты проверки' })).toBeFocused();
  await dialog.getByRole('combobox', { name: 'Результат' }).selectOption('passed');
  await dialog.getByRole('textbox', { name: 'Пояснение' }).fill('Итог совпадает');
  await dialog.getByRole('button', { name: 'Передать на проверку' }).click();
  await expect(dialog.getByText('Задача передана на проверку.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: 'На проверке', exact: true })
    .getByRole('button', { name: task.title })).toBeVisible();
});
