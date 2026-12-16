import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { planBinding, recordBinding } from './bindings.js';
import { ComposeProject, login, testPort, web, type BootstrapProfile } from './compose.js';
import { callTool, checkConnection, connectMcp, ToolError } from './mcp-client.js';

type Mcp = Awaited<ReturnType<typeof connectMcp>>;
type Page<T> = { items: T[] };
type Identity = { id: string; role: 'admin' | 'agent'; auth_enabled: boolean };
type Project = { id: string; name: string };
type Task = { id: string; project_id: string; title: string; status: string; assignee_id: string | null; version: number };
type Key = { id: string; secret: string };
type InboxItem = { id: string; task_id: string; source_id: string; kind: string; file_ids: string[]; ack_at: string | null };
type Comment = { id: string; author: Identity; body: string };
type FileBlock = { data_base64: string; next_offset: number | null };
const refs = (name: string) => ({ project_ref: `p-${name}`, agent_ref: `a-${name}` });
const agentHeaders = (secret: string) => ({ Authorization: `Bearer ${secret}` });
const bytes = Buffer.from([0, 8, 10, 13, 42, 128, 255]);

async function withMcp<T>(profile: BootstrapProfile, action: (client: Mcp) => Promise<T>) {
  const client = await connectMcp(profile.mcp_url, { ...profile.headers, Connection: 'close' });
  try {
    return await action(client);
  } finally {
    await client.close();
  }
}

async function loadStartSkill(client: Mcp) {
  const skills = await callTool<Page<{ name: string; version: string }>>(client, 'skills_list');
  assert(skills.items.some(skill => skill.name === 'start-session' && skill.version));
  const skill = await callTool<{ markdown: string }>(client, 'skill_get', { name: 'start-session' });
  for (const operation of ['identity_get', 'projects_list', 'task_get', 'inbox_ack']) {
    assert(skill.markdown.includes(operation), `The start-session skill must explain ${operation}`);
  }
}

function isUnauthenticated(error: unknown) {
  return (error instanceof ToolError && error.code === 'unauthenticated')
    || (error instanceof StreamableHTTPError && error.code === 401);
}

test('Tasks MCP delivery: Compose, backup, and a real MCP client', async (t: TestContext) => {
  const directory = await mkdtemp(join(tmpdir(), 'tasks-mcp-delivery-'));
  const run = `tasks-delivery-${randomUUID().slice(0, 12)}`;
  const image = `tasks-mcp-delivery:${run}`;
  const source = new ComposeProject(run, await testPort(), image, directory);
  let restored: ComposeProject | undefined;
  t.after(async () => {
    try {
      restored?.close();
    } finally {
      try {
        source.close();
        source.removeImage();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
  const sourceVolume = source.validateIsolation();
  await source.start('--build');

  const localRefs = refs('no-ui');
  const local = source.bootstrap(localRefs, 'Headless startup');
  await t.test('creates and claims a task without the UI, then recreates the container', async () => {
    assert.equal(local.auth_enabled, false);
    assert.deepEqual(local.headers, { 'X-Agent-Id': local.agent_id });
    const task = await withMcp(local, async client => {
      await checkConnection(client, local.agent_id, local.project_id);
      await loadStartSkill(client);
      const project = { project_id: local.project_id };
      assert.deepEqual((await callTool<Page<InboxItem>>(client, 'inbox_list', project)).items, []);
      const created = await callTool<Task>(client, 'task_create', {
        ...project, request_id: randomUUID(), title: 'First assignment',
      });
      assert.equal(created.status, 'todo');
      assert.equal(created.assignee_id, null);
      const address = { ...project, task_id: created.id };
      const claimed = await callTool<Task>(client, 'task_claim', { ...address, expected_version: created.version });
      const opened = await callTool<{ task: Task }>(client, 'task_get', address);
      assert.equal(opened.task.project_id, local.project_id);
      assert.equal(opened.task.assignee_id, local.agent_id);
      assert.equal(opened.task.status, 'in_progress');
      assert.deepEqual(opened.task, claimed);
      return claimed;
    });
    await source.start('--force-recreate', '--no-build');
    await withMcp(local, async client => {
      await checkConnection(client, local.agent_id, local.project_id);
      assert.deepEqual((await callTool<{ task: Task }>(client, 'task_get', {
        project_id: local.project_id, task_id: task.id,
      })).task, task);
    });
  });

  await t.test('repeats bootstrap and lets an agent with no projects create and rename one', async () => {
    const projects = () => web<Page<Project>>(source, 'projects_list');
    const agents = () => web<Page<{ id: string; project_ids: string[] }>>(source, 'agents_list');
    const before = [await projects(), await agents()];
    assert.deepEqual(source.bootstrap(localRefs, 'Retry does not change the name'), local);
    assert.deepEqual([await projects(), await agents()], before);

    const agent = await web<{ id: string }>(source, 'agent_create', { request_id: randomUUID(), name: 'Independent agent' });
    const provided = await web<Project>(source, 'project_create', { request_id: randomUUID(), name: 'Shared project' });
    const other = await web<Project>(source, 'project_create', { request_id: randomUUID(), name: 'Private project' });
    await withMcp({ ...local, headers: { 'X-Agent-Id': agent.id } }, async client => {
      assert.deepEqual((await callTool<Page<Project>>(client, 'projects_list')).items, []);
      const create = { request_id: randomUUID(), name: 'Agent project' };
      const first = await callTool<Project>(client, 'project_create', create);
      assert.deepEqual(await callTool<Project>(client, 'project_create', create), first);
      const project = { project_id: first.id };
      const task = await callTool<Task>(client, 'task_create', { ...project, request_id: randomUUID(), title: 'Preserve the ID' });
      const renamed = await callTool<Project>(client, 'project_rename', { ...project, name: 'New name' });
      assert.equal(renamed.id, first.id);
      assert.deepEqual((await callTool<Page<Project>>(client, 'projects_list')).items, [renamed]);
      assert.equal(renamed.name, 'New name');
      assert.deepEqual((await callTool<{ task: Task }>(client, 'task_get', { ...project, task_id: task.id })).task, task);

      await web(source, 'agent_access_set', { agent_id: agent.id, project_ids: [first.id, provided.id] });
      assert.equal((await callTool<Project>(client, 'project_rename', {
        project_id: provided.id, name: 'Renamed by a member',
      })).id, provided.id);
      assert((await callTool<Page<Project>>(client, 'projects_list')).items.some(
        item => item.id === provided.id && item.name === 'Renamed by a member',
      ));
      await assert.rejects(() => callTool(client, 'project_rename', { project_id: other.id, name: 'Inaccessible' }),
        { code: 'not_found' });
      const tools = new Set((await client.listTools()).tools.map(tool => tool.name));
      for (const name of ['project_archive', 'task_archive', 'agent_create', 'agent_access_set',
        'keys_list', 'key_create', 'key_revoke', 'auth_set', 'settings_update', 'recover-admin']) {
        assert(!tools.has(name), `The MCP catalog must not include ${name}`);
      }
    });
  });

  await t.test('two app working directories keep separate projects and share an agent profile', async () => {
    const delivery = fileURLToPath(new URL('../../', import.meta.url));
    const file = join(directory, 'bindings.json');
    const left = { delivery, volume: sourceVolume, workdir: join(directory, 'left', 'app') };
    const right = { ...left, workdir: join(directory, 'right', 'app') };
    await Promise.all([mkdir(left.workdir, { recursive: true }), mkdir(right.workdir, { recursive: true })]);
    // Simulate two first runs and a pause between writing the ref and bootstrapping.
    const [leftRef, rightRef] = await Promise.all([planBinding(left, {}, file), planBinding(right, {}, file)]);
    assert.notEqual(leftRef.project_ref, rightRef.project_ref);
    assert.equal(leftRef.agent_ref, rightRef.agent_ref);
    const leftBoot = source.bootstrap(leftRef, 'app');
    const rightBoot = source.bootstrap(rightRef, 'app');
    assert.notEqual(leftBoot.project_id, rightBoot.project_id);
    assert.equal(leftBoot.agent_id, rightBoot.agent_id);
    for (const [scope, binding, profile] of [[left, leftRef, leftBoot], [right, rightRef, rightBoot]] as const) {
      await recordBinding(scope, { ...binding, project_id: profile.project_id, agent_id: profile.agent_id }, file);
      assert.deepEqual(source.bootstrap(await planBinding(scope, {}, file), 'app'), profile);
    }
    const differentProfile = await planBinding({ ...left, profile: 'review' }, {}, file);
    assert.equal(differentProfile.project_ref, leftRef.project_ref);
    assert.notEqual(differentProfile.agent_ref, leftRef.agent_ref);
    const persisted = await readFile(file, 'utf8');
    assert(persisted.includes(leftBoot.project_id) && persisted.includes(rightBoot.project_id));
  });

  const admin = await web<Identity>(source, 'identity_get');
  const adminKey = await web<Key>(source, 'key_create', { owner: { role: 'admin', id: admin.id }, name: 'Administrator key' });
  await web(source, 'auth_set', { enabled: true, admin_key: adminKey.secret });
  const cookie = await login(source, adminKey.secret);
  const enabledRefs = refs('with-auth');

  await t.test('authenticated bootstrap is atomic, uses a dedicated agent key, and supports rotation', async () => {
    const inventory = async () => [
      await web(source, 'projects_list', {}, cookie), await web(source, 'agents_list', {}, cookie),
      await web(source, 'keys_list', {}, cookie),
    ];
    const before = await inventory();
    const rejected = source.tryBootstrap(enabledRefs, 'Authenticated project');
    assert.notEqual(rejected.status, 0);
    assert.equal(rejected.stdout.toString().trim(), '');
    assert.match(rejected.stderr.toString(), /unauthenticated/);
    assert.deepEqual(await inventory(), before);

    const profile = source.bootstrap(enabledRefs, 'Authenticated project', adminKey.secret);
    assert.equal(profile.auth_enabled, true);
    const authorization = profile.headers.Authorization;
    assert(/^Bearer .+/.test(authorization ?? ''), 'Bootstrap must return an agent bearer key');
    assert(authorization !== `Bearer ${adminKey.secret}`, 'Bootstrap must not return the administrator key');
    await withMcp(profile, async client => {
      const data = await checkConnection(client, profile.agent_id, profile.project_id);
      assert.deepEqual(data.projects.items.map(item => item.id), [profile.project_id]);
      assert.equal((await callTool<Identity>(client, 'identity_get')).auth_enabled, true);
    });
    await login(source, authorization.slice(7), 403);
    const list = await inventory();
    const repeat = source.bootstrap(enabledRefs, 'Authenticated project', adminKey.secret);
    assert.equal(repeat.project_id, profile.project_id);
    assert.equal(repeat.agent_id, profile.agent_id);
    assert.equal(repeat.credential_status, 'reuse_saved');
    assert.deepEqual(repeat.headers, {});
    assert.deepEqual(await inventory(), list);

    const independent = await web<Key>(source, 'key_create', {
      owner: { role: 'agent', id: profile.agent_id }, name: 'Independent agent key',
    }, cookie);
    const rotated = source.bootstrap(enabledRefs, 'Authenticated project', adminKey.secret, true);
    assert(/^Bearer .+/.test(rotated.headers.Authorization ?? ''), 'Rotation must issue a bearer key');
    assert(rotated.headers.Authorization !== authorization, 'Rotation must change the key');
    await assert.rejects(() => withMcp(profile, client => callTool(client, 'identity_get')), isUnauthenticated);
    await withMcp(rotated, client => checkConnection(client, rotated.agent_id, rotated.project_id));
    await withMcp({ ...rotated, headers: agentHeaders(independent.secret) },
      client => checkConnection(client, rotated.agent_id, rotated.project_id));
    const rotatedKey = (await web<Page<{ id: string; owner: Identity; revoked_at: string | null }>>(
      source, 'keys_list', {}, cookie,
    )).items.find(key => key.owner.id === profile.agent_id && key.id !== independent.id && key.revoked_at === null);
    assert(rotatedKey);
    await web(source, 'key_revoke', { key_id: rotatedKey.id }, cookie);
    const reissued = source.bootstrap(enabledRefs, 'Authenticated project', adminKey.secret);
    assert(/^Bearer .+/.test(reissued.headers.Authorization ?? ''), 'Bootstrap must issue a key after revocation');
    await assert.rejects(() => withMcp(rotated, client => callTool(client, 'identity_get')), isUnauthenticated);
    await withMcp(reissued, client => checkConnection(client, profile.agent_id, profile.project_id));
    const logs = source.compose(['logs', '--no-color']).toString();
    assert([authorization.slice(7), independent.secret, rotated.headers.Authorization.slice(7), reissued.headers.Authorization.slice(7)]
      .every(secret => !logs.includes(secret)), 'An agent secret appeared in the logs');
  });

  await t.test('restores a backup into a separate volume and submits a task from a new MCP session', async () => {
    const backupProjectName = 'Backup copy — Резервная копия';
    const profile = source.bootstrap(refs('backup'), backupProjectName, adminKey.secret);
    const project = { project_id: profile.project_id };
    const owner = { role: 'agent', id: profile.agent_id };
    const revoked = await web<Key>(source, 'key_create', { owner, name: 'Revoked key' }, cookie);
    await web(source, 'key_revoke', { key_id: revoked.id }, cookie);
    await assert.rejects(() => withMcp({ ...profile, headers: agentHeaders(revoked.secret) },
      client => callTool(client, 'identity_get')), isUnauthenticated);
    const task = await web<Task>(source, 'task_create', {
      ...project, request_id: randomUUID(), title: 'Check the attachment', assignee_id: profile.agent_id,
    }, cookie);
    const address = { ...project, task_id: task.id };
    await withMcp(profile, async client => {
      await callTool(client, 'task_move', { ...address, expected_version: task.version, status: 'in_progress' });
      const assigned = (await callTool<Page<InboxItem>>(client, 'inbox_list', project)).items.find(item => item.kind === 'assigned');
      assert(assigned);
      await callTool(client, 'inbox_ack', { ...project, event_ids: [assigned.id] });
    });
    // The agent is disconnected; publish the file and comment through the administrator HTTP API.
    const file = await web<{ id: string }>(source, 'file_upload', {
      ...project, request_id: randomUUID(), name: 'fixture.bin', mime_type: 'application/octet-stream', data_base64: bytes.toString('base64'),
    }, cookie);
    const body = 'Verify the attachment bytes';
    const comment = await web<Comment>(source, 'comment_add', { ...address, request_id: randomUUID(), body, file_ids: [file.id] }, cookie);
    const readSnapshot = async (client: Mcp) => ({
      projects: await callTool(client, 'projects_list'),
      card: await callTool<{ task: Task }>(client, 'task_get', address),
      history: await callTool<Page<{ to_status: string }>>(client, 'history_list', address),
      all: await callTool<Page<InboxItem>>(client, 'inbox_list', { ...project, unread_only: false }),
      unread: await callTool<Page<InboxItem>>(client, 'inbox_list', project),
      file: await callTool<FileBlock>(client, 'file_read', { ...project, file_id: file.id }),
    });
    const snapshot = await withMcp(profile, readSnapshot);
    assert.deepEqual(snapshot.history.items.map(item => item.to_status), ['todo', 'in_progress']);
    assert.equal(snapshot.unread.items.length, 1);
    assert(snapshot.all.items.some(item => item.kind === 'assigned' && item.ack_at));
    assert.deepEqual(Buffer.from(snapshot.file.data_base64, 'base64'), bytes);
    assert.equal(snapshot.file.next_offset, null);
    const archive = join(directory, 'backup.tar');
    const backup = await source.backup(archive);
    restored = new ComposeProject(`${run}-restored`, await testPort(), image, directory);
    const restoredVolume = restored.validateIsolation();
    assert.notEqual(restoredVolume, sourceVolume);
    restored.restore(archive, backup);
    await restored.start('--no-build');
    const recovered = { ...profile, mcp_url: `${restored.origin}/mcp` };
    await assert.rejects(() => withMcp({ ...recovered, headers: agentHeaders(revoked.secret) },
      client => callTool(client, 'identity_get')), isUnauthenticated);

    await withMcp(recovered, async client => {
      const connection = await checkConnection(client, profile.agent_id, profile.project_id);
      await loadStartSkill(client);
      await callTool(client, 'skill_get', { name: 'task-work' });
      await callTool(client, 'skill_get', { name: 'feedback' });
      assert.deepEqual(await readSnapshot(client), snapshot);
      const selectedProject = connection.projects.items.find(item => item.name === backupProjectName);
      assert(selectedProject);
      const event = (await callTool<Page<InboxItem>>(client, 'inbox_list', { project_id: selectedProject.id }))
        .items.find(item => item.kind === 'admin_comment');
      assert(event);
      assert.equal(event.source_id, comment.id);
      assert.deepEqual(event.file_ids, [file.id]);
      assert.equal(event.ack_at, null);
      const discoveredAddress = { project_id: selectedProject.id, task_id: event.task_id };
      const current = await callTool<{ task: Task }>(client, 'task_get', discoveredAddress);
      const comments = await callTool<Page<Comment>>(client, 'comments_list', discoveredAddress);
      const feedback = comments.items.find(item => item.id === event.source_id);
      assert(feedback);
      assert.equal(feedback.author.role, 'admin');
      assert.equal(feedback.body, body);
      const attachment = await callTool<FileBlock>(client, 'file_read', { ...project, file_id: event.file_ids[0] });
      assert.deepEqual(Buffer.from(attachment.data_base64, 'base64'), bytes);
      await callTool(client, 'inbox_ack', { ...project, event_ids: [event.id] });
      const reply = await callTool<Comment>(client, 'comment_add', {
        ...discoveredAddress, request_id: randomUUID(), body: 'Attachment bytes match',
      });
      assert.equal(reply.author.id, profile.agent_id);
      const moved = await callTool<Task>(client, 'task_move', {
        ...discoveredAddress, expected_version: current.task.version, status: 'review', results: [],
      });
      assert.equal(moved.status, 'review');
      assert.deepEqual((await callTool<Page<InboxItem>>(client, 'inbox_list', project)).items, []);
    });
    // A change in the restored copy must not reach the original volume.
    await withMcp(profile, async client => assert.deepEqual(await readSnapshot(client), snapshot));

    const recoveredCookie = await login(restored, adminKey.secret);
    const newAdminKey = restored.recoverAdmin();
    assert(newAdminKey.secret !== adminKey.secret, 'Recovery must issue a new administrator secret');
    const invalidSession = await fetch(`${restored.origin}/api/v1/operations/identity_get`, {
      method: 'POST', headers: { Cookie: recoveredCookie, Origin: restored.origin, 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(invalidSession.status, 401);
    await login(restored, adminKey.secret, 401);
    assert.equal((await web<Identity>(restored, 'identity_get', {}, await login(restored, newAdminKey.secret))).id, admin.id);
    await withMcp(recovered, async client => {
      assert.equal((await callTool<{ task: Task }>(client, 'task_get', address)).task.status, 'review');
      assert.equal((await callTool<Identity>(client, 'identity_get')).auth_enabled, true);
    });
    for (const [instance, secrets] of [[source, [adminKey.secret, revoked.secret, profile.headers.Authorization.slice(7)]],
      [restored, [adminKey.secret, revoked.secret, profile.headers.Authorization.slice(7), newAdminKey.secret]]] as const) {
      const logs = instance.compose(['logs', '--no-color']).toString();
      assert(secrets.every(secret => !logs.includes(secret)), 'A key appeared in the logs');
    }
  });
});

test('disconnected feedback and consecutive handoffs survive a container restart', async (t) => {
  type Handoff = import('../../src/contracts.js').Handoff;
  type HandoffPage = import('../../src/contracts.js').Page<Handoff>;
  type Feedback = import('../../src/contracts.js').Comment;
  type Attachment = import('../../src/contracts.js').FileBlock;

  const directory = await mkdtemp(join(tmpdir(), 'tasks-mcp-restart-'));
  const run = `tasks-restart-${randomUUID().slice(0, 12)}`;
  const source = new ComposeProject(run, await testPort(), `tasks-mcp-delivery:${run}`, directory);
  t.after(async () => {
    try {
      source.close();
    } finally {
      try {
        source.removeImage();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
  source.validateIsolation();
  await source.start('--build');

  const admin = await web<Identity>(source, 'identity_get');
  const profile = source.bootstrap(refs('restart'), 'Recover interrupted work');
  const project = { project_id: profile.project_id };
  const firstSummary = {
    done: 'Imported the fixtures', checked: 'Verified the fixture count',
    next_step: 'Run the importer tests', remaining: 'Importer tests and review',
  };
  const secondSummary = {
    done: 'Fixed the importer', checked: 'Importer tests passed',
    next_step: 'Review the fixture diff', remaining: 'Review',
  };
  const { address, first } = await withMcp(profile, async client => {
    const task = await callTool<Task>(client, 'task_create', {
      ...project, request_id: randomUUID(), title: 'Recover the fixture import',
    });
    const address = { ...project, task_id: task.id };
    const claimed = await callTool<Task>(client, 'task_claim', { ...address, expected_version: task.version });
    assert.equal(claimed.status, 'in_progress');
    assert.deepEqual((await callTool<Page<InboxItem>>(client, 'inbox_list', project)).items, []);
    const first = await callTool<Handoff>(client, 'handoff_add', {
      ...address, ...firstSummary, request_id: randomUUID(),
    });
    return { address, first };
  });
  const second = await withMcp(profile, async client => {
    const input = { ...address, ...secondSummary, request_id: randomUUID() };
    const saved = await callTool<Handoff>(client, 'handoff_add', input);
    assert.notEqual(saved.id, first.id);
    assert.deepEqual(await callTool<Handoff>(client, 'handoff_add', input), saved);
    return saved;
  });

  // Both MCP clients have closed. The admin posts both comments before the agent reconnects.
  const file = await web<{ id: string }>(source, 'file_upload', {
    ...project, request_id: randomUUID(), name: 'restart-fixture.bin',
    mime_type: 'application/octet-stream', data_base64: bytes.toString('base64'),
  });
  const firstBody = 'Check the attached fixture';
  const secondBody = 'Keep the original byte order';
  const firstComment = await web<Feedback>(source, 'comment_add', {
    ...address, request_id: randomUUID(), body: firstBody, file_ids: [file.id],
  });
  const secondComment = await web<Feedback>(source, 'comment_add', {
    ...address, request_id: randomUUID(), body: secondBody,
  });

  source.compose(['restart', 'tracker']);
  await source.start('--no-build');

  const unread = (client: Mcp) => callTool<Page<InboxItem>>(client, 'inbox_list', project);
  const events = await withMcp(profile, async client => {
    const card = await callTool<{ task: Task; latest_handoff: Handoff }>(client, 'task_get', address);
    assert.equal(card.task.status, 'in_progress');
    assert.equal(card.task.assignee_id, profile.agent_id);
    assert.deepEqual(card.latest_handoff, second);
    assert.equal(card.latest_handoff.done, secondSummary.done);
    assert.equal(card.latest_handoff.next_step, secondSummary.next_step);
    const history = await callTool<HandoffPage>(client, 'handoffs_list', address);
    assert.deepEqual(history, { items: [second, first], next_cursor: null });
    for (const handoff of history.items) {
      assert.deepEqual(handoff.author, { role: 'agent', id: profile.agent_id });
      assert.equal(handoff.task_id, address.task_id);
      assert(Number.isFinite(Date.parse(handoff.created_at)), 'Handoffs must have timestamps');
    }
    assert(Date.parse(first.created_at) <= Date.parse(second.created_at));

    const { items } = await unread(client);
    assert.equal(items.length, 2);
    for (const [commentId, fileIds] of [[firstComment.id, [file.id]], [secondComment.id, []]] as const) {
      const event = items.find(item => item.source_id === commentId);
      assert(event, `Missing unread event for comment ${commentId}`);
      assert.equal(event.kind, 'admin_comment');
      assert.equal(event.task_id, address.task_id);
      assert.equal(event.ack_at, null);
      assert.deepEqual(event.file_ids, fileIds);
    }

    const comments = await callTool<Page<Feedback>>(client, 'comments_list', address);
    const author = { role: 'admin', id: admin.id };
    assert.deepEqual(comments.items.map(comment => ({
      id: comment.id, author: comment.author, body: comment.body, files: comment.files.map(item => item.id),
    })), [
      { id: firstComment.id, author, body: firstBody, files: [file.id] },
      { id: secondComment.id, author, body: secondBody, files: [] },
    ]);
    const attachment = await callTool<Attachment>(client, 'file_read', {
      ...project, file_id: comments.items[0].files[0].id,
    });
    assert.equal(attachment.file.name, 'restart-fixture.bin');
    assert.deepEqual(Buffer.from(attachment.data_base64, 'base64'), bytes);
    assert.equal(attachment.next_offset, null);
    return items;
  });

  await withMcp(profile, async client => {
    assert.deepEqual((await unread(client)).items, events, 'Reading must leave both events unread');
    await callTool(client, 'inbox_ack', { ...project, event_ids: [events[0].id] });
    assert.deepEqual((await unread(client)).items, [events[1]]);
    await callTool(client, 'inbox_ack', { ...project, event_ids: [events[1].id] });
    assert.deepEqual((await unread(client)).items, []);
    const acknowledged = await callTool<Page<InboxItem>>(client, 'inbox_list', { ...project, unread_only: false });
    assert.deepEqual(acknowledged.items.map(event => event.id), events.map(event => event.id));
    assert(acknowledged.items.every(event => event.ack_at && Number.isFinite(Date.parse(event.ack_at))));
  });
});
