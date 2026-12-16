import { expect } from '@playwright/test';
import { test } from './russian.js';
import { asAgent, createAgent, createProject, createTask, openBoard, openCard, operation, type Task, type Terms } from './tracker.js';

test.describe('English task sheet', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('the mobile deadline fits beside priority and keeps the exact date and time', async ({ page, request, baseURL }) => {
    const project = await createProject(request, baseURL!, 'Mobile deadlines');
    const due = '2026-12-15T23:59:00.000Z';
    const task = await createTask(request, baseURL!, project, 'Check the deadline', { due_at: due });
    await page.setViewportSize({ width: 375, height: 740 });
    await page.goto('/');
    await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'Current project' }).click();
    await page.getByRole('menuitemradio', { name: project.name }).click();
    const card = await openCard(page, task.title);
    const deadline = card.locator('time').filter({ hasText: /12\/15\/2026/ });
    await expect(deadline).toHaveAttribute('datetime', due);
    await expect(deadline).toHaveText('12/15/2026, 23:59');
    const deadlineHeight = (await deadline.locator('..').boundingBox())!.height;
    const priorityHeight = (await card.getByRole('definition').filter({ hasText: 'Normal' }).boundingBox())!.height;
    expect(deadlineHeight).toBeLessThanOrEqual(priorityHeight);
  });
});

test('the editor stays open while a comment attachment is uploading', async ({ page, request, baseURL }) => {
  const project = await createProject(request, baseURL!, 'Вложение комментария');
  const task = await createTask(request, baseURL!, project, 'Не закрывать во время отправки');
  await openBoard(page, project);
  const card = await openCard(page, task.title);
  await card.getByRole('tab', { name: 'Обсуждение и файлы' }).click();
  const discussion = card.getByRole('region', { name: 'Обсуждение' });
  const body = 'Комментарий с вложением';
  await discussion.getByRole('textbox', { name: 'Комментарий', exact: true }).fill(body);
  await discussion.locator('input[type="file"]').setInputFiles({
    name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Notes'),
  });

  let releaseUpload!: () => void;
  const holdUpload = new Promise<void>(resolve => { releaseUpload = resolve; });
  await page.route('**/api/v1/operations/file_upload', async route => {
    await holdUpload;
    await route.continue();
  }, { times: 1 });
  try {
    const upload = page.waitForRequest('**/api/v1/operations/file_upload');
    await discussion.getByRole('button', { name: 'Отправить комментарий' }).click();
    await upload;
    await expect(card.getByRole('button', { name: 'Закрыть карточку' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Отказаться от изменений?' })).toBeHidden();
    await expect(card).toBeVisible();
    await page.evaluate(() => { location.hash = 'inbox'; });
    await expect(page).not.toHaveURL(/#inbox$/);
    await expect(card).toBeVisible();
  } finally {
    releaseUpload();
  }
  await expect(discussion.getByText(body, { exact: true })).toBeVisible();
  await expect(discussion.getByRole('button', { name: 'Скачать notes.txt' })).toBeVisible();
  await card.getByRole('button', { name: 'Закрыть карточку' }).click();
  await expect(card).toBeHidden();
});

test('saving or canceling an unrelated edit keeps the pending status change', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Ожидающий переход');
  const task = await createTask(request, url, project, 'Отдельное сохранение статуса');
  await openBoard(page, project);
  const card = await openCard(page, task.title);
  const status = card.getByRole('combobox', { name: 'Статус' });
  await status.selectOption('in_progress');
  await card.getByRole('button', { name: 'Редактировать', exact: true }).click();
  await card.getByRole('textbox', { name: 'Описание', exact: true }).fill('Сохранённое описание');
  await card.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(status).toHaveValue('in_progress');
  await card.getByRole('tab', { name: 'Условия и проверка' }).click();
  await card.getByRole('button', { name: 'Редактировать условия' }).click();
  await card.getByRole('button', { name: 'Отмена', exact: true }).click();
  await card.getByRole('tab', { name: 'Детали' }).click();
  await expect(status).toHaveValue('in_progress');

  const scope = { project_id: project.id, task_id: task.id };
  const saved = await operation<{ task: Task }>(request, url, 'task_get', scope);
  expect(saved.task.status).toBe('todo');
  await card.getByRole('button', { name: 'Изменить статус' }).click();
  await expect(card.getByText('Статус изменён.', { exact: true })).toBeVisible();
  const moved = await operation<{ task: Task }>(request, url, 'task_get', scope);
  expect(moved.task.status).toBe('in_progress');
});

test('closing dirty fields asks before discarding and returns focus on cancel', async ({ page, request, baseURL }) => {
  const project = await createProject(request, baseURL!, 'Черновик задачи');
  const task = await createTask(request, baseURL!, project, 'Черновик описания');
  await openBoard(page, project);
  const card = await openCard(page, task.title);
  await card.getByRole('button', { name: 'Редактировать', exact: true }).click();
  const description = card.getByRole('textbox', { name: 'Описание', exact: true });
  await description.fill('Изменение, которое нужно сохранить');
  await page.keyboard.press('Escape');
  const confirm = page.getByRole('dialog', { name: 'Отказаться от изменений?' });
  await expect(confirm).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(confirm).toBeHidden();
  await expect(description).toBeFocused();
  await expect(description).toHaveValue('Изменение, которое нужно сохранить');
  await page.mouse.click(12, 120);
  await confirm.getByRole('button', { name: 'Продолжить редактирование' }).click();
  await expect(description).toHaveValue('Изменение, которое нужно сохранить');
  await card.getByRole('button', { name: 'Закрыть карточку' }).click();
  await confirm.getByRole('button', { name: 'Отказаться от изменений', exact: true }).click();
  await expect(card).toBeHidden();
  await expect(page.getByRole('button', { name: task.title, exact: true })).toBeFocused();
});

test('a clean edit closes directly and a nested menu consumes Escape first', async ({ page, request, baseURL }) => {
  const project = await createProject(request, baseURL!, 'Закрытие карточки');
  const task = await createTask(request, baseURL!, project, 'Чистая карточка');
  await openBoard(page, project);
  const card = await openCard(page, task.title);
  const actions = card.getByRole('button', { name: 'Действия с задачей' });
  await actions.click();
  await expect(page.getByRole('menuitem', { name: 'В архив' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toBeHidden();
  await expect(actions).toBeFocused();
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Редактировать', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(card).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'Отказаться от изменений?' })).toBeHidden();
});

test('a mobile discussion draft survives tab changes and cancelled navigation', async ({ page, request, baseURL }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  const project = await createProject(request, baseURL!, 'Мобильная карточка');
  const longDescription = `${'Сверить остатки на складах.\n'.repeat(10)}Последняя строка описания.`;
  const task = await createTask(request, baseURL!, project, 'Длинное название задачи для проверки мобильного редактора', {
    description: longDescription,
  });
  await openBoard(page, project);
  await page.evaluate(() => { location.hash = 'board'; });
  const card = await openCard(page, task.title);
  await expect(card).toHaveCSS('width', '375px');
  await expect(card.getByText('Esc — закрыть', { exact: true })).toBeHidden();
  const discussion = card.getByRole('tab', { name: 'Обсуждение и файлы' });
  await discussion.click();
  const comment = card.getByRole('textbox', { name: 'Комментарий', exact: true });
  await comment.fill('Неотправленный комментарий');
  const history = card.getByRole('tab', { name: 'Контекст и история' });
  await history.click();
  const bounds = (await history.boundingBox())!;
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(375);
  await discussion.click();
  await expect(comment).toHaveValue('Неотправленный комментарий');
  await page.evaluate(() => { location.hash = 'inbox'; });
  const confirm = page.getByRole('dialog', { name: 'Отказаться от изменений?' });
  await confirm.getByRole('button', { name: 'Продолжить редактирование' }).click();
  await expect(page).toHaveURL(/#board$/);
  await expect(comment).toHaveValue('Неотправленный комментарий');
  await card.getByRole('button', { name: 'Отправить комментарий' }).click();
  await expect(comment).toHaveValue('');
  await expect(card.getByText('Неотправленный комментарий', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card).toBeHidden();
  await openCard(page, task.title);
  await card.getByRole('button', { name: 'Редактировать', exact: true }).click();
  const description = card.getByRole('textbox', { name: 'Описание', exact: true });
  await expect(description).toHaveValue(longDescription);
  expect(await description.evaluate(field => field.scrollHeight - field.clientHeight)).toBeLessThanOrEqual(1);
});

test('a rejected stale save keeps the draft visible and the server edit intact', async ({ page, context, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Конфликт');
  const agent = await createAgent(request, url, project);
  const task = await createTask(request, url, project, 'Проверка конфликта', {
    description: 'Исходное описание', assignee_id: agent.id,
  });
  await openBoard(page, project);
  const dialog = await openCard(page, task.title);
  await dialog.getByRole('button', { name: 'Редактировать', exact: true }).click();
  const description = dialog.getByRole('textbox', { name: 'Описание', exact: true });
  await expect(description).toHaveValue('Исходное описание');
  await description.fill('Несохранённый черновик администратора');

  await asAgent(url, agent, async mcp => {
    await mcp.call('task_update', {
      project_id: project.id, task_id: task.id, expected_version: task.version,
      patch: { description: 'Изменение агента из MCP' },
    });
  });

  const conflict = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/operations/task_update' &&
    response.request().method() === 'POST');
  await dialog.getByRole('button', { name: /^Сохранить$/ }).click();
  expect((await conflict).status()).toBe(409);
  await expect(dialog.getByRole('alert')).toContainText('Конфликт:');
  await expect(description).toHaveValue('Несохранённый черновик администратора');
  await dialog.getByRole('button', { name: 'Обновить карточку' }).click();
  await dialog.getByText('Актуальные поля на сервере', { exact: true }).click();
  await expect(dialog.getByText('Изменение агента из MCP', { exact: true })).toBeVisible();
  await expect(description).toHaveValue('Несохранённый черновик администратора');

  const otherPage = await context.newPage();
  try {
    await openBoard(otherPage, project);
    const latest = await openCard(otherPage, task.title);
    await expect(latest.getByText('Изменение агента из MCP', { exact: true })).toBeVisible();
  } finally {
    await otherPage.close();
  }
});

test('protected criteria survive an agent edit and the browser flags an old review snapshot', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Критерии');
  const agent = await createAgent(request, url, project);
  const previousText = 'Сверить формат выгрузки';
  const newText = 'Сверить формат и заголовки выгрузки';
  const reason = 'На этой машине нет выходной выгрузки';
  const task = await createTask(request, url, project, 'Условия сдачи', {
    assignee_id: agent.id, criteria: [{ text: previousText }], out_of_scope: 'Импорт не требуется',
  });
  const scope = { project_id: project.id, task_id: task.id };
  const { terms } = await operation<{ terms: Terms }>(request, url, 'task_get', scope);
  const criterion = terms.criteria[0];
  let reviewed = task;

  await asAgent(url, agent, async mcp => {
    await mcp.expectError('task_terms_set', {
      ...scope, expected_version: task.version, criteria: [], out_of_scope: '',
    }, 'forbidden');
    const working = await mcp.call<Task>('task_move', {
      ...scope, expected_version: task.version, status: 'in_progress',
    });
    reviewed = await mcp.call<Task>('task_move', {
      ...scope, expected_version: working.version, status: 'review',
      results: [{ criterion_id: criterion.id, outcome: 'not_checked', note: reason }],
    });
  });

  await operation(request, url, 'task_terms_set', {
    ...scope, expected_version: reviewed.version,
    criteria: [{ id: criterion.id, text: newText }], out_of_scope: terms.out_of_scope,
  });

  await openBoard(page, project);
  const dialog = await openCard(page, task.title);
  await dialog.getByRole('tab', { name: 'Условия и проверка' }).click();
  await expect(dialog.getByText('Защищены управляющим проектом', { exact: true })).toBeVisible();
  await expect(dialog.getByText(newText, { exact: true })).toBeVisible();
  await dialog.getByRole('tab', { name: 'Контекст и история' }).click();
  const history = dialog.getByRole('region', { name: 'История и отчёты' });
  const transition = history.getByRole('listitem').filter({ hasText: 'В работе → На проверке' });
  await transition.getByText(/^Отчёт о проверке · редакция/).click();
  await expect(transition.getByText(/^Устаревший отчёт:/)).toBeVisible();
  await expect(transition.getByText(previousText, { exact: true })).toBeVisible();
  await expect(transition.getByText(reason, { exact: true })).toBeVisible();
});
