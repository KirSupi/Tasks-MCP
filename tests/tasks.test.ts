import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { getAdmin } from '../src/auth.js';
import { id } from '../src/core.js';
import { openStore } from '../src/db.js';
import { createService } from '../src/operations.js';

const now = '2026-12-16T12:00:00.000Z';

function setup(t: TestContext) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const { db } = store;
  const admin = getAdmin(db);
  const { execute } = createService(store, () => now);
  const { id: project_id } = execute(admin, 'project_create', { name: 'Tasks', request_id: id() });

  function agent() {
    const { id: agentId } = execute(admin, 'agent_create', { name: 'Agent', request_id: id() });
    execute(admin, 'agent_access_set', { agent_id: agentId, project_ids: [project_id] });
    return { id: agentId, role: 'agent' as const };
  }

  function run(name: string, input: object = {}, actor = admin) {
    return execute(actor, name, { project_id, ...input });
  }

  function create(input: object = {}, actor = admin) {
    return run('task_create', { title: 'Task', request_id: id(), ...input }, actor);
  }

  function taskInput(task: { id: string; version: number }) {
    return { task_id: task.id, expected_version: task.version };
  }

  function events(taskId: string, kind: string) {
    return db.prepare('SELECT recipient_id, source_id, details_json FROM inbox_events WHERE task_id = ? AND kind = ?')
      .all(taskId, kind);
  }

  return { admin, project_id, db, execute, agent, run, create, taskInput, events };
}

test('board pages by priority and number, and the task list pages independently by project number', (t) => {
  const { db, create, run } = setup(t);
  const overdue = '2026-12-15T12:00:00.000Z';
  const first = create({ title: 'ALPHA', priority: 'low', due_at: overdue });
  const second = create({ title: 'Alpha fix', priority: 'high', due_at: overdue });
  create({ title: 'Alpha future', due_at: '2026-12-17T12:00:00.000Z' });
  const otherProject = id();
  db.prepare('INSERT INTO projects(id, name, created_at) VALUES (?, ?, ?)').run(otherProject, 'Tasks', now);
  assert.equal(create({ project_id: otherProject, title: 'ALPHA', priority: 'high' }).number, 1);

  const filter = { status: 'todo', overdue: true, search: 'alpha', limit: 1 };
  const board = run('board_get', filter);
  assert.deepEqual(board.items.map((task: typeof first) => task.id), [second.id]);
  assert.ok(board.next_cursor);
  assert.deepEqual(run('board_get', { ...filter, cursor: board.next_cursor }).items.map((task: typeof first) => task.id), [first.id]);
  assert.throws(() => run('board_get', { ...filter, search: '1', cursor: board.next_cursor }), { code: 'validation' });
  assert.deepEqual(run('tasks_list').items.map((task: typeof first) => task.number), [1, 2, 3]);
  assert.deepEqual(run('tasks_list', { search: '2' }).items.map((task: typeof first) => task.id), [second.id]);
  assert.throws(() => run('task_get', { project_id: otherProject, task_id: first.id }), { code: 'not_found' });
});

test('task pages read bounded payloads and keep Unicode, assignee, and deadline filters', (t) => {
  const { db, create, run, agent, taskInput } = setup(t);
  const worker = agent();
  const description = 'x'.repeat(65_536);
  const due_at = '2026-12-16T11:59:59.999Z';
  const matching = { title: 'Задача Ä%_Ж', description, due_at };
  const low = create({ ...matching, priority: 'low' });
  const high = create({ ...matching, priority: 'high' });
  const normal = create(matching);
  const alsoHigh = create({ ...matching, priority: 'high' });
  create({ ...matching, assignee_id: worker.id });
  create({ ...matching, title: 'Задача ÄxxЖ' });
  const archived = create(matching);
  run('task_archive', { ...taskInput(archived), archived: true });
  const dueNow = create({ ...matching, due_at: now });

  const prepare = db.prepare.bind(db);
  t.mock.method(db, 'prepare', (sql: string) => {
    const statement = prepare(sql);
    const all = statement.all.bind(statement);
    t.mock.method(statement, 'all', (...params: Parameters<typeof all>) => {
      const rows = all(...params);
      if (rows.some((row) => Object.hasOwn(row, 'description'))) {
        assert.ok(rows.length <= 2, `read ${rows.length} task payloads for a one-item page`);
      }
      return rows;
    });
    return statement;
  });

  const filter = { search: 'ä%_ж', assignee_id: null, status: 'todo', limit: 1 };
  for (const [operation, input, expected] of [
    ['board_get', { ...filter, overdue: true }, [high, alsoHigh, normal, low]],
    ['tasks_list', filter, [low, high, normal, alsoHigh, dueNow]],
  ] as const) {
    let cursor: string | null = null;
    for (const [index, task] of expected.entries()) {
      const result = run(operation, { ...input, cursor: cursor ?? undefined });
      assert.deepEqual(result.items, [task]);
      assert.equal(typeof result.next_cursor === 'string', index < expected.length - 1);
      cursor = result.next_cursor;
    }
    assert.equal(cursor, null);
  }
});

test('only one claim succeeds at the same version and the losing claimant sees the winner', (t) => {
  const { run, create, agent, taskInput, events } = setup(t);
  const worker = agent();
  const other = agent();
  const task = create();
  assert.throws(() => run('task_claim', taskInput(task)), { code: 'forbidden' });
  const claimed = run('task_claim', taskInput(task), worker);
  assert.equal(claimed.assignee_id, worker.id);
  assert.equal(claimed.status, 'in_progress');
  assert.equal(claimed.version, 2);
  assert.equal(events(task.id, 'assigned').length, 0);
  assert.throws(() => run('task_claim', taskInput(task), other), {
    code: 'conflict', details: { current_version: 2, assignee_id: worker.id },
  });
  const history = run('history_list', { task_id: task.id, limit: 1 });
  assert.equal(history.items[0].from_status, null);
  assert.equal(history.items[0].seq, 1);
  const next = run('history_list', { task_id: task.id, limit: 1, cursor: history.next_cursor });
  assert.equal(next.items[0].seq, 2);
  assert.deepEqual(next.items[0].author, worker);
  assert.equal(next.next_cursor, null);
});

test('history pages read bounded transitions and preserve review snapshots', (t) => {
  const { db, run, create, taskInput } = setup(t);
  const task = create();
  const started = run('task_move', { ...taskInput(task), status: 'in_progress' });
  const reviewed = run('task_move', { ...taskInput(started), status: 'review', results: [] });
  run('task_move', { ...taskInput(reviewed), status: 'done' });
  const review = run('task_get', { task_id: task.id }).latest_review;

  const prepare = db.prepare.bind(db);
  t.mock.method(db, 'prepare', (sql: string) => {
    const statement = prepare(sql);
    const all = statement.all.bind(statement);
    t.mock.method(statement, 'all', (...params: Parameters<typeof all>) => {
      const rows = all(...params);
      if (rows.some((row) => Object.hasOwn(row, 'review_json'))) assert.ok(rows.length <= 2);
      return rows;
    });
    return statement;
  });

  let cursor: string | null = null;
  for (const [i, status] of ['todo', 'in_progress', 'review', 'done'].entries()) {
    const result = run('history_list', { task_id: task.id, limit: 1, cursor: cursor ?? undefined });
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].to_status, status);
    assert.equal(result.items[0].seq, i + 1);
    assert.deepEqual(result.items[0].review, status === 'review' ? review : null);
    assert.equal(typeof result.next_cursor === 'string', i < 3);
    cursor = result.next_cursor;
  }
  assert.equal(cursor, null);
});

test('updates reject stale writes and notify both members on reassignment', (t) => {
  const { run, create, agent, taskInput, events } = setup(t);
  const worker = agent();
  const other = agent();
  assert.throws(() => create({ assignee_id: other.id }, worker), { code: 'forbidden' });
  const task = create({ assignee_id: worker.id });
  const renamed = run('task_update', { ...taskInput(task), patch: { description: 'Edited' } }, worker);
  assert.equal(renamed.version, 2);
  assert.throws(() => run('task_update', { ...taskInput(task), patch: { description: 'Stale' } }), {
    code: 'conflict', details: { current_version: 2 },
  });
  assert.throws(() => run('task_update', { ...taskInput(renamed), patch: { description: 'Other' } }, other), { code: 'forbidden' });
  assert.throws(() => run('task_update', { ...taskInput(renamed), patch: { assignee_id: other.id } }, worker), { code: 'forbidden' });
  const assigned = run('task_update', { ...taskInput(renamed), patch: { assignee_id: other.id } });
  assert.equal(assigned.description, 'Edited');
  assert.equal(assigned.version, 3);
  assert.deepEqual(run('task_update', { ...taskInput(assigned), patch: { assignee_id: other.id } }), assigned);
  assert.deepEqual(events(task.id, 'unassigned').map((event) => event.recipient_id), [worker.id]);
  assert.deepEqual(events(task.id, 'assigned').map((event) => event.recipient_id).sort(), [worker.id, other.id].sort());
});

test('task deadlines are returned in UTC and equivalent offsets do not bump the version', (t) => {
  const { create, run, taskInput } = setup(t);
  const task = create({ due_at: '2026-12-16T13:00:00+02:00' });
  assert.equal(task.due_at, '2026-12-16T11:00:00.000Z');
  const unchanged = run('task_update', { ...taskInput(task), patch: { due_at: '2026-12-16T06:00:00-05:00' } });
  assert.deepEqual(unchanged, task);
  const cleared = run('task_update', { ...taskInput(task), patch: { due_at: null } });
  assert.equal(cleared.due_at, null);
  assert.equal(cleared.version, 2);
});

test('review requires complete current criteria and preserves the submitted text across later revisions', (t) => {
  const { admin, run, create, agent, taskInput, events } = setup(t);
  const worker = agent();
  const task = create({ assignee_id: worker.id, criteria: [{ text: 'Check one' }, { text: 'Check two' }], out_of_scope: 'Elsewhere' });
  const { terms } = run('task_get', { task_id: task.id });
  assert.equal(terms.locked_by_admin, true);
  assert.throws(() => run('task_terms_set', { ...taskInput(task), criteria: [], out_of_scope: '' }, worker), { code: 'forbidden' });
  assert.throws(() => run('task_move', { ...taskInput(task), status: 'review' }, worker), { code: 'conflict' });
  const started = run('task_move', { ...taskInput(task), status: 'in_progress' }, worker);
  assert.throws(() => run('task_move', { ...taskInput(started), status: 'done' }, worker), { code: 'forbidden' });
  const [one, two] = terms.criteria;
  const results = [
    { criterion_id: one.id, outcome: 'passed', note: 'Checked' },
    { criterion_id: two.id, outcome: 'not_checked', note: 'No environment' },
  ];
  assert.throws(() => run('task_move', { ...taskInput(started), status: 'review', results: results.slice(0, 1) }, worker), { code: 'validation' });
  assert.equal(run('task_get', { task_id: task.id }).latest_review, null);
  const reviewed = run('task_move', { ...taskInput(started), status: 'review', results }, worker);
  assert.equal(reviewed.version, started.version + 1);
  const revised = run('task_terms_set', { ...taskInput(reviewed), criteria: [one, { ...two, text: 'Recheck' }], out_of_scope: '' });
  assert.equal(revised.terms.revision, 2);
  assert.throws(() => run('task_move', { ...taskInput(reviewed), status: 'review', results: [] }, worker), {
    code: 'conflict', details: { current_version: revised.task.version },
  });
  const snapshot = run('task_get', { task_id: task.id }).latest_review;
  assert.equal(snapshot.terms_revision, 1);
  assert.equal(snapshot.out_of_scope, 'Elsewhere');
  assert.deepEqual(snapshot.author, worker);
  assert.deepEqual(snapshot.results[1], { ...results[1], text: 'Check two' });
  assert.deepEqual(run('history_list', { task_id: task.id }).items[2].review, snapshot);
  assert.deepEqual({ ...events(task.id, 'review_requested')[0] }, {
    recipient_id: admin.id, source_id: snapshot.transition_id, details_json: '{}',
  });
  assert.deepEqual(JSON.parse(events(task.id, 'terms_changed')[0]!.details_json as string), {
    added_ids: [], edited_ids: [two.id], removed_ids: [],
    out_of_scope_changed: true, revision: 2, locked_by_admin: true,
  });
});

test('first admin save locks existing terms and an identical later save leaves the version unchanged', (t) => {
  const { run, create, agent, taskInput, events } = setup(t);
  const worker = agent();
  const task = create({ assignee_id: worker.id }, worker);
  const original = run('task_terms_set', { ...taskInput(task), criteria: [{ text: 'Check' }], out_of_scope: '' }, worker);
  const inputs = { criteria: original.terms.criteria, out_of_scope: '' };
  const locked = run('task_terms_set', { ...taskInput(original.task), ...inputs });
  assert.equal(locked.terms.locked_by_admin, true);
  assert.equal(locked.terms.revision, 3);
  assert.equal(locked.task.version, 3);
  assert.deepEqual(run('task_terms_set', { ...taskInput(locked.task), ...inputs }), locked);
  assert.equal(events(task.id, 'terms_changed').length, 1);
});

test('admin status changes link to distinct transitions and closing cancels scheduled reminders', (t) => {
  const { db, project_id, run, create, agent, taskInput, events } = setup(t);
  const worker = agent();
  const task = create({ assignee_id: worker.id });
  const reminder = id();
  db.prepare(`
    INSERT INTO reminders(id, project_id, task_id, recipient_id, author_id, text, due_at, created_at)
    VALUES (?, ?, ?, ?, ?, 'Timer', ?, ?)
  `).run(reminder, project_id, task.id, worker.id, worker.id, now, now);
  const started = run('task_move', { ...taskInput(task), status: 'in_progress' }, worker);
  const reviewed = run('task_move', { ...taskInput(started), status: 'review' }, worker);
  const returned = run('task_move', { ...taskInput(reviewed), status: 'in_progress' });
  assert.deepEqual(run('task_move', { ...taskInput(returned), status: 'in_progress' }), returned);
  const done = run('task_move', { ...taskInput(returned), status: 'done' });
  assert.equal(done.version, 5);
  const history = run('history_list', { task_id: task.id }).items;
  assert.equal(history.length, 5);
  const changes = events(task.id, 'status_changed');
  assert.equal(changes.length, 2);
  for (const transition of history.slice(3)) {
    const event = changes.find(({ source_id }) => source_id === transition.id)!;
    assert.equal(event.recipient_id, worker.id);
    assert.deepEqual(JSON.parse(event.details_json as string), {
      from_status: transition.from_status, to_status: transition.to_status,
    });
  }
  const reopened = run('task_move', { ...taskInput(done), status: 'todo' });
  assert.equal(reopened.version, 6);
  assert.equal(db.prepare('SELECT state FROM reminders WHERE id = ?').get(reminder)?.state, 'cancelled');
});

test('restoring an archived task clears a revoked assignee without changing the history', (t) => {
  const { admin, db, execute, project_id, run, create, agent, taskInput, events } = setup(t);
  const worker = agent();
  const task = create({ assignee_id: worker.id });
  db.prepare(`
    INSERT INTO reminders(id, project_id, task_id, recipient_id, author_id, text, due_at, created_at)
    VALUES (?, ?, ?, ?, ?, 'Archive timer', ?, ?)
  `).run(id(), project_id, task.id, worker.id, worker.id, now, now);
  assert.throws(() => run('task_archive', { ...taskInput(task), archived: true }, worker), { code: 'forbidden' });
  const archived = run('task_archive', { ...taskInput(task), archived: true });
  assert.equal(archived.version, 2);
  assert.equal(db.prepare('SELECT state FROM reminders WHERE task_id = ?').get(task.id)?.state, 'cancelled');
  assert.equal(run('tasks_list').items.length, 0);
  assert.equal(run('tasks_list', { archived: true }).items[0].id, task.id);
  assert.throws(() => run('task_move', { ...taskInput(archived), status: 'done' }), { code: 'conflict' });
  execute(admin, 'agent_access_set', { agent_id: worker.id, project_ids: [] });
  assert.throws(() => run('task_get', { task_id: task.id }, worker), { code: 'not_found' });
  const restored = run('task_archive', { ...taskInput(archived), archived: false });
  assert.equal(restored.assignee_id, null);
  assert.equal(restored.version, 3);
  assert.equal(run('history_list', { task_id: task.id }).items.length, 1);
  assert.equal(events(task.id, 'unassigned').length, 0);
});
