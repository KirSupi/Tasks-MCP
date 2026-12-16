import { fail, id, type Context, type Handler, type Principal } from '../core.js';
import { canManageProject } from '../authorization.js';
import { getTask } from './shared.js';

type FileRow = {
  id: string;
  project_id: string;
  task_id: string | null;
  comment_id: string | null;
  name: string;
  mime_type: string;
  size_bytes: number;
  author_id: string;
  author_role: Principal['role'];
  created_at: string;
};

const fileRows = `
  SELECT f.id, f.project_id, f.task_id, f.comment_id, f.name, f.mime_type,
         f.size_bytes, f.author_id, p.role AS author_role, f.created_at
  FROM files f JOIN principals p ON p.id = f.author_id
`;

function fileInfo(row: FileRow) {
  const { id, project_id, name, mime_type, size_bytes, author_id, author_role, created_at } = row;
  return { id, project_id, name, mime_type, size_bytes, author: { role: author_role, id: author_id }, created_at };
}

function draftCutoff(now: string): string {
  return new Date(Date.parse(now) - 24 * 60 * 60 * 1000).toISOString();
}

export function purgeExpiredDrafts(ctx: Context): void {
  ctx.db.prepare('DELETE FROM files WHERE task_id IS NULL AND created_at <= ?').run(draftCutoff(ctx.now));
}

function visibleFile(ctx: Context, projectId: string, fileId: string): FileRow {
  const row = ctx.db.prepare(`
    ${fileRows}
    WHERE f.id = ? AND f.project_id = ?
      AND (f.task_id IS NOT NULL OR (f.author_id = ? AND f.created_at > ?))
  `).get(fileId, projectId, ctx.actor.id, draftCutoff(ctx.now)) as FileRow | undefined;
  if (!row) fail('not_found', ['File not found', 'Файл не найден']);
  return row;
}

function ownFile(ctx: Context, projectId: string, fileId: string): FileRow {
  const file = visibleFile(ctx, projectId, fileId);
  if (file.author_id !== ctx.actor.id) fail('forbidden', ['Only the uploader can attach this file', 'Прикрепить файл может только его автор']);
  return file;
}

export function filesForTarget(ctx: Context, task: { id: string; project_id: string }, commentId: string | null) {
  const rows = ctx.db.prepare(`
    ${fileRows}
    WHERE f.project_id = ? AND f.task_id = ? AND f.comment_id IS ?
    ORDER BY f.created_at, f.id
  `).all(task.project_id, task.id, commentId) as FileRow[];
  return rows.map(fileInfo);
}

export function assertCommentDrafts(ctx: Context, projectId: string, fileIds: string[]): void {
  if (new Set(fileIds).size !== fileIds.length) fail('validation', ['A file can only be specified once', 'Нельзя указать файл несколько раз']);
  for (const fileId of fileIds) {
    const file = ownFile(ctx, projectId, fileId);
    if (file.task_id !== null) fail('conflict', ['File is already attached', 'Файл уже прикреплён']);
  }
}

export function attachDraft(
  ctx: Context, task: { id: string; project_id: string }, fileId: string, commentId: string | null,
): void {
  // All attachment checks and this update share the dispatcher's write transaction.
  const { changes } = ctx.db.prepare(`
    UPDATE files SET task_id = ?, comment_id = ?
    WHERE id = ? AND project_id = ? AND author_id = ? AND task_id IS NULL
  `).run(task.id, commentId, fileId, task.project_id, ctx.actor.id);
  if (changes !== 1) fail('conflict', ['Could not attach file', 'Не удалось прикрепить файл']);
}

export const fileHandlers: Record<string, Handler> = {
  file_upload(ctx, input) {
    const encoded = input.data_base64 as string;
    // The input schema validates the alphabet and padding before decoding.
    const padding = encoded.endsWith('==') ? 2 : Number(encoded.endsWith('='));
    const size = Math.floor((encoded.length - padding) * 3 / 4);
    const settings = ctx.db.prepare('SELECT max_file_bytes FROM settings WHERE id = 1').get()!;
    if (size > Number(settings.max_file_bytes)) {
      fail('file_too_large', ['File exceeds the size limit', 'Файл превышает допустимый размер'], { max_file_bytes: settings.max_file_bytes });
    }
    const data = Buffer.from(encoded, 'base64');
    const fileId = id();
    ctx.db.prepare(`
      INSERT INTO files(id, project_id, name, mime_type, size_bytes, author_id, created_at, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(fileId, input.project_id, input.name, input.mime_type, data.length, ctx.actor.id, ctx.now, data);
    return fileInfo(visibleFile(ctx, input.project_id, fileId));
  },

  file_attach(ctx, input) {
    const task = getTask(ctx, input, true);
    if (task.status === 'done' && ctx.actor.role === 'human' && !canManageProject(ctx, task.project_id)) {
      fail('forbidden', ['Only a project manager can edit a completed task', 'Изменить завершённую задачу может только управляющий проектом']);
    }
    const file = ownFile(ctx, task.project_id, input.file_id);
    if (file.task_id === task.id && file.comment_id === null) return fileInfo(file);
    if (file.task_id !== null) fail('conflict', ['File is already attached', 'Файл уже прикреплён']);
    attachDraft(ctx, task, file.id, null);
    return fileInfo(file);
  },

  file_read(ctx, input) {
    const file = visibleFile(ctx, input.project_id, input.file_id);
    const offset = input.offset ?? 0;
    const length = Math.min(input.limit_bytes ?? 65536, Math.max(0, file.size_bytes - offset));
    const fileOutput = fileInfo(file);
    if (length === 0) return { file: fileOutput, data_base64: '', next_offset: null };
    // SQLite BLOB substr offsets are one-based.
    const row = ctx.db.prepare('SELECT substr(data, ?, ?) AS chunk FROM files WHERE id = ?')
      .get(offset + 1, length, file.id)!;
    const data = Buffer.from(row.chunk as Uint8Array);
    const end = offset + data.length;
    return {
      file: fileOutput,
      data_base64: data.toString('base64'),
      next_offset: end < file.size_bytes ? end : null,
    };
  },
};
