import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { Operation, OperationResponse, OperationResult } from '../src/contracts.js';
import { openStore } from '../src/db.js';
import { createApp } from '../src/http.js';
import { callTool, connectMcp } from './delivery/mcp-client.js';

async function startTracker(t: TestContext, path = ':memory:', cleanup?: () => void) {
  let store;
  try {
    store = openStore(path);
  } catch (error) {
    cleanup?.();
    throw error;
  }
  const app = createApp(store);
  const server = createServer(app);
  const clients: Awaited<ReturnType<typeof connectMcp>>[] = [];
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.close()));
    try {
      await app.close();
    } finally {
      const closed = new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
      server.closeAllConnections();
      try {
        await closed;
      } finally {
        try {
          store.close();
        } finally {
          cleanup?.();
        }
      }
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;

  async function web<O extends Operation>(name: O, args: Record<string, unknown> = {}): Promise<OperationResult<O>> {
    const response = await fetch(`${base}/api/v1/operations/${name}`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    const body = await response.json() as OperationResponse<O>;
    assert.equal(response.status, 200, `${name}: ${JSON.stringify(body)}`);
    assert('data' in body);
    return body.data;
  }

  async function connect(agent_id: string) {
    const client = await connectMcp(`${base}/mcp`, { 'X-Agent-Id': agent_id });
    clients.push(client);
    return {
      close: () => client.close(),
      call: <O extends Operation>(name: O, args?: Record<string, unknown>) =>
        callTool<OperationResult<O>>(client, name, args),
    };
  }

  const project = (name: string) => web('project_create', { name, request_id: randomUUID() });
  const access = (agent_id: string, project_ids: string[]) => web('agent_access_set', { agent_id, project_ids });
  async function agent(name: string, project_ids: string[]) {
    const { id } = await web('agent_create', { name, request_id: randomUUID() });
    await access(id, project_ids);
    return { id, role: 'agent' as const };
  }

  return { store, web, connect, project, agent, access };
}

test('one agent sees separate boards, numbering, filters and inboxes for duplicate titles', async t => {
  const tracker = await startTracker(t);
  const left = { project_id: (await tracker.project('Left')).id };
  const right = { project_id: (await tracker.project('Right')).id };
  const agent = await tracker.agent('Shared worker', [left.project_id, right.project_id]);
  const { call } = await tracker.connect(agent.id);
  const title = 'Duplicate title';
  const createAssigned = (scope: typeof left) => tracker.web('task_create', {
    ...scope, title, assignee_id: agent.id, request_id: randomUUID(),
  });
  const leftFirst = await createAssigned(left);
  const leftSecond = await tracker.web('task_create', { ...left, title: 'Other title', request_id: randomUUID() });
  const rightFirst = await createAssigned(right);
  assert.deepEqual([leftFirst.number, leftSecond.number, rightFirst.number], [1, 2, 1]);
  assert.notEqual(leftFirst.id, rightFirst.id);

  for (const [scope, first, other, boardIds] of [
    [left, leftFirst, rightFirst, [leftFirst.id, leftSecond.id]],
    [right, rightFirst, leftFirst, [rightFirst.id]],
  ] as const) {
    const board = { ...scope, status: 'todo' };
    assert.deepEqual((await tracker.web('board_get', board)).items.map(task => task.id), boardIds);
    assert.deepEqual((await tracker.web('board_get', { ...board, search: title, assignee_id: agent.id })).items, [first]);
    assert.deepEqual((await call('tasks_list', { ...scope, search: '1' })).items, [first]);
    await assert.rejects(call('task_get', { ...scope, task_id: other.id }), { code: 'not_found' });
    const events = (await call('inbox_list', scope)).items;
    assert.deepEqual(events.map(({ project_id, task_id, kind }) => ({ project_id, task_id, kind })), [
      { ...scope, task_id: first.id, kind: 'assigned' },
    ]);
  }
  const [event] = (await call('inbox_list', left)).items;
  await assert.rejects(call('inbox_ack', { ...right, event_ids: [event.id] }), { code: 'not_found' });
  assert.deepEqual((await call('inbox_list', left)).items, [event]);
});

test('independent MCP clients materialize one overdue reminder and share its acknowledgement', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-16T09:00:00.000Z') });
  const tracker = await startTracker(t);
  const scope = { project_id: (await tracker.project('Timers')).id };
  const agent = await tracker.agent('Reminder recipient', [scope.project_id]);
  const scheduler = await tracker.connect(agent.id);
  const task = await scheduler.call('task_create', {
    ...scope, title: 'Follow up', assignee_id: agent.id, request_id: randomUUID(),
  });
  const due_at = '2026-12-16T10:00:00.000Z';
  const reminder = await scheduler.call('reminder_set', {
    ...scope, task_id: task.id, request_id: randomUUID(), recipient: agent, due_at, text: 'Check the result',
  });
  await scheduler.close();
  const readAt = '2026-12-16T11:00:00.000Z';
  t.mock.timers.setTime(Date.parse(readAt));

  const first = await tracker.connect(agent.id);
  const second = await tracker.connect(agent.id);
  const [inbox, changes] = await Promise.all([
    first.call('inbox_list', scope),
    second.call('changes_for_me', scope),
  ]);
  assert.equal(inbox.items.length, 1);
  assert.equal(changes.items.length, 1);
  const [event] = inbox.items;
  assert.equal(changes.items[0].event_id, event.id);
  assert.equal(event.kind, 'reminder_due');
  assert.equal(event.task_id, task.id);
  assert.equal(event.source_id, reminder.id);
  assert.equal(event.created_at, readAt);
  assert.equal(event.ack_at, null);
  assert.deepEqual(event.details, { due_at });
  assert.deepEqual((await second.call('inbox_list', scope)).items, [event]);

  t.mock.timers.tick(1000);
  const ack_at = new Date().toISOString();
  assert.notEqual(ack_at, readAt);
  const ack = await first.call('inbox_ack', { ...scope, event_ids: [event.id] });
  assert.deepEqual(ack.items, [{ id: event.id, ack_at }]);
  assert.deepEqual((await second.call('changes_for_me', scope)).items, []);
  assert.deepEqual((await second.call('inbox_list', scope)).items, []);
  assert.deepEqual((await second.call('inbox_list', { ...scope, unread_only: false })).items, [{ ...event, ack_at }]);
});

test('a former assignee can page through offline changes and acknowledge selectively until access is revoked', async t => {
  const tracker = await startTracker(t);
  const scope = { project_id: (await tracker.project('Offline feedback')).id };
  const former = await tracker.agent('Former assignee', [scope.project_id]);
  const replacement = await tracker.agent('New assignee', [scope.project_id]);
  const task = await tracker.web('task_create', {
    ...scope, title: 'Revise the proof', assignee_id: former.id, request_id: randomUUID(),
  });
  const ref = { ...scope, task_id: task.id };
  const initial = await tracker.connect(former.id);
  const [assignment] = (await initial.call('changes_for_me', scope)).items;
  assert.equal(assignment.kind, 'assigned');
  await initial.call('inbox_ack', { ...scope, event_ids: [assignment.event_id] });
  await initial.close();

  const revised = await tracker.web('task_terms_set', {
    ...ref, expected_version: task.version, criteria: [{ text: 'Verify the result against the fixture' }], out_of_scope: '',
  });
  const comment = await tracker.web('comment_add', { ...ref, body: 'Use the new fixture', request_id: randomUUID() });
  await tracker.web('task_update', {
    ...ref, expected_version: revised.task.version, patch: { assignee_id: replacement.id },
  });

  const { call } = await tracker.connect(former.id);
  const firstPage = () => call('changes_for_me', { ...scope, limit: 1 });
  const before = await firstPage();
  assert.equal(before.items.length, 1);
  assert.ok(before.next_cursor);
  assert.deepEqual(await firstPage(), before);
  const [processed] = before.items;
  await call('inbox_ack', { ...scope, event_ids: [processed.event_id] });
  const remaining = [];
  let page = await firstPage();
  for (let index = 0; index < 2; index++) {
    assert.equal(page.items.length, 1);
    remaining.push(page.items[0]);
    if (index === 0) {
      assert.ok(page.next_cursor);
      page = await call('changes_for_me', { ...scope, limit: 1, cursor: page.next_cursor });
    }
  }
  assert.equal(page.next_cursor, null);
  const all = [processed, ...remaining];
  assert.equal(new Set(all.map(change => change.event_id)).size, all.length);
  assert.deepEqual(all.map(change => change.kind).sort(), ['admin_comment', 'terms_changed', 'unassigned']);
  for (const change of all) {
    assert.ok(change.event_id);
    assert.equal(change.task_id, task.id);
    assert.equal(change.task_number, task.number);
  }
  assert.equal(all.find(change => change.kind === 'admin_comment')?.source_id, comment.id);
  assert.deepEqual((await call('changes_for_me', scope)).items, remaining);

  const next = await tracker.connect(replacement.id);
  assert.deepEqual((await next.call('changes_for_me', scope)).items.map(change => [change.kind, change.task_id]), [
    ['assigned', task.id],
  ]);
  await tracker.access(former.id, []);
  await assert.rejects(call('changes_for_me', scope), { code: 'not_found' });
});

test('both feeds keep their read and unread semantics after migrating a legacy acknowledgement', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'tasks-acceptance-recovery-'));
  const path = join(directory, 'tracker.sqlite');
  const cleanup = () => rmSync(directory, { recursive: true, force: true });
  const legacyVersion = 3;
  const adminId = randomUUID();
  const agentId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  const acknowledgedId = randomUUID();
  const unreadId = randomUUID();
  const createdAt = '2026-12-16T09:00:00.000Z';
  const ackAt = '2026-12-16T09:30:00.000Z';
  const legacy = new DatabaseSync(path);
  try {
    // The legacy tables used by migration and feed reads. Build them directly so
    // later migrations run forward against old storage, without undoing the current schema.
    legacy.exec(`
      CREATE TABLE principals (
        id TEXT PRIMARY KEY, role TEXT NOT NULL, name TEXT NOT NULL, ref TEXT UNIQUE, created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, ref TEXT UNIQUE, archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE project_memberships (
        agent_id TEXT NOT NULL REFERENCES principals(id), project_id TEXT NOT NULL REFERENCES projects(id),
        PRIMARY KEY (agent_id, project_id)
      ) STRICT;
      CREATE TABLE settings (
        id INTEGER PRIMARY KEY, timezone TEXT NOT NULL DEFAULT 'UTC', max_file_bytes INTEGER NOT NULL DEFAULT 10485760,
        auth_enabled INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      INSERT INTO settings (id) VALUES (1);
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), number INTEGER NOT NULL, title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'todo', priority TEXT NOT NULL DEFAULT 'normal',
        assignee_id TEXT REFERENCES principals(id), due_at TEXT, archived INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1, created_by_id TEXT NOT NULL REFERENCES principals(id),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (project_id, number), UNIQUE (id, project_id)
      ) STRICT;
      CREATE TABLE task_transitions (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), from_status TEXT, to_status TEXT NOT NULL,
        author_id TEXT NOT NULL REFERENCES principals(id), created_at TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 1,
        review_json TEXT
      ) STRICT;
      CREATE TABLE replays (
        actor_id TEXT NOT NULL REFERENCES principals(id), project_id TEXT NOT NULL DEFAULT '', operation TEXT NOT NULL,
        request_id TEXT NOT NULL, input_hash TEXT NOT NULL, result_json TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY (actor_id, project_id, operation, request_id)
      ) STRICT;
      CREATE TABLE comments (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), task_id TEXT NOT NULL,
        author_id TEXT NOT NULL REFERENCES principals(id), body TEXT NOT NULL, created_at TEXT NOT NULL,
        seq INTEGER NOT NULL DEFAULT 1, UNIQUE (id, task_id, project_id),
        FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id)
      ) STRICT;
      CREATE TABLE files (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), task_id TEXT, comment_id TEXT,
        name TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, author_id TEXT NOT NULL REFERENCES principals(id),
        created_at TEXT NOT NULL, data BLOB NOT NULL,
        FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id),
        FOREIGN KEY (comment_id, task_id, project_id) REFERENCES comments(id, task_id, project_id)
      ) STRICT;
      CREATE TABLE reminders (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), task_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL REFERENCES principals(id), author_id TEXT NOT NULL REFERENCES principals(id),
        text TEXT NOT NULL, due_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'scheduled', created_at TEXT NOT NULL,
        FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id)
      ) STRICT;
      CREATE TABLE inbox_events (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), task_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL REFERENCES principals(id), kind TEXT NOT NULL, source_id TEXT NOT NULL,
        created_at TEXT NOT NULL, ack_at TEXT, summary TEXT NOT NULL,
        file_ids_json TEXT NOT NULL DEFAULT '[]', details_json TEXT NOT NULL DEFAULT '{}',
        UNIQUE (recipient_id, kind, source_id), FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id)
      ) STRICT;
      PRAGMA user_version = ${legacyVersion};
    `);
    const addPrincipal = legacy.prepare('INSERT INTO principals (id, role, name, created_at) VALUES (?, ?, ?, ?)');
    addPrincipal.run(adminId, 'admin', 'Legacy admin', createdAt);
    addPrincipal.run(agentId, 'agent', 'Legacy agent', createdAt);
    legacy.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, 'Legacy project', ?)").run(projectId, createdAt);
    legacy.prepare('INSERT INTO project_memberships (agent_id, project_id) VALUES (?, ?)').run(agentId, projectId);
    legacy.prepare(`
      INSERT INTO tasks (id, project_id, number, title, assignee_id, created_by_id, created_at, updated_at)
      VALUES (?, ?, 1, 'Legacy task', ?, ?, ?, ?)
    `).run(taskId, projectId, agentId, adminId, createdAt, createdAt);
    const addEvent = legacy.prepare(`
      INSERT INTO inbox_events (id, project_id, task_id, recipient_id, kind, source_id, created_at, summary)
      VALUES (?, ?, ?, ?, 'admin_comment', ?, ?, ?)
    `);
    const addComment = legacy.prepare(`
      INSERT INTO comments (id, project_id, task_id, author_id, body, created_at, seq) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const [index, eventId] of [acknowledgedId, unreadId].entries()) {
      const commentId = randomUUID();
      const body = `Legacy comment ${index + 1}`;
      addComment.run(commentId, projectId, taskId, adminId, body, createdAt, index + 1);
      addEvent.run(eventId, projectId, taskId, agentId, commentId, createdAt, body);
    }
    legacy.prepare('UPDATE inbox_events SET ack_at = ? WHERE id = ?').run(ackAt, acknowledgedId);
  } finally {
    legacy.close();
  }

  const tracker = await startTracker(t, path, cleanup);
  assert.ok(Number(tracker.store.db.prepare('PRAGMA user_version').get()?.user_version) > legacyVersion);
  const { call } = await tracker.connect(agentId);
  const scope = { project_id: projectId };
  assert.deepEqual((await call('changes_for_me', scope)).items.map(change => [change.event_id, change.task_id]), [
    [unreadId, taskId],
  ]);
  assert.deepEqual((await call('inbox_list', scope)).items.map(event => event.id), [unreadId]);
  const all = await call('inbox_list', { ...scope, unread_only: false });
  assert.deepEqual(new Map(all.items.map(event => [event.id, event.ack_at])), new Map([
    [acknowledgedId, ackAt], [unreadId, null],
  ]));
  assert.equal(all.items.length, 2);
  assert.deepEqual(await tracker.web('inbox_list', {
    ...scope, recipient: { id: agentId, role: 'agent' }, unread_only: false,
  }), all);
});

test('restoring a revoked assignment preserves transition and comment authors', async t => {
  const tracker = await startTracker(t);
  const scope = { project_id: (await tracker.project('Restoration')).id };
  const agent = await tracker.agent('Original worker', [scope.project_id]);
  const { id: adminId } = await tracker.web('identity_get');
  const admin = { id: adminId, role: 'admin' };
  const task = await tracker.web('task_create', { ...scope, title: 'Keep the audit trail', request_id: randomUUID() });
  const ref = { ...scope, task_id: task.id };
  const { call } = await tracker.connect(agent.id);
  const claimed = await call('task_claim', { ...ref, expected_version: task.version });
  const agentComment = await call('comment_add', { ...ref, body: 'Working on it', request_id: randomUUID() });
  const adminComment = await tracker.web('comment_add', { ...ref, body: 'Acknowledged', request_id: randomUUID() });

  const history = await tracker.web('history_list', ref);
  assert.deepEqual(history.items.map(item => item.author), [admin, agent]);
  assert.deepEqual([agentComment.author, adminComment.author], [agent, admin]);
  const archived = await tracker.web('task_archive', { ...ref, archived: true, expected_version: claimed.version });
  await tracker.access(agent.id, []);
  const beforeRestore = (await tracker.web('task_get', ref)).task;
  assert.equal(beforeRestore.assignee_id, agent.id);
  assert.equal(beforeRestore.version, archived.version);
  const restored = await tracker.web('task_archive', { ...ref, archived: false, expected_version: archived.version });

  assert.equal(restored.assignee_id, null);
  assert.equal(restored.archived, false);
  assert.equal(restored.version, archived.version + 1);
  assert.deepEqual(restored.created_by, admin);
  assert.deepEqual(await tracker.web('history_list', ref), history);
  assert.deepEqual((await tracker.web('comments_list', ref)).items, [agentComment, adminComment]);
});
