import { expect } from '@playwright/test';
import { test } from './russian.js';
import { createAgent, createProject, createTask, openBoard, openCard, operation, selectProject } from './tracker.js';

test('board and archive hide assignees by default and remember the display preference', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Видимость исполнителей');
  const otherProject = await createProject(request, url, 'Другая доска');
  const agent = await createAgent(request, url, project);
  const assigned = await createTask(request, url, project, 'Сверить отчёт', {
    assignee_id: agent.id, due_at: '2000-01-01T00:00:00Z',
  });
  const unassigned = await createTask(request, url, project, 'Обновить сводку');
  const archived = await createTask(request, url, project, 'Старый отчёт', { assignee_id: agent.id });
  await operation(request, url, 'task_archive', {
    project_id: project.id, task_id: archived.id, expected_version: archived.version, archived: true,
  });

  await openBoard(page, project);
  const board = page.getByRole('region', { name: 'Канбан-доска' });
  const card = (title: string) => board.getByRole('listitem').filter({
    has: page.getByRole('button', { name: title, exact: true }),
  });
  const assignedName = card(assigned.title).getByText(agent.name, { exact: true });
  const unassignedName = card(unassigned.title).getByText('Не назначен', { exact: true });
  const archivedName = card(archived.title).getByText(agent.name, { exact: true });
  const filter = page.getByRole('combobox', { name: 'Исполнитель', exact: true });
  const display = board.getByRole('button', { name: 'Вид', exact: true });
  const toggle = page.getByRole('menuitemcheckbox', { name: 'Показывать исполнителей' });
  async function expectToggle(checked: boolean) {
    await display.click();
    await expect(toggle).toHaveAttribute('aria-checked', String(checked));
    await page.keyboard.press('Escape');
  }
  async function toggleAssignees() {
    await display.click();
    await toggle.click();
  }
  async function expectFilter(visible: boolean) {
    await board.getByRole('button', { name: 'Фильтр' }).click();
    if (visible) await expect(filter).toBeVisible();
    else await expect(filter).toBeHidden();
    await page.keyboard.press('Escape');
  }
  await expect(card(assigned.title)).toBeVisible();
  await expect(card(unassigned.title)).toBeVisible();
  await expect(assignedName).toBeHidden();
  await expect(unassignedName).toBeHidden();
  await expectFilter(false);
  await expectToggle(false);
  await expect(card(assigned.title).getByText('Просрочено', { exact: true })).toBeVisible();
  await expect(card(unassigned.title).getByRole('button', { name: `Переместить задачу #${unassigned.number}` })).toBeVisible();

  const dialog = await openCard(page, assigned.title);
  await expect(dialog.getByText(agent.name, { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Закрыть карточку' }).click();

  const archiveView = board.getByRole('button', { name: 'Архив', exact: true });
  await archiveView.click();
  await expect(card(archived.title)).toBeVisible();
  await expect(archivedName).toBeHidden();
  await expectFilter(false);
  await toggleAssignees();
  await expect(archivedName).toBeVisible();
  await expectFilter(true);

  await board.getByRole('button', { name: 'Доска', exact: true }).click();
  await expectToggle(true);
  await expect(assignedName).toBeVisible();
  await expect(unassignedName).toBeVisible();

  await openBoard(page, project);
  await expectToggle(true);
  await expect(assignedName).toBeVisible();
  await expect(unassignedName).toBeVisible();

  await selectProject(page, otherProject.name);
  await expect(board.getByRole('heading', { name: otherProject.name })).toBeVisible();
  await expectToggle(true);
  await toggleAssignees();
  await openBoard(page, project);
  await expectToggle(false);
  await expect(card(assigned.title)).toBeVisible();
  await expect(assignedName).toBeHidden();
});

test('board filters by assignee, status, lateness and task title or number', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Фильтры');
  const agent = await createAgent(request, url, project);
  const overdue = 'Сверить локальный отчёт';
  const future = 'Подготовить черновик';
  const unassigned = 'Обновить сводку';
  const finished = 'Проверить старый отчёт';
  await createTask(request, url, project, overdue, {
    assignee_id: agent.id, due_at: '2000-01-01T00:00:00Z',
  });
  const futureTask = await createTask(request, url, project, future, {
    assignee_id: agent.id, due_at: '2100-01-01T00:00:00Z',
  });
  await createTask(request, url, project, unassigned, { due_at: '2000-01-01T00:00:00Z' });
  const finishedTask = await createTask(request, url, project, finished, {
    assignee_id: agent.id, due_at: '2000-01-01T00:00:00Z',
  });
  await operation(request, url, 'task_move', {
    project_id: project.id, task_id: finishedTask.id, expected_version: finishedTask.version, status: 'done',
  });

  await openBoard(page, project);
  const card = (title: string) => page.getByRole('button', { name: title, exact: true });
  for (const title of [overdue, future, unassigned, finished]) {
    await expect(card(title)).toBeVisible();
  }

  const display = page.getByRole('button', { name: 'Вид', exact: true });
  const filter = page.getByRole('button', { name: 'Фильтр', exact: true });
  async function toggleAssignees() {
    await display.click();
    await page.getByRole('menuitemcheckbox', { name: 'Показывать исполнителей' }).click();
  }
  await toggleAssignees();
  await filter.click();
  const assignee = page.getByRole('combobox', { name: 'Исполнитель', exact: true });
  await assignee.selectOption({ label: agent.name });
  await expect(card(unassigned)).toBeHidden();
  await expect(card(overdue)).toBeVisible();
  await expect(card(future)).toBeVisible();
  await expect(card(finished)).toBeVisible();

  const overdueOnly = page.getByRole('checkbox', { name: /просроч/i });
  await overdueOnly.check();
  await expect(card(overdue)).toBeVisible();
  await expect(card(future)).toBeHidden();
  await expect(card(finished)).toBeHidden();
  await overdueOnly.uncheck();
  await expect(card(finished)).toBeVisible();

  const status = page.getByRole('combobox', { name: /статус/i });
  await status.selectOption({ label: 'Готово' });
  await expect(card(finished)).toBeVisible();
  await expect(card(overdue)).toBeHidden();
  await status.selectOption({ label: 'К выполнению' });
  await expect(card(future)).toBeVisible();
  await expect(card(finished)).toBeHidden();
  await page.keyboard.press('Escape');

  const search = page.getByRole('searchbox', { name: 'Поиск задач' });
  await search.fill('ЛОКАЛЬНЫЙ');
  await search.press('Enter');
  await expect(card(overdue)).toBeVisible();
  await expect(card(future)).toBeHidden();
  await search.fill(String(futureTask.number));
  await search.press('Enter');
  await expect(card(future)).toBeVisible();
  await expect(card(overdue)).toBeHidden();

  await search.fill('сводку');
  await search.press('Enter');
  await filter.click();
  await overdueOnly.check();
  await expect(page.getByRole('heading', { name: 'Задачи не найдены' })).toBeVisible();
  await page.keyboard.press('Escape');
  await toggleAssignees();
  await filter.click();
  await expect(assignee).toBeHidden();
  await expect(search).toHaveValue('сводку');
  await expect(status).toHaveValue('todo');
  await expect(overdueOnly).toBeChecked();
  await expect(card(unassigned)).toBeVisible();
  await page.keyboard.press('Escape');
  await toggleAssignees();
  await filter.click();
  await expect(assignee).toHaveValue('');
  await expect(card(unassigned)).toBeVisible();
});

test('keyboard card menu moves a task without opening its editor', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Клавиатура');
  const task = await createTask(request, url, project, 'Перенос без мыши');
  await openBoard(page, project);
  const todo = page.getByRole('region', { name: 'К выполнению', exact: true });
  const working = page.getByRole('region', { name: 'В работе', exact: true });
  const card = page.getByRole('button', { name: task.title, exact: true });
  await expect(todo.getByRole('button', { name: task.title, exact: true })).toBeVisible();
  const menu = todo.getByRole('button', { name: `Переместить задачу #${task.number}` });
  await menu.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'В работе' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  await menu.press('Enter');
  const move = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/operations/task_move' &&
    response.request().method() === 'POST');
  await page.keyboard.press('Enter');
  expect((await move).ok()).toBe(true);
  await expect(working.getByRole('button', { name: task.title, exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await openBoard(page, project);
  await expect(working.getByRole('button', { name: task.title, exact: true })).toBeVisible();
  await expect(card).toHaveCount(1);
  const reopened = await openCard(page, task.title);
  await expect(reopened.getByRole('combobox', { name: /статус/i })).toHaveValue('in_progress');
});

test('long Cyrillic titles wrap within the card and columns scroll within the mobile board', async ({ page, request, baseURL }) => {
  await page.setViewportSize({ width: 375, height: 780 });
  const url = baseURL!;
  const project = await createProject(request, url, 'Мобильная доска');
  const title = `Проверить перенос заголовка ${'ДлинноеИмя'.repeat(14)}`;
  await createTask(request, url, project, title);
  await openBoard(page, project);
  const taskTitle = page.getByRole('button', { name: title, exact: true });
  const card = page.getByRole('listitem').filter({ has: taskTitle });
  await expect(taskTitle).toBeVisible();
  expect((await card.boundingBox())!.y).toBeLessThanOrEqual(255);
  expect(await taskTitle.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
  await expect(page.getByRole('button', { name: 'Открыть навигацию' })).toBeVisible();
  const scroll = page.getByTestId('board-scroll');
  expect(await scroll.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  await scroll.evaluate(element => { element.scrollLeft = element.scrollWidth; });
  await expect(page.getByRole('region', { name: 'Готово', exact: true })).toBeInViewport();
});

test('a board card visibly shows the localized deadline including year and time', async ({ page, request, baseURL }) => {
  await page.setViewportSize({ width: 375, height: 780 });
  const url = baseURL!;
  const project = await createProject(request, url, 'Сроки задач');
  const due = '2099-02-27T18:37:00.000Z';
  const task = await createTask(request, url, project, 'Задача со сроком', { due_at: due });
  await openBoard(page, project);

  const card = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: task.title, exact: true }) });
  const deadline = card.getByText(/27 февр\. 2099 г\., 18:37/);
  await expect(deadline).toBeInViewport();
  await expect(deadline).toHaveAttribute('datetime', due);
});

test('a maximum-length project name leaves usable board space in landscape', async ({ page, request, baseURL }) => {
  await page.setViewportSize({ width: 667, height: 320 });
  const url = baseURL!;
  const name = 'Ш'.repeat(200);
  const project = await operation<{ id: string; name: string }>(request, url, 'project_create', {
    name, request_id: crypto.randomUUID(),
  });
  const task = await createTask(request, url, project, 'Задача видна в альбомной ориентации');
  await openBoard(page, project);

  const scroll = page.getByTestId('board-scroll');
  const visibleHeight = await scroll.evaluate(element => {
    const { top, bottom } = element.getBoundingClientRect();
    return Math.min(bottom, window.innerHeight) - Math.max(top, 0);
  });
  expect(visibleHeight).toBeGreaterThanOrEqual(120);
  await expect(page.getByRole('button', { name: task.title, exact: true })).toBeInViewport();
});
