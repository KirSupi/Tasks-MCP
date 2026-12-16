import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { test } from './russian.js';
import { asAgent, createAgent, createProject, createTask, openBoard, openCard, operation, type Task } from './tracker.js';

test('inbox locates the exact comment on a later page and leaves the event unread', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Переход к комментарию');
  const agent = await createAgent(request, url, project);
  const task = await createTask(request, url, project, 'Задача с обсуждением', { assignee_id: agent.id });
  const scope = { project_id: project.id, task_id: task.id };
  const note = 'Проверка завершена';

  await operation(request, url, 'comment_add', { ...scope, request_id: randomUUID(), body: note });
  // Fill the first API page. The first comment deliberately has identical text.
  for (let index = 1; index < 50; index++) {
    await operation(request, url, 'comment_add', { ...scope, request_id: randomUUID(), body: `Комментарий ${index}` });
  }
  await asAgent(url, agent, async mcp => {
    await mcp.call('comment_add', { ...scope, request_id: randomUUID(), body: note });
  });

  await openBoard(page, project);
  await page.getByRole('link', { name: 'Входящие', exact: true }).click();
  const inbox = page.getByRole('region', { name: 'Входящие' });
  const event = inbox.getByRole('listitem').filter({ hasText: note });
  await event.getByRole('button', { name: /^Открыть задачу/ }).click();
  const dialog = page.getByRole('dialog', { name: task.title });
  await expect(dialog.getByRole('tab', { name: 'Обсуждение и файлы' })).toHaveAttribute('aria-selected', 'true');
  const comments = dialog.getByRole('region', { name: 'Обсуждение' }).getByRole('listitem').filter({ hasText: note });
  await expect(comments).toHaveCount(2);
  await expect(comments.first()).not.toBeFocused();
  await expect(comments.last()).toBeFocused();
  await expect(comments.last()).toBeInViewport();

  await page.keyboard.press('Escape');
  await expect(event.getByText('Не прочитано', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Доска', exact: true }).click();
  const ordinaryCard = await openCard(page, task.title);
  await expect(ordinaryCard.getByRole('tab', { name: 'Детали' })).toHaveAttribute('aria-selected', 'true');
});

test('inbox opens the review event at its history transition', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Переход к проверке');
  const agent = await createAgent(request, url, project);
  const task = await createTask(request, url, project, 'Задача для проверки', { assignee_id: agent.id });
  const scope = { project_id: project.id, task_id: task.id };
  await asAgent(url, agent, async mcp => {
    const working = await mcp.call<Task>('task_move', { ...scope, expected_version: task.version, status: 'in_progress' });
    await mcp.call('task_move', { ...scope, expected_version: working.version, status: 'review' });
  });

  await openBoard(page, project);
  await page.getByRole('link', { name: 'Входящие', exact: true }).click();
  const event = page.getByRole('region', { name: 'Входящие' }).getByRole('listitem')
    .filter({ hasText: 'Задача передана на проверку' });
  await event.getByRole('button', { name: /^Открыть задачу/ }).click();
  const dialog = page.getByRole('dialog', { name: task.title });
  await expect(dialog.getByRole('tab', { name: 'Контекст и история' })).toHaveAttribute('aria-selected', 'true');
  const history = dialog.getByRole('region', { name: 'История и отчёты' });
  await expect(history.getByRole('listitem').filter({ hasText: 'В работе → На проверке' })).toBeFocused();
});
