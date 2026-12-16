import { randomUUID } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import { test } from './russian.js';
import { asAgent, createAgent, createProject, createTask, openBoard, operation } from './tracker.js';

type Event = { id: string; source_id: string; ack_at: string | null };

async function inbox(page: Page) {
  await page.getByRole('link', { name: 'Входящие', exact: true }).click();
  return page.getByRole('region', { name: 'Входящие' });
}

test('an agent acknowledgement remains visible in delivery history without closing the task', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Подтверждения');
  const agent = await createAgent(request, url, project);
  const task = await createTask(request, url, project, 'Карточка с замечанием', { assignee_id: agent.id });
  const scope = { project_id: project.id, task_id: task.id };
  const note = 'Проверь номер строки в отчёте';
  const comment = await operation<{ id: string }>(request, url, 'comment_add', {
    ...scope, request_id: randomUUID(), body: note,
  });

  await openBoard(page, project);
  const view = await inbox(page);
  const controls = view.getByRole('group', { name: 'Управление входящими' });
  const recipient = controls.getByRole('combobox', { name: 'Получатель' });
  await recipient.selectOption({ label: agent.name });
  await expect(controls.getByRole('status')).toContainText('Показано событий:');
  const event = view.getByRole('listitem').filter({ hasText: note });
  await expect(event.getByText('Не прочитано', { exact: true })).toBeVisible();
  await expect(event.getByRole('button', { name: 'Отметить прочитанным' })).toHaveCount(0);

  let acknowledgedAt: string | null = null;
  await asAgent(url, agent, async mcp => {
    const { items } = await mcp.call<{ items: Event[] }>('inbox_list', { project_id: project.id });
    const commentEvent = items.find(item => item.source_id === comment.id);
    expect(commentEvent).toMatchObject({ ack_at: null });
    const confirmed = await mcp.call<{ items: Event[] }>('inbox_ack', {
      project_id: project.id, event_ids: [commentEvent!.id],
    });
    acknowledgedAt = confirmed.items[0].ack_at;
  });
  expect(acknowledgedAt).toBeTruthy();

  await controls.getByRole('button', { name: 'Обновить', exact: true }).click();
  await expect(event).toHaveCount(0);
  await view.getByRole('combobox', { name: 'Показать' }).selectOption({ label: 'Все события' });
  const acknowledgement = event.locator('span').filter({ hasText: /^Прочитано:/ });
  await expect(acknowledgement).toBeVisible();
  await expect(acknowledgement.locator('time')).toHaveAttribute('datetime', acknowledgedAt!);
  await expect(view.getByRole('button', { name: 'Отметить прочитанным' })).toHaveCount(0);

  await event.getByRole('button', { name: /^Открыть задачу/ }).click();
  const dialog = page.getByRole('dialog', { name: task.title });
  await expect(dialog.getByRole('tab', { name: 'Обсуждение и файлы' })).toHaveAttribute('aria-selected', 'true');
  await dialog.getByRole('tab', { name: 'Детали', exact: true }).click();
  await expect(dialog.getByRole('combobox', { name: /статус/i })).toHaveValue('todo');
});

test('reading personal inbox does not acknowledge an agent comment', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const project = await createProject(request, url, 'Личные входящие');
  const agent = await createAgent(request, url, project);
  const task = await createTask(request, url, project, 'Задача с ответом', { assignee_id: agent.id });
  const note = 'Результат сверки готов';
  await asAgent(url, agent, async mcp => {
    await mcp.call('comment_add', {
      project_id: project.id, task_id: task.id, request_id: randomUUID(), body: note,
    });
  });

  await openBoard(page, project);
  const view = await inbox(page);
  const event = view.getByRole('listitem').filter({ hasText: note });
  await expect(event.getByText('Не прочитано', { exact: true })).toBeVisible();
  await view.getByRole('button', { name: 'Обновить', exact: true }).click();
  await expect(event.getByText('Не прочитано', { exact: true })).toBeVisible();
  await event.getByRole('button', { name: 'Отметить прочитанным' }).click();
  await expect(event).toHaveCount(0);

  await openBoard(page, project);
  await inbox(page);
  await expect(view.getByText('Нет непрочитанных событий')).toBeVisible();
  await view.getByRole('combobox', { name: 'Показать' }).selectOption({ label: 'Все события' });
  await expect(event.getByText(/^Прочитано:/)).toBeVisible();
});
