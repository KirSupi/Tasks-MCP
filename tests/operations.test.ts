import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { admin, emit, getTask, page } from '../src/domain/shared.js';

async function tracker(t: TestContext) {
  const { openStore } = await import('../src/db.js');
  const { createService } = await import('../src/operations.js');
  const { getAdmin } = await import('../src/auth.js');
  const store = openStore(':memory:');
  t.after(() => store.close());
  const admin = getAdmin(store.db);
  let now = '2026-01-01T00:00:00.000Z';
  const { execute } = createService(store, () => now);
  const call = (name: string, input: unknown = {}) => execute(admin, name, input);
  const agent = { role: 'agent' as const, id: call('agent_create', {
    name: 'Agent', request_id: randomUUID(),
  }).id };
  return { store, execute, call, agent, setNow: (value: string) => { now = value; } };
}

test('page resumes after a removed row and binds cursors to operation and filters', () => {
  const rows = [10, 11, 12];
  const input = { project_id: randomUUID(), recipient: { role: 'agent', id: randomUUID() }, limit: 1 };
  const key = (row: number): unknown[] => [row];
  const first = page(rows, input, key, 'inbox_list');
  assert.deepEqual(first.items, [10]);
  assert.ok(first.next_cursor);
  const { recipient, project_id } = input;
  assert.deepEqual(page([11, 12], {
    recipient: { id: recipient.id, role: recipient.role },
    project_id, cursor: first.next_cursor, limit: 2,
  }, key, 'inbox_list'), { items: [11, 12], next_cursor: null });
  assert.throws(() => page(rows, { ...input, cursor: first.next_cursor }, key, 'changes_for_me'),
    { code: 'validation' });
  assert.throws(() => page(rows, {
    ...input, recipient: { ...recipient, id: randomUUID() }, cursor: first.next_cursor,
  }, key, 'inbox_list'), { code: 'validation' });
  assert.throws(() => page([], { ...input, cursor: 'invalid!' }, key, 'inbox_list'),
    { code: 'validation' });
});

async function sharedTask(t: TestContext) {
  const { openStore } = await import('../src/db.js');
  const store = openStore(':memory:');
  t.after(() => store.close());
  const { db } = store;
  const author = db.prepare("SELECT id FROM principals WHERE role = 'admin'").get()!;
  const actor = { role: 'admin' as const, id: String(author.id) };
  const now = '2026-01-01T00:00:00.000Z';
  const project_id = randomUUID();
  const task_id = randomUUID();
  db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)')
    .run(project_id, 'Project', now);
  db.prepare(`
    INSERT INTO tasks (id, project_id, number, title, status, created_by_id, created_at, updated_at)
    VALUES (?, ?, 1, 'Task', 'done', ?, ?, ?)
  `).run(task_id, project_id, actor.id, now, now);
  return { ctx: { db, actor, now }, input: { project_id, task_id } };
}

test('shared task lookup checks project scope and normalizes authors and archive state', async (t) => {
  const { ctx, input } = await sharedTask(t);
  const task = getTask(ctx, input, true);
  assert.equal(task.status, 'done');
  assert.equal(task.archived, false);
  assert.deepEqual(task.created_by, ctx.actor);
  assert.equal(Object.hasOwn(task, 'created_by_id'), false);
  assert.throws(() => getTask(ctx, { ...input, project_id: randomUUID() }), { code: 'not_found' });
  ctx.db.prepare('UPDATE tasks SET archived = 1 WHERE id = ?').run(input.task_id);
  assert.equal(getTask(ctx, input).archived, true);
  assert.throws(() => getTask(ctx, input, true), { code: 'conflict' });
});

test('event emission suppresses self-actions and deduplicates system reminders', async (t) => {
  const { ctx, input } = await sharedTask(t);
  const task = getTask(ctx, input);
  const recipient = admin({ ...ctx, actor: { id: randomUUID(), role: 'agent' } });
  assert.deepEqual(recipient, ctx.actor);
  const source = randomUUID();
  emit(ctx, task, recipient, 'status_changed', source, 'Changed');
  assert.equal(ctx.db.prepare('SELECT id FROM inbox_events').get(), undefined);
  const fileId = randomUUID();
  emit(ctx, task, recipient, 'reminder_due', source, 'Reminder', { due_at: ctx.now }, [fileId]);
  emit(ctx, task, recipient, 'reminder_due', source, 'Duplicate');
  const events = ctx.db.prepare(`
    SELECT recipient_id, source_id, summary, details_json, file_ids_json FROM inbox_events
  `).all();
  assert.deepEqual(events.map((event) => ({ ...event })), [{
    recipient_id: recipient.id, source_id: source, summary: 'Reminder',
    details_json: JSON.stringify({ due_at: ctx.now }), file_ids_json: JSON.stringify([fileId]),
  }]);
});

test('dispatch rejects unknown names, invalid input and mismatched principals', async (t) => {
  const { call, execute, agent } = await tracker(t);
  assert.throws(() => call('toString'), { code: 'not_found' });
  assert.throws(() => call('projects_list', { extra: true }), { code: 'validation' });
  assert.throws(() => execute({ id: agent.id, role: 'admin' }, 'identity_get', {}),
    { code: 'unauthenticated' });
  assert.throws(() => execute(agent, 'settings_get', {}), { code: 'forbidden' });
});

test('project creation replays normalized content and rechecks access to its result', async (t) => {
  const { call, execute, agent } = await tracker(t);
  const request_id = randomUUID();
  const created = execute(agent, 'project_create', { name: 'Example', request_id });
  assert.deepEqual(execute(agent, 'project_create', { request_id, name: ' Example ' }), created);
  assert.throws(() => execute(agent, 'project_create', { request_id, name: 'Changed' }),
    { code: 'conflict' });

  call('agent_access_set', { agent_id: agent.id, project_ids: [] });
  for (const name of ['Example', 'Changed']) {
    assert.throws(() => execute(agent, 'project_create', { request_id, name }), { code: 'not_found' });
  }
  assert.deepEqual(call('projects_list').items, [created]);
  assert.deepEqual(execute(agent, 'projects_list', {}).items, []);
});

test('uppercase UUID inputs replay the same reminder and still detect changed arguments', async (t) => {
  const { call, agent } = await tracker(t);
  const { id: project_id } = call('project_create', { name: 'Reminders', request_id: randomUUID() });
  call('agent_access_set', { agent_id: agent.id, project_ids: [project_id] });
  const { id: task_id } = call('task_create', { project_id, title: 'Task', request_id: randomUUID() });
  const request_id = 'abcdef12-abcd-4def-8abc-def012345678';
  const args = { text: 'Check task', due_at: '2026-01-02T00:00:00.000Z' };
  const lowercase = { ...args, project_id, task_id, request_id, recipient: agent };
  const uppercase = {
    ...args,
    project_id: project_id.toUpperCase(),
    task_id: task_id.toUpperCase(),
    request_id: request_id.toUpperCase(),
    recipient: { ...agent, id: agent.id.toUpperCase() },
  };
  const saved = call('reminder_set', uppercase);
  assert.deepEqual(call('reminder_set', lowercase), saved);
  assert.throws(() => call('reminder_set', { ...uppercase, text: 'Changed' }), { code: 'conflict' });
  assert.deepEqual(call('reminders_list', { project_id, task_id }).items, [saved]);
});

test('replay still finds a request stored with uppercase UUID before normalization', async (t) => {
  const { store, call } = await tracker(t);
  const input = { name: 'Legacy', request_id: 'abcdef12-abcd-4def-8abc-def012345678' };
  const saved = call('project_create', input);
  store.db.prepare('UPDATE replays SET request_id = ? WHERE request_id = ?')
    .run(input.request_id.toUpperCase(), input.request_id);
  assert.deepEqual(call('project_create', input), saved);
  assert.deepEqual(call('projects_list').items, [saved]);
});

test('existing case variants retain their distinct cached results for exact retries', async (t) => {
  const { store, call } = await tracker(t);
  const lower = { name: 'Lowercase', request_id: 'abcdef12-abcd-4def-8abc-def012345678' };
  const upper = { name: 'Uppercase', request_id: 'abcdef12-abcd-4def-8abc-def012345679' };
  const lowercaseResult = call('project_create', lower);
  const uppercaseResult = call('project_create', upper);
  store.db.prepare('UPDATE replays SET request_id = ? WHERE request_id = ?')
    .run(lower.request_id.toUpperCase(), upper.request_id);
  assert.deepEqual(call('project_create', lower), lowercaseResult);
  assert.deepEqual(call('project_create', { ...upper, request_id: lower.request_id.toUpperCase() }), uppercaseResult);
});

test('archived projects remain readable but reject writes and cached writes until restored', async (t) => {
  const { call, execute, agent } = await tracker(t);
  const { id: project_id } = execute(agent, 'project_create', {
    name: 'Archived later', request_id: randomUUID(),
  });
  const input = { project_id, request_id: randomUUID(), title: 'First task' };
  const task = execute(agent, 'task_create', input);
  assert.throws(() => execute(agent, 'project_archive', { project_id, archived: true }),
    { code: 'forbidden' });
  call('project_archive', { project_id, archived: true });
  assert.deepEqual(execute(agent, 'tasks_list', { project_id }).items, [task]);
  assert.throws(() => execute(agent, 'task_create', input), { code: 'conflict' });
  assert.throws(() => call('project_rename', { project_id, name: 'Changed' }), { code: 'conflict' });
  call('project_archive', { project_id, archived: false });
  assert.deepEqual(execute(agent, 'task_create', input), task);
});

test('replay records expire at 30 days', async (t) => {
  const { call, setNow } = await tracker(t);
  const input = { name: 'Repeat', request_id: randomUUID() };
  const first = call('project_create', input);
  setNow('2026-01-30T23:59:59.999Z');
  assert.deepEqual(call('project_create', input), first);
  setNow('2026-01-31T00:00:00.000Z');
  assert.notEqual(call('project_create', input).id, first.id);
});

test('a replay record failure rolls back the mutation and allows the same request to retry', async (t) => {
  const { store, call } = await tracker(t);
  store.db.exec(`
    CREATE TEMP TRIGGER fail_replay BEFORE INSERT ON replays
    BEGIN SELECT RAISE(ABORT, 'test replay failure'); END
  `);
  const input = { name: 'Atomic', request_id: randomUUID() };
  assert.throws(() => call('project_create', input), { code: 'storage_unavailable' });
  assert.deepEqual(call('projects_list').items, []);
  store.db.exec('DROP TRIGGER fail_replay');
  assert.ok(call('project_create', input).id);
  assert.equal(call('projects_list').items.length, 1);
});

test('file replay fingerprints bytes and commits expiration when the replay fails', async (t) => {
  const { store, call, setNow } = await tracker(t);
  const { id: project_id } = call('project_create', { name: 'Files', request_id: randomUUID() });
  const input = {
    project_id, request_id: randomUUID(), name: 'data.bin',
    mime_type: 'application/octet-stream', data_base64: 'AQ==',
  };
  const original = call('file_upload', input);
  assert.deepEqual(call('file_upload', input), original);
  assert.throws(() => call('file_upload', { ...input, data_base64: 'Ag==' }), { code: 'conflict' });
  const replay = store.db.prepare('SELECT input_hash, result_json FROM replays WHERE request_id = ?')
    .get(input.request_id);
  assert.match(String(replay?.input_hash), /^[a-f0-9]{64}$/);
  assert.doesNotMatch(String(replay?.result_json), /data_base64/);
  const linkedInput = { ...input, request_id: randomUUID() };
  const linked = call('file_upload', linkedInput);
  const task = call('task_create', { project_id, title: 'File target', request_id: randomUUID() });
  call('file_attach', { project_id, task_id: task.id, file_id: linked.id });

  setNow('2026-01-02T00:00:00.000Z');
  assert.throws(() => call('file_upload', input), { code: 'gone' });
  assert.equal(store.db.prepare('SELECT 1 FROM files WHERE id = ?').get(original.id), undefined);
  assert.deepEqual(call('file_upload', linkedInput), linked);
  assert.equal(call('file_read', { project_id, file_id: linked.id }).data_base64, 'AQ==');
});

test('task and reminder replay normalize equivalent due dates without changing caller input', async (t) => {
  const { call, agent } = await tracker(t);
  const { id: project_id } = call('project_create', { name: 'Dates', request_id: randomUUID() });
  call('agent_access_set', { agent_id: agent.id, project_ids: [project_id] });
  const due_at = '2026-01-01T01:30:00+01:00';
  const utc = '2026-01-01T00:30:00.000Z';
  const taskInput = Object.freeze({ project_id, request_id: randomUUID(), title: 'Task', due_at });
  const task = call('task_create', taskInput);
  assert.equal(task.due_at, utc);
  assert.deepEqual(call('task_create', { ...taskInput, due_at: utc }), task);
  assert.equal(taskInput.due_at, due_at);

  const reminderInput = Object.freeze({
    project_id, task_id: task.id, request_id: randomUUID(),
    recipient: Object.freeze(agent), text: 'Check task', due_at,
  });
  const reminder = call('reminder_set', reminderInput);
  assert.equal(reminder.due_at, utc);
  assert.deepEqual(call('reminder_set', { ...reminderInput, due_at: utc }), reminder);
  assert.equal(reminderInput.due_at, due_at);
});

test('an admin cannot replay a reminder after its recipient loses project membership', async (t) => {
  const { call, agent } = await tracker(t);
  const { id: project_id } = call('project_create', { name: 'Reminders', request_id: randomUUID() });
  call('agent_access_set', { agent_id: agent.id, project_ids: [project_id] });
  const { id: task_id } = call('task_create', { project_id, title: 'Task', request_id: randomUUID() });
  const input = {
    project_id, task_id, request_id: randomUUID(), recipient: agent, text: 'Check task',
    due_at: '2026-01-02T00:00:00.000Z',
  };
  call('reminder_set', input);
  call('agent_access_set', { agent_id: agent.id, project_ids: [] });
  assert.throws(() => call('reminder_set', input), { code: 'not_found' });
});

test('an unavailable store returns a public error without SQLite details', async (t) => {
  const { openStore } = await import('../src/db.js');
  const { createService } = await import('../src/operations.js');
  const { getAdmin } = await import('../src/auth.js');
  const store = openStore(':memory:');
  const admin = getAdmin(store.db);
  const service = createService(store);
  store.close();
  assert.throws(() => service.execute(admin, 'identity_get', {}), { code: 'storage_unavailable' });
});
