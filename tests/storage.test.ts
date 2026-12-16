import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { AppError, fail, id } from '../src/core.js';
import { openStore } from '../src/db.js';
import { createService } from '../src/operations.js';

const now = '2026-12-16T12:00:00.000Z';

function databasePath(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'tasks-mcp-storage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'tracker.sqlite');
}

function adminId(db: DatabaseSync): string {
  const admin = db.prepare("SELECT id FROM principals WHERE role = 'admin'").get()?.id;
  assert.ok(typeof admin === 'string');
  return admin;
}

function insertTask(db: DatabaseSync, taskId: string, projectId: string, number: number): void {
  db.prepare(`
    INSERT INTO tasks(id, project_id, number, title, created_by_id, created_at, updated_at)
    VALUES (?, ?, ?, 'Task', ?, ?, ?)
  `).run(taskId, projectId, number, adminId(db), now, now);
}

function insertProject(db: DatabaseSync, projectId: string): void {
  db.prepare('INSERT INTO projects(id, name, created_at) VALUES (?, ?, ?)').run(projectId, 'Project', now);
}

function restoreV3Schema(db: DatabaseSync): void {
  if (db.prepare('PRAGMA user_version').get()?.user_version === 3) return;
  db.exec(`
    DROP INDEX tasks_by_column;
    ALTER TABLE tasks DROP COLUMN column_id;
    ALTER TABLE task_transitions DROP COLUMN from_column_id;
    ALTER TABLE task_transitions DROP COLUMN to_column_id;
    ALTER TABLE task_transitions DROP COLUMN from_column_label;
    ALTER TABLE task_transitions DROP COLUMN to_column_label;
    ALTER TABLE projects DROP COLUMN board_columns_json;
    ALTER TABLE projects DROP COLUMN board_columns_version;
    ALTER TABLE settings DROP COLUMN board_columns_json;
    ALTER TABLE settings DROP COLUMN board_columns_version;
    DROP TABLE custom_board_column_keys;
    PRAGMA user_version = 3;
  `);
}

test('upgrading v3 resolves old task and transition columns and preserves the original create replay', (t) => {
  const path = databasePath(t);
  const store = openStore(path);
  const actor = { role: 'admin' as const, id: adminId(store.db) };
  const project_id = id();
  const input = { project_id, title: 'Keep this', request_id: id() };
  let created;
  try {
    insertProject(store.db, project_id);
    const { execute } = createService(store, () => now);
    created = execute(actor, 'task_create', input);
    execute(actor, 'task_move', { project_id, task_id: created.id, status: 'in_progress', expected_version: 1 });
    store.db.prepare("UPDATE replays SET result_json = json_remove(result_json, '$.column_id')").run();
    restoreV3Schema(store.db);
  } finally {
    store.close();
  }
  const reopened = openStore(path);
  try {
    const { execute } = createService(reopened, () => now);
    const ref = { project_id, task_id: created.id };
    const task = execute(actor, 'task_get', ref).task;
    assert.equal(task.column_id, 'in_progress');
    assert.equal(task.version, 2);
    assert.equal(task.title, input.title);
    const replay = execute(actor, 'task_create', input);
    assert.deepEqual(replay, { ...created, column_id: 'todo' });
    assert.equal(execute(actor, 'tasks_list', { project_id }).items.length, 1);
    assert.deepEqual(execute(actor, 'history_list', ref).items
      .map((row: { from_column_id: string | null; to_column_id: string }) => [row.from_column_id, row.to_column_id]),
    [[null, 'todo'], ['todo', 'in_progress']]);
    const board = execute(actor, 'board_get', { project_id, status: 'in_progress', column_id: 'in_progress' });
    assert.deepEqual(board.items, [task]);
    assert.equal(reopened.db.prepare('PRAGMA user_version').get()?.user_version, 4);
  } finally {
    reopened.close();
  }
});

test('fresh stores initialize one admin and default installation settings without projects', () => {
  const store = openStore(':memory:');
  try {
    assert.match(adminId(store.db), /^[0-9a-f-]{36}$/);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM principals WHERE role='admin'").get()?.n, 1);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM projects').get()?.n, 0);
    assert.deepEqual(
      { ...store.db.prepare('SELECT timezone, max_file_bytes, auth_enabled FROM settings').get() },
      { timezone: 'UTC', max_file_bytes: 10_485_760, auth_enabled: 0 },
    );
  } finally {
    store.close();
  }
});

test('upgrading legacy storage backfills history and preserves acknowledgments on repeat startup', (t) => {
  const path = databasePath(t);
  const initial = openStore(path);
  const { db } = initial;
  const admin = adminId(db);
  const project = id();
  const task = id();
  const event = id();
  const ackAt = '2026-12-16T12:15:00.000Z';
  const first = 'z-first';
  const second = 'a-second';
  try {
    insertProject(db, project);
    insertTask(db, task, project, 1);
    db.prepare(`
      INSERT INTO inbox_events(id, project_id, task_id, recipient_id, kind, source_id, created_at, ack_at, summary)
      VALUES (?, ?, ?, ?, 'status_changed', ?, ?, ?, 'Moved')
    `).run(event, project, task, admin, second, now, ackAt);

    restoreV3Schema(db);
    // Reconstruct the affected v1 structures; other v1 tables are unchanged.
    db.exec(`
      DROP INDEX unique_comment_seq;
      DROP INDEX unique_transition_seq;
      ALTER TABLE comments DROP COLUMN seq;
      ALTER TABLE task_transitions DROP COLUMN seq;
      ALTER TABLE task_transitions DROP COLUMN review_json;
      ALTER TABLE task_terms DROP COLUMN locked_by_admin;
      DROP TABLE handoffs;
      DROP TABLE code_refs;
      PRAGMA user_version = 1;
    `);
    const addComment = db.prepare(`
      INSERT INTO comments(id, project_id, task_id, author_id, body, created_at)
      VALUES (?, ?, ?, ?, 'Legacy comment', ?)
    `);
    addComment.run(first, project, task, admin, now);
    addComment.run(second, project, task, admin, now);
    db.prepare(`
      INSERT INTO replays (actor_id, project_id, operation, request_id, input_hash, result_json, created_at)
      VALUES (?, ?, 'comment_add', ?, 'legacy-hash', ?, ?)
    `).run(admin, project, id(), JSON.stringify({
      id: second, project_id: project, task_id: task, author: { role: 'admin', id: admin },
      body: 'Legacy comment', files: [], created_at: now,
    }), now);
    const addTransition = db.prepare(`
      INSERT INTO task_transitions(id, task_id, from_status, to_status, author_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    addTransition.run(first, task, null, 'todo', admin, now);
    addTransition.run(second, task, 'todo', 'in_progress', admin, now);
    db.prepare(`
      INSERT INTO task_terms(task_id, revision, criteria_json, out_of_scope, author_id, created_at)
      VALUES (?, 1, '[{"id":"legacy-id","text":"Legacy criterion"}]', '', ?, ?)
    `).run(task, admin, now);
  } finally {
    initial.close();
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const reopened = openStore(path);
    try {
      const cached = reopened.db.prepare('SELECT result_json FROM replays').get()?.result_json;
      assert.deepEqual(JSON.parse(String(cached)), {
        id: second, project_id: project, task_id: task, author: { role: 'admin', id: admin },
        body: 'Legacy comment', files: [], created_at: now, seq: 2,
      });
      assert.equal(reopened.db.prepare('PRAGMA user_version').get()?.user_version, 4);
      assert.equal(adminId(reopened.db), admin);
      assert.deepEqual(
        { ...reopened.db.prepare('SELECT id, ack_at FROM inbox_events').get() },
        { id: event, ack_at: ackAt },
      );
      assert.equal(reopened.db.prepare('SELECT COUNT(*) AS n FROM inbox_events WHERE ack_at IS NULL').get()?.n, 0);
      assert.deepEqual(
        reopened.db.prepare('SELECT id, seq FROM comments ORDER BY seq').all().map((row) => ({ ...row })),
        [{ id: first, seq: 1 }, { id: second, seq: 2 }],
      );
      assert.deepEqual(
        reopened.db.prepare('SELECT id, seq, review_json FROM task_transitions ORDER BY seq').all()
          .map((row) => ({ ...row })),
        [{ id: first, seq: 1, review_json: null }, { id: second, seq: 2, review_json: null }],
      );
      const terms = reopened.db.prepare('SELECT criteria_json, locked_by_admin FROM task_terms').get();
      assert.equal(terms?.criteria_json, '[{"id":"legacy-id","text":"Legacy criterion"}]');
      assert.equal(terms?.locked_by_admin, 1);
    } finally {
      reopened.close();
    }
  }
});

test('upgrading v2 repairs a cached comment without changing an already complete replay', (t) => {
  const path = databasePath(t);
  const store = openStore(path);
  const actor = { role: 'admin' as const, id: adminId(store.db) };
  const project_id = id();
  const task_id = id();
  const complete = { project_id, task_id, request_id: id(), body: 'First comment' };
  const legacy = { project_id, task_id, request_id: id(), body: 'Second comment' };
  let first;
  let second;
  try {
    insertProject(store.db, project_id);
    insertTask(store.db, task_id, project_id, 1);
    const { execute } = createService(store, () => now);
    first = execute(actor, 'comment_add', complete);
    second = execute(actor, 'comment_add', legacy);
    const setCached = store.db.prepare('UPDATE replays SET result_json = ? WHERE request_id = ?');
    setCached.run(JSON.stringify(first, null, 2), complete.request_id);
    const { seq, ...legacyResponse } = second;
    assert.equal(seq, 2);
    setCached.run(JSON.stringify(legacyResponse), legacy.request_id);
    restoreV3Schema(store.db);
    store.db.exec('PRAGMA user_version = 2');
  } finally {
    store.close();
  }

  const reopened = openStore(path);
  try {
    const { execute } = createService(reopened, () => now);
    assert.deepEqual(execute(actor, 'comment_add', legacy), second);
    assert.deepEqual(execute(actor, 'comments_list', { project_id, task_id }).items, [first, second]);
    assert.equal(reopened.db.prepare('SELECT result_json FROM replays WHERE request_id = ?')
      .get(complete.request_id)?.result_json, JSON.stringify(first, null, 2));
    assert.equal(reopened.db.prepare('PRAGMA user_version').get()?.user_version, 4);
  } finally {
    reopened.close();
  }
});

test('startup refuses a newer schema without downgrading it', (t) => {
  const path = databasePath(t);
  const newer = new DatabaseSync(path);
  newer.exec('PRAGMA user_version = 100');
  newer.close();

  assert.throws(() => openStore(path), /schema version 100/i);
  const connection = new DatabaseSync(path);
  try {
    assert.equal(connection.prepare('PRAGMA user_version').get()?.user_version, 100);
  } finally {
    connection.close();
  }
});

test('startup does not initialize an unrelated database with no schema version', (t) => {
  const path = databasePath(t);
  const unrelated = new DatabaseSync(path);
  unrelated.exec('CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES (\'keep me\')');
  unrelated.close();

  assert.throws(() => openStore(path), /unversioned/i);
  const connection = new DatabaseSync(path);
  try {
    assert.equal(connection.prepare('SELECT body FROM notes').get()?.body, 'keep me');
    assert.equal(connection.prepare('PRAGMA user_version').get()?.user_version, 0);
  } finally {
    connection.close();
  }
});

test('task numbers are unique within a project and tasks require a real project', () => {
  const store = openStore(':memory:');
  try {
    assert.equal(store.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
    assert.throws(() => insertTask(store.db, id(), id(), 1), /FOREIGN KEY/);
    const first = id();
    const second = id();
    insertProject(store.db, first);
    insertProject(store.db, second);
    insertTask(store.db, id(), first, 1);
    insertTask(store.db, id(), second, 1);
    assert.throws(() => insertTask(store.db, id(), first, 1), /UNIQUE/);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM tasks').get()?.n, 2);
  } finally {
    store.close();
  }
});

test('files cannot attach across projects or to a different task than their comment', () => {
  const store = openStore(':memory:');
  const { db } = store;
  try {
    const project = id();
    const otherProject = id();
    const task = id();
    const otherTask = id();
    const comment = id();
    insertProject(db, project);
    insertProject(db, otherProject);
    insertTask(db, task, project, 1);
    insertTask(db, otherTask, project, 2);
    db.prepare(`
      INSERT INTO comments(id, project_id, task_id, author_id, body, created_at, seq)
      VALUES (?, ?, ?, ?, '', ?, 1)
    `).run(comment, project, task, adminId(db), now);
    const attach = db.prepare(`
      INSERT INTO files(id, project_id, task_id, comment_id, name, mime_type, size_bytes, author_id, created_at, data)
      VALUES (?, ?, ?, ?, 'sample.bin', 'application/octet-stream', 1, ?, ?, X'FF')
    `);
    assert.throws(() => attach.run(id(), otherProject, task, null, adminId(db), now), /FOREIGN KEY/);
    assert.throws(() => attach.run(id(), project, otherTask, comment, adminId(db), now), /FOREIGN KEY/);
    const file = id();
    attach.run(file, project, task, comment, adminId(db), now);
    assert.deepEqual(db.prepare('SELECT data FROM files WHERE id = ?').get(file)?.data, Uint8Array.of(255));
  } finally {
    store.close();
  }
});

test('an event cannot be issued twice to the same recipient for one kind and source', () => {
  const store = openStore(':memory:');
  const { db } = store;
  try {
    const project = id();
    const task = id();
    const source = id();
    insertProject(db, project);
    insertTask(db, task, project, 1);
    const insert = db.prepare(`
      INSERT INTO inbox_events(id, project_id, task_id, recipient_id, kind, source_id, created_at, summary)
      VALUES (?, ?, ?, ?, 'reminder_due', ?, ?, 'Due')
    `);
    insert.run(id(), project, task, adminId(db), source, now);
    assert.throws(() => insert.run(id(), project, task, adminId(db), source, now), /UNIQUE/);
  } finally {
    store.close();
  }
});

test('bootstrap only maps an issued key to its owning agent and keeps projects independent', () => {
  const store = openStore(':memory:');
  const { db } = store;
  try {
    const project = id();
    const otherProject = id();
    const agent = id();
    const otherAgent = id();
    const key = id();
    const otherKey = id();
    insertProject(db, project);
    insertProject(db, otherProject);
    const addAgent = db.prepare("INSERT INTO principals(id, role, name, created_at) VALUES (?, 'agent', 'Agent', ?)");
    addAgent.run(agent, now);
    addAgent.run(otherAgent, now);
    const addKey = db.prepare("INSERT INTO api_keys(id, owner_id, name, secret_hash, created_at) VALUES (?, ?, 'Bootstrap', ?, ?)");
    addKey.run(key, agent, 'first-hash', now);
    addKey.run(otherKey, agent, 'second-hash', now);
    const mapKey = db.prepare('INSERT INTO bootstrap_keys(project_id, agent_id, key_id) VALUES (?, ?, ?)');
    assert.throws(() => mapKey.run(project, otherAgent, key), /FOREIGN KEY/);
    mapKey.run(project, agent, key);
    mapKey.run(otherProject, agent, otherKey);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bootstrap_keys').get()?.n, 2);
  } finally {
    store.close();
  }
});

test('a failed transaction rolls back its own writes and successful nested writes', () => {
  const store = openStore(':memory:');
  try {
    const project = id();
    const failure = new Error('abort write');
    assert.throws(() => store.transaction(() => {
      insertProject(store.db, project);
      store.transaction(() => insertTask(store.db, id(), project, 1));
      throw failure;
    }), (error: unknown) => error === failure);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM projects').get()?.n, 0);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM tasks').get()?.n, 0);

    const result = store.transaction(() => {
      insertProject(store.db, project);
      assert.throws(() => store.transaction(() => {
        insertTask(store.db, id(), project, 1);
        throw failure;
      }), (error: unknown) => error === failure);
      insertTask(store.db, id(), project, 1);
      return { committed: true };
    });
    assert.deepEqual(result, { committed: true });
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM tasks').get()?.n, 1);
  } finally {
    store.close();
  }
});

test('transaction rejects a promise result and rolls back writes before it was returned', () => {
  const store = openStore(':memory:');
  try {
    assert.throws(() => store.transaction(() => {
      insertProject(store.db, id());
      return Promise.resolve();
    }), /synchronous/);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM projects').get()?.n, 0);
  } finally {
    store.close();
  }
});

test('core failures preserve transport error fields, and IDs are distinct v4 UUIDs', () => {
  assert.throws(() => fail('conflict', 'Out of date', { current_version: 2 }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.message, 'Out of date');
    assert.equal(error.code, 'conflict');
    assert.deepEqual(error.details, { current_version: 2 });
    return true;
  });
  assert.deepEqual(new AppError('not_found', 'Not found').details, {});
  const first = id();
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(id(), first);
});
