import { createHash } from 'node:crypto';
import { agentOperations, agentSchemas, schemas, type Operation } from './contracts.js';
import { AppError, fail, type Context, type Handler, type Principal } from './core.js';
import type { openStore } from './db.js';
import { assertCurrentCredential, handlers as authHandlers } from './auth.js';
import { assertTaskAttachmentWritable, mayRenameProject, projectAccess, projectParticipant, requireHuman, requireProjectManager } from './authorization.js';
import { handlers as projectHandlers } from './domain/projects.js';
import { handlers as boardStatusHandlers } from './domain/board-statuses.js';
import { handlers as taskHandlers } from './domain/tasks.js';
import { getWritableContextTask, handlers as collaborationHandlers } from './domain/collaboration.js';
import { purgeExpiredDrafts } from './domain/files.js';
import { assertReminderSetAccess, handlers as inboxHandlers } from './domain/inbox.js';
import { canonicalJson, getTask } from './domain/shared.js';
import { handlers as skillHandlers } from './skills.js';
import type { Language } from './messages.js';

const handlers: Record<string, Handler> = {
  ...projectHandlers,
  ...boardStatusHandlers,
  ...taskHandlers,
  ...collaborationHandlers,
  ...inboxHandlers,
  ...authHandlers,
  ...skillHandlers,
};

const agentNames = new Set<string>(agentOperations);
const projectWrites = new Set<string>([
  'project_rename', 'project_archive', 'task_create', 'task_update', 'task_claim', 'task_move',
  'task_archive', 'task_terms_set', 'comment_add', 'file_upload', 'file_attach', 'reminder_set',
  'reminder_cancel', 'inbox_ack', 'handoff_add', 'code_ref_add', 'code_ref_remove',
]);
const assigneeWrites = new Set<string>(['handoff_add', 'code_ref_add']);
const adminOperations = new Set<string>(['people_list', 'person_create', 'settings_update', 'auth_set']);
const ownerOperations = new Set<string>(['project_archive', 'task_archive', 'project_member_set', 'project_owner_set']);
const day = 24 * 60 * 60 * 1000;

function hash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function checkActor(ctx: Context): void {
  const { actor, db } = ctx;
  if (!actor || typeof actor.id !== 'string' || (
    actor.role !== 'admin' && actor.role !== 'human' && actor.role !== 'agent'
  ) || !db.prepare('SELECT 1 FROM principals WHERE id = ? AND role = ?').get(actor.id, actor.role)) {
    fail('unauthenticated', ['A valid account is required', 'Требуется действующая учётная запись']);
  }
  assertCurrentCredential(ctx);
}

function authorize(ctx: Context, name: string, input: any): void {
  const { actor } = ctx;
  const project = input.project_id ? projectAccess(ctx, input.project_id) : undefined;
  if (actor.role === 'agent' && !agentNames.has(name)) {
    requireHuman(ctx);
  }
  if (actor.role !== 'admin' && (adminOperations.has(name) ||
    ((name === 'board_statuses_set' || name === 'board_statuses_get') && !project))) {
    fail('forbidden', ['Administrator privileges are required', 'Требуются права администратора']);
  }
  if (ownerOperations.has(name) || (name === 'board_statuses_set' && project)) {
    requireProjectManager(ctx, input.project_id);
  }
  if (name === 'project_rename' && !mayRenameProject(ctx, input.project_id)) {
    fail('forbidden', ['Project owner privileges are required', 'Требуются права владельца проекта']);
  }
  if (actor.role === 'human' && (name === 'agent_create' || name === 'agent_connection_create') &&
      input.owner_id !== undefined && input.owner_id !== actor.id) {
    fail('not_found', ['Person not found', 'Пользователь не найден']);
  }
  const projectRestore = name === 'project_archive' && input.archived === false;
  const archivedEdit = (projectWrites.has(name) && !projectRestore) ||
    (name === 'board_statuses_set' && !input.preview) || name === 'project_owner_set' ||
    (name === 'project_member_set' && input.enabled);
  if (project?.archived && archivedEdit) {
    fail('conflict', ['Project is archived', 'Проект находится в архиве']);
  }
}

function parse(name: Operation, input: unknown, role: Principal['role']): any {
  const schema = role === 'agent' && Object.hasOwn(agentSchemas, name)
    ? agentSchemas[name as keyof typeof agentSchemas]
    : schemas[name];
  const result = schema.safeParse(input);
  if (result.success) return result.data;

  const issue = result.error.issues[0];
  const path = issue?.path.map(String) ?? [];
  if (issue?.code === 'unrecognized_keys' && issue.keys[0]) path.push(issue.keys[0]);
  const field = path.join('.');
  const details = field ? { field } : {};
  if (issue?.code === 'unrecognized_keys') fail('validation', ['Unknown field', 'Неизвестное поле'], details);
  if (issue?.code === 'invalid_type' && issue.expected === 'object' && ['recipient', 'owner'].includes(field)) {
    fail('validation', ['Expected a Principal object', 'Ожидается объект Principal'], details);
  }
  return fail('validation', field
    ? [`Invalid value for field "${field}"`, `Недопустимое значение поля «${field}»`]
    : ['Expected a JSON object', 'Ожидается объект JSON'], details);
}

function checkReplayTask(ctx: Context, name: string, input: any): void {
  if (name === 'reminder_set') {
    assertReminderSetAccess(ctx, input);
    return;
  }
  if (name === 'task_create' && input.assignee_id !== null &&
      !projectParticipant(ctx, input.project_id, input.assignee_id)) {
    fail('validation', ['The assignee must be a project member', 'Исполнитель должен быть участником проекта'], { field: 'assignee_id' });
  }
  if (!input.task_id) return;
  if (assigneeWrites.has(name)) {
    getWritableContextTask(ctx, input);
  } else {
    const task = getTask(ctx, input, true);
    if (name === 'comment_add' && input.file_ids.length > 0) assertTaskAttachmentWritable(ctx, task);
  }
}

function confirmFileReplay(ctx: Context, projectId: string, fileId: string): void {
  const file = ctx.db.prepare(`
    SELECT 1 FROM files WHERE project_id = ? AND id = ? AND author_id = ?
  `).get(projectId, fileId, ctx.actor.id);
  if (!file) fail('gone', ['The uploaded file has expired', 'Срок хранения загруженного файла истёк']);
}

function replayFingerprint(name: string, args: Record<string, unknown>): string {
  let normalized = args;
  if (name === 'file_upload') {
    normalized = { ...args, data_base64: hash(Buffer.from(args.data_base64 as string, 'base64')) };
  } else if ((name === 'task_create' || name === 'reminder_set') && typeof args.due_at === 'string') {
    const dueAt = new Date(args.due_at);
    if (Number.isNaN(dueAt.getTime())) fail('validation', ['Invalid date', 'Недопустимая дата'], { field: 'due_at' });
    normalized = { ...args, due_at: dueAt.toISOString() };
  }
  return hash(canonicalJson(normalized));
}

function executeWithReplay(ctx: Context, name: string, handler: Handler, input: any, rawRequestId: string): any {
  const { request_id, ...args } = input;
  const projectId = input.project_id ?? '';
  const key = [ctx.actor.id, projectId, name, request_id] as const;
  const cutoff = new Date(Date.parse(ctx.now) - 30 * day).toISOString();
  ctx.db.prepare('DELETE FROM replays WHERE created_at <= ?').run(cutoff);
  // Prefer the original spelling when legacy case variants have separate records.
  const previous = ctx.db.prepare(`
    SELECT input_hash, result_json FROM replays
    WHERE actor_id = ? AND project_id = ? AND operation = ? AND request_id = ? COLLATE NOCASE
    ORDER BY (request_id = ?) DESC, (request_id = ?) DESC, created_at, request_id
    LIMIT 1
  `).get(...key, rawRequestId, request_id);

  if (previous) {
    const result = JSON.parse(String(previous.result_json));
    // Creation has no input project; its replay still depends on current membership.
    if (name === 'project_create') projectAccess(ctx, result.id);
    checkReplayTask(ctx, name, input);
    if (previous.input_hash !== replayFingerprint(name, args)) {
      fail('conflict', ['This request_id was already used with different arguments', 'Этот request_id уже использован с другими аргументами']);
    }
    if (name === 'file_upload') confirmFileReplay(ctx, projectId, result.id);
    return result;
  }

  const fingerprint = replayFingerprint(name, args);
  const result = handler(ctx, input);
  ctx.db.prepare(`
    INSERT INTO replays (actor_id, project_id, operation, request_id, input_hash, result_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(...key, fingerprint, JSON.stringify(result), ctx.now);
  return result;
}

export function createService(
  store: ReturnType<typeof openStore>,
  clock: () => string = () => new Date().toISOString(),
): { execute(actor: Principal, name: string, input: unknown, language?: Language): any } {
  return {
    execute(actor, name, input, language = 'en') {
      try {
        const ctx: Context = { db: store.db, actor, now: new Date(clock()).toISOString(), language };
        // Expiration must survive a failed operation, including a replay returning gone.
        store.transaction(() => purgeExpiredDrafts(ctx));
        return store.transaction(() => {
          checkActor(ctx);
          if (!Object.hasOwn(schemas, name) || !Object.hasOwn(handlers, name)) {
            fail('not_found', ['Operation not found', 'Операция не найдена']);
          }
          const parsed = parse(name as Operation, input, actor.role);
           authorize(ctx, name, parsed);
          const handler = handlers[name];
          return parsed.request_id
            ? executeWithReplay(ctx, name, handler, parsed, (input as { request_id: string }).request_id)
            : handler(ctx, parsed);
        });
      } catch (error) {
        if (!(error instanceof AppError) && error instanceof Error && 'code' in error && (
          error.code === 'ERR_SQLITE_ERROR' || error.code === 'ERR_INVALID_STATE'
        )) {
          fail('storage_unavailable', ['Storage is unavailable', 'Хранилище недоступно']);
        }
        throw error;
      }
    },
  };
}
