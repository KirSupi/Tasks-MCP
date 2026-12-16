import { createHash, randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { managedAgent, person, requireHuman } from './authorization.js';
import { fail, id, type Context, type Handler, type Principal } from './core.js';
import { registerAgent, replaceAgentGrants, validateAgentGrants } from './domain/projects.js';

export const browserSessionLifetimeMs = 8 * 60 * 60 * 1000;

type PrincipalRow = Principal & { name: string };
type KeyRow = {
  id: string;
  owner_id: string;
  role: Principal['role'];
  name: string;
  created_at: string;
  revoked_at: string | null;
};
type SettingsRow = { timezone: string; max_file_bytes: number; auth_enabled: number };
type Binding = { kind: 'browser' | 'key' | 'connection' | 'trusted'; id: string };
const credentials = new WeakMap<Principal, Binding>();

function digest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

function principal(row: Principal): Principal {
  return { id: row.id, role: row.role };
}

function bind(row: Principal, kind: Binding['kind'], id: string): Principal {
  const actor = principal(row);
  credentials.set(actor, { kind, id });
  return actor;
}

export function credentialIdentity(actor: Principal): string {
  const binding = credentials.get(actor);
  return binding ? `${binding.kind}:${binding.id}` : '';
}

function findPrincipal(db: DatabaseSync, principalId: string): PrincipalRow | undefined {
  return db.prepare('SELECT id, role, name FROM principals WHERE id = ?').get(principalId) as PrincipalRow | undefined;
}

function requireOwner(db: DatabaseSync, owner: Principal): PrincipalRow {
  const row = findPrincipal(db, owner.id);
  if (!row) fail('not_found', ['Account not found', 'Учётная запись не найдена']);
  if (row.role !== owner.role) fail('validation', ['Role does not match the account', 'Роль не соответствует учётной записи'], { field: 'owner' });
  return row;
}

function readSettings(db: DatabaseSync): SettingsRow {
  const row = db.prepare('SELECT timezone, max_file_bytes, auth_enabled FROM settings WHERE id = 1').get();
  if (!row) fail('storage_unavailable', ['Storage is unavailable', 'Хранилище недоступно']);
  return row as SettingsRow;
}

function settingsInfo(db: DatabaseSync) {
  const settings = readSettings(db);
  return { ...settings, auth_enabled: settings.auth_enabled === 1 };
}

export function authEnabled(db: DatabaseSync): boolean {
  return readSettings(db).auth_enabled === 1;
}

export function getAdmin(db: DatabaseSync): Principal {
  const row = db.prepare("SELECT id, role FROM principals WHERE role = 'admin'").get() as Principal | undefined;
  if (!row) fail('storage_unavailable', ['Storage is unavailable', 'Хранилище недоступно']);
  return principal(row);
}

function requireKey(db: DatabaseSync, secret: string, roles: readonly Principal['role'][]) {
  const row = db.prepare(`
    SELECT p.id, p.role, k.id AS key_id
    FROM api_keys AS k JOIN principals AS p ON p.id = k.owner_id
    WHERE k.secret_hash = ? AND k.revoked_at IS NULL
  `).get(digest(secret)) as (Principal & { key_id: string }) | undefined;
  if (!row) fail('unauthenticated', ['A valid key is required', 'Требуется действующий ключ']);
  if (!roles.includes(row.role)) fail('forbidden', ['The key is not valid for this role', 'Ключ не подходит для этой роли']);
  return row;
}

export function verifyAdminKey(db: DatabaseSync, key: string): Principal {
  return principal(requireKey(db, key, ['admin']));
}

export function verifyPersonKey(db: DatabaseSync, key: string): Principal {
  return principal(requireKey(db, key, ['human']));
}

const connectionPrefix = 'connect.';

export function resolveAgent(db: DatabaseSync, headers: IncomingHttpHeaders, allowPending = false): Principal {
  if (authEnabled(db)) {
    const authorization = headers.authorization;
    const secret = typeof authorization === 'string' ? /^Bearer[ \t]+(\S+)$/i.exec(authorization)?.[1] : undefined;
    if (!secret) fail('unauthenticated', 'An agent key is required in the Authorization header');
    if (secret.startsWith(connectionPrefix)) {
      const connection = db.prepare(`
        SELECT c.id AS connection_id, a.agent_id AS id, a.enrolled FROM agent_connections c
        JOIN agent_profiles a ON a.agent_id = c.agent_id
        WHERE c.secret_hash = ? AND c.revoked_at IS NULL
      `).get(digest(secret));
      if (!connection || (!connection.enrolled && !allowPending)) {
        fail('unauthenticated', 'An active agent connection credential is required');
      }
      return bind({ role: 'agent', id: String(connection.id) }, 'connection', String(connection.connection_id));
    }
    const row = requireKey(db, secret, ['agent']);
    if (!db.prepare('SELECT 1 FROM agent_profiles WHERE agent_id = ? AND enrolled = 1').get(row.id)) {
      fail('unauthenticated', 'A registered agent is required');
    }
    return bind(row, 'key', row.key_id);
  }

  const agentId = headers['x-agent-id'];
  const row = typeof agentId === 'string' ? findPrincipal(db, agentId) : undefined;
  if (row?.role !== 'agent' || db.prepare('SELECT 1 FROM agent_connections WHERE agent_id = ?').get(row.id)) {
    fail('unauthenticated', 'A registered trusted-mode agent ID is required');
  }
  return bind(row, 'trusted', row.id);
}

function sessionToken(cookieHeader: string | undefined): string | undefined {
  for (const cookie of cookieHeader?.split(';') ?? []) {
    const pair = cookie.trim();
    if (pair.startsWith('tracker_session=')) return pair.slice('tracker_session='.length);
  }
}

export function resolveHuman(db: DatabaseSync, cookieHeader: string | undefined): Principal {
  if (!authEnabled(db)) {
    const admin = getAdmin(db);
    return bind(admin, 'trusted', admin.id);
  }

  const token = sessionToken(cookieHeader);
  if (!token) fail('unauthenticated', ['Sign-in is required', 'Требуется вход']);
  const tokenHash = digest(token);
  const row = browserAccount(db, tokenHash);
  if (!row) fail('unauthenticated', ['Sign-in is required', 'Требуется вход']);
  return bind(row, 'browser', tokenHash);
}

export function resolveAdmin(db: DatabaseSync, cookieHeader: string | undefined): Principal {
  const actor = resolveHuman(db, cookieHeader);
  if (actor.role !== 'admin') fail('forbidden', ['Administrator privileges are required', 'Требуются права администратора']);
  return actor;
}

function browserAccount(db: DatabaseSync, tokenHash: string) {
  const row = db.prepare(`
    SELECT p.id, p.role
    FROM browser_sessions AS s
    JOIN api_keys AS k ON k.id = s.key_id
    JOIN principals AS p ON p.id = k.owner_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND k.revoked_at IS NULL AND p.role IN ('admin', 'human')
  `).get(tokenHash, new Date().toISOString()) as Principal | undefined;
  return row;
}

export function assertCurrentCredential({ db, actor }: Context): void {
  const binding = credentials.get(actor);
  if (!binding) return; // In-process operations and local CLI callers supply their authenticated principal.
  const enabled = authEnabled(db);
  let valid = false;
  switch (binding.kind) {
    case 'trusted':
      valid = !enabled;
      break;
    case 'browser':
      valid = enabled && browserAccount(db, binding.id)?.id === actor.id;
      break;
    case 'key':
      valid = enabled && !!db.prepare('SELECT 1 FROM api_keys WHERE id = ? AND owner_id = ? AND revoked_at IS NULL')
        .get(binding.id, actor.id);
      break;
    case 'connection':
      valid = enabled && !!db.prepare('SELECT 1 FROM agent_connections WHERE id = ? AND agent_id = ? AND revoked_at IS NULL')
        .get(binding.id, actor.id);
      break;
  }
  if (!valid) fail('unauthenticated', ['A valid sign-in is required', 'Требуется действующий вход']);
}

export function completeAgentInitialization(ctx: Context): void {
  assertCurrentCredential(ctx);
  if (credentials.get(ctx.actor)?.kind === 'connection') {
    ctx.db.prepare('UPDATE agent_profiles SET enrolled = 1 WHERE agent_id = ? AND enrolled = 0').run(ctx.actor.id);
  }
}

export function login(db: DatabaseSync, bearerToken: string): string {
  const { key_id: keyId } = requireKey(db, bearerToken, ['admin', 'human']);
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  // A separate database connection can revoke the key after the credential check.
  const inserted = db.prepare(`
    INSERT INTO browser_sessions (token_hash, key_id, created_at, expires_at)
    SELECT ?, id, ?, ? FROM api_keys WHERE id = ? AND revoked_at IS NULL
  `).run(digest(token), new Date(now).toISOString(), new Date(now + browserSessionLifetimeMs).toISOString(), keyId);
  if (!inserted.changes) fail('unauthenticated', ['A valid key is required', 'Требуется действующий ключ']);
  return token;
}

export function logout(db: DatabaseSync, cookieHeader: string | undefined): void {
  const token = sessionToken(cookieHeader);
  if (token) db.prepare('DELETE FROM browser_sessions WHERE token_hash = ?').run(digest(token));
}

export function pruneBrowserSessions(db: DatabaseSync, now: string): void {
  db.prepare('DELETE FROM browser_sessions WHERE expires_at <= ?').run(now);
}

function keyInfo(row: KeyRow) {
  return {
    id: row.id,
    name: row.name,
    owner: { id: row.owner_id, role: row.role },
    created_at: row.created_at,
    revoked_at: row.revoked_at,
  };
}

function createKey(db: DatabaseSync, owner: Principal, name: string, now: string) {
  const account = requireOwner(db, owner);
  const keyId = id();
  const secret = randomBytes(32).toString('base64url');
  db.prepare(`
    INSERT INTO api_keys (id, owner_id, name, secret_hash, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(keyId, account.id, name, digest(secret), now);
  return { id: keyId, name, owner: principal(account), created_at: now, revoked_at: null, secret };
}

export function issueKey(db: DatabaseSync, owner: Principal, name: string) {
  return createKey(db, owner, name, new Date().toISOString());
}

function adminOnly(operation: Handler): Handler {
  return (ctx, input) => {
    if (ctx.actor.role !== 'admin') fail('forbidden', ['Administrator privileges are required', 'Требуются права администратора']);
    return operation(ctx, input);
  };
}

function humanOnly(operation: Handler): Handler {
  return (ctx, input) => {
    requireHuman(ctx);
    return operation(ctx, input);
  };
}

function canManageKey(ctx: Context, ownerId: string): boolean {
  return ctx.actor.role === 'admin' || (ctx.actor.role === 'human' && (
    ctx.actor.id === ownerId || !!ctx.db.prepare('SELECT 1 FROM agent_profiles WHERE agent_id = ? AND owner_id = ?')
      .get(ownerId, ctx.actor.id)
  ));
}

function revokeKey(ctx: Context, keyId: string) {
  const { db, now } = ctx;
  const row = db.prepare(`
    SELECT k.id, k.owner_id, p.role, k.name, k.created_at, k.revoked_at
    FROM api_keys AS k JOIN principals AS p ON p.id = k.owner_id WHERE k.id = ?
  `).get(keyId) as KeyRow | undefined;
  if (!row || !canManageKey(ctx, row.owner_id)) fail('not_found', ['Key not found', 'Ключ не найден']);
  if (row.revoked_at !== null) return { id: keyId, revoked_at: row.revoked_at };

  if (row.role === 'admin' && authEnabled(db)) {
    const otherKey = db.prepare(`
      SELECT 1 FROM api_keys WHERE owner_id = ? AND id <> ? AND revoked_at IS NULL LIMIT 1
    `).get(row.owner_id, keyId);
    if (!otherKey) fail('conflict', ['The last active administrator key cannot be revoked', 'Нельзя отозвать последний действующий ключ администратора']);
  }
  db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(now, keyId);
  db.prepare('DELETE FROM browser_sessions WHERE key_id = ?').run(keyId);
  return { id: keyId, revoked_at: now };
}

function updateSettings(db: DatabaseSync, patch: { timezone?: string; max_file_bytes?: number }) {
  if (patch.timezone !== undefined) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: patch.timezone });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      fail('validation', ['Unknown time zone', 'Неизвестный часовой пояс'], { field: 'timezone' });
    }
  }
  if (patch.max_file_bytes !== undefined &&
    (!Number.isSafeInteger(patch.max_file_bytes) || patch.max_file_bytes < 1)) {
    fail('validation', ['The maximum file size must be a positive integer', 'Максимальный размер файла должен быть положительным целым числом'], { field: 'max_file_bytes' });
  }
  db.prepare(`
    UPDATE settings SET timezone = COALESCE(?, timezone), max_file_bytes = COALESCE(?, max_file_bytes)
    WHERE id = 1
  `).run(patch.timezone ?? null, patch.max_file_bytes ?? null);
  return settingsInfo(db);
}

export const handlers: Record<string, Handler> = {
  identity_get({ db, actor }) {
    const row = findPrincipal(db, actor.id);
    if (!row || row.role !== actor.role) fail('unauthenticated', ['Account not found', 'Учётная запись не найдена']);
    return { ...principal(row), name: row.name, auth_enabled: authEnabled(db) };
  },
  key_create: humanOnly((ctx, { owner, name }) => {
    if (name.trim().startsWith('bootstrap:')) fail('validation', ['This key name prefix is reserved', 'Префикс имени ключа зарезервирован'], { field: 'name' });
    if (!canManageKey(ctx, owner.id)) fail('not_found', ['Account not found', 'Учётная запись не найдена']);
    const account = requireOwner(ctx.db, owner);
    if (account.role === 'agent' && !managedAgent(ctx, account.id).enrolled) {
      fail('conflict', ['The agent has not connected yet', 'Агент ещё не подключился']);
    }
    return createKey(ctx.db, account, name, ctx.now);
  }),
  keys_list: humanOnly(({ db, actor }) => {
    const rows = db.prepare(`
      SELECT k.id, k.owner_id, p.role, k.name, k.created_at, k.revoked_at
      FROM api_keys AS k JOIN principals AS p ON p.id = k.owner_id
      LEFT JOIN agent_profiles a ON a.agent_id = p.id
      WHERE ? = 'admin' OR p.id = ? OR a.owner_id = ? ORDER BY k.created_at, k.id
    `).all(actor.role, actor.id, actor.id) as KeyRow[];
    return { items: rows.map(keyInfo) };
  }),
  key_revoke: humanOnly((ctx, { key_id: keyId }) => revokeKey(ctx, keyId)),
  people_list: adminOnly(({ db }) => ({
    items: db.prepare("SELECT id, name, role FROM principals WHERE role IN ('admin', 'human') ORDER BY name, id").all(),
  })),
  person_create: adminOnly((ctx, { name }) => {
    if (!authEnabled(ctx.db)) fail('conflict', ['Enable authentication before adding people', 'Включите аутентификацию перед добавлением пользователей']);
    const account = { id: id(), name, role: 'human' as const };
    ctx.db.prepare('INSERT INTO principals (id, role, name, created_at) VALUES (?, ?, ?, ?)')
      .run(account.id, account.role, account.name, ctx.now);
    return { person: account, key: createKey(ctx.db, account, 'Personal login', ctx.now) };
  }),
  agent_connection_create(ctx, { name, owner_id, project_ids, grant_mode = 'selected' }) {
    if (!authEnabled(ctx.db)) fail('conflict', ['Enable authentication before issuing a connection credential', 'Включите аутентификацию перед выдачей ключа подключения']);
    const owner = person(ctx, owner_id ?? ctx.actor.id);
    validateAgentGrants(ctx, owner.id, project_ids);
    const agent = registerAgent(ctx, name, owner.id, grant_mode, false);
    replaceAgentGrants(ctx, agent.id, project_ids);
    const connectionId = id();
    const secret = `${connectionPrefix}${randomBytes(32).toString('base64url')}`;
    ctx.db.prepare(`
      INSERT INTO agent_connections (id, agent_id, secret_hash, created_at) VALUES (?, ?, ?, ?)
    `).run(connectionId, agent.id, digest(secret), ctx.now);
    return { id: connectionId, agent_id: agent.id, created_at: ctx.now, revoked_at: null, secret };
  },
  agent_connections_list({ db, actor }) {
    return { items: db.prepare(`
      SELECT c.id, c.agent_id, c.created_at, c.revoked_at FROM agent_connections c
      JOIN agent_profiles a ON a.agent_id = c.agent_id WHERE ? = 'admin' OR a.owner_id = ?
      ORDER BY c.created_at, c.id
    `).all(actor.role, actor.id) };
  },
  agent_connection_revoke(ctx, { connection_id }) {
    const connection = ctx.db.prepare(`
      SELECT c.agent_id, c.revoked_at FROM agent_connections c
      JOIN agent_profiles a ON a.agent_id = c.agent_id WHERE c.id = ? AND (? = 'admin' OR a.owner_id = ?)
    `).get(connection_id, ctx.actor.role, ctx.actor.id);
    if (!connection) fail('not_found', ['Connection credential not found', 'Ключ подключения не найден']);
    const revokedAt = connection.revoked_at ?? ctx.now;
    ctx.db.prepare('UPDATE agent_connections SET revoked_at = ? WHERE id = ?').run(revokedAt, connection_id);
    return { id: connection_id, revoked_at: revokedAt };
  },
  settings_get: humanOnly(({ db }) => settingsInfo(db)),
  settings_update: adminOnly(({ db }, { patch }) => updateSettings(db, patch)),
  auth_set: adminOnly(({ db }, { enabled, admin_key: key }) => {
    verifyAdminKey(db, key);
    if (!enabled && db.prepare("SELECT 1 FROM principals WHERE role = 'human' LIMIT 1").get()) {
      fail('conflict', ['Authentication is required when people have separate accounts', 'Для раздельных учётных записей нужна аутентификация']);
    }
    if (enabled !== authEnabled(db)) {
      db.prepare('UPDATE settings SET auth_enabled = ? WHERE id = 1').run(Number(enabled));
      db.exec('DELETE FROM browser_sessions');
    }
    return { auth_enabled: enabled };
  }),
};
