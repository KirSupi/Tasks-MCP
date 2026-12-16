import assert from 'node:assert/strict';
import { execFile, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openStore, type Store } from '../src/db.js';
import { getAdmin } from '../src/auth.js';
import { createService } from '../src/operations.js';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const exec = promisify(execFile);
const bootstrap = [
  'bootstrap', '--project-ref', 'my-app', '--project-name', 'My App',
  '--agent-ref', 'dev-agent', '--agent-name', 'Dev Agent', '--json',
];
const otherProject = bootstrap.map((arg) => arg === 'my-app' ? 'second-app' : arg);

type Profile = {
  project_id: string;
  agent_id: string;
  mcp_url: string;
  auth_enabled: boolean;
  credential_status?: string;
  headers: Record<string, string>;
};

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'tasks-mcp-cli-'));
  const path = join(directory, 'tracker.sqlite');
  let store: Store | undefined;
  t.after(() => {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const env: NodeJS.ProcessEnv = { ...process.env, TRACKER_DB: path, NODE_OPTIONS: '' };
  delete env.TRACKER_PORT;
  delete env.TRACKER_ADMIN_KEY;
  delete env.TRACKER_PERSON_KEY;
  return {
    open: () => store ??= openStore(path),
    run(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
      return spawnSync(process.execPath, ['--import', 'tsx', entry, ...args], {
        env: { ...env, ...extraEnv },
        encoding: 'utf8',
      });
    },
    async runAsync(args: string[]) {
      return exec(process.execPath, ['--import', 'tsx', entry, ...args], { env });
    },
  };
}

function output<T>(result: SpawnSyncReturns<string>): T {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout) as T;
}

test('invalid options fail without echoing input or writing a profile', (t) => {
  const cli = fixture(t);
  const result = cli.run([...bootstrap, '--TRACKER_ADMIN_KEY=never-echo-this']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^validation:/);
  assert.ok(!result.stderr.includes('never-echo-this'));
});

test('authenticated bootstrap isolates duplicate agent refs by owner and refuses foreign projects', (t) => {
  const cli = fixture(t);
  const store = cli.open();
  const admin = getAdmin(store.db);
  const { execute } = createService(store);
  const key = execute(admin, 'key_create', { owner: admin, name: 'Admin' });
  execute(admin, 'auth_set', { enabled: true, admin_key: key.secret });
  const alice = execute(admin, 'person_create', { name: 'Alice' });
  const bob = execute(admin, 'person_create', { name: 'Bob' });
  const aliceEnv = { TRACKER_PERSON_KEY: alice.key.secret };
  const bobEnv = { TRACKER_PERSON_KEY: bob.key.secret };

  const a = output<Profile>(cli.run(bootstrap, aliceEnv));
  const b = output<Profile>(cli.run(otherProject, bobEnv));
  assert.notEqual(a.agent_id, b.agent_id);
  assert.equal(output<Profile>(cli.run(bootstrap, aliceEnv)).credential_status, 'reuse_saved');
  for (const [args, env] of [
    [bootstrap, bobEnv],
    [[...otherProject, '--owner-id', alice.person.id], bobEnv],
  ] as const) {
    const result = cli.run([...args], env);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^not_found:/);
  }
  assert.equal(store.db.prepare('SELECT owner_id FROM agent_profiles WHERE agent_id = ?').get(a.agent_id)?.owner_id, alice.person.id);
  assert.equal(store.db.prepare('SELECT person_id FROM project_owners WHERE project_id = ?').get(b.project_id)?.person_id, bob.person.id);
  assert.equal(output<Profile>(cli.run([...bootstrap, '--owner-id', alice.person.id], {
    TRACKER_ADMIN_KEY: key.secret,
  })).agent_id, a.agent_id);
});

test('trusted bootstrap uses refs independently of names and preserves existing memberships', (t) => {
  const cli = fixture(t);
  const first = output<Profile>(cli.run(bootstrap, { TRACKER_PORT: '9876' }));
  assert.deepEqual(first, {
    project_id: first.project_id,
    agent_id: first.agent_id,
    mcp_url: 'http://127.0.0.1:9876/mcp',
    auth_enabled: false,
    headers: { 'X-Agent-Id': first.agent_id },
  });
  const second = output<Profile>(cli.run(otherProject));
  assert.equal(second.mcp_url, 'http://127.0.0.1:8765/mcp');
  assert.notEqual(second.project_id, first.project_id);
  assert.equal(second.agent_id, first.agent_id);
  const repeated = output<Profile>(cli.run(bootstrap.map((arg) =>
    arg === 'My App' || arg === 'Dev Agent' ? 'Do not rename' : arg)));
  assert.equal(repeated.project_id, first.project_id);
  assert.equal(repeated.agent_id, first.agent_id);

  const store = cli.open();
  assert.equal(store.db.prepare('SELECT name FROM projects WHERE id = ?').get(first.project_id)?.name, 'My App');
  assert.equal(store.db.prepare('SELECT name FROM principals WHERE id = ?').get(first.agent_id)?.name, 'Dev Agent');
  assert.deepEqual(
    store.db.prepare('SELECT project_id FROM project_memberships WHERE agent_id = ?').all(first.agent_id)
      .map((row) => row.project_id).sort(),
    [first.project_id, second.project_id].sort(),
  );
  store.db.prepare('UPDATE projects SET archived = 1 WHERE id = ?').run(first.project_id);
  const archived = cli.run(bootstrap.map((arg) => arg === 'dev-agent' ? 'new-agent' : arg));
  assert.equal(archived.status, 1);
  assert.equal(archived.stdout, '');
  assert.match(archived.stderr, /^conflict:/);
  assert.equal(store.db.prepare("SELECT id FROM principals WHERE ref = 'new-agent'").get(), undefined);
});

test('parallel bootstrap processes return the same project and agent IDs', async (t) => {
  const cli = fixture(t);
  cli.open();
  const [left, right] = await Promise.all([cli.runAsync(bootstrap), cli.runAsync(bootstrap)]);
  assert.deepEqual(JSON.parse(left.stdout), JSON.parse(right.stdout));
});

test('authenticated bootstrap requires an admin key and rotates only the mapped project-agent key', async (t) => {
  const cli = fixture(t);
  const { getAdmin, issueKey, resolveAgent, handlers } = await import('../src/auth.js');
  const store = cli.open();
  const { db } = store;
  const actor = getAdmin(db);
  const admin = issueKey(db, actor, 'Admin');
  const ctx = { db, actor, now: new Date().toISOString() };
  db.exec('UPDATE settings SET auth_enabled = 1');

  const failed = cli.run(bootstrap, { TRACKER_ADMIN_KEY: 'invalid-secret-do-not-echo' });
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /^unauthenticated:/);
  assert.ok(!failed.stderr.includes('invalid-secret-do-not-echo'));
  assert.equal(db.prepare('SELECT id FROM projects').get(), undefined);

  const adminEnv = { TRACKER_ADMIN_KEY: admin.secret };
  const first = output<Profile>(cli.run(bootstrap, adminEnv));
  assert.equal(first.auth_enabled, true);
  assert.ok(!JSON.stringify(first).includes(admin.secret));
  const agent = resolveAgent(db, { authorization: first.headers.Authorization });
  assert.equal(agent.id, first.agent_id);
  const unrelated = issueKey(db, agent, 'Unrelated');
  const wrongRole = cli.run(otherProject, { TRACKER_ADMIN_KEY: unrelated.secret });
  assert.equal(wrongRole.status, 1);
  assert.equal(wrongRole.stdout, '');
  assert.match(wrongRole.stderr, /^forbidden:/);

  const second = output<Profile>(cli.run(otherProject, adminEnv));
  assert.equal(second.agent_id, agent.id);
  assert.notEqual(second.headers.Authorization, first.headers.Authorization);
  const repeated = output<Profile>(cli.run(bootstrap, adminEnv));
  assert.equal(repeated.credential_status, 'reuse_saved');
  assert.deepEqual(repeated.headers, {});

  const rotated = output<Profile>(cli.run([...bootstrap, '--rotate-agent-key'], adminEnv));
  assert.notEqual(rotated.headers.Authorization, first.headers.Authorization);
  assert.throws(() => resolveAgent(db, { authorization: first.headers.Authorization }));
  assert.equal(resolveAgent(db, { authorization: rotated.headers.Authorization }).id, agent.id);
  assert.equal(resolveAgent(db, { authorization: second.headers.Authorization }).id, agent.id);
  assert.equal(resolveAgent(db, { authorization: `Bearer ${unrelated.secret}` }).id, agent.id);

  const mapped = db.prepare('SELECT key_id FROM bootstrap_keys WHERE project_id = ? AND agent_id = ?')
    .get(first.project_id, first.agent_id);
  assert.ok(mapped);
  assert.equal(db.prepare('SELECT name FROM api_keys WHERE id = ?').get(mapped.key_id)?.name, 'bootstrap:dev-agent');
  handlers.key_revoke(ctx, { key_id: mapped.key_id });
  const replaced = output<Profile>(cli.run(bootstrap, adminEnv));
  assert.notEqual(replaced.headers.Authorization, rotated.headers.Authorization);
  assert.equal(resolveAgent(db, { authorization: replaced.headers.Authorization }).id, agent.id);
});

test('bootstrap rolls back project, agent and access if recording the issued key fails', async (t) => {
  const cli = fixture(t);
  const { getAdmin, issueKey } = await import('../src/auth.js');
  const store = cli.open();
  const { db } = store;
  const admin = issueKey(db, getAdmin(db), 'Admin');
  db.exec(`
    UPDATE settings SET auth_enabled = 1;
    CREATE TRIGGER reject_bootstrap_key BEFORE INSERT ON bootstrap_keys BEGIN
      SELECT RAISE(ABORT, 'private storage detail');
    END;
  `);
  const result = cli.run(bootstrap, { TRACKER_ADMIN_KEY: admin.secret });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^storage_unavailable:/);
  assert.ok(!result.stderr.includes('private storage detail'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM projects').get()?.n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM principals WHERE role = 'agent'").get()?.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_memberships').get()?.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM api_keys').get()?.n, 1);
});

test('recovery replaces only admin keys and invalidates their browser sessions', async (t) => {
  const cli = fixture(t);
  const initialized = output<Profile>(cli.run(bootstrap));
  const { authEnabled, getAdmin, issueKey, login, resolveAdmin, resolveAgent, verifyAdminKey } =
    await import('../src/auth.js');
  const store = cli.open();
  const { db } = store;
  const actor = getAdmin(db);
  const old = [issueKey(db, actor, 'First'), issueKey(db, actor, 'Second')];
  const agent = resolveAgent(db, { 'x-agent-id': initialized.agent_id });
  const key = issueKey(db, agent, 'Agent key');
  db.exec('UPDATE settings SET auth_enabled = 1');
  const sessions = old.map(({ secret }) => login(db, secret));

  const recovered = output<{ id: string; secret: string }>(cli.run(['recover-admin', '--json']));
  assert.deepEqual(Object.keys(recovered).sort(), ['id', 'secret']);
  assert.equal(verifyAdminKey(db, recovered.secret).id, actor.id);
  for (const { secret } of old) {
    assert.throws(() => verifyAdminKey(db, secret));
  }
  for (const { id } of old) {
    assert.equal(typeof db.prepare('SELECT revoked_at FROM api_keys WHERE id = ?').get(id)?.revoked_at, 'string');
  }
  for (const token of sessions) {
    assert.throws(() => resolveAdmin(db, `tracker_session=${token}`));
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM browser_sessions').get()?.n, 0);
  assert.equal(authEnabled(db), true);
  assert.equal(resolveAgent(db, { authorization: `Bearer ${key.secret}` }).id, agent.id);
  assert.ok(db.prepare('SELECT 1 FROM project_memberships WHERE agent_id = ? AND project_id = ?')
    .get(agent.id, initialized.project_id));
});

test('failed recovery leaves the original admin key and session active', async (t) => {
  const cli = fixture(t);
  const { getAdmin, issueKey, login, resolveAdmin, verifyAdminKey } = await import('../src/auth.js');
  const { db } = cli.open();
  const actor = getAdmin(db);
  const original = issueKey(db, actor, 'Admin');
  db.exec('UPDATE settings SET auth_enabled = 1');
  const session = login(db, original.secret);
  db.exec(`
    CREATE TRIGGER reject_admin_revoke BEFORE UPDATE OF revoked_at ON api_keys BEGIN
      SELECT RAISE(ABORT, 'private storage detail');
    END;
  `);

  const result = cli.run(['recover-admin', '--json']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^storage_unavailable:/);
  assert.ok(!result.stderr.includes('private storage detail'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM api_keys').get()?.n, 1);
  assert.equal(verifyAdminKey(db, original.secret).id, actor.id);
  assert.equal(resolveAdmin(db, `tracker_session=${session}`).id, actor.id);
});
