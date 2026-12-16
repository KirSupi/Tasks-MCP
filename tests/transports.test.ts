import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

async function startTracker(t: TestContext) {
  const { createApp } = await import('../src/http.js');
  const { openStore } = await import('../src/db.js');
  const store = openStore(':memory:');
  const app = createApp(store);
  const server = createServer(app);
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await app.close();
    const closed = new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    server.closeAllConnections();
    try {
      await closed;
    } finally {
      if (store.db.isOpen) store.close();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;

  async function operation(name: string, input: object = {}, headers: Record<string, string> = {}) {
    const response = await fetch(`${base}/api/v1/operations/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(input),
    });
    return { status: response.status, body: await response.json() };
  }

  async function web(name: string, input: object = {}, headers?: Record<string, string>) {
    const result = await operation(name, input, headers);
    assert.equal(result.status, 200, `${name}: ${JSON.stringify(result.body)}`);
    return result.body.data;
  }

  async function signIn(secret: string) {
    const response = await fetch(`${base}/api/v1/session`, {
      method: 'POST', headers: { Authorization: `Bearer ${secret}` },
    });
    assert.equal(response.status, 200);
    return { Cookie: response.headers.get('set-cookie')!.split(';')[0] };
  }

  async function connect(headers: Record<string, string>) {
    const client = new Client({ name: 'transport-tests', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers },
    });
    clients.push(client);
    await client.connect(transport);
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({
      name, arguments: args,
    }) as Promise<CallToolResult>;
    return {
      client,
      transport,
      call,
      async data(name: string, args: Record<string, unknown> = {}) {
        const result = await call(name, args);
        assert.ok(!result.isError, `${name}: ${JSON.stringify(result.structuredContent)}`);
        return result.structuredContent?.data as any;
      },
    };
  }

  async function projectWithAgent() {
    const project = await web('project_create', { name: 'Transport project', request_id: randomUUID() });
    const agent = await web('agent_create', { name: 'Transport agent', request_id: randomUUID() });
    await web('agent_access_set', { agent_id: agent.id, project_ids: [project.id] });
    return { project, agent };
  }

  return { base, connect, operation, signIn, web, projectWithAgent, server, store };
}

async function startTeam(t: TestContext) {
  const tracker = await startTracker(t);
  const { operation, signIn, web } = tracker;
  const admin = await web('identity_get');
  assert.equal((await operation('person_create', { name: 'Alice' })).status, 409);
  const key = await web('key_create', { owner: { id: admin.id, role: 'admin' }, name: 'Admin' });
  await web('auth_set', { enabled: true, admin_key: key.secret });
  const adminSession = await signIn(key.secret);
  const alice = await web('person_create', { name: 'Alice' }, adminSession);
  const bob = await web('person_create', { name: 'Bob' }, adminSession);
  const aliceSession = await signIn(alice.key.secret);
  const bobSession = await signIn(bob.key.secret);
  return { ...tracker, adminSession, alice, bob, aliceSession, bobSession, adminKey: key.secret };
}

test('personal sessions, enrollment and current grants isolate two people and their agents', async (t) => {
  const { base, connect, operation, web, adminSession, alice, bob, aliceSession, bobSession, adminKey } = await startTeam(t);
  assert.equal((await web('identity_get', {}, aliceSession)).role, 'human');
  assert.equal((await operation('auth_set', { enabled: false, admin_key: adminKey }, adminSession)).status, 409);

  const create = (name: string) => ({ name, request_id: randomUUID() });
  const pa = { project_id: (await web('project_create', create('Alice project'), aliceSession)).id };
  const pb = { project_id: (await web('project_create', create('Bob project'), bobSession)).id };
  const own = await web('project_access_get', pa, aliceSession);
  assert.equal(own.owner.id, alice.person.id);
  assert.equal(own.capabilities.manage_board, true);
  for (const name of ['project_access_get', 'tasks_list', 'board_statuses_get', 'inbox_list']) {
    assert.equal((await operation(name, pa, bobSession)).status, 404, name);
  }
  assert.equal((await operation('people_list', {}, bobSession)).status, 403);
  assert.equal((await operation('key_revoke', { key_id: alice.key.id }, bobSession)).status, 404);
  assert.deepEqual((await web('keys_list', {}, bobSession)).items.map(({ id }: { id: string }) => id), [bob.key.id]);

  await web('project_member_set', { ...pa, person_id: bob.person.id, enabled: true }, aliceSession);
  const privateTask = await web('task_create', { ...pb, title: 'Private', request_id: randomUUID() }, bobSession);
  const assignment = { ...pa, title: 'Shared', request_id: randomUUID(), assignee_id: bob.person.id };
  const task = await web('task_create', assignment, aliceSession);
  const ref = { ...pa, task_id: task.id };
  const event = (await web('inbox_list', pa, bobSession)).items[0];
  assert.equal(event.kind, 'assigned');
  assert.equal((await operation('inbox_ack', { ...pa, event_ids: [event.id] }, aliceSession)).status, 404);
  assert.equal((await operation('inbox_list', { ...pa, recipient: event.recipient }, aliceSession)).status, 403);
  assert.equal((await operation('task_get', { ...pa, task_id: privateTask.id }, aliceSession)).status, 404);
  const board = await web('board_statuses_get', pa, bobSession);
  assert.equal((await operation('board_statuses_set', { ...pa, columns: board.columns, expected_version: board.version }, bobSession)).status, 403);
  assert.equal((await operation('project_rename', { ...pa, name: 'Overwrite' }, bobSession)).status, 403);
  assert.equal((await operation('project_member_set', { ...pa, person_id: alice.person.id, enabled: false }, bobSession)).status, 403);

  const timer = await web('reminder_set', { ...ref, request_id: randomUUID(),
    recipient: { id: bob.person.id, role: 'human' }, text: 'Personal', due_at: '2099-01-01T00:00:00Z' }, bobSession);
  assert.deepEqual((await web('reminders_list', ref, aliceSession)).items, []);
  assert.equal((await operation('reminder_cancel', { ...ref, reminder_id: timer.id }, aliceSession)).status, 403);

  const enrollment = await web('agent_connection_create', { name: 'Worker', project_ids: [pa.project_id] }, aliceSession);
  const enrollmentB = await web('agent_connection_create', { name: 'Worker', project_ids: [], grant_mode: 'all' }, bobSession);
  assert.equal((await operation('agent_connection_create', { name: 'Foreign', project_ids: [pb.project_id] }, aliceSession)).status, 404);
  const headersA = { Authorization: `Bearer ${enrollment.secret}` };
  const invalidInit = await fetch(`${base}/mcp`, {
    method: 'POST', headers: { ...headersA, 'Content-Type': 'application/json', Accept: 'text/plain' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 99, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'Untrusted name', version: '1' } },
    }),
  });
  assert.equal(invalidInit.status, 406);
  const stillPending = await web('agent_directory', {}, aliceSession);
  assert.equal(stillPending.items[0].enrolled, false);
  const a = await connect(headersA);
  const b = await connect({ Authorization: `Bearer ${enrollmentB.secret}` });
  const aIdentity = await a.data('identity_get');
  const bIdentity = await b.data('identity_get');
  assert.notEqual(aIdentity.id, bIdentity.id);
  assert.deepEqual(await (await connect(headersA)).data('identity_get'), aIdentity);
  await assert.rejects(() => connect({ Authorization: `Bearer ${alice.key.secret}` }));
  const spoof = await fetch(`${base}/mcp`, {
    method: 'POST', headers: { ...headersA, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      'Mcp-Session-Id': b.transport.sessionId! },
    body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' }),
  });
  assert.equal(spoof.status, 404);
  const code = async (mcp: typeof a, name: string, input: Record<string, unknown>) =>
    ((await mcp.call(name, input)).structuredContent?.error as { code: string } | undefined)?.code;
  assert.equal(await code(b, 'project_rename', { ...pa, name: 'Overwrite' }), 'forbidden');
  assert.equal(await code(a, 'task_get', { ...pb, task_id: privateTask.id }), 'not_found');
  assert.equal((await operation('agent_access_set', { agent_id: bIdentity.id, project_ids: [] }, aliceSession)).status, 404);
  const retry = { ...ref, request_id: randomUUID(), body: 'Review me' };
  const comment = await b.data('comment_add', retry);
  assert.deepEqual(await b.data('comment_add', retry), comment);

  const archived = await web('task_archive', { ...ref, expected_version: task.version, archived: true }, aliceSession);
  await web('project_member_set', { ...pa, person_id: bob.person.id, enabled: false }, aliceSession);
  assert.equal((await operation('task_get', ref, bobSession)).status, 404);
  assert.equal(await code(b, 'comment_add', retry), 'not_found');
  const cleaned = (await web('task_get', ref, aliceSession)).task;
  assert.equal(cleaned.assignee_id, null);
  assert.equal(cleaned.version, archived.version + 1);
  const restored = await web('task_archive', { ...ref, expected_version: cleaned.version, archived: false }, aliceSession);
  assert.equal(restored.assignee_id, null);
  assert.equal((await operation('task_get', ref, bobSession)).status, 404);
  assert.deepEqual((await b.data('projects_list')).items.map(({ id }: { id: string }) => id), [pb.project_id]);
  assert.equal((await web('reminders_list', ref, adminSession)).items[0].state, 'cancelled');
  await web('key_revoke', { key_id: alice.key.id }, adminSession);
  assert.equal((await operation('identity_get', {}, aliceSession)).status, 401);
  await web('agent_connection_revoke', { connection_id: enrollment.id }, adminSession);
  await assert.rejects(() => a.client.listTools());
  await assert.rejects(() => connect(headersA));
});

test('team review and delivery reach the actual people and are deduplicated through ownership changes', async (t) => {
  const { web, connect, operation, alice, bob, aliceSession, bobSession } = await startTeam(t);
  const project = await web('project_create', { name: 'Shared', request_id: randomUUID() }, aliceSession);
  const scope = { project_id: project.id };
  await web('project_member_set', { ...scope, person_id: bob.person.id, enabled: true }, aliceSession);
  const connection = await web('agent_connection_create', { name: 'Worker', project_ids: [], grant_mode: 'all' }, bobSession);
  const agent = await connect({ Authorization: `Bearer ${connection.secret}` });
  const identity = await agent.data('identity_get');
  const createdByAgent = await agent.data('project_create', { name: 'Agent workspace', request_id: randomUUID() });
  assert.equal((await web('project_access_get', { project_id: createdByAgent.id }, bobSession)).owner.id, bob.person.id);
  assert.equal((await operation('project_access_get', { project_id: createdByAgent.id }, aliceSession)).status, 404);
  const task = await web('task_create', {
    ...scope, title: 'Check the build', request_id: randomUUID(), assignee_id: identity.id,
    criteria: [{ text: 'Passes' }],
  }, aliceSession);
  const args = { ...scope, task_id: task.id };
  const inbox = (session: Record<string, string>, extra = {}) =>
    web('inbox_list', { ...scope, ...extra }, session).then((response) => response.items);

  const participant = (await web('project_access_get', scope, aliceSession)).participants
    .find(({ id }: { id: string }) => id === identity.id);
  assert.equal(participant.owner.id, bob.person.id);
  const recipient = { role: 'agent', id: identity.id };
  const delivered = await inbox(bobSession, { recipient });
  assert.equal(delivered[0].kind, 'assigned');
  assert.equal((await operation('inbox_ack', { ...scope, event_ids: [delivered[0].id] }, bobSession)).status, 404);
  assert.equal((await operation('inbox_list', { ...scope, recipient }, aliceSession)).status, 403);
  assert.equal((await operation('task_terms_set', { ...args, expected_version: task.version, criteria: [], out_of_scope: '' }, bobSession)).status, 403);
  assert.equal((await operation('handoff_add', {
    ...args, request_id: randomUUID(), done: 'Done', checked: 'Checked', next_step: 'Next', remaining: 'None',
  }, bobSession)).status, 403);
  const comment = await agent.data('comment_add', { ...args, request_id: randomUUID(), body: 'Agent feedback' });
  assert.equal((await inbox(bobSession))[0].source_id, comment.id);
  assert.deepEqual(await inbox(aliceSession), []);

  const upload = await web('file_upload', {
    ...scope, request_id: randomUUID(), name: 'note.txt', mime_type: 'text/plain', data_base64: 'dGVzdA==',
  }, aliceSession);
  assert.equal((await operation('file_read', { ...scope, file_id: upload.id }, bobSession)).status, 404);
  await web('file_attach', { ...args, file_id: upload.id }, aliceSession);
  assert.equal((await web('file_read', { ...scope, file_id: upload.id }, bobSession)).data_base64, 'dGVzdA==');
  const progress = await agent.data('task_move', { ...args, status: 'in_progress', expected_version: task.version });
  const card = await agent.data('task_get', args);
  const reviewed = await agent.data('task_move', { ...args, status: 'review', expected_version: progress.version,
    results: [{ criterion_id: card.terms.criteria[0].id, outcome: 'passed', note: 'Checked' }] });
  for (const session of [aliceSession, bobSession]) {
    const requests = (await inbox(session)).filter(({ kind }: { kind: string }) => kind === 'review_requested');
    assert.equal(requests.length, 1);
  }
  assert.equal((await operation('task_move', { ...args, status: 'done', expected_version: reviewed.version }, bobSession)).status, 403);
  const done = await web('task_move', { ...args, status: 'done', expected_version: reviewed.version }, aliceSession);
  assert.equal((await operation('task_update', { ...args, expected_version: done.version, patch: { title: 'Rewrite' } }, bobSession)).status, 403);
  assert.equal((await operation('task_move', { ...args, status: 'todo', expected_version: done.version }, bobSession)).status, 403);
  const draft = await web('file_upload', {
    ...scope, request_id: randomUUID(), name: 'too-late.txt', mime_type: 'text/plain', data_base64: '',
  }, bobSession);
  assert.equal((await operation('file_attach', { ...args, file_id: draft.id }, bobSession)).status, 403);

  const transferred = await web('project_owner_set', { ...scope, person_id: bob.person.id }, aliceSession);
  assert.equal(transferred.capabilities.manage_board, false);
  assert.ok(transferred.participants.some(({ id }: { id: string }) => id === alice.person.id));
  assert.equal((await web('project_access_get', scope, bobSession)).capabilities.approve_tasks, true);
  const second = await web('task_create', { ...scope, title: 'Review again', request_id: randomUUID(), assignee_id: identity.id }, bobSession);
  const secondArgs = { ...scope, task_id: second.id };
  const working = await agent.data('task_move', { ...secondArgs, status: 'in_progress', expected_version: second.version });
  await agent.data('task_move', { ...secondArgs, status: 'review', expected_version: working.version, results: [] });
  const reviews = (await inbox(bobSession)).filter(({ kind }: { kind: string }) => kind === 'review_requested');
  assert.equal(reviews.length, 2);
  const page = await web('tasks_list', { ...scope, limit: 1 }, bobSession);
  assert.ok(page.next_cursor);
  assert.equal((await operation('tasks_list', { ...scope, cursor: page.next_cursor }, aliceSession)).status, 400);
  assert.equal((await web('tasks_list', { ...scope, cursor: page.next_cursor }, bobSession)).items[0].id, second.id);
});

async function rawStatus(url: string, method: string, headers: IncomingHttpHeaders) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(url, { method, headers, setHost: false }, (res) => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
      res.once('error', reject);
    });
    req.once('error', reject);
    req.end();
  });
}

test('Astra attachment rules keep completed work immutable to ordinary people and agents', async (t) => {
  const { web, operation, connect, aliceSession, bobSession, bob } = await startTeam(t);
  const { id } = await web('project_create', { name: 'Shared', request_id: randomUUID() }, aliceSession);
  const project = { project_id: id };
  await web('project_member_set', { ...project, person_id: bob.person.id, enabled: true }, aliceSession);
  const created = await web('task_create', { ...project, title: 'Closed', request_id: randomUUID() }, aliceSession);
  const task = { ...project, task_id: created.id };
  await web('task_move', { ...task, expected_version: created.version, status: 'done' }, aliceSession);
  const conn = await web('agent_connection_create', { name: 'Bob’s agent', project_ids: [id] }, bobSession);
  const agent = await connect({ Authorization: `Bearer ${conn.secret}` });
  const draft = () => ({ ...project, request_id: randomUUID(), name: 'draft.txt', mime_type: 'text/plain', data_base64: '' });
  const file = await agent.data('file_upload', draft());
  const humanFile = await web('file_upload', draft(), bobSession);
  const comment = { ...task, request_id: randomUUID(), body: 'Supplement', file_ids: [file.id] };
  const direct = await agent.call('file_attach', { ...task, file_id: file.id });
  assert.equal(direct.isError, true);
  const viaComment = await agent.call('comment_add', comment);
  assert.equal(viaComment.isError, true);
  assert.equal((await operation('comment_add', { ...comment, file_ids: [humanFile.id] }, bobSession)).status, 403);
  await agent.data('comment_add', { ...comment, file_ids: [] });
  const ownerFile = await web('file_upload', draft(), aliceSession);
  const ownerComment = await web('comment_add', { ...comment, file_ids: [ownerFile.id] }, aliceSession);
  assert.equal(ownerComment.files[0].id, ownerFile.id);
});

test('Astra inbox observers must own the agent and cannot materialize its reminders', async (t) => {
  const { web, operation, connect, aliceSession, adminSession } = await startTeam(t);
  const { id } = await web('project_create', { name: 'Private', request_id: randomUUID() }, aliceSession);
  const project = { project_id: id };
  const connection = await web('agent_connection_create', { name: 'Worker', project_ids: [id] }, aliceSession);
  const client = await connect({ Authorization: `Bearer ${connection.secret}` });
  const recipient = { id: connection.agent_id, role: 'agent' };
  const created = await web('task_create', { ...project, title: 'Draft', request_id: randomUUID(), assignee_id: recipient.id }, aliceSession);
  const task = { ...project, task_id: created.id };
  await client.data('reminder_set', { ...task, recipient, request_id: randomUUID(),
    text: 'Private reminder', due_at: '2020-01-01T00:00:00Z' });
  const read = { ...project, recipient };
  const before = await web('inbox_list', read, aliceSession);
  const adminResponse = await operation('inbox_list', read, adminSession);
  const own = await client.data('inbox_list', project);
  const observed = await web('inbox_list', read, aliceSession);
  assert.deepEqual(before.items.map((item: { kind: string }) => item.kind), ['assigned']);
  assert.equal(adminResponse.status, 403);
  assert.deepEqual(own.items, observed.items);
  assert.ok(own.items.some((item: { kind: string }) => item.kind === 'reminder_due'));
});

test('Astra revocation clears only the removed person and their agents, retaining former agent attribution', async (t) => {
  const { web, connect, adminSession, aliceSession, bobSession, bob } = await startTeam(t);
  const { id } = await web('project_create', { name: 'Shared', request_id: randomUUID() }, aliceSession);
  const project = { project_id: id };
  await web('project_member_set', { ...project, person_id: bob.person.id, enabled: true }, aliceSession);
  const legacy = await web('agent_create', { name: 'Worker', request_id: randomUUID() }, adminSession);
  await web('agent_access_set', { agent_id: legacy.id, project_ids: [id] }, adminSession);
  const legacyCard = await web('task_create', { ...project, title: 'Legacy card', request_id: randomUUID(), assignee_id: legacy.id }, aliceSession);
  const archive = (task: { id: string; version: number }) =>
    web('task_archive', { ...project, task_id: task.id, expected_version: task.version, archived: true }, aliceSession);
  const archivedLegacy = await archive(legacyCard);
  await web('agent_access_set', { agent_id: legacy.id, project_ids: [] }, adminSession);
  const conn = await web('agent_connection_create', { name: 'Worker', project_ids: [id] }, bobSession);
  const agent = await connect({ Authorization: `Bearer ${conn.secret}` });
  const authored = await agent.data('task_create', { ...project, title: 'Own card', request_id: randomUUID(), assignee_id: conn.agent_id });
  const archivedAuthored = await archive(authored);
  const revoke = { ...project, person_id: bob.person.id, enabled: false };
  for (let retry = 0; retry < 2; retry++) {
    await web('project_member_set', revoke, aliceSession);
    const previous = (await web('task_get', { ...project, task_id: legacyCard.id }, aliceSession)).task;
    assert.equal(previous.assignee_id, legacy.id);
    assert.equal(previous.version, archivedLegacy.version);
    const affected = (await web('task_get', { ...project, task_id: authored.id }, aliceSession)).task;
    assert.equal(affected.assignee_id, null);
    assert.equal(affected.version, archivedAuthored.version + 1);
  }
  const access = await web('project_access_get', project, aliceSession);
  const former = access.authors.find((author: { id: string }) => author.id === conn.agent_id);
  assert.deepEqual(former.owner, bob.person);
});

test('Astra archived projects allow board previews and membership revocations only', async (t) => {
  const { web, operation, aliceSession, bob } = await startTeam(t);
  const { id } = await web('project_create', { name: 'Shared', request_id: randomUUID() }, aliceSession);
  const project = { project_id: id };
  const membership = { ...project, person_id: bob.person.id };
  await web('project_member_set', { ...membership, enabled: true }, aliceSession);
  await web('project_archive', { ...project, archived: true }, aliceSession);
  const board = await web('board_statuses_get', project, aliceSession);
  const proposal = { ...project, columns: null, expected_version: board.version };
  await web('board_statuses_set', { ...proposal, preview: true }, aliceSession);
  const save = await operation('board_statuses_set', proposal, aliceSession);
  assert.equal(save.status, 409);
  const transfer = await operation('project_owner_set', membership, aliceSession);
  assert.equal(transfer.status, 409);
  await web('project_member_set', { ...membership, enabled: false }, aliceSession);
  const add = await operation('project_member_set', { ...membership, enabled: true }, aliceSession);
  assert.equal(add.status, 409);
  assert.equal((await web('board_statuses_get', project, aliceSession)).version, board.version);
  await web('project_archive', { ...project, archived: false }, aliceSession);
  await web('board_statuses_set', proposal, aliceSession);
});

test('Astra reminder recipients outside a project are indistinguishable from unknown IDs', async (t) => {
  const { web, operation, aliceSession, alice, bob } = await startTeam(t);
  const { id } = await web('project_create', { name: 'Private', request_id: randomUUID() }, aliceSession);
  const project = { project_id: id };
  const task = await web('task_create', { ...project, title: 'Draft', request_id: randomUUID() }, aliceSession);
  const reminder = (recipient: { id: string; role: string }) => operation('reminder_set', {
    ...project, task_id: task.id, request_id: randomUUID(), text: 'Reminder', due_at: '2099-01-01T00:00:00Z', recipient,
  }, aliceSession);
  const unknown = await reminder({ id: randomUUID(), role: 'human' });
  assert.equal(unknown.status, 404);
  assert.deepEqual(await reminder({ id: bob.person.id, role: 'human' }), unknown);
  assert.deepEqual(await reminder({ id: bob.person.id, role: 'agent' }), unknown);
  assert.equal((await reminder({ id: alice.person.id, role: 'agent' })).status, 400);
});

test('Astra a stale actor header prevents writing as a replacement login on a shared project', async (t) => {
  const { web, operation, alice, bob, aliceSession, bobSession } = await startTeam(t);
  const { id } = await web('project_create', { name: 'Shared', request_id: randomUUID() }, aliceSession);
  const project = { project_id: id };
  await web('project_member_set', { ...project, person_id: bob.person.id, enabled: true }, aliceSession);
  const payload = { ...project, title: 'Alice’s draft', request_id: randomUUID() };
  const stale = await operation('task_create', payload, { ...bobSession, 'X-Tracker-Actor': alice.person.id });
  assert.equal(stale.status, 401);
  assert.equal(stale.body.error.code, 'unauthenticated');
  assert.deepEqual((await web('tasks_list', project, aliceSession)).items, []);
  const fresh = await web('task_create', payload, { ...bobSession, 'X-Tracker-Actor': bob.person.id });
  assert.equal(fresh.created_by.id, bob.person.id);
});

test('changing all-project grants rejects a stale effective project list without revoking new work', async (t) => {
  const { web, operation, alice, aliceSession, bobSession } = await startTeam(t);
  const project = (await web('project_create', { name: 'Original', request_id: randomUUID() }, aliceSession)).id;
  const agent = await web('agent_create', { name: 'Worker', request_id: randomUUID() }, aliceSession);
  await web('agent_access_set', { agent_id: agent.id, project_ids: [], grant_mode: 'all' }, aliceSession);
  const cached = (await web('agent_directory', {}, aliceSession)).items[0];
  assert.deepEqual(cached.project_ids, [project]);

  const shared = { project_id: (await web('project_create', { name: 'Newly shared', request_id: randomUUID() }, bobSession)).id };
  await web('project_member_set', { ...shared, person_id: alice.person.id, enabled: true }, bobSession);
  const task = await web('task_create', { ...shared, title: 'New work', assignee_id: agent.id, request_id: randomUUID() }, bobSession);
  const ref = { ...shared, task_id: task.id };
  await web('reminder_set', { ...ref, recipient: { id: agent.id, role: 'agent' }, request_id: randomUUID(),
    text: 'Check new work', due_at: '2099-01-01T00:00:00Z' }, bobSession);

  const change = { agent_id: agent.id, project_ids: [project], grant_mode: 'selected',
    expected_project_ids: cached.selected_project_ids, expected_grant_mode: cached.grant_mode };
  const stale = await operation('agent_access_set', { ...change, expected_effective_project_ids: cached.project_ids }, aliceSession);
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'conflict');
  assert.equal((await web('task_get', ref, bobSession)).task.assignee_id, agent.id);
  assert.equal((await web('reminders_list', ref, bobSession)).items[0].state, 'scheduled');

  const updated = await web('agent_access_set', { ...change, expected_effective_project_ids: [shared.project_id, project] }, aliceSession);
  assert.deepEqual(updated.project_ids, [project]);
  assert.equal((await web('task_get', ref, bobSession)).task.assignee_id, null);
  assert.equal((await web('reminders_list', ref, bobSession)).items[0].state, 'cancelled');
});

test('stale logout cannot clear a replacement cookie or invalidate its session', async (t) => {
  const { base, operation, signIn, alice, bob, bobSession } = await startTeam(t);
  const logout = (headers: Record<string, string>) => fetch(`${base}/api/v1/session`, { method: 'DELETE', headers });
  const stale = await logout({ ...bobSession, 'X-Tracker-Actor': alice.person.id });
  assert.equal(stale.status, 401);
  assert.equal((await stale.json()).error.code, 'unauthenticated');
  assert.equal(stale.headers.get('set-cookie'), null);
  assert.equal((await operation('identity_get', {}, bobSession)).body.data.id, bob.person.id);

  const current = await logout({ ...bobSession, 'X-Tracker-Actor': bob.person.id });
  assert.equal(current.status, 200);
  assert.match(current.headers.get('set-cookie') ?? '', /tracker_session=;/);
  assert.equal((await operation('identity_get', {}, bobSession)).status, 401);
  const legacySession = await signIn(bob.key.secret);
  assert.equal((await logout(legacySession)).status, 200);
  assert.equal((await operation('identity_get', {}, legacySession)).status, 401);
});

test('HTTP negotiates error language while MCP always uses English', async (t) => {
  const tracker = await startTracker(t);
  const { agent } = await tracker.projectWithAgent();
  const field = 'поле_$&';
  for (const [language, message] of [
    [undefined, 'Unknown field'],
    ['en-US;q=0.9, ru;q=0.8', 'Unknown field'],
    ['fr, ru-RU;q=0.8, en;q=0.5', 'Неизвестное поле'],
    ['ru;q=0, *;q=1', 'Unknown field'],
  ] as const) {
    const headers = language ? { 'Accept-Language': language } : undefined;
    const result = await tracker.operation('identity_get', { [field]: 1 }, headers);
    assert.deepEqual(result, { status: 400, body: { error: {
      code: 'validation', message, details: { field },
    } } });
  }
  const russian = { 'Accept-Language': 'ru' };
  const invalid = await tracker.operation('task_get', { project_id: false }, russian);
  assert.equal(invalid.body.error.message, 'Недопустимое значение поля «project_id»');
  const session = await fetch(`${tracker.base}/api/v1/session`, { method: 'POST', headers: russian });
  assert.equal((await session.json()).error.message, 'Требуется ключ администратора');
  const mcp = await tracker.connect({ 'X-Agent-Id': agent.id, ...russian });
  const response = await mcp.call('identity_get', { [field]: 1 });
  assert.equal((response.structuredContent?.error as { message: string }).message, 'Unknown field');
});

test('MCP discovers read-only project board settings and enforces membership and strict input', async (t) => {
  const tracker = await startTracker(t);
  const { project, agent } = await tracker.projectWithAgent();
  const foreign = await tracker.web('project_create', { name: 'Foreign', request_id: randomUUID() });
  const mcp = await tracker.connect({ 'X-Agent-Id': agent.id });
  const { tools } = await mcp.client.listTools();
  const get = tools.find(({ name }) => name === 'board_statuses_get');
  assert.deepEqual(get?.inputSchema.required, ['project_id']);
  assert.equal(get?.inputSchema.additionalProperties, false);
  assert.ok(!tools.some(({ name }) => name === 'board_statuses_set'));
  const code = async (name: string, args: Record<string, unknown>) =>
    (await mcp.call(name, args)).structuredContent?.error;
  assert.equal((await code('board_statuses_get', {}) as { code: string }).code, 'validation');
  assert.equal((await code('board_statuses_get', { project_id: project.id, extra: 1 }) as { code: string }).code, 'validation');
  assert.equal((await code('board_statuses_get', { project_id: foreign.id }) as { code: string }).code, 'not_found');
  assert.equal((await code('board_statuses_set', { project_id: project.id }) as { code: string }).code, 'not_found');
  assert.deepEqual(await mcp.data('board_statuses_get', { project_id: project.id }),
    await tracker.web('board_statuses_get', { project_id: project.id }));
  const global = await tracker.web('board_statuses_get');
  const saved = await tracker.web('board_statuses_set', { columns: global.columns, expected_version: global.version });
  assert.equal(saved.inherited, false);
  const stale = await tracker.operation('board_statuses_set',
    { columns: global.columns, expected_version: global.version }, { 'Accept-Language': 'ru' });
  assert.deepEqual(stale, { status: 409, body: { error: {
    code: 'conflict', message: 'Настройки доски уже изменены', details: { current_version: saved.version },
  } } });
});

test('persisted inbox summaries follow the reader’s language and preserve user content', async (t) => {
  const tracker = await startTracker(t);
  const { project, agent } = await tracker.projectWithAgent();
  const projectRef = { project_id: project.id };
  const russian = { 'Accept-Language': 'ru' };
  const task = await tracker.web('task_create', {
    ...projectRef, request_id: randomUUID(), title: 'Не переводить 🧪', assignee_id: agent.id,
  }, russian);
  const taskRef = { ...projectRef, task_id: task.id };
  await tracker.web('task_move', { ...taskRef, expected_version: task.version, status: 'in_progress' });
  const userText = 'Комментарий с вложением';
  const addComment = (body: string, file_ids: string[] = []) => tracker.web('comment_add', {
    ...taskRef, request_id: randomUUID(), body, file_ids,
  }, russian);
  const upload = () => tracker.web('file_upload', {
    ...projectRef, request_id: randomUUID(), name: 'файл.txt',
    mime_type: 'text/plain', data_base64: 'YQ==',
  });
  const literal = await addComment(userText, [(await upload()).id]);
  const attachment = await addComment('\u00a0', [(await upload()).id]);
  const reminder = await tracker.web('reminder_set', {
    ...taskRef, request_id: randomUUID(), recipient: { role: 'agent', id: agent.id },
    due_at: '2000-01-01T00:00:00Z', text: 'Вам назначена задача',
  });

  type SummaryRow = { kind: string; source_id: string; summary: string };
  const summaries = (items: SummaryRow[]) => ({
    assignment: items.find((item) => item.kind === 'assigned')?.summary,
    transition: items.find((item) => item.kind === 'status_changed')?.summary,
    literal: items.find((item) => item.source_id === literal.id)?.summary,
    attachment: items.find((item) => item.source_id === attachment.id)?.summary,
    reminder: items.find((item) => item.source_id === reminder.id)?.summary,
  });
  const inbox = { ...projectRef, recipient: { role: 'agent', id: agent.id } };
  const en = {
    assignment: 'A task was assigned to you', transition: 'Task status: todo → in_progress',
    literal: userText, attachment: 'Comment with an attachment', reminder: reminder.text,
  };
  const ru = {
    ...en, assignment: 'Вам назначена задача', transition: 'Статус задачи: todo → in_progress',
    attachment: 'Комментарий с вложением',
  };
  const mcp = await tracker.connect({ 'X-Agent-Id': agent.id, ...russian });
  await mcp.data('inbox_list', projectRef);
  assert.deepEqual(summaries((await tracker.web('inbox_list', inbox, russian)).items), ru);
  assert.deepEqual(summaries((await tracker.web('inbox_list', inbox)).items), en);
  assert.equal((await tracker.web('task_get', taskRef, russian)).task.title, task.title);
  const stored = tracker.store.db.prepare('SELECT kind, source_id, summary FROM inbox_events').all() as SummaryRow[];
  assert.deepEqual(summaries(stored), en);

  // Simulate the rendered text in rows created by an older server.
  const setSummary = tracker.store.db.prepare('UPDATE inbox_events SET summary = ? WHERE kind = ?');
  setSummary.run(ru.assignment, 'assigned');
  setSummary.run(ru.transition, 'status_changed');
  setSummary.run(ru.attachment, 'admin_comment');
  assert.deepEqual(summaries((await mcp.data('changes_for_me', projectRef)).items), en);
  assert.deepEqual(summaries((await tracker.web('inbox_list', inbox, russian)).items), ru);
});

test('MCP delivers the bundled English skills with their frontmatter metadata', async (t) => {
  const tracker = await startTracker(t);
  const { agent } = await tracker.projectWithAgent();
  const mcp = await tracker.connect({ 'X-Agent-Id': agent.id, 'Accept-Language': 'ru' });
  const catalog = await mcp.data('skills_list');
  assert.deepEqual(catalog.items.map((item: { name: string }) => item.name), ['feedback', 'start-session', 'task-work']);
  for (const { name, version, summary } of catalog.items) {
    const skill = await mcp.data('skill_get', { name });
    assert.equal(skill.name, name);
    assert.equal(skill.version, version);
    assert.ok(skill.markdown.includes(summary));
    assert.match(summary, /^[A-Z]/);
    assert.doesNotMatch(skill.markdown, /\p{Script=Cyrillic}/u);
  }
});

test('host allowlist applies without Origin and cross-site metadata always denies mutation', async (t) => {
  const { base, operation, projectWithAgent, web } = await startTracker(t);
  const { agent } = await projectWithAgent();
  const port = new URL(base).port;
  for (const host of ['tracker', 'localhost', '127.0.0.1', '[::1]']) {
    assert.equal(await rawStatus(`${base}/health/ready`, 'GET', { Host: `${host}:${port}` }), 200, host);
  }
  for (const host of ['rebinding.example', '127.1', 'localhost@tracker', 'tracker/path', 'localhost:99999']) {
    const headers = { Host: host, 'X-Agent-Id': agent.id };
    assert.equal(await rawStatus(`${base}/health/ready`, 'GET', headers), 403, host);
    assert.equal(await rawStatus(`${base}/mcp`, 'GET', headers), 403, host);
  }
  const missingHost = await rawStatus(`${base}/health/ready`, 'GET', {});
  assert.ok(missingHost === 400 || missingHost === 403);
  const result = await operation('project_create', { request_id: randomUUID(), name: 'Denied' }, {
    Origin: base, 'Sec-Fetch-Site': 'cross-site',
  });
  assert.equal(result.status, 403);
  assert.ok(!(await web('projects_list')).items.some((project: { name: string }) => project.name === 'Denied'));
});

test('SQLite failures map to sanitized HTTP 503 and structured MCP tool errors', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-16T12:00:00Z') });
  const log = t.mock.method(console, 'error', () => {});
  const tracker = await startTracker(t);
  const { agent } = await tracker.projectWithAgent();
  const mcp = await tracker.connect({ 'X-Agent-Id': agent.id });
  tracker.store.db.exec('ALTER TABLE projects RENAME TO unavailable_projects');

  const web = await tracker.operation('projects_list');
  const tool = await mcp.call('projects_list');
  assert.equal(web.status, 503);
  assert.equal(web.body.error.code, 'storage_unavailable');
  assert.equal(tool.isError, true);
  assert.deepEqual(tool.structuredContent, web.body);
  assert.doesNotMatch(JSON.stringify(web.body), /sqlite|projects|no such table/i);
  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), Array(2).fill([
    JSON.stringify({ timestamp: '2026-12-16T12:00:00.000Z', operation: 'projects_list', code: 'storage_unavailable' }),
  ]));

  tracker.store.close();
  const authStatus = await fetch(`${tracker.base}/api/v1/auth-status`);
  assert.equal(authStatus.status, 503);
  assert.deepEqual(await authStatus.json(), web.body);
  assert.deepEqual(await tracker.operation('file_upload'), web);
  assert.deepEqual(await tracker.operation('identity_get'), web);
  await assert.rejects(mcp.call('identity_get'), { code: 503 });
  const readiness = await fetch(`${tracker.base}/health/ready`);
  assert.equal(readiness.status, 503);
  assert.deepEqual(await readiness.json(), { ready: false });
  assert.deepEqual(log.mock.calls.slice(2).map(({ arguments: args }) => args),
    ['auth_status', 'file_upload', 'identity_get', 'mcp', 'health_ready'].map((operation) => [
      JSON.stringify({ timestamp: '2026-12-16T12:00:00.000Z', operation, code: 'storage_unavailable' }),
    ]));
});

test('internal operation failures log only timestamp, operation and code on both transports', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-16T13:00:00Z') });
  const log = t.mock.method(console, 'error', () => {});
  const tracker = await startTracker(t);
  const { project, agent } = await tracker.projectWithAgent();
  const headers = { Authorization: 'Bearer private-credential', 'X-Agent-Id': agent.id };
  const mcp = await tracker.connect(headers);
  const transaction = t.mock.method(tracker.store, 'transaction');
  const fail = () => { throw new Error('private exception from storage internals'); };
  const input = { project_id: project.id, request_id: randomUUID(), body: 'private comment' };

  transaction.mock.mockImplementationOnce(fail);
  const web = await tracker.operation('comment_add', input, headers);
  transaction.mock.mockImplementationOnce(fail);
  const tool = await mcp.call('comment_add', input);

  assert.equal(web.status, 500);
  assert.equal(web.body.error.code, 'internal');
  assert.equal(tool.isError, true);
  assert.deepEqual(tool.structuredContent, web.body);
  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), Array(2).fill([
    JSON.stringify({ timestamp: '2026-12-16T13:00:00.000Z', operation: 'comment_add', code: 'internal' }),
  ]));
});

test('unrecognized operation names never reach the logs', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-16T14:00:00Z') });
  const log = t.mock.method(console, 'error', () => {});
  const tracker = await startTracker(t);
  const { agent } = await tracker.projectWithAgent();
  const mcp = await tracker.connect({ 'X-Agent-Id': agent.id });
  const name = 'private_operation\nforged-log-line';

  const web = await tracker.operation(encodeURIComponent(name));
  const tool = await mcp.call(name);
  assert.equal(web.status, 404);
  assert.equal(web.body.error.code, 'not_found');
  assert.equal(tool.isError, true);
  assert.deepEqual(tool.structuredContent, web.body);
  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [
    [JSON.stringify({ timestamp: '2026-12-16T14:00:00.000Z', operation: 'http_operation', code: 'not_found' })],
    [JSON.stringify({ timestamp: '2026-12-16T14:00:00.000Z', operation: 'mcp_tool', code: 'not_found' })],
  ]);
});

test('idle MCP transports close on schedule while active sessions can continue', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: new Date('2026-12-16T00:00:00Z') });
  const tracker = await startTracker(t);
  const { agent } = await tracker.projectWithAgent();
  const agentHeaders = { 'X-Agent-Id': agent.id };
  const idle = await fetch(`${tracker.base}/mcp`, {
    method: 'POST',
    headers: { ...agentHeaders, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'idle', version: '1' } },
    }),
  });
  assert.equal(idle.status, 200);
  const sessionId = idle.headers.get('Mcp-Session-Id');
  assert(sessionId);
  await idle.json();
  const streamHeaders = { ...agentHeaders, 'Mcp-Session-Id': sessionId, Accept: 'text/event-stream' };
  const accepted = once(tracker.server, 'request');
  const streamResponse = fetch(`${tracker.base}/mcp`, {
    headers: streamHeaders, signal: AbortSignal.timeout(3000),
  });
  const drained = streamResponse.then(async (stream) => {
    assert.equal(stream.status, 200);
    await stream.text();
  });
  // Defer the stream assertion until the sweep. An empty SSE response need not flush headers earlier.
  void drained.catch(() => {});
  await accepted;

  const active = await tracker.connect(agentHeaders);
  t.mock.timers.tick(29 * 60 * 1000);
  assert.equal((await active.data('identity_get')).id, agent.id);
  t.mock.timers.tick(2 * 60 * 1000);
  const expired = await fetch(`${tracker.base}/mcp`, { headers: streamHeaders });
  assert.equal(expired.status, 404);
  await expired.body?.cancel();
  await drained;
  assert.equal((await active.data('identity_get')).id, agent.id);
});

test('maintenance deletes expired browser sessions without deleting live sessions', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: new Date('2026-12-16T00:00:00Z') });
  const tracker = await startTracker(t);
  const { id } = await tracker.web('identity_get');
  const { secret } = await tracker.web('key_create', { owner: { id, role: 'admin' }, name: 'Admin' });
  await tracker.web('auth_set', { enabled: true, admin_key: secret });
  async function logIn() {
    const result = await fetch(`${tracker.base}/api/v1/session`, {
      method: 'POST', headers: { Authorization: `Bearer ${secret}` },
    });
    assert.equal(result.status, 200);
    await result.json();
    return result.headers.get('Set-Cookie')!.split(';')[0];
  }
  const expired = await logIn();
  t.mock.timers.tick((8 * 60 - 1) * 60 * 1000);
  const live = await logIn();
  t.mock.timers.tick(2 * 60 * 1000);

  const row = tracker.store.db.prepare('SELECT COUNT(*) AS count FROM browser_sessions').get();
  assert.equal(row?.count, 1);
  assert.equal((await tracker.operation('identity_get', {}, { Cookie: expired })).status, 401);
  assert.equal((await tracker.operation('identity_get', {}, { Cookie: live })).status, 200);
});

test('web readiness, bounded JSON, and same-origin mutations', async (t) => {
  const { base, operation, web } = await startTracker(t);
  const ready = await fetch(`${base}/health/ready`);
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { ready: true });
  assert.deepEqual(await (await fetch(`${base}/api/v1/auth-status`)).json(), { auth_enabled: false });

  const projectInput = { request_id: randomUUID(), name: 'Same origin' };
  const denied = await operation('project_create', projectInput, { Origin: 'https://other.example' });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.code, 'forbidden');
  assert.deepEqual((await web('projects_list')).items, []);
  const project = await web('project_create', projectInput, { Origin: base });

  const malformed = await fetch(`${base}/api/v1/operations/identity_get`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, 'validation');

  const maxFileBytes = 256 * 1024;
  await web('settings_update', { patch: { max_file_bytes: maxFileBytes } });
  const upload = {
    project_id: project.id, request_id: randomUUID(), name: 'binary', mime_type: 'application/octet-stream',
    data_base64: randomBytes(maxFileBytes).toString('base64'),
  };
  assert.equal((await web('file_upload', upload)).size_bytes, maxFileBytes);
  for (const size of [maxFileBytes + 1, maxFileBytes * 4]) {
    const oversized = await operation('file_upload', {
      ...upload, request_id: randomUUID(), data_base64: Buffer.alloc(size).toString('base64'),
    });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.body.error.code, 'file_too_large');
  }
});

test('real MCP client sees only agent tools and gets structured shared validation', async (t) => {
  const tracker = await startTracker(t);
  const { project, agent } = await tracker.projectWithAgent();
  await assert.rejects(tracker.connect({}), { code: 401 });
  await assert.rejects(tracker.connect({
    'X-Agent-Id': agent.id, Origin: 'https://other.example',
  }), { code: 403 });
  const agentClient = await tracker.connect({ 'X-Agent-Id': agent.id });
  const unsupported = await fetch(`${tracker.base}/mcp`, {
    method: 'PUT', headers: { 'X-Agent-Id': agent.id },
  });
  assert.equal(unsupported.status, 405);
  assert.match(unsupported.headers.get('Allow') ?? '', /POST/);
  await unsupported.body?.cancel();
  assert.equal((await agentClient.data('identity_get')).id, agent.id);
  const { tools } = await agentClient.client.listTools();
  const names = new Set(tools.map((tool) => tool.name));
  for (const name of ['identity_get', 'projects_list', 'project_create', 'project_rename',
    'task_claim', 'file_upload', 'skills_list', 'skill_get']) assert.ok(names.has(name), name);
  for (const name of ['project_archive', 'task_archive', 'agent_access_set', 'agents_list',
    'keys_list', 'key_create', 'settings_update', 'auth_set']) assert.ok(!names.has(name), name);

  const inbox = tools.find((tool) => tool.name === 'inbox_list');
  assert(inbox);
  assert(inbox.inputSchema.required?.includes('project_id'));
  assert.equal((inbox.inputSchema.properties?.recipient as { type: string }).type, 'object');
  const input = { project_id: project.id, recipient: agent.id };
  const invalidWeb = await tracker.operation('inbox_list', input);
  assert.equal(invalidWeb.status, 400);
  assert.equal(invalidWeb.body.error.code, 'validation');
  const invalidTool = await agentClient.call('inbox_list', input);
  assert.equal(invalidTool.isError, true);
  assert.deepEqual(invalidTool.structuredContent, invalidWeb.body);
  const recipient = { role: 'agent', id: agent.id };
  assert.deepEqual(await agentClient.data('inbox_list', { ...input, recipient }),
    await tracker.web('inbox_list', { ...input, recipient }));
  assert.equal((await agentClient.call('project_archive', { project_id: project.id, archived: true })).isError, true);
  assert.equal((await tracker.web('projects_list')).items[0].archived, false);
  const tasks = tools.find((tool) => tool.name === 'tasks_list');
  assert(tasks);
  assert.ok(!Object.hasOwn(tasks.inputSchema.properties ?? {}, 'archived'));
  const archived = await agentClient.call('tasks_list', { project_id: project.id, archived: true });
  assert.equal(archived.isError, true);
  assert.equal((archived.structuredContent?.error as { code: string }).code, 'validation');
});

test('an MCP session ID cannot be used by another authenticated agent', async (t) => {
  const tracker = await startTracker(t);
  const { agent } = await tracker.projectWithAgent();
  const other = await tracker.web('agent_create', { request_id: randomUUID(), name: 'Other agent' });
  const connection = await tracker.connect({ 'X-Agent-Id': agent.id });
  const sessionId = connection.transport.sessionId;
  assert(sessionId);
  const response = await fetch(`${tracker.base}/mcp`, {
    method: 'DELETE',
    headers: { 'X-Agent-Id': other.id, 'Mcp-Session-Id': sessionId },
  });
  assert.equal(response.status, 404);
  await response.body?.cancel();
  assert.equal((await connection.data('identity_get')).id, agent.id);
});

test('MCP uploads can exceed the default JSON cap but still enforce decoded bytes', async (t) => {
  const tracker = await startTracker(t);
  const { project, agent } = await tracker.projectWithAgent();
  const mcp = await tracker.connect({ 'X-Agent-Id': agent.id });
  const maxFileBytes = 256 * 1024;
  await tracker.web('settings_update', { patch: { max_file_bytes: maxFileBytes } });
  const upload = {
    project_id: project.id, request_id: randomUUID(), name: 'binary', mime_type: 'application/octet-stream',
    data_base64: randomBytes(maxFileBytes).toString('base64'),
  };
  assert.equal((await mcp.data('file_upload', upload)).size_bytes, maxFileBytes);
  const invalid = await mcp.call('file_upload', {
    ...upload, request_id: randomUUID(), data_base64: Buffer.alloc(maxFileBytes + 1).toString('base64'),
  });
  assert.equal(invalid.isError, true);
  assert.equal((invalid.structuredContent?.error as { code: string }).code, 'file_too_large');
});

test('independent MCP sessions preserve the shared task, idempotency, and inbox contract', async (t) => {
  const tracker = await startTracker(t);
  const { project, agent } = await tracker.projectWithAgent();
  const project_id = project.id;
  const task = await tracker.web('task_create', {
    project_id, request_id: randomUUID(), title: 'Transport task', assignee_id: agent.id,
  });
  const taskRef = { project_id, task_id: task.id };
  const connection = await tracker.connect({ 'X-Agent-Id': agent.id });
  const moved = await connection.data('task_move', {
    ...taskRef, expected_version: 1, status: 'in_progress',
  });
  assert.equal(moved.status, 'in_progress');
  assert.equal(moved.version, 2);
  assert.equal((await tracker.web('history_list', taskRef)).items.length, 2);

  const commentInput = { ...taskRef, request_id: randomUUID(), body: 'Проверь пустой файл', file_ids: [] };
  const comment = await tracker.web('comment_add', commentInput);
  assert.deepEqual(await tracker.web('comment_add', commentInput), comment);
  const firstSession = connection.transport.sessionId;
  assert.ok(firstSession);
  await connection.transport.terminateSession();
  const oldSession = await fetch(`${tracker.base}/mcp`, {
    headers: {
      'X-Agent-Id': agent.id, 'Mcp-Session-Id': firstSession, Accept: 'text/event-stream',
    },
  });
  assert.equal(oldSession.status, 404);
  await oldSession.body?.cancel();

  const next = await tracker.connect({ 'X-Agent-Id': agent.id });
  assert.notEqual(next.transport.sessionId, firstSession);
  const list = () => next.data('inbox_list', { project_id });
  const events = (await list()).items.filter((item: { kind: string }) => item.kind === 'admin_comment');
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.source_id, comment.id);
  assert.equal(event.ack_at, null);
  assert.deepEqual((await list()).items.find((item: { id: string }) => item.id === event.id), event);
  await next.data('inbox_ack', { project_id, event_ids: [event.id] });
  assert.ok(!(await list()).items.some((item: { id: string }) => item.id === event.id));
  assert.deepEqual((await next.data('comments_list', taskRef)).items, [comment]);

  const stale = await tracker.operation('task_update', {
    ...taskRef, expected_version: 1, patch: { title: 'Stale overwrite' },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'conflict');
  assert.equal(stale.body.error.details.current_version, 2);
  const current = (await next.data('task_get', taskRef)).task;
  assert.equal(current.title, task.title);
  assert.equal(current.status, 'in_progress');
  assert.equal(current.version, 2);
});

test('revoking a key and then project access applies to already connected MCP clients', async (t) => {
  const tracker = await startTracker(t);
  const { project, agent } = await tracker.projectWithAgent();
  const admin = await tracker.web('identity_get');
  const adminKey = await tracker.web('key_create', {
    owner: { role: 'admin', id: admin.id }, name: 'Admin',
  });
  const owner = { role: 'agent', id: agent.id };
  const firstKey = await tracker.web('key_create', { owner, name: 'First' });
  const secondKey = await tracker.web('key_create', { owner, name: 'Second' });
  const keys = (await tracker.web('keys_list')).items;
  assert.equal(keys.length, 3);
  for (const key of keys) {
    assert.deepEqual(Object.keys(key).sort(), ['created_at', 'id', 'name', 'owner', 'revoked_at']);
  }

  const task = await tracker.web('task_create', {
    project_id: project.id, request_id: randomUUID(), title: 'Shared file',
  });
  const data_base64 = Buffer.from('binary\u0000data').toString('base64');
  const file = await tracker.web('file_upload', {
    project_id: project.id, request_id: randomUUID(), name: 'example', mime_type: 'application/octet-stream',
    data_base64,
  });
  const read = { project_id: project.id, file_id: file.id };
  await tracker.web('file_attach', { ...read, task_id: task.id });
  await tracker.web('auth_set', { enabled: true, admin_key: adminKey.secret });

  assert.equal((await tracker.operation('identity_get')).status, 401);
  const login = await fetch(`${tracker.base}/api/v1/session`, {
    method: 'POST', headers: { Authorization: `Bearer ${adminKey.secret}`, Origin: tracker.base },
  });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('Set-Cookie');
  assert.match(setCookie ?? '', /^tracker_session=[^;]+;.*HttpOnly/i);
  assert.match(setCookie ?? '', /Max-Age=28800/i);
  const browser = { Cookie: setCookie!.split(';')[0], Origin: tracker.base };
  const first = await tracker.connect({ Authorization: `Bearer ${firstKey.secret}` });
  const second = await tracker.connect({
    Authorization: `Bearer ${secondKey.secret}`, 'X-Agent-Id': randomUUID(),
  });
  assert.equal((await second.data('identity_get')).id, agent.id);
  const contents = await first.data('file_read', read);
  assert.equal(contents.data_base64, data_base64);
  assert.deepEqual(await second.data('file_read', read), contents);
  await tracker.web('key_revoke', { key_id: firstKey.id }, browser);
  await assert.rejects(first.call('file_read', read), { code: 401 });
  assert.deepEqual(await second.data('file_read', read), contents);
  await tracker.web('agent_access_set', { agent_id: agent.id, project_ids: [] }, browser);
  const inaccessible = await second.call('file_read', read);
  assert.equal(inaccessible.isError, true);
  const missing = await second.call('file_read', { project_id: randomUUID(), file_id: randomUUID() });
  assert.deepEqual(inaccessible.structuredContent, missing.structuredContent);
  assert.equal((inaccessible.structuredContent?.error as { code: string }).code, 'not_found');

  const logout = await fetch(`${tracker.base}/api/v1/session`, { method: 'DELETE', headers: browser });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('Set-Cookie') ?? '', /^tracker_session=;/i);
  assert.equal((await tracker.operation('identity_get', {}, browser)).status, 401);
});
