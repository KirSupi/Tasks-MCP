import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { getAdmin } from '../src/auth.js';
import { id, type Principal } from '../src/core.js';
import { openStore } from '../src/db.js';
import { handlers } from '../src/domain/projects.js';
import { createService } from '../src/operations.js';

const before = '2026-12-16T10:00:00.000Z';
const now = '2026-12-16T12:00:00.000Z';

function setup(t: TestContext) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const { db } = store;
  const admin = getAdmin(db);

  function run(name: string, input: object = {}, actor: Principal = admin) {
    const handler = handlers[name];
    assert.equal(typeof handler, 'function', `Missing handler: ${name}`);
    return store.transaction(() => handler({ db, actor, now }, input));
  }

  function agent(name: string): Principal {
    return { role: 'agent', id: run('agent_create', { name, request_id: id() }).id };
  }

  function project(name: string, actor = admin) {
    return run('project_create', { name, request_id: id() }, actor);
  }

  function access(agent: Principal, ...project_ids: string[]) {
    return run('agent_access_set', { agent_id: agent.id, project_ids });
  }

  function task(projectId: string, assignee: Principal, number: number, archived = false) {
    const taskId = id();
    db.prepare(`
      INSERT INTO tasks
        (id, project_id, number, title, status, archived, assignee_id, created_by_id, created_at, updated_at)
      VALUES (?, ?, ?, 'Existing task', 'in_progress', ?, ?, ?, ?, ?)
    `).run(taskId, projectId, number, Number(archived), assignee.id, assignee.id, before, before);
    return taskId;
  }

  function taskState(taskId: string) {
    return { ...db.prepare(`
      SELECT assignee_id, archived, status, version, updated_at, created_by_id FROM tasks WHERE id = ?
    `).get(taskId) };
  }

  return { db, admin, run, agent, project, access, task, taskState, service: createService(store, () => now) };
}

test('agent project creation grants access only to the creator', (t) => {
  const { run, agent, project } = setup(t);
  const owner = agent('Owner');
  const other = agent('Other');
  const privateProject = project('  Project  ', owner);
  const adminProject = project('Project');
  assert.deepEqual(privateProject, { id: privateProject.id, name: 'Project', archived: false });
  assert.notEqual(privateProject.id, adminProject.id);
  assert.deepEqual(run('projects_list', {}, owner), { items: [privateProject] });
  assert.deepEqual(run('projects_list', {}, other), { items: [] });
  assert.equal(run('projects_list').items.length, 2);
});

test('an agent can rename a project it was granted without changing its ref or memberships', (t) => {
  const { db, run, agent, project, access } = setup(t);
  const member = agent('Member');
  const original = project('Original');
  access(member, original.id);
  db.prepare('UPDATE projects SET ref = ? WHERE id = ?').run('bootstrap-ref', original.id);

  const renamed = { id: original.id, name: 'Renamed', archived: false };
  assert.deepEqual(run('project_rename', { project_id: original.id, name: '  Renamed  ' }, member), renamed);
  assert.deepEqual(run('projects_list', {}, member), { items: [renamed] });
  assert.equal(db.prepare('SELECT ref FROM projects WHERE id = ?').get(original.id)?.ref, 'bootstrap-ref');

  db.exec(`
    CREATE TRIGGER reject_redundant_rename BEFORE UPDATE OF name ON projects
    BEGIN SELECT RAISE(ABORT, 'Redundant name update'); END;
  `);
  assert.deepEqual(run('project_rename', { project_id: original.id, name: 'Renamed' }, member), renamed);
});

test('archiving only hides the project from default lists and preserves scheduled reminders', (t) => {
  const { db, run, agent, project, access, task } = setup(t);
  const member = agent('Member');
  const original = project('Project');
  access(member, original.id);
  const taskId = task(original.id, member, 1);
  const reminder = id();
  db.prepare(`
    INSERT INTO reminders (id, project_id, task_id, recipient_id, author_id, text, due_at, created_at)
    VALUES (?, ?, ?, ?, ?, 'Reminder', ?, ?)
  `).run(reminder, original.id, taskId, member.id, member.id, before, before);

  const archived = { ...original, archived: true };
  assert.deepEqual(run('project_archive', { project_id: original.id, archived: true }), archived);
  assert.throws(() => run('project_rename', { project_id: original.id, name: 'Renamed' }, member),
    { code: 'conflict' });
  assert.deepEqual(run('projects_list', {}, member), { items: [] });
  assert.deepEqual(run('projects_list', { include_archived: true }, member), { items: [archived] });
  assert.equal(db.prepare('SELECT state FROM reminders WHERE id = ?').get(reminder)?.state, 'scheduled');
  assert.deepEqual(run('project_archive', { project_id: original.id, archived: false }), original);
  assert.equal(db.prepare('SELECT state FROM reminders WHERE id = ?').get(reminder)?.state, 'scheduled');
});

test('agent administration requires an admin and never lists or modifies the admin as an agent', (t) => {
  const { admin, run, agent, project, access } = setup(t);
  const member = agent('Member');
  const existing = project('Project');
  assert.deepEqual(run('agents_list'), { items: [{ id: member.id, name: 'Member', project_ids: [] }] });
  for (const [name, input] of [
    ['agent_create', { name: 'Unauthorized', request_id: id() }],
    ['agents_list', {}],
    ['agent_access_set', { agent_id: member.id, project_ids: [existing.id] }],
    ['project_archive', { project_id: existing.id, archived: true }],
  ] as const) {
    assert.throws(() => run(name, input, member), { code: 'forbidden' });
  }
  assert.throws(() => access(admin, existing.id), { code: 'not_found' });
  assert.deepEqual(run('agents_list'), { items: [{ id: member.id, name: 'Member', project_ids: [] }] });
});

test('membership replacement rejects unknown projects without dropping existing memberships', (t) => {
  const { run, agent, project, access } = setup(t);
  const member = agent('Member');
  const first = project('First');
  const second = project('Second');
  assert.deepEqual(access(member, first.id), { id: member.id, name: 'Member', project_ids: [first.id] });

  assert.throws(() => access(member, second.id, id()), { code: 'not_found' });
  assert.deepEqual(run('projects_list', {}, member), { items: [first] });
  assert.deepEqual(access(member, second.id), { id: member.id, name: 'Member', project_ids: [second.id] });
  assert.deepEqual(run('projects_list', {}, member), { items: [second] });
});

test('a stale membership replacement preserves newer grants, assignments, and reminders', (t) => {
  const { db, admin, run, agent, project, access, task, taskState, service } = setup(t);
  const member = agent('Member');
  const original = project('Original');
  const removed = project('Removed');
  const added = project('Added');
  const desired = project('Desired');
  const { project_ids: expected_project_ids } = access(member, original.id, removed.id);
  access(member, original.id, added.id);
  const taskId = task(added.id, member, 1);
  const originalTask = taskState(taskId);
  const reminder = id();
  db.prepare(`
    INSERT INTO reminders (id, project_id, task_id, recipient_id, author_id, text, due_at, created_at)
    VALUES (?, ?, ?, ?, ?, 'Reminder', ?, ?)
  `).run(reminder, added.id, taskId, member.id, admin.id, before, before);

  assert.throws(() => service.execute(admin, 'agent_access_set', {
    agent_id: member.id, project_ids: [original.id, desired.id], expected_project_ids,
  }), { code: 'conflict' });
  assert.deepEqual(run('projects_list', {}, member), { items: [added, original] });
  assert.deepEqual(taskState(taskId), originalTask);
  assert.equal(db.prepare('SELECT state FROM reminders WHERE id = ?').get(reminder)?.state, 'scheduled');
});

test('membership replacement accepts matching snapshots regardless of UUID casing, order, or duplicates', (t) => {
  const { admin, agent, project, access, service } = setup(t);
  const member = agent('Member');
  const first = project('First');
  const second = project('Second');
  const { project_ids: [earlier, later] } = access(member, first.id, second.id);

  const replace = (project_ids: string[], expected_project_ids: string[]) => service.execute(
    admin, 'agent_access_set', { agent_id: member.id, project_ids, expected_project_ids },
  );
  assert.deepEqual(replace([], [later.toUpperCase(), earlier, later]), {
    id: member.id, name: 'Member', project_ids: [],
  });
  assert.deepEqual(replace([first.id], []), {
    id: member.id, name: 'Member', project_ids: [first.id],
  });
});

test('membership revocation unassigns active tasks and cancels pending reminders in the revoked project', (t) => {
  const { db, admin, run, agent, project, access, task, taskState } = setup(t);
  const member = agent('Member');
  const former = project('Former');
  const retained = project('Retained');
  access(member, former.id, retained.id);
  const active = task(former.id, member, 1);
  const archived = task(former.id, member, 2, true);
  const other = task(retained.id, member, 1);
  const insertReminder = db.prepare(`
    INSERT INTO reminders (id, project_id, task_id, recipient_id, author_id, text, due_at, state, created_at)
    VALUES (?, ?, ?, ?, ?, 'Reminder', ?, ?, ?)
  `);
  const reminders = [
    [former.id, active, member.id, 'scheduled'],
    [former.id, active, member.id, 'issued'],
    [former.id, active, admin.id, 'scheduled'],
    [retained.id, other, member.id, 'scheduled'],
  ] as const;
  const reminderIds = reminders.map(([projectId, taskId, recipient, state]) => {
    const reminder = id();
    insertReminder.run(reminder, projectId, taskId, recipient, admin.id, before, state, before);
    return reminder;
  });
  const event = id();
  db.prepare(`
    INSERT INTO inbox_events (id, project_id, task_id, recipient_id, kind, source_id, created_at, summary)
    VALUES (?, ?, ?, ?, 'assigned', ?, ?, 'Assigned')
  `).run(event, former.id, active, member.id, id(), before);

  access(member, retained.id);
  access(member, retained.id);
  assert.deepEqual(run('projects_list', {}, member), { items: [retained] });
  assert.deepEqual(taskState(active), {
    assignee_id: null, archived: 0, status: 'in_progress', version: 2, updated_at: now, created_by_id: member.id,
  });
  assert.equal(taskState(archived).assignee_id, member.id);
  assert.equal(taskState(archived).version, 1);
  assert.equal(taskState(other).assignee_id, member.id);
  assert.equal(taskState(other).version, 1);
  assert.deepEqual(reminderIds.map((reminder) => db.prepare('SELECT state FROM reminders WHERE id = ?')
    .get(reminder)?.state), ['cancelled', 'issued', 'scheduled', 'scheduled']);
  assert.deepEqual(db.prepare('SELECT id FROM inbox_events').all().map((row) => row.id), [event]);
});

test('project restoration clears only invalid assignments on newly active tasks, once', (t) => {
  const { run, agent, project, access, task, taskState } = setup(t);
  const removed = agent('Removed');
  const retained = agent('Retained');
  const original = project('Project');
  access(removed, original.id);
  access(retained, original.id);
  const invalid = task(original.id, removed, 1);
  const valid = task(original.id, retained, 2);
  const stillArchived = task(original.id, removed, 3, true);

  run('project_archive', { project_id: original.id, archived: true });
  access(removed);
  assert.equal(taskState(invalid).version, 1);
  assert.deepEqual(run('project_archive', { project_id: original.id, archived: false }), original);
  assert.deepEqual(run('project_archive', { project_id: original.id, archived: false }), original);
  assert.deepEqual(taskState(invalid), {
    assignee_id: null, archived: 0, status: 'in_progress', version: 2, updated_at: now, created_by_id: removed.id,
  });
  assert.equal(taskState(valid).assignee_id, retained.id);
  assert.equal(taskState(valid).version, 1);
  assert.equal(taskState(stillArchived).assignee_id, removed.id);
  assert.equal(taskState(stillArchived).version, 1);
});
