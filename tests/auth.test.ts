import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as auth from '../src/auth.js';
import type { Principal } from '../src/core.js';
import { openStore } from '../src/db.js';

const now = '2026-12-16T12:00:00.000Z';
const agent: Principal = { role: 'agent', id: '20000000-0000-4000-8000-000000000001' };
const otherAgentId = '20000000-0000-4000-8000-000000000002';
const cookie = (token: string) => `unrelated=abc; tracker_session=${token}`;
const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

function setup(t: TestContext) {
  const store = openStore(':memory:');
  const { db } = store;
  t.after(() => store.close());
  const insertAgent = db.prepare("INSERT INTO principals(id, role, name, created_at) VALUES (?, 'agent', ?, ?)");
  insertAgent.run(agent.id, 'Test agent', now);
  insertAgent.run(otherAgentId, 'Other agent', now);
  const admin = auth.getAdmin(db);
  const invoke = (name: string, input: object = {}, actor = admin) =>
    store.transaction(() => auth.handlers[name]({ db, actor, now }, input));
  return { db, admin, invoke };
}

test('trusted mode resolves only registered agent IDs and does not grant project membership', (t) => {
  const { db, admin, invoke } = setup(t);
  assert.equal(auth.authEnabled(db), false);
  assert.deepEqual(auth.resolveAdmin(db, undefined), admin);
  assert.deepEqual(auth.resolveAgent(db, { 'x-agent-id': agent.id }), agent);
  for (const headers of [{}, { 'x-agent-id': admin.id }, { 'x-agent-id': [agent.id, otherAgentId] }]) {
    assert.throws(() => auth.resolveAgent(db, headers), { code: 'unauthenticated' });
  }
  assert.deepEqual(invoke('identity_get', {}, agent), {
    ...agent, name: 'Test agent', auth_enabled: false,
  });
  assert.equal(db.prepare('SELECT 1 FROM project_memberships WHERE agent_id = ?').get(agent.id), undefined);
});

test('protected mode uses the bearer principal and rejects the trusted-mode identity fallback', (t) => {
  const { db, admin, invoke } = setup(t);
  const adminKey = auth.issueKey(db, admin, 'Admin');
  const key = invoke('key_create', { owner: agent, name: 'Agent' });
  assert.throws(() => invoke('auth_set', { enabled: true, admin_key: 'invalid' }), { code: 'unauthenticated' });
  assert.throws(() => invoke('auth_set', { enabled: true, admin_key: key.secret }), { code: 'forbidden' });
  assert.deepEqual(invoke('auth_set', { enabled: true, admin_key: adminKey.secret }), { auth_enabled: true });
  assert.deepEqual(auth.resolveAgent(db, { ...bearer(key.secret), 'x-agent-id': otherAgentId }), agent);
  assert.throws(() => auth.resolveAgent(db, { 'x-agent-id': agent.id }), { code: 'unauthenticated' });
  assert.throws(() => auth.resolveAgent(db, bearer(adminKey.secret)), { code: 'forbidden' });
  assert.throws(() => auth.resolveAdmin(db, undefined), { code: 'unauthenticated' });
  assert.throws(() => auth.login(db, key.secret), { code: 'forbidden' });
  assert.deepEqual(auth.verifyAdminKey(db, adminKey.secret), admin);
  assert.deepEqual(invoke('identity_get', {}, agent), {
    ...agent, name: 'Test agent', auth_enabled: true,
  });
  assert.equal(db.prepare('SELECT 1 FROM project_memberships WHERE agent_id = ?').get(agent.id), undefined);
});

test('keys are returned once, bound to their owner, and revoked independently', (t) => {
  const { db, admin, invoke } = setup(t);
  const { secret, ...first } = invoke('key_create', { owner: agent, name: 'First' });
  const second = invoke('key_create', { owner: agent, name: 'Second' });
  assert.deepEqual(first, { id: first.id, name: 'First', owner: agent, created_at: now, revoked_at: null });
  assert.notEqual(secret, second.secret);
  assert.notEqual(db.prepare('SELECT secret_hash FROM api_keys WHERE id = ?').get(first.id)?.secret_hash, secret);
  assert.deepEqual(invoke('keys_list').items.find((item: { id: string }) => item.id === first.id), first);
  assert.throws(() => invoke('key_create', { owner: agent, name: 'bootstrap:reserved' }), { code: 'validation' });
  assert.throws(() => invoke('key_create', { owner: { ...agent, role: 'admin' }, name: 'Invalid owner' }), {
    code: 'validation',
  });

  const adminKey = auth.issueKey(db, admin, 'Admin');
  invoke('auth_set', { enabled: true, admin_key: adminKey.secret });
  assert.deepEqual(invoke('key_revoke', { key_id: first.id }), { id: first.id, revoked_at: now });
  assert.deepEqual(invoke('key_revoke', { key_id: first.id }), { id: first.id, revoked_at: now });
  assert.throws(() => auth.resolveAgent(db, bearer(secret)), { code: 'unauthenticated' });
  assert.deepEqual(auth.resolveAgent(db, bearer(second.secret)), agent);
  assert.throws(() => invoke('key_revoke', { key_id: adminKey.id }), { code: 'conflict' });
});

test('revoking an admin key ends its sessions and logout ends only the requested session', (t) => {
  const { db, admin, invoke } = setup(t);
  const first = auth.issueKey(db, admin, 'First');
  const second = auth.issueKey(db, admin, 'Second');
  invoke('auth_set', { enabled: true, admin_key: first.secret });
  const firstSession = auth.login(db, first.secret);
  const secondSession = auth.login(db, second.secret);
  const anotherSession = auth.login(db, second.secret);
  assert.deepEqual(auth.resolveAdmin(db, cookie(firstSession)), admin);
  assert.equal(db.prepare('SELECT 1 FROM browser_sessions WHERE token_hash = ?').get(firstSession), undefined);
  invoke('key_revoke', { key_id: first.id });
  assert.equal(db.prepare('SELECT 1 FROM browser_sessions WHERE key_id = ?').get(first.id), undefined);
  assert.throws(() => auth.resolveAdmin(db, cookie(firstSession)), { code: 'unauthenticated' });
  assert.throws(() => auth.login(db, first.secret), { code: 'unauthenticated' });
  auth.logout(db, cookie(secondSession));
  assert.throws(() => auth.resolveAdmin(db, cookie(secondSession)), { code: 'unauthenticated' });
  assert.deepEqual(auth.resolveAdmin(db, cookie(anotherSession)), admin);
});

test('sessions expire after eight hours without renewal', (t) => {
  const { db, admin, invoke } = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  const key = auth.issueKey(db, admin, 'Admin');
  invoke('auth_set', { enabled: true, admin_key: key.secret });
  const header = cookie(auth.login(db, key.secret));
  t.mock.timers.setTime(Date.parse('2026-12-16T19:59:59.999Z'));
  assert.deepEqual(auth.resolveAdmin(db, header), admin);
  t.mock.timers.setTime(Date.parse('2026-12-16T20:00:00.000Z'));
  assert.throws(() => auth.resolveAdmin(db, header), { code: 'unauthenticated' });
});

test('mode switches require proof in both directions and invalidate previous sessions', (t) => {
  const { db, admin, invoke } = setup(t);
  const key = auth.issueKey(db, admin, 'Admin');
  const priorHeader = cookie(auth.login(db, key.secret));
  invoke('auth_set', { enabled: true, admin_key: key.secret });
  assert.throws(() => auth.resolveAdmin(db, priorHeader), { code: 'unauthenticated' });
  const header = cookie(auth.login(db, key.secret));
  assert.throws(() => invoke('auth_set', { enabled: false, admin_key: 'invalid' }), { code: 'unauthenticated' });
  assert.deepEqual(auth.resolveAdmin(db, header), admin);
  invoke('auth_set', { enabled: false, admin_key: key.secret });
  assert.equal(db.prepare('SELECT 1 FROM browser_sessions').get(), undefined);
  assert.deepEqual(auth.resolveAdmin(db, undefined), admin);
  invoke('auth_set', { enabled: true, admin_key: key.secret });
  assert.throws(() => auth.resolveAdmin(db, header), { code: 'unauthenticated' });
});

test('settings patches preserve omitted values, reject invalid values, and require admin rights', (t) => {
  const { invoke } = setup(t);
  assert.deepEqual(invoke('settings_get'), { timezone: 'UTC', max_file_bytes: 10485760, auth_enabled: false });
  assert.deepEqual(invoke('settings_update', { patch: { timezone: 'Europe/Paris' } }), {
    timezone: 'Europe/Paris', max_file_bytes: 10485760, auth_enabled: false,
  });
  assert.throws(() => invoke('settings_update', { patch: { timezone: 'Unknown/Zone', max_file_bytes: 1 } }), {
    code: 'validation',
  });
  assert.throws(() => invoke('settings_update', { patch: { max_file_bytes: -1 } }), { code: 'validation' });
  assert.throws(() => invoke('settings_get', {}, agent), { code: 'forbidden' });
  assert.throws(() => invoke('keys_list', {}, agent), { code: 'forbidden' });
  assert.deepEqual(invoke('settings_update', { patch: { max_file_bytes: 2048 } }), {
    timezone: 'Europe/Paris', max_file_bytes: 2048, auth_enabled: false,
  });
});
