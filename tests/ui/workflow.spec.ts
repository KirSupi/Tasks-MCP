import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect } from '@playwright/test';
import { test } from './russian.js';
import { asAgent, expectCurrentProject, openCard, operation, type Task } from './tracker.js';

type InboxEvent = { id: string; kind: string; task_id: string; ack_at: string | null; file_ids: string[] };
type TaskDetails = { task: Task & { description: string }; files: { id: string; name: string }[] };

test('browser and MCP complete one task without losing files, comments or transition history', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const suffix = randomUUID().slice(0, 8);
  const projectName = `Поставка ${suffix}`;
  const agentName = `Исполнитель ${suffix}`;
  const title = 'Сверить контрольный файл';
  const description = 'Проверить содержимое вложения';
  const result = 'Контрольный файл совпадает';
  const feedback = 'Проверь дополнительный пример';
  const source = Buffer.from([0, 1, 0xFF, 0x80, 0x0A]);
  const example = Buffer.from([0xEF, 0xBB, 0xBF, 42]);

  await page.goto('/');
  await page.getByRole('button', { name: 'Добавить проект', exact: true }).click();
  const projectForm = page.getByRole('dialog');
  await projectForm.getByLabel('Название проекта').fill(projectName);
  await projectForm.getByRole('button', { name: 'Создать проект' }).click();
  await expectCurrentProject(page, projectName);
  const { items: projects } = await operation<{ items: { id: string; name: string }[] }>(request, url, 'projects_list', {});
  const projectId = projects.find(project => project.name === projectName)!.id;

  await page.getByRole('link', { name: 'ИИ-агенты', exact: true }).click();
  await page.getByLabel('Имя агента').fill(agentName);
  await page.getByRole('button', { name: 'Создать агента' }).click();
  const agentRow = page.getByRole('listitem').filter({ hasText: agentName });
  await expect(agentRow).toBeVisible();
  const agentId = await agentRow.locator('code').innerText();
  await agentRow.getByRole('button', { name: 'Настроить доступ' }).click();
  await agentRow.getByRole('checkbox', { name: projectName, exact: true }).check();
  await agentRow.getByRole('button', { name: 'Сохранить доступ' }).click();
  await expect(agentRow.getByRole('button', { name: 'Настроить доступ' })).toBeVisible();
  await expect(agentRow.getByText(projectName, { exact: true })).toBeVisible();

  await page.getByRole('link', { name: 'Доска', exact: true }).click();
  await page.getByRole('button', { name: 'Новая задача', exact: true }).click();
  const create = page.getByRole('dialog', { name: 'Новая задача' });
  await create.getByRole('textbox', { name: 'Заголовок', exact: true }).fill(title);
  await create.getByRole('textbox', { name: 'Описание', exact: true }).fill(description);
  await create.getByRole('button', { name: 'Исполнитель: Не назначен', exact: true }).click();
  await page.getByRole('group', { name: 'ИИ-агенты' }).getByRole('button', { name: new RegExp(agentName) }).click();
  await create.getByRole('button', { name: 'Создать задачу' }).click();
  const card = page.getByRole('dialog', { name: title });
  const files = card.getByRole('region', { name: 'Файлы задачи' });
  const taskChooser = page.waitForEvent('filechooser');
  await files.getByRole('button', { name: 'Выбрать файлы', exact: true }).press('Enter');
  await (await taskChooser).setFiles({
    name: 'source.bin', mimeType: 'application/octet-stream', buffer: source,
  });
  await expect(files.getByRole('status').filter({ hasText: 'Выбрано файлов: 1' })).toBeVisible();
  await expect(files.getByRole('button', { name: 'Убрать source.bin' })).toBeVisible();
  await files.getByRole('button', { name: 'Прикрепить к задаче' }).click();
  const download = page.waitForEvent('download');
  await files.getByRole('button', { name: 'Скачать source.bin' }).click();
  const downloaded = await download;
  expect(downloaded.suggestedFilename()).toBe('source.bin');
  expect(await readFile((await downloaded.path())!)).toEqual(source);
  await card.getByRole('button', { name: 'Закрыть карточку' }).click();

  const agent = { id: agentId, name: agentName };
  let taskId = '';
  await asAgent(url, agent, async mcp => {
    const { items } = await mcp.call<{ items: InboxEvent[] }>('inbox_list', { project_id: projectId });
    expect(items.map(item => item.kind)).toEqual(['assigned']);
    const assigned = items[0];
    taskId = assigned.task_id;
    const scope = { project_id: projectId, task_id: taskId };
    const { task, files: attachments } = await mcp.call<TaskDetails>('task_get', scope);
    expect(task).toMatchObject({ title, description, status: 'todo' });
    expect(attachments.map(file => file.name)).toEqual(['source.bin']);
    const content = await mcp.call<{ data_base64: string; next_offset: number | null }>('file_read', {
      project_id: projectId, file_id: attachments[0].id,
    });
    expect(content).toMatchObject({ data_base64: source.toString('base64'), next_offset: null });
    await mcp.call('inbox_ack', { project_id: projectId, event_ids: [assigned.id] });
    const working = await mcp.call<Task>('task_move', { ...scope, expected_version: task.version, status: 'in_progress' });
    await mcp.call('comment_add', { ...scope, request_id: randomUUID(), body: result });
    await mcp.call('task_move', { ...scope, expected_version: working.version, status: 'review' });
  });

  await page.getByRole('button', { name: /Личная учётная запись/ }).click();
  await page.getByRole('menuitem', { name: 'Обновить пространство' }).click();
  await expect(page.getByRole('region', { name: 'На проверке', exact: true }).getByRole('button', { name: title })).toBeVisible();
  const reopened = await openCard(page, title);
  await reopened.getByRole('tab', { name: 'Обсуждение и файлы' }).click();
  const discussion = reopened.getByRole('region', { name: 'Обсуждение' });
  await expect(discussion.getByText(result, { exact: true })).toBeVisible();
  await discussion.getByLabel('Комментарий', { exact: true }).fill(feedback);
  const commentChooser = page.waitForEvent('filechooser');
  await discussion.getByRole('button', { name: 'Выбрать файлы', exact: true }).click();
  await (await commentChooser).setFiles({
    name: 'example.bin', mimeType: 'application/octet-stream', buffer: example,
  });
  await expect(discussion.getByRole('status').filter({ hasText: 'Выбрано файлов: 1' })).toBeVisible();
  await expect(discussion.getByRole('button', { name: 'Убрать example.bin' })).toBeVisible();
  await discussion.getByRole('button', { name: 'Отправить комментарий' }).click();
  await expect(discussion.getByRole('button', { name: 'Скачать example.bin' })).toBeVisible();

  await asAgent(url, agent, async mcp => {
    const { items } = await mcp.call<{ items: InboxEvent[] }>('inbox_list', { project_id: projectId });
    expect(items).toEqual([expect.objectContaining({
      kind: 'admin_comment', task_id: taskId, ack_at: null, file_ids: [expect.any(String)],
    })]);
    const { data_base64 } = await mcp.call<{ data_base64: string }>('file_read', {
      project_id: projectId, file_id: items[0].file_ids[0],
    });
    expect(data_base64).toBe(example.toString('base64'));
    await mcp.call('inbox_ack', { project_id: projectId, event_ids: [items[0].id] });
  });

  await reopened.getByRole('tab', { name: 'Детали', exact: true }).click();
  const status = reopened.getByRole('combobox', { name: 'Статус' });
  await expect(status).toHaveValue('review');
  await status.selectOption('done');
  const closeTask = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/operations/task_move' &&
    response.request().method() === 'POST');
  await reopened.getByRole('button', { name: 'Изменить статус' }).click();
  expect((await closeTask).ok()).toBe(true);
  await reopened.getByRole('tab', { name: 'Контекст и история' }).click();
  const history = reopened.getByRole('region', { name: 'История и отчёты' });
  const timeline = history.getByRole('list').getByRole('listitem');
  const expectedTransitions = [
    { label: 'Создана · К выполнению', author: 'Local admin' },
    { label: 'К выполнению → В работе', author: agentName },
    { label: 'В работе → На проверке', author: agentName },
    { label: 'На проверке → Готово', author: 'Local admin' },
  ];
  await expect(timeline).toHaveCount(expectedTransitions.length);
  for (const [index, expected] of expectedTransitions.entries()) {
    const transition = timeline.nth(index);
    const label = transition.getByText(expected.label, { exact: true });
    await expect(label).toBeVisible();
    await expect(transition).toContainText(expected.author);
    await expect(label.locator('..').locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T.*Z$/);
  }
});
