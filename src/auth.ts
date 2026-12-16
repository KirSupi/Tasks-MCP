import { createHash, randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { fail, id, type Context, type Handler, type Principal } from './core.js';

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

function digest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

function principal(row: Principal): Principal {
  return { id: row.id, role: row.role };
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

function requireKey(db: DatabaseSync, secret: string, role: Principal['role']) {
  const row = db.prepare(`
    SELECT p.id, p.role, k.id AS key_id
    FROM api_keys AS k JOIN principals AS p ON p.id = k.owner_id
    WHERE k.secret_hash = ? AND k.revoked_at IS NULL
  `).get(digest(secret)) as (Principal & { key_id: string }) | undefined;
  if (!row) fail('unauthenticated', ['A valid key is required', 'Требуется действующий ключ']);
  if (row.role !== role) fail('forbidden', ['The key is not valid for this role', 'Ключ не подходит для этой роли']);
  return row;
}

export function verifyAdminKey(db: DatabaseSync, key: string): Principal {
  return principal(requireKey(db, key, 'admin'));
}

export function resolveAgent(db: DatabaseSync, headers: IncomingHttpHeaders): Principal {
  if (authEnabled(db)) {
    const authorization = headers.authorization;
    const secret = typeof authorization === 'string' ? /^Bearer[ \t]+(\S+)$/i.exec(authorization)?.[1] : undefined;
    if (!secret) fail('unauthenticated', 'An agent key is required in the Authorization header');
    return principal(requireKey(db, secret, 'agent'));
  }

  const agentId = headers['x-agent-id'];
  const row = typeof agentId === 'string' ? findPrincipal(db, agentId) : undefined;
  if (row?.role !== 'agent') fail('unauthenticated', 'A registered agent ID is required');
  return principal(row);
}

function sessionToken(cookieHeader: string | undefined): string | undefined {
  for (const cookie of cookieHeader?.split(';') ?? []) {
    const pair = cookie.trim();
    if (pair.startsWith('tracker_session=')) return pair.slice('tracker_session='.length);
  }
}

export function resolveAdmin(db: DatabaseSync, cookieHeader: string | undefined): Principal {
  if (!authEnabled(db)) return getAdmin(db);

  const token = sessionToken(cookieHeader);
  if (!token) fail('unauthenticated', ['Administrator sign-in is required', 'Требуется вход администратора']);
  const row = db.prepare(`
    SELECT p.id, p.role
    FROM browser_sessions AS s
    JOIN api_keys AS k ON k.id = s.key_id
    JOIN principals AS p ON p.id = k.owner_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND k.revoked_at IS NULL AND p.role = 'admin'
  `).get(digest(token), new Date().toISOString()) as Principal | undefined;
  if (!row) fail('unauthenticated', ['Administrator sign-in is required', 'Требуется вход администратора']);
  return principal(row);
}

export function login(db: DatabaseSync, bearerToken: string): string {
  const { key_id: keyId } = requireKey(db, bearerToken, 'admin');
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

function revokeKey({ db, now }: Context, keyId: string) {
  const row = db.prepare(`
    SELECT k.id, k.owner_id, p.role, k.name, k.created_at, k.revoked_at
    FROM api_keys AS k JOIN principals AS p ON p.id = k.owner_id WHERE k.id = ?
  `).get(keyId) as KeyRow | undefined;
  if (!row) fail('not_found', ['Key not found', 'Ключ не найден']);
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
  key_create: adminOnly(({ db, now }, { owner, name }) => {
    if (name.trim().startsWith('bootstrap:')) fail('validation', ['This key name prefix is reserved', 'Префикс имени ключа зарезервирован'], { field: 'name' });
    return createKey(db, owner, name, now);
  }),
  keys_list: adminOnly(({ db }) => {
    const rows = db.prepare(`
      SELECT k.id, k.owner_id, p.role, k.name, k.created_at, k.revoked_at
      FROM api_keys AS k JOIN principals AS p ON p.id = k.owner_id ORDER BY k.created_at, k.id
    `).all() as KeyRow[];
    return { items: rows.map(keyInfo) };
  }),
  key_revoke: adminOnly((ctx, { key_id: keyId }) => revokeKey(ctx, keyId)),
  settings_get: adminOnly(({ db }) => settingsInfo(db)),
  settings_update: adminOnly(({ db }, { patch }) => updateSettings(db, patch)),
  auth_set: adminOnly(({ db }, { enabled, admin_key: key }) => {
    verifyAdminKey(db, key);
    if (enabled !== authEnabled(db)) {
      db.prepare('UPDATE settings SET auth_enabled = ? WHERE id = 1').run(Number(enabled));
      db.exec('DELETE FROM browser_sessions');
    }
    return { auth_enabled: enabled };
  }),
};
