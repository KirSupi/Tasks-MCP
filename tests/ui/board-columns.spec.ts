import { expect, test as base, type Page } from '@playwright/test';
import type { BoardStatuses } from '../../src/contracts.js';
import { test } from './russian.js';
import { createProject, createTask, navigateWorkspace, openBoard, openCard, operation, selectProject } from './tracker.js';

const editor = (page: Page) => page.getByRole('dialog', { name: 'Доска и статусы' });
const column = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const row = (page: Page, name: string) => editor(page).getByRole('group', { name, exact: true });
const save = (page: Page) => editor(page).getByRole('button', { name: 'Сохранить колонки', exact: true }).click();

test('global columns are inherited, project edits stay local, and reset resumes inheritance', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const first = await createProject(request, url, 'Поддержка');
  const second = await createProject(request, url, 'Поставка');
  const before = await operation<{ columns: object[] }>(request, url, 'board_statuses_get');
  await openBoard(page, first);
  await navigateWorkspace(page, 'Настройки');
  await page.getByRole('button', { name: 'Доска и статусы', exact: true }).click();
  const scope = editor(page).getByRole('combobox', { name: 'Область настроек' });
  await expect(scope).toHaveValue('global');
  await scope.selectOption(second.id);
  await expect(editor(page).getByText('Наследует общие настройки')).toBeVisible();
  await scope.selectOption('global');
  try {
    await row(page, 'Бэклог').getByRole('switch').click();
    await save(page);
    await expect(editor(page)).toBeHidden();

    await navigateWorkspace(page, 'Доска');
    await selectProject(page, first.name);
    await expect(column(page, 'Бэклог')).toBeVisible();
    await page.getByRole('button', { name: 'Колонки', exact: true }).click();
    await expect(editor(page).getByText(first.name, { exact: true })).toBeVisible();
    await row(page, 'Бэклог').getByRole('textbox', { name: 'Название' }).fill('План команды');
    await save(page);
    await expect(column(page, 'План команды')).toBeVisible();

    await selectProject(page, second.name);
    await expect(column(page, 'Бэклог')).toBeVisible();
    await expect(column(page, 'План команды')).toBeHidden();
    await selectProject(page, first.name);
    await expect(column(page, 'План команды')).toBeVisible();
    await page.getByRole('button', { name: 'Колонки', exact: true }).click();
    await editor(page).getByRole('button', { name: 'Вернуть общие настройки' }).click();
    await editor(page).getByRole('button', { name: 'Подтвердить сброс' }).click();
    await expect(column(page, 'Бэклог')).toBeVisible();
    await expect(column(page, 'План команды')).toBeHidden();
  } finally {
    const current = await operation<{ version: string }>(request, url, 'board_statuses_get');
    await operation(request, url, 'board_statuses_set', { expected_version: current.version, columns: before.columns });
  }
});

test('reorders columns and remaps an occupied review column to an exact custom destination', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Редакция');
  const task = await createTask(request, url, project, 'Проверить макет', { criteria: [{ text: 'Сверить итог' }] });
  await openBoard(page, project);
  await page.getByRole('button', { name: '+ Колонка', exact: true }).click();
  const custom = 'Вычитка';
  await editor(page).getByRole('textbox', { name: 'Название новой колонки' }).fill(custom);
  await editor(page).getByRole('combobox', { name: 'Поведение новой колонки' }).selectOption('review');
  await editor(page).getByRole('button', { name: 'Добавить колонку', exact: true }).click();
  await row(page, custom).getByRole('button', { name: 'Выше' }).press('Enter');
  await row(page, custom).getByRole('button', { name: 'Перетащить' })
    .dragTo(row(page, 'На проверке').getByRole('button', { name: 'Перетащить' }), { steps: 10 });
  await save(page);
  await expect(column(page, custom)).toBeVisible();

  await page.getByRole('button', { name: `Переместить задачу #${task.number}` }).click();
  await page.getByRole('menuitem', { name: custom, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: task.title });
  await dialog.getByRole('combobox', { name: 'Результат' }).selectOption('passed');
  await dialog.getByRole('textbox', { name: 'Пояснение' }).fill('Совпадает');
  await dialog.getByRole('button', { name: 'Передать на проверку' }).click();
  await expect(dialog.getByText('Задача передана на проверку.')).toBeVisible();
  await page.keyboard.press('Escape');
  await openBoard(page, project);
  await expect(column(page, custom).getByRole('button', { name: task.title })).toBeVisible();
  const headings = page.getByTestId('board-scroll').getByRole('heading', { level: 2 });
  await expect(headings).toHaveText(['К выполнению', 'В работе', custom, 'На проверке', 'Готово']);

  await column(page, custom).getByRole('button', { name: `Переместить задачу #${task.number}` }).click();
  await page.getByRole('menuitem', { name: 'На проверке', exact: true }).click();
  await expect(column(page, 'На проверке').getByRole('button', { name: task.title })).toBeVisible();
  await expect(dialog).toBeHidden();

  await page.getByRole('button', { name: 'Колонки', exact: true }).click();
  await row(page, 'На проверке').getByRole('textbox', { name: 'Название' }).fill('Скрытая проверка');
  await row(page, 'Скрытая проверка').getByRole('switch').click();
  await save(page);
  await expect(editor(page).getByText('Задач для переноса: 1')).toBeVisible();
  await expect(editor(page).getByText('Скрытая проверка', { exact: true })).toBeHidden();
  await editor(page).getByRole('combobox', { name: 'Перенести задачи из «На проверке»' }).selectOption({ label: custom });
  await editor(page).getByRole('button', { name: 'Подтвердить перенос' }).click();
  await expect(column(page, custom).getByRole('button', { name: task.title })).toBeVisible();
  const reopened = await openCard(page, task.title);
  const exact = await reopened.getByRole('combobox', { name: 'Статус' }).inputValue();
  expect(exact).not.toBe('review');
  const stored = await operation<{ task: { column_id: string; status: string } }>(request, url, 'task_get', {
    project_id: project.id, task_id: task.id,
  });
  expect(stored.task).toMatchObject({ column_id: exact, status: 'review' });
  await page.keyboard.press('Escape');

  const reviewPeer = await createTask(request, url, project, 'Проверить другую версию');
  const board = await operation<BoardStatuses>(request, url, 'board_statuses_get', { project_id: project.id });
  const columns = board.columns.map(column => column.id === 'review' ? { ...column, enabled: true, name: null } : column);
  await operation(request, url, 'board_statuses_set', {
    project_id: project.id, expected_version: board.version, columns,
  });
  await operation(request, url, 'task_move', {
    project_id: project.id, task_id: reviewPeer.id, expected_version: reviewPeer.version, status: 'review', column_id: 'review',
  });
  await openBoard(page, project);
  await expect(column(page, 'На проверке').getByRole('button', { name: reviewPeer.title })).toBeVisible();
  await page.getByRole('button', { name: 'Фильтр', exact: true }).click();
  await page.getByRole('combobox', { name: 'Статус' }).selectOption({ label: custom });
  await expect(column(page, custom).getByRole('button', { name: task.title })).toBeVisible();
  await expect(page.getByRole('button', { name: reviewPeer.title })).toBeHidden();
});

test('a stale mobile editor reloads the current project columns and returns focus on Escape', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Доска на телефоне');
  await page.setViewportSize({ width: 390, height: 844 });
  await openBoard(page, project);
  const trigger = page.getByRole('button', { name: 'Колонки', exact: true });
  await trigger.click();
  await expect(editor(page).getByText('Используйте стрелки для изменения порядка. Отключённые колонки остаются в списке.')).toBeVisible();
  await expect(editor(page).getByText(/Перетащите колонку/)).toBeHidden();
  await row(page, 'В работе').getByRole('textbox', { name: 'Название' }).fill('Мой черновик');
  const current = await operation<BoardStatuses>(request, url, 'board_statuses_get', { project_id: project.id });
  const columns = current.columns.map(column => column.id === 'in_progress' ? { ...column, name: 'Изменено в другом окне' } : column);
  await operation(request, url, 'board_statuses_set', {
    project_id: project.id, columns, expected_version: current.version,
  });
  await save(page);
  await expect(editor(page).getByRole('alert')).toBeVisible();
  await editor(page).getByRole('button', { name: 'Обновить колонки' }).click();
  await expect(row(page, 'Изменено в другом окне')).toBeVisible();
  await expect(row(page, 'Мой черновик')).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(editor(page)).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(column(page, 'Изменено в другом окне')).toBeVisible();
});

base('the English mobile editor offers arrows instead of drag instructions', async ({ page, request, baseURL }) => {
  const project = await createProject(request, baseURL!, 'Mobile columns');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('button', { name: 'Current project', exact: true }).click();
  await page.getByRole('menuitemradio', { name: project.name, exact: true }).click();
  await page.getByRole('button', { name: 'Columns', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Board & statuses' });
  await expect(sheet.getByText('Use the arrows to reorder. Disabled columns stay in the list.', { exact: true })).toBeVisible();
  await expect(sheet.getByText(/Drag or use/)).toBeHidden();
});

test('saving a task refreshes the project columns and reveals tasks moved into a newly enabled column', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Обновление колонок');
  const visible = await createTask(request, url, project, 'Редактируемая задача');
  const moved = await createTask(request, url, project, 'Задача для бэклога');
  await openBoard(page, project);
  const dialog = await openCard(page, visible.title);
  const project_id = project.id;
  const settings = await operation<BoardStatuses>(request, url, 'board_statuses_get', { project_id });
  await operation(request, url, 'board_statuses_set', {
    project_id, expected_version: settings.version,
    columns: settings.columns.map(item => item.id === 'backlog' ? { ...item, enabled: true } : item),
  });
  await operation(request, url, 'task_move', {
    project_id, task_id: moved.id, expected_version: moved.version, status: 'todo', column_id: 'backlog',
  });

  await dialog.getByRole('button', { name: 'Редактировать', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Описание', exact: true }).fill('Обновлённое описание');
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(dialog.getByText('Изменения сохранены.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(column(page, 'Бэклог').getByRole('button', { name: moved.title, exact: true })).toBeVisible();
});

for (const action of ['search', 'overdue filter'] as const) {
  test(`${action} discovers a newly enabled column before querying tasks`, async ({ page, request, baseURL }) => {
    const url = baseURL!;
    const project = await createProject(request, url, `Проверка запроса: ${action}`);
    const task = await createTask(request, url, project, 'Перенесённая задача', { due_at: '2000-01-01T00:00:00Z' });
    await openBoard(page, project);
    await expect(column(page, 'К выполнению').getByRole('button', { name: task.title, exact: true })).toBeVisible();
    const project_id = project.id;
    const settings = await operation<BoardStatuses>(request, url, 'board_statuses_get', { project_id });
    await operation(request, url, 'board_statuses_set', {
      project_id, expected_version: settings.version,
      columns: settings.columns.map(item => item.id === 'backlog' ? { ...item, enabled: true } : item),
    });
    await operation(request, url, 'task_move', {
      project_id, task_id: task.id, expected_version: task.version, status: 'todo', column_id: 'backlog',
    });

    if (action === 'search') {
      await page.getByRole('searchbox', { name: 'Поиск задач' }).fill(task.title);
    } else {
      await page.getByRole('button', { name: 'Фильтр', exact: true }).click();
      await page.getByRole('checkbox', { name: 'Только просроченные' }).check();
    }
    await expect(column(page, 'Бэклог').getByRole('button', { name: task.title, exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Задачи не найдены' })).toBeHidden();
  });
}

test('returning to a previous filter waits for its new task pages', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Быстрое переключение фильтра');
  const task = await createTask(request, url, project, 'Задача без просрочки');
  await openBoard(page, project);
  const card = column(page, 'К выполнению').getByRole('button', { name: task.title, exact: true });
  await expect(card).toBeVisible();

  let configsRequested!: () => void;
  let releaseConfigs!: () => void;
  const configsStarted = new Promise<void>(resolve => { configsRequested = resolve; });
  const configDelay = new Promise<void>(resolve => { releaseConfigs = resolve; });
  await page.route('**/api/v1/operations/board_statuses_get', async route => {
    configsRequested();
    await configDelay;
    await route.continue();
  }, { times: 1 });

  let tasksRequested!: () => void;
  let releaseTasks!: () => void;
  const tasksStarted = new Promise<void>(resolve => { tasksRequested = resolve; });
  const taskDelay = new Promise<void>(resolve => { releaseTasks = resolve; });
  await page.route('**/api/v1/operations/board_get', async route => {
    const { column_id, overdue } = route.request().postDataJSON();
    if (column_id === 'todo' && !overdue) {
      tasksRequested();
      await taskDelay;
    }
    await route.continue();
  });

  try {
    await page.getByRole('button', { name: 'Фильтр', exact: true }).click();
    const filter = page.getByRole('checkbox', { name: 'Только просроченные' });
    await filter.check();
    await configsStarted;
    await filter.uncheck();
    await tasksStarted;
    await expect(card).toBeHidden();
  } finally {
    releaseTasks();
    releaseConfigs();
  }
  await expect(card).toBeVisible();
});

test('an obsolete exact-column query recovers after another administrator resets the project', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Сброс в другом окне');
  const task = await createTask(request, url, project, 'Перенос при сбросе');
  const project_id = project.id;
  const settings = await operation<BoardStatuses>(request, url, 'board_statuses_get', { project_id });
  const custom = { id: crypto.randomUUID(), status: 'todo', name: 'Другая очередь', enabled: true, color: '#6040A8', icon: 'flag' };
  const override = await operation<BoardStatuses>(request, url, 'board_statuses_set', {
    project_id, expected_version: settings.version, columns: [...settings.columns, custom],
  });
  await operation(request, url, 'task_move', {
    project_id, task_id: task.id, expected_version: task.version, status: 'todo', column_id: custom.id,
  });
  await openBoard(page, project);
  await expect(column(page, custom.name).getByRole('button', { name: task.title, exact: true })).toBeVisible();

  let signalRequested!: () => void;
  const exactRequested = new Promise<void>(resolve => { signalRequested = resolve; });
  let releaseObsolete!: () => void;
  const delayed = new Promise<void>(resolve => { releaseObsolete = resolve; });
  await page.route('**/api/v1/operations/board_get', async route => {
    if (route.request().postDataJSON().column_id === custom.id) {
      signalRequested();
      await delayed;
    }
    await route.continue();
  });
  const obsolete = page.waitForResponse(response => response.status() === 400
    && response.url().endsWith('/board_get') && response.request().postDataJSON().column_id === custom.id);
  const search = page.getByRole('searchbox', { name: 'Поиск задач' });
  try {
    await search.fill(task.title);
    await search.press('Enter');
    await exactRequested;
    await operation(request, url, 'board_statuses_set', {
      project_id, expected_version: override.version, columns: null,
      remaps: [{ from_column_id: custom.id, to_column_id: 'todo', expected_count: 1 }],
    });
    await page.getByRole('button', { name: 'Колонки', exact: true }).click();
    await row(page, 'В работе').getByRole('textbox', { name: 'Название' }).fill('Черновик после сброса');
  } finally {
    releaseObsolete();
  }
  await obsolete;
  await expect(page.locator(`.board-column[aria-label="${custom.name}"]`)).toHaveCount(0);
  await expect(row(page, 'Черновик после сброса').getByRole('textbox', { name: 'Название' }))
    .toHaveValue('Черновик после сброса');
  await page.keyboard.press('Escape');
  await expect(column(page, custom.name)).toBeHidden();
  await expect(column(page, 'К выполнению').getByRole('button', { name: task.title, exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toBeHidden();
});
