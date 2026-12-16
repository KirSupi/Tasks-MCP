import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { getAdmin } from '../src/auth.js';
import { openStore } from '../src/db.js';
import { createApp } from '../src/http.js';
import { createService } from '../src/operations.js';

test('idle HTTP maintenance expires abandoned file drafts but leaves attachments and fresh drafts', async t => {
  const minute = 60_000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: new Date('2026-12-16T00:00:00Z') });
  const store = openStore(':memory:');
  const app = createApp(store);
  t.after(async () => {
    await app.close();
    store.close();
  });
  const { execute } = createService(store);
  const actor = getAdmin(store.db);
  const project = execute(actor, 'project_create', { name: 'Project', request_id: randomUUID() });
  const task = execute(actor, 'task_create', { project_id: project.id, title: 'Task', request_id: randomUUID() });
  const upload = (name: string) => execute(actor, 'file_upload', {
    project_id: project.id, request_id: randomUUID(), name, mime_type: 'text/plain', data_base64: 'YQ==',
  });
  const abandoned = upload('abandoned.txt');
  const attached = upload('attached.txt');
  execute(actor, 'file_attach', { project_id: project.id, task_id: task.id, file_id: attached.id });
  t.mock.timers.tick(23 * 60 * minute);
  const fresh = upload('fresh.txt');
  const fileExists = (id: string) => Boolean(store.db.prepare('SELECT 1 FROM files WHERE id = ?').get(id));

  t.mock.timers.tick(59 * minute);
  assert.equal(fileExists(abandoned.id), true);
  t.mock.timers.tick(minute);
  assert.equal(fileExists(abandoned.id), false);
  assert.equal(fileExists(attached.id), true);
  assert.equal(fileExists(fresh.id), true);
});
