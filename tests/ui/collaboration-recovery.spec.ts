import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { test } from './russian.js';
import { createProject, createTask, openBoard, openCard, operation } from './tracker.js';

async function openDiscussion(page: Page, request: APIRequestContext, url: string, initial: string[] = []) {
  const project = await createProject(request, url, 'Восстановление обсуждения');
  const task = await createTask(request, url, project, 'Карточка с обсуждением');
  const scope = { project_id: project.id, task_id: task.id };
  const add = (body: string) => operation(request, url, 'comment_add', { ...scope, request_id: randomUUID(), body });
  for (const body of initial) await add(body);

  await openBoard(page, project);
  const card = await openCard(page, task.title);
  await card.getByRole('tab', { name: 'Обсуждение и файлы' }).click();
  const discussion = card.getByRole('region', { name: 'Обсуждение' });
  await expect(discussion.getByRole('button', { name: 'Обновить комментарии' })).toBeEnabled();
  const draft = discussion.getByRole('textbox', { name: 'Комментарий' });
  return {
    card, scope, add, discussion, draft,
    entries: discussion.locator('.task-panels-timeline .task-panels-text'),
    async post(body: string) {
      await draft.fill(body);
      await discussion.getByRole('button', { name: 'Отправить комментарий' }).click();
      await expect(discussion.getByText('Комментарий опубликован.')).toBeVisible();
    },
  };
}

test('posting reconciles an intervening comment in server order', async ({ page, request, baseURL }) => {
  const { add, entries, post } = await openDiscussion(page, request, baseURL!, ['Первый комментарий']);
  await expect(entries).toHaveText(['Первый комментарий']);
  await add('Комментарий из другого сеанса');
  await post('Мой новый комментарий');
  await expect(entries).toHaveText(['Первый комментарий', 'Комментарий из другого сеанса', 'Мой новый комментарий']);
});

test('posting fetches through a later page and preserves pagination after it', async ({ page, request, baseURL }) => {
  const initial = Array.from({ length: 101 }, (_, index) => `Комментарий ${index + 1}`);
  const { add, discussion, entries, post } = await openDiscussion(page, request, baseURL!, initial);
  const more = discussion.getByRole('button', { name: 'Показать ещё' });
  await more.click();
  await expect(entries).toHaveText(initial.slice(0, 100));
  await page.route('**/api/v1/operations/comment_add', async route => {
    const response = await route.fetch();
    if (response.ok()) {
      for (let index = 1; index <= 50; index++) await add(`Поздний комментарий ${index}`);
    }
    await route.fulfill({ response });
  });
  await post('Комментарий после двух страниц');
  const throughPost = [...initial, 'Комментарий после двух страниц',
    ...Array.from({ length: 48 }, (_, index) => `Поздний комментарий ${index + 1}`)];
  await expect(entries).toHaveText(throughPost);
  await more.click();
  await expect(entries).toHaveText([...throughPost, 'Поздний комментарий 49', 'Поздний комментарий 50']);
});

test('retrying a failed history reconciliation preserves the next draft', async ({ page, request, baseURL }) => {
  const { add, discussion, draft, entries, post } = await openDiscussion(page, request, baseURL!, ['Первый комментарий']);
  await add('Комментарий из другого сеанса');
  await page.route('**/api/v1/operations/comments_list', route => route.abort(), { times: 1 });
  await post('Уже опубликованный комментарий');
  await expect(draft).toBeEmpty();
  await expect(discussion.locator('form').getByRole('alert')).toHaveCount(0);
  await draft.fill('Следующий черновик');
  const retry = discussion.getByRole('button', { name: 'Повторить загрузку' });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(entries).toHaveText(['Первый комментарий', 'Комментарий из другого сеанса', 'Уже опубликованный комментарий']);
  await expect(draft).toHaveValue('Следующий черновик');
});

for (const lifecycle of ['completion', 'archive'] as const) {
  test(`a mounted reminder editor is cleared after ${lifecycle} and reopening`, async ({ page, request, baseURL }) => {
    const url = baseURL!;
    const { card, scope } = await openDiscussion(page, request, url);
    const { id, role } = await operation<{ id: string; role: string }>(request, url, 'identity_get');
    await operation(request, url, 'reminder_set', {
      ...scope, recipient: { id, role }, text: 'Действующее напоминание',
      due_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(), request_id: randomUUID(),
    });
    const reminders = card.getByRole('region', { name: 'Напоминания' });
    await reminders.getByRole('button', { name: 'Обновить напоминания' }).click();
    await reminders.getByRole('button', { name: 'Изменить', exact: true }).click();
    const draft = reminders.getByRole('textbox', { name: 'Текст напоминания' });
    await draft.fill('Черновик отменённого напоминания');

    const discussion = card.getByRole('tab', { name: 'Обсуждение и файлы' });
    if (lifecycle === 'completion') {
      const details = card.getByRole('tab', { name: 'Детали' });
      const status = card.getByRole('combobox', { name: 'Статус' });
      const move = card.getByRole('button', { name: 'Изменить статус' });
      await details.click();
      await status.selectOption('done');
      await move.click();
      await expect(card.getByText('Статус изменён.', { exact: true })).toBeVisible();
      await discussion.click();
      await expect(draft).toBeHidden();
      await expect(reminders.getByText('Отменено', { exact: true })).toBeVisible();
      await details.click();
      await status.selectOption('todo');
      await move.click();
      await expect(card.getByText('Статус изменён.', { exact: true })).toBeVisible();
    } else {
      const actions = card.getByRole('button', { name: 'Действия с задачей' });
      await actions.click();
      await page.getByRole('menuitem', { name: 'В архив' }).click();
      await expect(card.getByText('Задача в архиве.', { exact: true })).toBeVisible();
      await expect(reminders.getByText('Отменено', { exact: true })).toBeVisible();
      await actions.click();
      await page.getByRole('menuitem', { name: 'Восстановить' }).click();
      await expect(card.getByText('Задача восстановлена.', { exact: true })).toBeVisible();
    }
    await discussion.click();
    await expect(reminders.getByText('Отменено', { exact: true })).toBeVisible();
    await expect(draft).toHaveCount(0);
    await expect(reminders.getByRole('button', { name: 'Создать напоминание' })).toBeEnabled();
    await card.getByRole('button', { name: 'Закрыть карточку' }).click();
    await expect(card).toBeHidden();
  });
}

test('a failed lifecycle refresh cannot paginate from stale scheduled reminders', async ({ page, request, baseURL }) => {
  const url = baseURL!;
  const { card, scope } = await openDiscussion(page, request, url);
  const { id, role } = await operation<{ id: string; role: string }>(request, url, 'identity_get');
  const due_at = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  for (let index = 1; index <= 51; index++) {
    await operation(request, url, 'reminder_set', {
      ...scope, recipient: { id, role }, text: `Напоминание ${index}`, due_at, request_id: randomUUID(),
    });
  }

  const reminders = card.getByRole('region', { name: 'Напоминания' });
  const more = reminders.getByRole('button', { name: 'Показать ещё' });
  const retry = reminders.getByRole('button', { name: 'Повторить загрузку' });
  const edits = reminders.getByRole('button', { name: 'Изменить', exact: true });
  await reminders.getByRole('button', { name: 'Обновить напоминания' }).click();
  await expect(more).toBeEnabled();
  await expect(edits.first()).toBeEnabled();

  await page.route('**/api/v1/operations/reminders_list', route => route.abort(), { times: 2 });
  const actions = card.getByRole('button', { name: 'Действия с задачей' });
  await actions.click();
  await page.getByRole('menuitem', { name: 'В архив' }).click();
  await expect(card.getByText('Задача в архиве.', { exact: true })).toBeVisible();
  await expect(retry).toBeVisible();

  await actions.click();
  await page.getByRole('menuitem', { name: 'Восстановить' }).click();
  await expect(card.getByText('Задача восстановлена.', { exact: true })).toBeVisible();
  await expect(retry).toBeVisible();

  // Before the fix, this cursor still belongs to the original scheduled page.
  if (await more.isVisible() && await more.isEnabled()) {
    await more.click();
    await expect(reminders.getByText('Отменено', { exact: true })).toBeVisible();
  }
  await expect(edits).toHaveCount(0);
  await expect(more).toBeHidden();
  await retry.click();
  await expect(reminders.getByText('Отменено', { exact: true })).toHaveCount(50);
  await more.click();
  await expect(reminders.getByText('Отменено', { exact: true })).toHaveCount(51);
  await expect(edits).toHaveCount(0);
});
