import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { getAdmin } from '../src/auth.js';
import type { BoardColumn as Column } from '../src/contracts.js';
import { id } from '../src/core.js';
import { openStore } from '../src/db.js';
import { createService } from '../src/operations.js';

const now = '2026-12-16T12:00:00.000Z';
const enable = (columns: Column[], columnId: string) => columns.map((column) =>
  column.id === columnId ? { ...column, enabled: true } : column);
const replace = (columns: Column[], source: string, target: string) => enable(columns, target).map((column) =>
  column.id === source ? { ...column, enabled: false } : column);

function setup(t: TestContext) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const admin = getAdmin(store.db);
  const { execute } = createService(store, () => now);
  const project = () => execute(admin, 'project_create', { name: 'Board', request_id: id() }).id as string;
  const project_id = project();
  const args = { project_id };
  const run = (name: string, input: object = {}, actor = admin) => execute(actor, name, { ...args, ...input });
  const get = (scope: object = args) => execute(admin, 'board_statuses_get', scope);
  const save = (scope: object, version: string, columns: Column[] | null, extra: object = {}) =>
    execute(admin, 'board_statuses_set', { ...scope, expected_version: version, columns, ...extra });
  const create = (input: object = {}) => run('task_create', { request_id: id(), title: 'Task', ...input });
  const agent = (project_ids = [project_id]) => {
    const account = execute(admin, 'agent_create', { request_id: id(), name: 'Agent' });
    execute(admin, 'agent_access_set', { agent_id: account.id, project_ids });
    return { role: 'agent' as const, id: account.id as string };
  };
  return { db: store.db, project, args, run, get, save, create, agent };
}

test('the four legacy columns stay active on a fresh board; projects inherit live global changes until detached', (t) => {
  const { project, args, get, save } = setup(t);
  const global = get({});
  assert.deepEqual(global.columns.filter((column: Column) => column.enabled).map((column: Column) => column.id),
    ['todo', 'in_progress', 'review', 'done']);
  assert.equal(global.defaults.find((column: Column) => column.id === 'todo').labels.ru, 'К выполнению');
  assert.equal(get().inherited, true);
  const changed = save({}, global.version, enable(global.columns, 'backlog'));
  assert.deepEqual(get({ project_id: project() }).columns, changed.columns);
  const inherited = get();
  const detached = save(args, inherited.version, replace(inherited.columns, 'todo', 'backlog'));
  assert.equal(detached.inherited, false);
  const renamed = changed.columns.map((column: Column) => column.id === 'todo' ? { ...column, name: 'Ready' } : column);
  save({}, changed.version, renamed);
  assert.deepEqual(get().columns, detached.columns);
  const reset = save(args, get().version, null);
  assert.equal(reset.inherited, true);
  assert.deepEqual(reset.columns, renamed);
});

test('stale global versions invalidate inherited editors and reset versions cannot revive stale edits', (t) => {
  const { args, get, save } = setup(t);
  const inherited = get();
  const global = get({});
  save({}, global.version, enable(global.columns, 'backlog'));
  assert.throws(() => save(args, inherited.version, inherited.columns), { code: 'conflict' });
  const fresh = get();
  const detached = save(args, fresh.version, fresh.columns);
  const reset = save(args, detached.version, null);
  assert.notEqual(reset.version, fresh.version);
  assert.throws(() => save(args, fresh.version, fresh.columns), { code: 'conflict' });
});

test('disabling an occupied global column previews archived projects and tasks but leaves project overrides alone', (t) => {
  const { project, args, run, get, save, create } = setup(t);
  const original = create();
  const archived = run('task_archive', { task_id: original.id, expected_version: original.version, archived: true });
  run('project_archive', { archived: true });
  const local = { project_id: project() };
  const override = get(local);
  save(local, override.version, override.columns);
  const untouched = create(local);
  const global = get({});
  const columns = replace(global.columns, 'todo', 'backlog');
  const preview = save({}, global.version, columns, { preview: true });
  assert.deepEqual(preview.affected, [{ column_id: 'todo', status: 'todo', count: 1, target_column_ids: ['backlog'] }]);
  assert.equal(get({}).version, global.version);
  assert.throws(() => save({}, global.version, columns), { code: 'conflict' });
  assert.throws(() => save({}, global.version, columns, { remaps: [
    { from_column_id: 'todo', to_column_id: 'backlog', expected_count: 2 },
  ] }), { code: 'conflict' });
  assert.throws(() => save({}, global.version, columns, { remaps: [
    { from_column_id: 'todo', to_column_id: 'done', expected_count: 1 },
  ] }), { code: 'validation' });
  save({}, global.version, columns, { remaps: [
    { from_column_id: 'todo', to_column_id: 'backlog', expected_count: 1 },
  ] });
  const tasks = run('tasks_list', { archived: true, column_id: 'backlog' }).items;
  assert.deepEqual(tasks.map(({ id, version }: { id: string; version: number }) => [id, version]),
    [[archived.id, archived.version + 1]]);
  assert.equal(run('task_get', { ...local, task_id: untouched.id }).task.column_id, 'todo');
  assert.equal(get(args).inherited, true);
});

test('reset requires an explicit remap for occupied custom columns and snapshots the old label', (t) => {
  const { args, run, get, save, create, agent } = setup(t);
  const member = agent();
  const initial = get();
  const custom: Column = { id: id(), status: 'todo', name: 'Waiting for input', color: '#1859aa', icon: 'circle', enabled: true };
  const local = save(args, initial.version, [...initial.columns, custom]);
  const task = create({ assignee_id: member.id, due_at: '2026-12-20T10:00:00Z' });
  const ref = { task_id: task.id };
  const moved = run('task_move', { ...ref, expected_version: task.version, status: 'todo', column_id: custom.id });
  const reminder = run('reminder_set', { ...ref, request_id: id(), recipient: member, text: 'Check input',
    due_at: '2026-12-18T12:00:00Z' });
  assert.equal(save(args, local.version, null, { preview: true }).affected[0].count, 1);
  assert.throws(() => save(args, local.version, null), { code: 'conflict' });
  save(args, local.version, null, { remaps: [{ from_column_id: custom.id, to_column_id: 'todo', expected_count: 1 }] });
  const updated = run('task_get', ref).task;
  assert.equal(updated.column_id, 'todo');
  assert.equal(updated.version, moved.version + 1);
  assert.equal(updated.assignee_id, member.id);
  assert.equal(updated.due_at, task.due_at);
  assert.deepEqual(run('reminders_list', ref).items, [reminder]);
  const latest = run('history_list', ref).items.at(-1);
  assert.equal(latest.from_column_id, custom.id);
  assert.deepEqual(latest.from_column_label, { en: custom.name, ru: custom.name });
  assert.equal(latest.to_column_id, 'todo');
  assert.equal(latest.review, null);
  const inherited = get();
  assert.throws(() => save(args, inherited.version, [...inherited.columns, { ...custom, status: 'review' }]), {
    code: 'validation', details: { field: `columns.${inherited.columns.length}.status` },
  });
});

test('a stale remap count and a failed definition write leave tasks, history and the board untouched', (t) => {
  const { db, args, run, get, save, create } = setup(t);
  const first = create();
  const before = get();
  const columns = replace(before.columns, 'todo', 'backlog');
  const preview = save(args, before.version, columns, { preview: true });
  assert.equal(preview.affected[0].count, 1);
  create();
  const remap = (expected_count: number) => ({
    remaps: [{ from_column_id: 'todo', to_column_id: 'backlog', expected_count }],
  });
  assert.throws(() => save(args, before.version, columns, remap(1)), {
    code: 'conflict', details: { field: 'remaps', affected: [
      { column_id: 'todo', status: 'todo', count: 2, target_column_ids: ['backlog'] },
    ] },
  });
  db.exec(`
    CREATE TRIGGER reject_board_write BEFORE UPDATE OF board_columns_json ON projects
    BEGIN SELECT RAISE(ABORT, 'test: reject definition write'); END;
  `);
  assert.throws(() => save(args, before.version, columns, remap(2)), { code: 'storage_unavailable' });
  assert.deepEqual(get(), before);
  assert.equal(run('board_get', { status: 'todo', column_id: 'todo' }).items.length, 2);
  assert.deepEqual(run('task_get', { task_id: first.id }).task, first);
  assert.equal(run('history_list', { task_id: first.id }).items.length, 1);
});

test('board config is scoped to authorized readers and validates stable identity, names, colors, icons and behavior coverage', (t) => {
  const { run, args, get, save, agent } = setup(t);
  const member = agent();
  assert.deepEqual(run('board_statuses_get', {}, member), get());
  assert.throws(() => run('board_statuses_get', {}, agent([])), { code: 'not_found' });
  assert.throws(() => run('board_statuses_get', { project_id: undefined }, member), { code: 'validation' });
  const { columns, version } = get();
  assert.throws(() => run('board_statuses_set', { expected_version: version, columns }, member), { code: 'forbidden' });
  const edit = (patch: Partial<Column>) => [{ ...columns[0], ...patch }, ...columns.slice(1)];
  for (const invalid of [
    edit({ status: 'done' }), edit({ name: '  ' }), edit({ name: 'DONE' }), edit({ name: 'Готово' }),
    edit({ color: 'blue' }), edit({ icon: 'not-an-icon' }), edit({ enabled: false }), edit({ id: 'done' }),
  ]) {
    assert.throws(() => save(args, version, invalid), { code: 'validation' });
  }
  assert.equal(get().version, version);
});

test('exact filters restrict the legacy behavior result and bind cursors to the column', (t) => {
  const { args, run, get, save, create } = setup(t);
  const { columns, version } = get();
  save(args, version, enable(columns, 'backlog'));
  const high = create({ priority: 'high' });
  const low = create({ priority: 'low' });
  const normal = create();
  run('task_move', { task_id: high.id, expected_version: high.version, status: 'todo', column_id: 'backlog' });
  const board = run('board_get', { status: 'todo', column_id: 'todo', limit: 1 });
  assert.deepEqual(board.items.map((item: { id: string }) => item.id), [normal.id]);
  assert.ok(board.next_cursor);
  assert.deepEqual(run('board_get', { status: 'todo', column_id: 'todo', cursor: board.next_cursor }).items
    .map((item: { id: string }) => item.id), [low.id]);
  assert.throws(() => run('board_get', { status: 'todo', column_id: 'backlog', cursor: board.next_cursor }), { code: 'validation' });
  assert.deepEqual(run('board_get', { status: 'todo' }).items.map((item: { id: string }) => item.id), [high.id, normal.id, low.id]);
  assert.deepEqual(run('tasks_list', { column_id: 'backlog' }).items.map((item: { id: string }) => item.id), [high.id]);
  assert.throws(() => run('tasks_list', { status: 'review', column_id: 'backlog' }), { code: 'validation' });
  assert.throws(() => run('tasks_list', { column_id: id() }), { code: 'validation' });
});

test('create, claim and legacy moves resolve defaults; exact moves retain permissions and review snapshots', (t) => {
  const { args, run, get, save, create, agent } = setup(t);
  const member = agent();
  const { columns, version } = get();
  save(args, version, enable(enable(replace(replace(columns, 'todo', 'backlog'), 'in_progress', 'blocked'), 'on_hold'), 'testing'));
  const task = create({ criteria: [{ text: 'Works' }] });
  assert.equal(task.column_id, 'backlog');
  const ref = { task_id: task.id };
  const claimed = run('task_claim', { ...ref, expected_version: task.version }, member);
  assert.equal(claimed.column_id, 'blocked');
  assert.equal(claimed.assignee_id, member.id);
  const move = (expected_version: number, status: string, extra: object = {}) =>
    run('task_move', { ...ref, expected_version, status, ...extra }, member);
  const held = move(claimed.version, 'in_progress', { column_id: 'on_hold' });
  assert.equal(held.version, claimed.version + 1);
  assert.deepEqual(move(held.version, 'in_progress', { column_id: 'on_hold' }), held);
  assert.throws(() => move(held.version, 'in_progress', { column_id: 'in_progress' }), { code: 'validation' });
  assert.throws(() => move(held.version, 'in_progress', { column_id: 'testing' }), { code: 'validation' });
  assert.throws(() => move(held.version, 'done'), { code: 'forbidden' });
  assert.throws(() => move(held.version, 'review'), { code: 'validation' });
  const criterion = run('task_get', ref).terms.criteria[0];
  const results = [{ criterion_id: criterion.id, outcome: 'passed', note: 'Checked' }];
  const reviewed = move(held.version, 'review', { results });
  const report = run('task_get', ref).latest_review;
  assert.equal(report.terms_revision, 1);
  assert.deepEqual(report.author, member);
  assert.throws(() => move(reviewed.version, 'review', { column_id: 'testing', results }), { code: 'validation' });
  const testing = move(reviewed.version, 'review', { column_id: 'testing' });
  assert.equal(testing.column_id, 'testing');
  assert.deepEqual(run('task_get', ref).latest_review, report);
  assert.equal(run('history_list', ref).items.at(-1).review, null);
  const local = get();
  save(args, local.version, replace(local.columns, 'testing', 'review'), { remaps: [
    { from_column_id: 'testing', to_column_id: 'review', expected_count: 1 },
  ] });
  assert.deepEqual(run('task_get', ref).latest_review, report);
  assert.equal(run('inbox_list').items.filter((event: { kind: string }) => event.kind === 'review_requested').length, 1);
});
