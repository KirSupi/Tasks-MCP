import { createHash } from 'node:crypto';
import { fail, id, type Context, type Principal } from '../core.js';
import { messageIn, type Language } from '../messages.js';

export function getTask(ctx: Context, input: any, write?: boolean): any {
  const row = ctx.db.prepare(`
    SELECT tasks.*, principals.role AS author_role
    FROM tasks JOIN principals ON principals.id = tasks.created_by_id
    WHERE tasks.project_id = ? AND tasks.id = ?
  `).get(input.project_id, input.task_id);
  if (!row) fail('not_found', ['Task not found', 'Задача не найдена']);
  if (write && row.archived) fail('conflict', ['Task is archived', 'Задача находится в архиве']);

  const { created_by_id, author_role, archived, column_id, ...task } = row;
  return {
    ...task, column_id: column_id ?? task.status, archived: Boolean(archived),
    created_by: { role: author_role, id: created_by_id },
  };
}

export function admin(ctx: Context): Principal {
  const row = ctx.db.prepare("SELECT id FROM principals WHERE role = 'admin'").get();
  if (!row) fail('storage_unavailable', ['Storage is unavailable', 'Хранилище недоступно']);
  return { role: 'admin', id: String(row.id) };
}

export function generatedSummary(
  kind: string,
  details: { from_status?: unknown; to_status?: unknown },
  language: Language = 'en',
): string | undefined {
  switch (kind) {
    case 'assigned': return messageIn(['A task was assigned to you', 'Вам назначена задача'], language);
    case 'unassigned': return messageIn(['Task assignment removed', 'Назначение снято'], language);
    case 'terms_changed': return messageIn(['Task terms changed', 'Изменены условия задачи'], language);
    case 'review_requested': return messageIn(['Task submitted for review', 'Задача передана на проверку'], language);
    case 'admin_comment':
    case 'agent_comment': return messageIn(['Comment with an attachment', 'Комментарий с вложением'], language);
    case 'status_changed': {
      const { from_status, to_status } = details;
      if (typeof from_status !== 'string' || typeof to_status !== 'string') return;
      const transition = `${from_status} → ${to_status}`;
      return messageIn([`Task status: ${transition}`, `Статус задачи: ${transition}`], language);
    }
  }
}

export function emit(
  ctx: Context,
  task: any,
  recipient: Principal,
  kind: string,
  sourceId: string,
  summary?: string,
  details: Record<string, unknown> = {},
  fileIds: string[] = [],
): void {
  if (recipient.id === ctx.actor.id && kind !== 'reminder_due') return;
  ctx.db.prepare(`
    INSERT INTO inbox_events (
      id, project_id, task_id, recipient_id, kind, source_id, created_at,
      summary, details_json, file_ids_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (recipient_id, kind, source_id) DO NOTHING
  `).run(
    id(), task.project_id, task.id, recipient.id, kind, sourceId, ctx.now,
    summary ?? generatedSummary(kind, details) ?? null, JSON.stringify(details), JSON.stringify(fileIds),
  );
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
  });
}

type SortKey = (string | number)[];
type KeyPart = 'string' | 'number';

function isSortKey(value: unknown): value is SortKey {
  return Array.isArray(value) && value.length > 0
    && value.every((part) => typeof part === 'string' || Number.isFinite(part));
}

function invalidCursor(): never {
  return fail('validation', ['Invalid cursor for this request', 'Недопустимый курсор для этого запроса'], { field: 'cursor' });
}

function resumeKey(cursor: string, binding: string): SortKey {
  const bytes = Buffer.from(cursor, 'base64url');
  if (bytes.toString('base64url') !== cursor) invalidCursor();
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    invalidCursor();
  }
  if (!Array.isArray(value) || value.length !== 2 || value[0] !== binding || !isSortKey(value[1])) {
    invalidCursor();
  }
  return value[1];
}

function isAfter(key: SortKey, previous: SortKey): boolean {
  for (let index = 0; index < key.length; index++) {
    if (key[index] === previous[index]) continue;
    return key[index] > previous[index];
  }
  return false;
}

function pagination(input: { cursor?: string; limit?: number }, scope: string) {
  const { cursor, limit = 50, ...filters } = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    fail('validation', ['Page size must be between 1 and 100', 'Размер страницы должен быть от 1 до 100'], { field: 'limit' });
  }
  const binding = createHash('sha256').update(canonicalJson([scope, filters])).digest('hex');
  if (cursor !== undefined && typeof cursor !== 'string') invalidCursor();
  const previous = cursor === undefined ? null : resumeKey(cursor, binding);
  return { binding, limit, previous };
}

function finishPage<T>(rows: T[], limit: number, binding: string, keys: (row: T) => unknown[]) {
  const items = rows.slice(0, limit);
  const next_cursor = rows.length > limit
    ? Buffer.from(JSON.stringify([binding, keys(items[items.length - 1])])).toString('base64url')
    : null;
  return { items, next_cursor };
}

export function keysetPage<T>(
  input: { cursor?: string; limit?: number },
  scope: string,
  keyTypes: readonly KeyPart[],
  load: (previous: SortKey | null, limit: number) => T[],
  keys: (row: T) => SortKey,
) {
  const { binding, limit, previous } = pagination(input, scope);
  if (previous !== null &&
      (previous.length !== keyTypes.length || keyTypes.some((type, i) => type !== typeof previous[i]))) {
    invalidCursor();
  }
  return finishPage(load(previous, limit + 1), limit, binding, keys);
}

export function page<T>(
  rows: T[],
  input: any,
  keys: (row: T) => unknown[],
  scope: string,
): { items: T[]; next_cursor: string | null } {
  const { binding, limit, previous } = pagination(input, scope);
  let start = 0;
  if (previous !== null) {
    if (rows.length > 0) {
      const first = keys(rows[0]);
      if (first.length !== previous.length || first.some((part, index) => typeof part !== typeof previous[index])) {
        invalidCursor();
      }
    }
    start = rows.findIndex((row) => isAfter(keys(row) as SortKey, previous));
    if (start === -1) return { items: [], next_cursor: null };
  }

  return finishPage(rows.slice(start, start + limit + 1), limit, binding, keys);
}
