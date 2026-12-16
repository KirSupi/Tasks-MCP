import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import express from 'express';
import { expect, test as base, type APIRequestContext, type Page } from '@playwright/test';
import { openStore } from '../../src/db.js';
import { createApp } from '../../src/http.js';
import type { OperationResult } from '../../src/contracts.js';
import { asAgent, createProject, createTask, operation } from './tracker.js';

const test = base.extend<{ teamData: Awaited<ReturnType<typeof seed>> }>({
  baseURL: async ({}, use) => {
    const store = openStore(':memory:');
    const app = createApp(store);
    app.use(express.static(join(import.meta.dirname, '../../dist/web')));
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No loopback port available');
      await use(`http://127.0.0.1:${address.port}`);
    } finally {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      await app.close();
      server.closeAllConnections();
      await closed;
      store.close();
    }
  },
  teamData: async ({ request, baseURL }, use) => { await use(await seed(request, baseURL!)); },
});
test.use({ locale: 'en-US' });

async function seed(request: APIRequestContext, baseURL: string) {
  const admin = await operation<OperationResult<'identity_get'>>(request, baseURL!, 'identity_get');
  const { secret: adminKey } = await operation<OperationResult<'key_create'>>(request, baseURL!, 'key_create', {
    owner: { id: admin.id, role: 'admin' }, name: 'Synthetic admin',
  });
  await operation(request, baseURL!, 'auth_set', { enabled: true, admin_key: adminKey });
  async function signIn(secret: string) {
    const response = await request.post('/api/v1/session', {
      headers: { Origin: baseURL!, Authorization: `Bearer ${secret}` },
    });
    if (!response.ok()) throw new Error(`Fixture sign-in failed: HTTP ${response.status()}`);
  }
  await signIn(adminKey);
  const alice = await operation<OperationResult<'person_create'>>(request, baseURL!, 'person_create', { name: 'Alice Reed' });
  const bob = await operation<OperationResult<'person_create'>>(request, baseURL!, 'person_create', { name: 'Bob Vale' });
  await createProject(request, baseURL!, 'Admin private');
  await signIn(alice.key.secret);
  const team = await operation<OperationResult<'project_create'>>(request, baseURL!, 'project_create', {
    name: 'Studio planning', request_id: randomUUID(),
  });
  const work = await createTask(request, baseURL!, team, 'Prepare the launch brief');
  const agent = await operation<OperationResult<'agent_create'>>(request, baseURL!, 'agent_create', {
    name: 'Studio bot', request_id: randomUUID(),
  });
  await operation(request, baseURL!, 'agent_access_set', { agent_id: agent.id, project_ids: [team.id] });
  await operation(request, baseURL!, 'project_member_set', { project_id: team.id, person_id: bob.person.id, enabled: true });
  await operation(request, baseURL!, 'task_update', {
    project_id: team.id, task_id: work.id, expected_version: work.version,
    patch: { assignee_id: bob.person.id },
  });
  return { adminKey, alice, bob, team, work, agent };
}

async function login(page: Page, secret: string, first = true) {
  if (first) await page.goto('/');
  await page.locator('input[type=password]').fill(secret);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Projects', exact: true })).toBeVisible();
}

async function signOut(page: Page) {
  await page.getByRole('button', { name: /Personal account/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
}

test('sign-in switches accounts, exposes my ID and keeps private projects out of view @accounts', async ({ page, teamData: { adminKey, alice, team } }) => {
  await login(page, adminKey);
  await page.getByRole('link', { name: 'People', exact: true }).click();
  await expect(page.getByText('Alice Reed', { exact: true })).toBeVisible();
  await signOut(page);
  await expect(page.getByLabel('Personal key')).toBeVisible();
  await login(page, alice.key.secret, false);
  await page.getByRole('link', { name: 'People', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Copy my ID' })).toBeVisible();
  await expect(page.getByText(alice.person.id, { exact: true })).toBeVisible();
  await expect(page.getByText('Bob Vale', { exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Projects', exact: true }).click();
  await expect(page.getByRole('link', { name: team.name })).toBeVisible();
  await expect(page.getByText(/Admin private/)).toHaveCount(0);
});

test('member has a personal inbox and cannot manage its project @roles', async ({ page, teamData: { bob, team, work } }) => {
  await login(page, bob.key.secret);
  await page.getByRole('link', { name: 'Projects', exact: true }).click();
  const row = page.getByRole('article').filter({ has: page.getByRole('link', { name: team.name }) });
  await expect(row.getByText('Alice Reed', { exact: false })).toBeVisible();
  await expect(row.getByRole('button', { name: /Actions/ })).toHaveCount(0);
  await page.getByRole('link', { name: 'Board', exact: true }).click();
  await expect(page.getByRole('heading', { name: team.name })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Archive', exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Inbox', exact: true }).click();
  await expect(page.getByText('My inbox', { exact: true })).toBeVisible();
  await expect(page.getByText('Task assigned', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: `Open task #${work.number}` }).click();
  await expect(page.getByRole('dialog', { name: work.title })).toBeVisible();
});

test('project owner can remove, invite by ID, and transfer ownership @roles', async ({ page, teamData: { alice, bob, team } }) => {
  await login(page, alice.key.secret);
  await page.getByRole('link', { name: 'Projects', exact: true }).click();
  const row = page.getByRole('article').filter({ has: page.getByRole('link', { name: team.name }) });
  await row.getByRole('button', { name: 'Manage access' }).click();
  let access = page.getByRole('dialog', { name: 'Project access', exact: true });
  await access.getByRole('button', { name: 'Remove Bob Vale' }).click();
  await page.getByRole('dialog', { name: 'Remove project access?' }).getByRole('button', { name: 'Remove access' }).click();
  await expect(access.getByText('Bob Vale', { exact: true })).toHaveCount(0);
  await access.getByRole('textbox', { name: 'Invite by person ID' }).fill(bob.person.id);
  await access.getByRole('button', { name: 'Add member' }).click();
  await expect(access.getByRole('button', { name: 'Remove Bob Vale' })).toBeVisible();
  await access.getByRole('combobox', { name: 'Or choose the new owner' }).selectOption(bob.person.id);
  await access.getByRole('button', { name: 'Transfer ownership' }).click();
  await page.getByRole('dialog', { name: 'Transfer project ownership?' }).getByRole('button', { name: 'Transfer ownership' }).click();
  access = page.getByRole('dialog', { name: 'Project access', exact: true });
  await expect(access.getByText('Bob Vale', { exact: true })).toBeVisible();
  await expect(access.getByRole('button', { name: 'Add member' })).toHaveCount(0);
  await access.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(row.getByRole('button', { name: 'Manage access' })).toHaveCount(0);
  await signOut(page);
  await login(page, bob.key.secret, false);
  await page.getByRole('link', { name: 'Projects', exact: true }).click();
  await expect(row.getByRole('button', { name: 'Manage access' })).toBeVisible();
});

test('project access removes and promotes the intended person among duplicate names @project-name-collision', async ({
  page, request, baseURL, teamData: { adminKey, alice, bob, team },
}) => {
  const loginResponse = await request.post('/api/v1/session', {
    headers: { Origin: baseURL!, Authorization: `Bearer ${adminKey}` },
  });
  expect(loginResponse.ok()).toBe(true);
  const duplicate = await operation<OperationResult<'person_create'>>(request, baseURL!, 'person_create', { name: bob.person.name });
  const scope = { project_id: team.id };
  await operation(request, baseURL!, 'project_member_set', { ...scope, person_id: duplicate.person.id, enabled: true });
  await login(page, alice.key.secret);
  await page.getByRole('link', { name: 'Projects', exact: true }).click();
  await page.getByRole('article').filter({ has: page.getByRole('link', { name: team.name }) })
    .getByRole('button', { name: 'Manage access' }).click();
  const access = page.getByRole('dialog', { name: 'Project access', exact: true });
  const members = access.getByRole('list', { name: 'Project members' });
  for (const id of [bob.person.id, duplicate.person.id]) {
    await expect(members.getByText(new RegExp(`Bob Vale.*${id}`))).toBeVisible();
  }
  await members.getByRole('button', { name: new RegExp(`Remove Bob Vale.*${duplicate.person.id}`) }).click();
  const removal = page.getByRole('dialog', { name: 'Remove project access?' });
  await expect(removal).toHaveAccessibleDescription(new RegExp(duplicate.person.id));
  await removal.getByRole('button', { name: 'Remove access', exact: true }).click();
  await expect(access.getByRole('status')).toContainText('Project access updated');
  const afterRemoval = await operation<OperationResult<'project_access_get'>>(request, baseURL!, 'project_access_get', scope);
  expect(afterRemoval.participants.map(person => person.id)).toContain(bob.person.id);
  expect(afterRemoval.participants.map(person => person.id)).not.toContain(duplicate.person.id);
  await access.getByRole('textbox', { name: 'Invite by person ID' }).fill(duplicate.person.id);
  await access.getByRole('button', { name: 'Add member' }).click();
  const owners = access.getByRole('combobox', { name: 'Or choose the new owner' });
  await expect(owners.getByRole('option', { name: new RegExp(`Bob Vale.*${duplicate.person.id}`) })).toHaveCount(1);
  await owners.selectOption(duplicate.person.id);
  await access.getByRole('button', { name: 'Transfer ownership' }).click();
  const transfer = page.getByRole('dialog', { name: 'Transfer project ownership?' });
  await expect(transfer).toHaveAccessibleDescription(new RegExp(duplicate.person.id));
  await transfer.getByRole('button', { name: 'Transfer ownership' }).click();
  await expect(access.getByText(new RegExp(`Owner: Bob Vale.*${duplicate.person.id}`))).toBeVisible();
  const afterTransfer = await operation<OperationResult<'project_access_get'>>(request, baseURL!, 'project_access_get', scope);
  expect(afterTransfer.owner.id).toBe(duplicate.person.id);
  expect(afterTransfer.participants.map(person => person.id)).toContain(bob.person.id);
});

test('archive confirmation distinguishes projects with the same name @project-name-collision', async ({
  page, request, baseURL, teamData: { alice, team },
}) => {
  const duplicate = await operation<OperationResult<'project_create'>>(request, baseURL!, 'project_create', {
    name: team.name, request_id: randomUUID(),
  });
  await login(page, alice.key.secret);
  await page.getByRole('link', { name: 'Projects', exact: true }).click();
  const target = page.getByRole('button', { name: new RegExp(`Actions for project.*${duplicate.id}`) });
  await target.click();
  await page.getByRole('menuitem', { name: 'Archive', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'Archive project' });
  await expect(confirm).toContainText(duplicate.id);
  await confirm.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  const { items } = await operation<OperationResult<'projects_list'>>(request, baseURL!, 'projects_list', { include_archived: true });
  expect(items.find(project => project.id === team.id)?.archived).toBe(false);
  expect(items.find(project => project.id === duplicate.id)?.archived).toBe(true);
});

test('a tab still displaying the previous account cannot submit under a new cookie @stale', async ({ page, context, teamData: { alice, bob, work } }) => {
  await login(page, alice.key.secret);
  await page.getByRole('button', { name: 'New task', exact: true }).click();
  await page.getByRole('textbox', { name: 'Title' }).fill('Stale tab draft');
  const other = await context.newPage();
  await other.goto('/');
  await signOut(other);
  await login(other, bob.key.secret, false);
  const staleSubmit = page.getByRole('button', { name: 'Create task', exact: true });
  if (await staleSubmit.isVisible()) await staleSubmit.click();
  await expect(page.getByRole('textbox', { name: 'Title' })).toBeHidden();
  await other.reload();
  await expect(other.getByRole('button', { name: work.title, exact: true })).toBeVisible();
  await expect(other.getByText('Stale tab draft', { exact: true })).toHaveCount(0);
});

test('the actor binding rejects a stale draft even without a cross-tab storage event @stale', async ({ page, context, baseURL, teamData: { alice, bob } }) => {
  await login(page, alice.key.secret);
  await page.getByRole('button', { name: 'New task', exact: true }).click();
  const draft = page.getByRole('textbox', { name: 'Title' });
  await draft.fill('Draft from the previous account');
  const switched = await context.request.post('/api/v1/session', {
    headers: { Origin: baseURL!, Authorization: `Bearer ${bob.key.secret}` },
  });
  expect(switched.ok()).toBe(true);
  const response = page.waitForResponse(entry => entry.url().endsWith('/operations/task_create'));
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  expect((await response).status()).toBe(401);
  await expect(draft).toBeHidden();
  await expect(page.getByText('Draft from the previous account', { exact: true })).toHaveCount(0);
});

test('stale sign-out leaves the replacement browser session active @stale', async ({ page, context, baseURL, teamData: { alice, bob } }) => {
  await login(page, alice.key.secret);
  await expect(page.getByRole('region', { name: 'Kanban board' }).getByText('1 task', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Personal account/ }).click();
  const switched = await context.request.post('/api/v1/session', {
    headers: { Origin: baseURL!, Authorization: `Bearer ${bob.key.secret}` },
  });
  expect(switched.ok()).toBe(true);
  const logout = page.waitForResponse(entry => entry.url().endsWith('/api/v1/session') && entry.request().method() === 'DELETE');
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  const response = await logout;
  expect(response.request().headers()['x-tracker-actor']).toBe(alice.person.id);
  expect(response.status()).toBe(401);
  const current = await operation<OperationResult<'identity_get'>>(context.request, baseURL!, 'identity_get');
  expect(current.id).toBe(bob.person.id);
  await expect(page.getByRole('button', { name: 'Bob Vale Personal account' })).toBeVisible();
});

test('a new effective grant invalidates a previously confirmed removal @credentials', async ({ page, request, baseURL, teamData: { alice, team, agent } }) => {
  await operation(request, baseURL!, 'agent_access_set', { agent_id: agent.id, project_ids: [], grant_mode: 'all' });
  await login(page, alice.key.secret);
  await page.getByRole('link', { name: 'AI agents', exact: true }).click();
  const row = page.getByRole('listitem').filter({ hasText: agent.name });
  await row.getByRole('button', { name: 'Manage access' }).click();
  const scope = row.getByRole('combobox', { name: 'Access scope' });
  await scope.selectOption('selected');
  await row.getByRole('button', { name: 'Save access' }).click();
  const confirm = page.getByRole('dialog', { name: 'Revoke project access?' });
  await expect(confirm.getByText(team.name, { exact: false })).toBeVisible();
  const newProject = await createProject(request, baseURL!, 'New inherited project');
  const attempted = page.waitForResponse(entry => entry.url().endsWith('/operations/agent_access_set'));
  await confirm.getByRole('button', { name: 'Revoke access' }).click();
  expect((await attempted).status()).toBe(409);
  await expect(confirm).toBeHidden();
  await expect(scope).toHaveValue('all');
  await expect(row.getByRole('button', { name: 'Save access' })).toBeDisabled();
  await scope.selectOption('selected');
  await row.getByRole('button', { name: 'Save access' }).click();
  await expect(confirm.getByText(newProject.name, { exact: false })).toBeVisible();
  await confirm.getByRole('button', { name: 'Revoke access' }).click();
  await expect(row.getByText('No project access', { exact: true })).toBeVisible();
});

test('duplicate names stay identifiable when provisioning and revoking credentials @credentials', async ({ page, request, baseURL, teamData: { adminKey, alice, bob, agent } }) => {
  await request.post('/api/v1/session', { headers: { Origin: baseURL!, Authorization: `Bearer ${adminKey}` } });
  const duplicatePerson = await operation<OperationResult<'person_create'>>(request, baseURL!, 'person_create', { name: alice.person.name });
  const duplicateAgent = await operation<OperationResult<'agent_create'>>(request, baseURL!, 'agent_create', {
    name: agent.name, request_id: randomUUID(), owner_id: bob.person.id,
  });
  await login(page, adminKey);
  await page.getByRole('link', { name: 'AI agents', exact: true }).click();
  await page.getByRole('button', { name: 'New connection' }).click();
  const enrollment = page.getByRole('dialog', { name: 'New connection' });
  const owner = enrollment.getByRole('combobox', { name: 'Agent owner' });
  await expect(owner.getByRole('option', { name: new RegExp(`Alice Reed.*${alice.person.id}`) })).toHaveCount(1);
  await expect(owner.getByRole('option', { name: new RegExp(`Alice Reed.*${duplicatePerson.person.id}`) })).toHaveCount(1);
  await owner.selectOption(duplicatePerson.person.id);
  await expect(owner).toHaveAccessibleDescription(`Account ID: ${duplicatePerson.person.id}`);
  await enrollment.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  const keyOwners = page.getByRole('combobox', { name: 'Key owner' });
  await expect(keyOwners.getByRole('option', { name: new RegExp(`Studio bot.*${agent.id}`) })).toHaveCount(1);
  await expect(keyOwners.getByRole('option', { name: new RegExp(`Studio bot.*${duplicateAgent.id}`) })).toHaveCount(1);
  await keyOwners.selectOption(duplicateAgent.id);
  await expect(keyOwners).toHaveAccessibleDescription(new RegExp(duplicateAgent.id));
  await page.getByRole('textbox', { name: 'Key name' }).fill('Duplicate display name key');
  await page.getByRole('button', { name: 'Create key' }).click();
  const secret = page.getByRole('dialog', { name: 'Key created' });
  await expect(secret.getByRole('button', { name: 'Copy key' })).toHaveClass(/\bui-button-primary\b/);
  await secret.getByRole('button', { name: 'Close', exact: true }).click();
  const row = page.getByRole('listitem').filter({ hasText: 'Duplicate display name key' });
  await expect(row).toContainText(duplicateAgent.id);
  await row.getByRole('button', { name: 'Revoke', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Revoke key?' })).toContainText(duplicateAgent.id);
});

test('credentials can enroll a pending agent and revoke its dedicated connection @credentials', async ({ page, baseURL, teamData: { alice, team } }) => {
  await login(page, alice.key.secret);
  await page.getByRole('link', { name: 'AI agents', exact: true }).click();
  await page.getByRole('button', { name: 'New connection' }).click();
  const form = page.getByRole('dialog', { name: 'New connection' });
  await form.getByRole('textbox', { name: 'Agent name' }).fill('Review station');
  await form.getByRole('checkbox', { name: team.name }).check();
  await form.getByRole('button', { name: 'Create connection' }).click();
  const issued = page.getByRole('dialog', { name: 'Connection created' });
  await expect(issued.getByLabel('Connection secret')).toBeVisible();
  const secret = await issued.getByLabel('Connection secret').inputValue();
  await issued.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByLabel('Connection secret')).toHaveCount(0);
  const pending = page.getByRole('listitem').filter({ hasText: 'Review station' });
  await expect(pending.getByText('Pending connection')).toBeVisible();
  const agent = { id: await pending.locator('code').innerText(), name: 'Review station' };
  await asAgent(baseURL!, agent, async mcp => {
    const identity = await mcp.call<OperationResult<'identity_get'>>('identity_get', {});
    expect(identity.id).toBe(agent.id);
    const projects = await mcp.call<OperationResult<'projects_list'>>('projects_list', {});
    expect(projects.items.map(project => project.name)).toEqual([team.name]);
  }, secret);
  await expect(pending.getByText('Pending connection')).toHaveCount(0, { timeout: 7000 });
  await pending.getByRole('button', { name: 'Revoke connection' }).click();
  await page.getByRole('dialog', { name: 'Revoke connection?' }).getByRole('button', { name: 'Revoke connection' }).click();
  await expect(pending.getByText('Connection revoked')).toBeVisible();
  await expect(asAgent(baseURL!, agent, async () => {}, secret)).rejects.toThrow(/"code":"unauthenticated"/);
});

test('administrator provisions a person who can rotate and revoke only their own key @credentials', async ({ page, teamData: { adminKey } }) => {
  await login(page, adminKey);
  await page.getByRole('link', { name: 'People', exact: true }).click();
  await page.getByRole('textbox', { name: 'Display name' }).fill('Casey North');
  await page.getByRole('button', { name: 'Create person' }).click();
  const initial = page.getByRole('dialog', { name: 'Key created' });
  const initialKey = await initial.getByLabel('Secret key').inputValue();
  await initial.getByRole('button', { name: 'Close', exact: true }).click();
  await signOut(page);
  await login(page, initialKey, false);
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page.getByText('Synthetic admin', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Disable authentication/ })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Key name' }).fill('Casey replacement');
  await page.getByRole('button', { name: 'Create key' }).click();
  const replacement = await initial.getByLabel('Secret key').inputValue();
  await initial.getByRole('button', { name: 'Close', exact: true }).click();
  const key = page.getByRole('listitem').filter({ hasText: 'Casey replacement' });
  await expect(key.getByText('Active', { exact: true })).toBeVisible();
  await key.getByRole('button', { name: 'Revoke', exact: true }).click();
  await page.getByRole('dialog', { name: 'Revoke key?' }).getByRole('button', { name: 'Revoke key' }).click();
  await expect(key).toHaveCount(0);
  await signOut(page);
  await page.getByLabel('Personal key').fill(replacement);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await login(page, initialKey, false);
});

test('assignment is hidden on the board until enabled and the picker searches by group @assignment', async ({ page, teamData: { alice, work } }) => {
  await login(page, alice.key.secret);
  const marker = page.getByRole('button', { name: /Assign Prepare the launch brief/ });
  await expect(marker).toHaveCount(0);
  await page.getByRole('button', { name: 'Display' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Show assignees' }).click();
  await marker.click();
  const search = page.getByRole('textbox', { name: 'Search assignees' });
  await search.fill('Studio');
  await expect(page.getByRole('group', { name: 'AI agents' })).toBeVisible();
  await search.press('ArrowDown');
  const agent = page.getByRole('button', { name: /Studio bot/ });
  await expect(agent).toBeFocused();
  await agent.press('Enter');
  await expect(marker).toHaveAccessibleName(/Studio bot.*Alice Reed/);
  await expect(marker).toContainText('Alice Reed');
  await page.getByRole('button', { name: work.title, exact: true }).click();
  const card = page.getByRole('dialog', { name: work.title });
  await card.getByRole('button', { name: 'Edit', exact: true }).click();
  const editPicker = card.getByRole('button', { name: /Assignee: Studio bot.*Alice Reed/ });
  await expect(editPicker).toContainText('Alice Reed');
  await card.getByRole('button', { name: 'Cancel', exact: true }).click();
  await card.getByRole('button', { name: /Assignee: Studio bot.*Alice Reed/ }).click();
  await page.getByRole('button', { name: 'Assign to me' }).click();
  const assigned = page.getByRole('button', { name: /Assignee: Alice Reed/ });
  await expect(assigned).toBeVisible();
  await assigned.click();
  await page.getByRole('button', { name: 'Clear assignment' }).click();
  await expect(page.getByRole('button', { name: /Assignee: Unassigned/ })).toBeVisible();
});

test('assignment choices distinguish identical agent and person labels by stable ID @assignment-collision', async ({
  page, request, baseURL, teamData: { adminKey, alice, team, work, agent },
}) => {
  const loginResponse = await request.post('/api/v1/session', {
    headers: { Origin: baseURL!, Authorization: `Bearer ${adminKey}` },
  });
  expect(loginResponse.ok()).toBe(true);
  const duplicate = await operation<OperationResult<'person_create'>>(request, baseURL!, 'person_create', { name: alice.person.name });
  await operation(request, baseURL!, 'project_member_set', { project_id: team.id, person_id: duplicate.person.id, enabled: true });
  const otherAgent = await operation<OperationResult<'agent_create'>>(request, baseURL!, 'agent_create', {
    owner_id: duplicate.person.id, name: agent.name, request_id: randomUUID(),
  });
  await operation(request, baseURL!, 'agent_access_set', { agent_id: otherAgent.id, project_ids: [team.id] });
  await login(page, alice.key.secret);
  await page.getByRole('button', { name: 'Display' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Show assignees' }).click();
  const marker = page.getByRole('button', { name: new RegExp(`Assign ${work.title}`) });
  await marker.click();
  const people = page.getByRole('group', { name: 'People' });
  const agents = page.getByRole('group', { name: 'AI agents' });
  for (const id of [alice.person.id, duplicate.person.id]) {
    await expect(people.getByRole('button', { name: new RegExp(`Alice Reed.*${id}`) })).toContainText(id);
  }
  for (const id of [agent.id, otherAgent.id]) {
    await expect(agents.getByRole('button', { name: new RegExp(`Studio bot.*Alice Reed.*${id}`) })).toContainText(id);
  }
  await page.getByRole('textbox', { name: 'Search assignees' }).fill(otherAgent.id);
  await expect(agents.getByRole('button')).toHaveCount(1);
  await agents.getByRole('button', { name: new RegExp(otherAgent.id) }).click();
  await expect(marker).toHaveAccessibleName(new RegExp(otherAgent.id));
  await expect(marker.getByText(otherAgent.id, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  const filter = page.getByRole('combobox', { name: 'Assignee', exact: true });
  for (const id of [alice.person.id, duplicate.person.id, agent.id, otherAgent.id]) {
    await expect(filter.getByRole('option', { name: new RegExp(id) })).toHaveCount(1);
  }
  await filter.selectOption(otherAgent.id);
  await expect(page.getByRole('dialog', { name: 'Task filters' }).getByText(otherAgent.id, { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: work.title, exact: true }).click();
  const card = page.getByRole('dialog', { name: work.title });
  const assignee = card.getByRole('button', { name: new RegExp(`Assignee: Studio bot.*${otherAgent.id}`) });
  await expect(assignee.getByText(otherAgent.id, { exact: true })).toBeVisible();
});

test('selected comment files remain removable and block posting when a task becomes read-only for attachments @roles', async ({ page, request, baseURL, teamData: { bob, team, work } }) => {
  await login(page, bob.key.secret);
  const scope = { project_id: team.id, task_id: work.id };
  await operation(page.request, baseURL!, 'reminder_set', {
    ...scope, recipient: { id: bob.person.id, role: 'human' }, text: 'Draft lifecycle reminder',
    due_at: '2100-01-01T00:00:00Z', request_id: randomUUID(),
  });
  await page.getByRole('button', { name: work.title, exact: true }).click();
  const card = page.getByRole('dialog', { name: work.title });
  await card.getByRole('tab', { name: 'Discussion and files' }).click();
  const discussion = card.getByRole('region', { name: 'Discussion', exact: true });
  const chooser = page.waitForEvent('filechooser');
  await discussion.getByRole('button', { name: 'Choose files' }).click();
  await (await chooser).setFiles({ name: 'draft-review.txt', mimeType: 'text/plain', buffer: Buffer.from('planned attachment') });
  await expect(discussion.getByRole('button', { name: 'Remove draft-review.txt' })).toBeVisible();
  const task = await operation<OperationResult<'task_get'>>(request, baseURL!, 'task_get', scope);
  await operation(request, baseURL!, 'task_move', { ...scope, expected_version: task.task.version, status: 'done' });
  await card.getByRole('button', { name: 'Cancel reminder' }).click();
  await expect(discussion.getByRole('button', { name: 'Choose files' })).toHaveCount(0);
  const remove = discussion.getByRole('button', { name: 'Remove draft-review.txt' });
  await expect(remove).toBeVisible();
  await card.getByRole('button', { name: 'Close task card' }).click();
  await expect(page.getByRole('dialog', { name: 'Discard changes?' })).toBeVisible();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await discussion.getByRole('textbox', { name: 'Comment' }).fill('Send after resolving the attachment');
  const post = discussion.getByRole('button', { name: 'Post comment' });
  await expect(post).toBeDisabled();
  await remove.click();
  await post.click();
  await expect(discussion.getByText('Send after resolving the attachment', { exact: true })).toBeVisible();
});

test('capture the real desktop and mobile team workflows @visual', async ({ browser, baseURL, teamData: { alice, team, work } }) => {
  const output = process.env.TASKS_MCP_TEAM_VISUAL;
  test.skip(!output, 'Set TASKS_MCP_TEAM_VISUAL to capture local visual evidence.');
  test.setTimeout(90_000);
  await mkdir(output!, { recursive: true });

  for (const layout of [
    { mobile: false, russian: false },
    { mobile: false, russian: true },
    { mobile: true, russian: false },
    { mobile: true, russian: true },
  ]) {
    const { mobile, russian } = layout;
    const name = `${mobile ? 'mobile' : 'desktop'}-${russian ? 'ru' : 'en'}`;
    const viewport = mobile ? { width: 390, height: 844 } : { width: 1920, height: 1080 };
    const deviceScaleFactor = mobile ? 2 : 1;
    const context = await browser.newContext({
      baseURL, viewport, deviceScaleFactor, isMobile: mobile, hasTouch: mobile,
      locale: russian ? 'ru-RU' : 'en-US',
      storageState: {
        cookies: [],
        origins: [{ origin: baseURL!, localStorage: [
          { name: 'tasks-mcp.language', value: russian ? 'ru' : 'en' },
        ] }],
      },
    });
    try {
      const page = await context.newPage();
      const text = (en: string, ru: string) => russian ? ru : en;
      async function capture(screen: string) {
        const png = await page.screenshot({
          path: join(output!, `${name}-${screen}.png`), animations: 'disabled', scale: 'device',
          mask: [page.locator('input[type=password]:visible, .workspace-admin-secret:visible')], maskColor: '#566173',
        });
        expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([viewport.width * deviceScaleFactor, viewport.height * deviceScaleFactor]);
      }
      async function navigate(en: string, ru: string) {
        if (mobile) await page.getByRole('button', { name: text('Open navigation', 'Открыть навигацию') }).click();
        await page.getByRole('link', { name: text(en, ru), exact: true }).click();
      }
      await page.goto('/');
      await expect(page.getByLabel(text('Personal key', 'Личный ключ'))).toBeVisible();
      await capture('sign-in');
      await page.getByLabel(text('Personal key', 'Личный ключ')).fill(alice.key.secret);
      await page.getByRole('button', { name: text('Sign in', 'Войти'), exact: true }).click();
      await expect(page.getByRole('heading', { name: team.name })).toBeVisible();
      await navigate('People', 'Люди');
      await expect(page.getByRole('button', { name: text('Copy my ID', 'Скопировать мой ID') })).toBeVisible();
      await capture('account');
      await navigate('AI agents', 'ИИ-агенты');
      await expect(page.getByText('Studio bot', { exact: true })).toBeVisible();
      await capture('agents');
      await page.getByRole('button', { name: text('New connection', 'Новое подключение') }).click();
      const connection = page.getByRole('dialog', { name: text('New connection', 'Новое подключение') });
      await connection.getByRole('textbox', { name: text('Agent name', 'Имя агента') }).fill(`Design review client (${name})`);
      await connection.getByRole('checkbox', { name: team.name }).check();
      await capture('agent-connection');
      await connection.getByRole('button', { name: text('Create connection', 'Создать подключение') }).click();
      const issued = page.getByRole('dialog', { name: text('Connection created', 'Подключение создано') });
      await expect(issued.getByLabel(text('Connection secret', 'Секрет подключения'))).toBeVisible();
      await capture('agent-credential-redacted');
      await issued.getByRole('button', { name: text('Close', 'Закрыть'), exact: true }).click();
      await navigate('Projects', 'Проекты');
      await page.getByRole('button', { name: text('Manage access', 'Настроить доступ'), exact: true }).click();
      await expect(page.getByRole('dialog', { name: text('Project access', 'Доступ к проекту') })).toBeVisible();
      await capture('project-access');
      await page.getByRole('dialog').getByRole('button', { name: text('Close', 'Закрыть'), exact: true }).click();
      await navigate('Board', 'Доска');
      await page.getByRole('button', { name: text('Display', 'Вид') }).click();
      await page.getByRole('menuitemcheckbox', { name: text('Show assignees', 'Показывать исполнителей') }).click();
      const boardMarker = page.getByRole('button', { name: new RegExp(`${text('Assign', 'Назначить исполнителя')}.*${work.title}`) });
      await boardMarker.click();
      await page.getByRole('group', { name: text('AI agents', 'ИИ-агенты') }).getByRole('button', { name: /Studio bot/ }).click();
      await expect(boardMarker).toHaveAccessibleName(/Studio bot.*Alice Reed/);
      await boardMarker.click();
      await expect(page.getByRole('group', { name: text('AI agents', 'ИИ-агенты') })).toBeVisible();
      await capture('board-assignment');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: work.title, exact: true }).click();
      const currentAssignee = page.getByRole('button', { name: new RegExp(`${text('Assignee', 'Исполнитель')}: Studio bot.*Alice Reed`) });
      if (mobile) {
        const ownerLabel = currentAssignee.getByText(text('Owner: Alice Reed', 'Владелец: Alice Reed'), { exact: true });
        const ownerIsReadable = await ownerLabel.evaluate(element => element.scrollWidth <= element.clientWidth);
        expect(ownerIsReadable).toBe(true);
      }
      await currentAssignee.click();
      await expect(page.getByRole('group', { name: text('People', 'Люди') })).toBeVisible();
      if (mobile) {
        const picker = page.getByRole('dialog', { name: text('Choose assignee', 'Выбрать исполнителя') });
        const bounds = (await picker.boundingBox())!;
        expect(bounds.x).toBeGreaterThanOrEqual(8);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width - 8);
        const shortcut = (await picker.getByRole('button', { name: text('Assign to me', 'Назначить мне') }).boundingBox())!;
        expect(shortcut.height).toBeGreaterThanOrEqual(40);
      }
      await capture('task-assignment');
    } finally {
      await context.close();
    }
  }
});
