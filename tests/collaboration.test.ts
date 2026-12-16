import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { getAdmin } from '../src/auth.js';
import type { Context, Principal } from '../src/core.js';
import { openStore } from '../src/db.js';
import { handlers, purgeExpiredDrafts, taskExtras } from '../src/domain/collaboration.js';

const sameTime = '2026-12-16T12:00:00.000Z';

async function fixture(t: TestContext) {
  const serviceModule = await import('../src/operations.js').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') return null;
    throw error;
  });
  assert.ok(serviceModule, 'collaboration operations must be registered in the service');
  const store = openStore(':memory:');
  t.after(() => store.close());
  let now = sameTime;
  const service = serviceModule.createService(store, () => now);
  const admin = getAdmin(store.db);
  const execute = (actor: Principal, name: string, input: object = {}) => service.execute(actor, name, input);
  const project = execute(admin, 'project_create', { name: 'Project', request_id: randomUUID() });
  const otherProject = execute(admin, 'project_create', { name: 'Other project', request_id: randomUUID() });
  const addAgent = (name: string): Principal => {
    const { id } = execute(admin, 'agent_create', { name, request_id: randomUUID() });
    execute(admin, 'agent_access_set', { agent_id: id, project_ids: [project.id] });
    return { role: 'agent', id };
  };
  const agent = addAgent('Assigned agent');
  const peer = addAgent('Other agent');
  const makeTask = (projectId = project.id, assignee: string | null = agent.id) => {
    const task = execute(admin, 'task_create', {
      project_id: projectId, title: 'Task', request_id: randomUUID(), assignee_id: assignee,
    });
    return { project_id: projectId, task_id: task.id };
  };
  const task = makeTask();
  const uploadInput = (data_base64: string, project_id = project.id) => ({
    project_id, request_id: randomUUID(), name: '../sample.bin', mime_type: 'application/octet-stream', data_base64,
  });
  const upload = (actor: Principal, data = 'AP8B', projectId = project.id) =>
    execute(actor, 'file_upload', uploadInput(data, projectId));
  const card = (actor: Principal = admin) => execute(actor, 'task_get', task);
  const tick = (at: string) => { now = at; };
  return { store, execute, admin, agent, peer, project, otherProject, makeTask, task, uploadInput, upload, card, tick };
}

test('the handler transaction rolls back attachments and the comment if event insertion fails', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const ctx: Context = { db: store.db, actor: getAdmin(store.db), now: sameTime };
  const project = randomUUID();
  const task = randomUUID();
  const agent = randomUUID();
  store.db.prepare("INSERT INTO projects(id, name, created_at) VALUES (?, 'Project', ?)").run(project, sameTime);
  store.db.prepare("INSERT INTO principals(id, role, name, created_at) VALUES (?, 'agent', 'Agent', ?)")
    .run(agent, sameTime);
  store.db.prepare('INSERT INTO project_memberships (agent_id, project_id) VALUES (?, ?)').run(agent, project);
  store.db.prepare(`
    INSERT INTO tasks(id, project_id, number, title, assignee_id, created_by_id, created_at, updated_at)
    VALUES (?, ?, 1, 'Task', ?, ?, ?, ?)
  `).run(task, project, agent, ctx.actor.id, sameTime, sameTime);
  const execute = (name: string, input: object) => store.transaction(() => handlers[name]!(ctx, input));
  const draft = execute('file_upload', {
    project_id: project, name: 'binary', mime_type: 'application/octet-stream', data_base64: 'AP8B',
  });
  store.db.exec(`
    CREATE TEMP TRIGGER fail_event BEFORE INSERT ON inbox_events
    BEGIN SELECT raise(ABORT, 'event insert failed'); END;
  `);
  const scope = { project_id: project, task_id: task };
  assert.throws(() => execute('comment_add', { ...scope, body: '', file_ids: [draft.id] }), /event insert failed/);
  assert.deepEqual(execute('comments_list', scope), { items: [], next_cursor: null });
  store.db.exec('DROP TRIGGER fail_event');
  const first = execute('comment_add', { ...scope, body: '', file_ids: [draft.id] });
  assert.deepEqual(first.files, [draft]);
  assert.equal(first.seq, 1);
  assert.deepEqual(execute('file_read', { project_id: project, file_id: draft.id, limit_bytes: 2 }), {
    file: draft, data_base64: 'AP8=', next_offset: 2,
  });
  const unused = execute('file_upload', {
    project_id: project, name: 'empty', mime_type: 'text/plain', data_base64: '',
  });
  ctx.now = '2026-12-17T12:00:00.000Z';
  store.transaction(() => purgeExpiredDrafts(ctx));
  assert.equal(store.db.prepare('SELECT 1 FROM files WHERE id = ?').get(unused.id), undefined);
  assert.equal(execute('file_read', { project_id: project, file_id: draft.id }).data_base64, 'AP8B');
  assert.deepEqual(taskExtras(ctx, { id: task, project_id: project }), {
    files: [], code_refs: [], latest_handoff: null,
  });
});

test('file reads return exact byte chunks and make a draft visible only to its author', async (t) => {
  const { execute, agent, peer, task, upload } = await fixture(t);
  const draft = upload(agent);
  assert.equal(draft.name, '../sample.bin');
  assert.equal(draft.size_bytes, 3);
  assert.deepEqual(draft.author, agent);
  const input = { project_id: task.project_id, file_id: draft.id };
  assert.throws(() => execute(peer, 'file_read', input), { code: 'not_found' });
  assert.deepEqual(execute(agent, 'file_read', { ...input, limit_bytes: 2 }), {
    file: draft, data_base64: 'AP8=', next_offset: 2,
  });
  assert.deepEqual(execute(agent, 'file_read', { ...input, offset: 2 }), {
    file: draft, data_base64: 'AQ==', next_offset: null,
  });
  const empty = upload(agent, '');
  assert.deepEqual(execute(agent, 'file_read', { ...input, file_id: empty.id }), {
    file: empty, data_base64: '', next_offset: null,
  });
});

test('upload validates Base64, checks the decoded size, and expires only unattached drafts', async (t) => {
  const { store, execute, admin, agent, task, uploadInput, tick } = await fixture(t);
  store.db.prepare('UPDATE settings SET max_file_bytes = 2').run();
  assert.throws(() => execute(agent, 'file_upload', uploadInput('AP8B')), { code: 'file_too_large' });
  assert.throws(() => execute(agent, 'file_upload', uploadInput('$$$$')), { code: 'validation' });
  const attached = execute(agent, 'file_upload', uploadInput('AP8='));
  execute(agent, 'file_attach', { ...task, file_id: attached.id });
  const input = uploadInput('AQ==');
  const expired = execute(agent, 'file_upload', input);
  tick('2026-12-17T11:59:59.999Z');
  assert.deepEqual(execute(agent, 'file_upload', input), expired);
  tick('2026-12-17T12:00:00.000Z');
  assert.throws(() => execute(agent, 'file_upload', input), { code: 'gone' });
  assert.throws(() => execute(agent, 'file_attach', { ...task, file_id: expired.id }), { code: 'not_found' });
  assert.throws(() => execute(agent, 'file_read', { project_id: task.project_id, file_id: expired.id }), {
    code: 'not_found',
  });
  assert.equal(store.db.prepare('SELECT 1 FROM files WHERE id = ?').get(expired.id), undefined);
  assert.equal(execute(admin, 'file_read', { project_id: task.project_id, file_id: attached.id }).data_base64, 'AP8=');
});

test('direct attachment is idempotent for its author and cannot move between tasks', async (t) => {
  const { execute, admin, agent, peer, task, makeTask, upload, card, otherProject } = await fixture(t);
  const draft = upload(agent);
  const input = { ...task, file_id: draft.id };
  assert.throws(() => execute(peer, 'file_attach', input), { code: 'not_found' });
  const external = upload(admin, 'AQ==', otherProject.id);
  assert.throws(() => execute(agent, 'file_attach', { ...task, file_id: external.id }), { code: 'not_found' });
  assert.deepEqual(execute(agent, 'file_attach', input), draft);
  assert.deepEqual(execute(agent, 'file_attach', input), draft);
  assert.throws(() => execute(agent, 'file_attach', { ...makeTask(), file_id: draft.id }), { code: 'conflict' });
  assert.equal(execute(peer, 'file_read', { project_id: task.project_id, file_id: draft.id }).data_base64, 'AP8B');
  assert.deepEqual(card().files, [draft]);
  assert.equal(card().task.version, 1);
});

test('publishing fails atomically if any file is invalid; replay keeps one comment and one event', async (t) => {
  const { store, execute, admin, agent, peer, task, upload, card } = await fixture(t);
  const own = upload(admin);
  const foreign = upload(agent);
  const publication = { ...task, request_id: randomUUID(), body: '', file_ids: [own.id, foreign.id] };
  assert.throws(() => execute(admin, 'comment_add', publication), { code: 'not_found' });
  assert.deepEqual(execute(agent, 'comments_list', task), { items: [], next_cursor: null });
  assert.throws(() => execute(peer, 'file_read', { project_id: task.project_id, file_id: own.id }), {
    code: 'not_found',
  });
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM inbox_events WHERE kind = 'admin_comment'").get()?.n, 0);
  const valid = { ...publication, file_ids: [own.id] };
  const comment = execute(admin, 'comment_add', valid);
  assert.deepEqual(execute(admin, 'comment_add', valid), comment);
  assert.deepEqual(execute(agent, 'comments_list', task).items, [comment]);
  assert.deepEqual(comment.files, [own]);
  assert.deepEqual(comment.author, admin);
  assert.equal(comment.seq, 1);
  assert.throws(() => execute(admin, 'file_attach', { ...task, file_id: own.id }), { code: 'conflict' });
  const events = store.db.prepare("SELECT recipient_id, source_id, file_ids_json FROM inbox_events WHERE kind = 'admin_comment'").all();
  assert.deepEqual(events.map((row) => ({ ...row, file_ids_json: JSON.parse(row.file_ids_json as string) })), [
    { recipient_id: agent.id, source_id: comment.id, file_ids_json: [own.id] },
  ]);
  assert.deepEqual(card().files, []);
  assert.equal(card().task.version, 1);
});

test('comments paginate in publication order with equal timestamps and can be added to a done task', async (t) => {
  const { store, execute, admin, agent, task } = await fixture(t);
  execute(admin, 'task_move', { ...task, expected_version: 1, status: 'done' });
  assert.throws(() => execute(agent, 'comment_add', { ...task, request_id: randomUUID(), body: ' ' }), {
    code: 'validation',
  });
  const first = execute(agent, 'comment_add', { ...task, request_id: randomUUID(), body: 'first' });
  const second = execute(agent, 'comment_add', { ...task, request_id: randomUUID(), body: 'second' });
  const page = execute(agent, 'comments_list', { ...task, limit: 1 });
  assert.deepEqual(page.items, [first]);
  assert.ok(page.next_cursor);
  assert.deepEqual(execute(agent, 'comments_list', { ...task, limit: 1, cursor: page.next_cursor }), {
    items: [second], next_cursor: null,
  });
  assert.equal(second.seq, 2);
  const recipients = store.db.prepare("SELECT recipient_id FROM inbox_events WHERE kind = 'agent_comment'").all();
  assert.deepEqual(recipients.map((row) => row.recipient_id), [admin.id, admin.id]);
});

test('comment pages read bounded bodies and fetch attachments only for returned comments', async (t) => {
  const { store, execute, agent, task, upload } = await fixture(t);
  const published = Array.from({ length: 4 }, (_, i) => {
    const file = upload(agent);
    return execute(agent, 'comment_add', {
      ...task, request_id: randomUUID(), body: `Comment ${i}`, file_ids: [file.id],
    });
  });

  const db = store.db;
  const prepare = db.prepare.bind(db);
  const attachmentsRead: unknown[] = [];
  t.mock.method(db, 'prepare', (sql: string) => {
    const statement = prepare(sql);
    const all = statement.all.bind(statement);
    t.mock.method(statement, 'all', (...params: Parameters<typeof all>) => {
      const rows = all(...params);
      if (rows.some((row) => Object.hasOwn(row, 'body'))) assert.ok(rows.length <= 2);
      attachmentsRead.push(...rows.filter((row) => Object.hasOwn(row, 'mime_type')).map((row) => row.id));
      return rows;
    });
    return statement;
  });

  const page = execute(agent, 'comments_list', { ...task, limit: 1 });
  assert.deepEqual(page.items, [published[0]]);
  assert.deepEqual(attachmentsRead, [published[0].files[0].id]);
  assert.ok(page.next_cursor);
  const next = execute(agent, 'comments_list', { ...task, limit: 1, cursor: page.next_cursor });
  assert.deepEqual(next.items, [published[1]]);
  assert.deepEqual(attachmentsRead, [published[0].files[0].id, published[1].files[0].id]);
});

test('handoffs paginate newest first, replay once, and require the current assignee or admin', async (t) => {
  const { execute, admin, agent, peer, task, card } = await fixture(t);
  const input = {
    ...task, request_id: randomUUID(), done: 'Updated module', checked: 'Tests passed',
    next_step: 'Review module', remaining: 'Get review',
  };
  assert.equal(card().latest_handoff, null);
  assert.throws(() => execute(peer, 'handoff_add', input), { code: 'forbidden' });
  const first = execute(agent, 'handoff_add', input);
  const latestInput = { ...input, request_id: randomUUID(), next_step: 'Merge reviewed module', location_note: 'Local copy' };
  const latest = execute(agent, 'handoff_add', latestInput);
  assert.deepEqual(execute(agent, 'handoff_add', latestInput), latest);
  assert.deepEqual(card(peer).latest_handoff, latest);
  assert.deepEqual(latest.author, agent);
  assert.equal(latest.created_at, sameTime);
  const page = execute(peer, 'handoffs_list', { ...task, limit: 1 });
  assert.deepEqual(page.items, [latest]);
  assert.deepEqual(execute(peer, 'handoffs_list', { ...task, limit: 1, cursor: page.next_cursor }), {
    items: [first], next_cursor: null,
  });
  assert.equal(card().task.version, 1);
  execute(admin, 'task_update', { ...task, expected_version: 1, patch: { assignee_id: peer.id } });
  assert.throws(() => execute(agent, 'handoff_add', latestInput), { code: 'forbidden' });
  execute(admin, 'task_move', { ...task, expected_version: 2, status: 'done' });
  assert.throws(() => execute(admin, 'handoff_add', { ...input, request_id: randomUUID() }), { code: 'conflict' });
  assert.deepEqual(card().latest_handoff, latest);
});

test('handoff pages read bounded payloads and resume newest first from a removed cursor row', async (t) => {
  const { store, execute, agent, task } = await fixture(t);
  const handoffs = Array.from({ length: 4 }, (_, i) => execute(agent, 'handoff_add', {
    ...task, request_id: randomUUID(), done: `Step ${i}`, checked: 'Checked', next_step: 'Next', remaining: 'None',
  }));
  const db = store.db;
  const prepare = db.prepare.bind(db);
  t.mock.method(db, 'prepare', (sql: string) => {
    const statement = prepare(sql);
    const all = statement.all.bind(statement);
    t.mock.method(statement, 'all', (...params: Parameters<typeof all>) => {
      const rows = all(...params);
      if (rows.some((row) => Object.hasOwn(row, 'next_step'))) assert.ok(rows.length <= 2);
      return rows;
    });
    return statement;
  });
  const input = { ...task, limit: 1 };
  const first = execute(agent, 'handoffs_list', input);
  assert.deepEqual(first.items, [handoffs[3]]);
  assert.ok(first.next_cursor);
  const [, key] = JSON.parse(Buffer.from(first.next_cursor, 'base64url').toString());
  assert.deepEqual(key, [-4]);
  db.prepare('DELETE FROM handoffs WHERE id = ?').run(handoffs[3].id);
  const next = execute(agent, 'handoffs_list', { ...input, cursor: first.next_cursor });
  assert.deepEqual(next.items, [handoffs[2]]);
  assert.ok(next.next_cursor);
});

test('code references preserve client paths, are task-scoped, and do not change task version', async (t) => {
  const { execute, admin, agent, peer, task, makeTask, card } = await fixture(t);
  const input = {
    ...task, request_id: randomUUID(), repo: 'D:\\dev\\billing', branch: 'billing',
    worktree: '/home/dev/billing', commit: 'abcdef1',
  };
  assert.deepEqual(card().code_refs, []);
  assert.throws(() => execute(peer, 'code_ref_add', input), { code: 'forbidden' });
  const ref = execute(agent, 'code_ref_add', input);
  assert.deepEqual(execute(agent, 'code_ref_add', input), ref);
  assert.equal(ref.repo, 'D:\\dev\\billing');
  assert.equal(ref.worktree, '/home/dev/billing');
  assert.equal(ref.change_url, null);
  assert.deepEqual(ref.author, agent);
  const other = execute(admin, 'code_ref_add', { ...task, request_id: randomUUID(), repo: '/repo' });
  assert.equal(other.branch, null);
  assert.equal(other.commit, null);
  assert.deepEqual(card(peer).code_refs, [ref, other]);
  assert.throws(() => execute(peer, 'code_ref_remove', { ...task, ref_id: ref.id }), { code: 'forbidden' });
  assert.throws(() => execute(admin, 'code_ref_remove', { ...makeTask(), ref_id: ref.id }), { code: 'not_found' });
  assert.deepEqual(execute(admin, 'code_ref_remove', { ...task, ref_id: ref.id }), { id: ref.id });
  assert.deepEqual(card().code_refs, [other]);
  assert.equal(card().task.version, 1);
});
