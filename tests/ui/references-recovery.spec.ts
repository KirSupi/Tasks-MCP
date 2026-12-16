import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import type { TaskDetails } from '../../src/contracts.js';
import { test } from './russian.js';
import { asAgent, createAgent, createProject, createTask, openBoard, openCard } from './tracker.js';

function localReference(directory: string, name: string) {
  const repo = join(directory, name);
  const worktree = join(directory, `${name}-worktree`);
  const branch = `review/${name}`;
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  git('init', '--quiet', repo);
  git('-C', repo, '-c', 'user.name=Git fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--quiet', '--allow-empty', '-m', `Initial ${name} commit`);
  git('-C', repo, 'worktree', 'add', '--quiet', '-b', branch, worktree);
  expect(git('-C', worktree, 'remote')).toBe('');
  return { repo, worktree, branch, commit: git('-C', worktree, 'rev-parse', 'HEAD') };
}

test('local Git references without a remote are visible in the task card and MCP', async ({ page, request, baseURL }, testInfo) => {
  const url = baseURL!;
  const first = localReference(testInfo.outputDir, 'billing');
  const second = localReference(testInfo.outputDir, 'receipts');
  const project = await createProject(request, url, 'Локальные репозитории');
  const agent = await createAgent(request, url, project);
  const task = await createTask(request, url, project, 'Проверка локальных привязок', { assignee_id: agent.id });
  const scope = { project_id: project.id, task_id: task.id };

  await asAgent(url, agent, async mcp => {
    await mcp.call('code_ref_add', { ...scope, ...first, request_id: randomUUID() });
  });

  await openBoard(page, project);
  const card = await openCard(page, task.title);
  await card.getByRole('tab', { name: 'Контекст и история' }).click();
  const references = card.getByRole('region', { name: 'Привязки к Git' });
  const entries = references.getByRole('listitem');
  await expect(entries.getByRole('textbox', { name: 'Репозиторий', exact: true })).toHaveValue(first.repo);
  await references.getByRole('button', { name: 'Добавить привязку' }).click();
  const form = references.locator('form');
  await form.getByRole('textbox', { name: 'Репозиторий' }).fill(second.repo);
  await form.getByRole('textbox', { name: 'Ветка' }).fill(second.branch);
  await form.getByRole('textbox', { name: 'Рабочая копия' }).fill(second.worktree);
  await form.getByRole('textbox', { name: 'Коммит' }).fill(second.commit);
  await expect(form.getByRole('textbox', { name: 'Ссылка на изменения' })).toBeEmpty();
  await form.getByRole('button', { name: 'Сохранить привязку' }).click();

  await expect(entries).toHaveCount(2);
  for (const [index, reference] of [first, second].entries()) {
    const entry = entries.nth(index);
    for (const [name, value] of [
      ['Репозиторий', reference.repo], ['Ветка', reference.branch],
      ['Рабочая копия', reference.worktree], ['Коммит', reference.commit],
    ]) {
      const field = entry.getByRole('textbox', { name, exact: true });
      await expect(field).toBeVisible();
      await expect(field).toHaveValue(value);
    }
    await expect(entry.getByRole('link')).toHaveCount(0);
  }

  await asAgent(url, agent, async mcp => {
    const { code_refs } = await mcp.call<TaskDetails>('task_get', scope);
    expect(code_refs).toMatchObject([
      { ...first, task_id: task.id, change_url: null },
      { ...second, task_id: task.id, change_url: null },
    ]);
  });
});
