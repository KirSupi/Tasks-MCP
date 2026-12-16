import { expect } from '@playwright/test';
import { test } from './russian.js';
import { createAgent, createProject, createTask, openBoard, openCard, operation } from './tracker.js';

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

  const assignee = page.getByRole('combobox', { name: /исполнитель/i });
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

  const search = page.getByRole('searchbox', { name: 'Поиск задач' });
  await search.fill('ЛОКАЛЬНЫЙ');
  await search.press('Enter');
  await expect(card(overdue)).toBeVisible();
  await expect(card(future)).toBeHidden();
  await search.fill(String(futureTask.number));
  await search.press('Enter');
  await expect(card(future)).toBeVisible();
  await expect(card(overdue)).toBeHidden();
});

test('keyboard status control persists a move after reload', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Клавиатура');
  const task = await createTask(request, url, project, 'Перенос без мыши');
  await openBoard(page, project);
  const todo = page.getByRole('region', { name: 'К выполнению', exact: true });
  const working = page.getByRole('region', { name: 'В работе', exact: true });
  const card = page.getByRole('button', { name: task.title, exact: true });
  await expect(todo.getByRole('button', { name: task.title, exact: true })).toBeVisible();
  const status = todo.getByRole('combobox', { name: `Переместить задачу #${task.number}` });
  const move = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/operations/task_move' &&
    response.request().method() === 'POST');
  await status.press('ArrowDown');
  expect((await move).ok()).toBe(true);
  await expect(working.getByRole('button', { name: task.title, exact: true })).toBeVisible();
  await openBoard(page, project);
  await expect(working.getByRole('button', { name: task.title, exact: true })).toBeVisible();
  await expect(card).toHaveCount(1);
  const reopened = await openCard(page, task.title);
  await expect(reopened.getByRole('combobox', { name: /статус/i })).toHaveValue('in_progress');
});
