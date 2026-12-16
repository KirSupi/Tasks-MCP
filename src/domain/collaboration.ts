import { fail, id, type Context, type Handler, type Principal } from '../core.js';
import { agentProfile, assertTaskAttachmentWritable, canManageProject, person, projectParticipant } from '../authorization.js';
import { assertCommentDrafts, attachDraft, fileHandlers, filesForTarget } from './files.js';
import { cursorScope, emit, getTask, keysetPage } from './shared.js';

export { purgeExpiredDrafts } from './files.js';

type TaskScope = { id: string; project_id: string };
type AuthoredRow = { author_id: string; author_role: Principal['role'] };
type CommentRow = AuthoredRow & {
  id: string;
  task_id: string;
  project_id: string;
  body: string;
  created_at: string;
  seq: number;
};
type HandoffRow = AuthoredRow & {
  id: string;
  task_id: string;
  done: string;
  checked: string;
  next_step: string;
  remaining: string;
  location_note: string | null;
  created_at: string;
  seq: number;
};
type CodeRefRow = AuthoredRow & {
  id: string;
  task_id: string;
  repo: string;
  branch: string | null;
  worktree: string | null;
  commit: string | null;
  change_url: string | null;
  created_at: string;
};

const comments = 'SELECT c.*, p.role AS author_role FROM comments c JOIN principals p ON p.id = c.author_id';
const handoffs = 'SELECT h.*, p.role AS author_role FROM handoffs h JOIN principals p ON p.id = h.author_id';
const codeRefs = 'SELECT r.*, p.role AS author_role FROM code_refs r JOIN principals p ON p.id = r.author_id';

function withAuthor<T extends AuthoredRow>({ author_id, author_role, ...fields }: T) {
  return { ...fields, author: { role: author_role, id: author_id } };
}

function handoffInfo({ seq: _seq, ...row }: HandoffRow) {
  return withAuthor(row);
}

function commentInfo(ctx: Context, task: TaskScope, row: CommentRow) {
  return { ...withAuthor(row), files: filesForTarget(ctx, task, row.id) };
}

function nextSeq(ctx: Context, table: 'comments' | 'handoffs', taskId: string): number {
  return ctx.db.prepare(`SELECT coalesce(max(seq), 0) + 1 AS seq FROM ${table} WHERE task_id = ?`)
    .get(taskId)!.seq as number;
}

// The dispatcher also calls this before replaying a request from a previous assignee.
export function getWritableContextTask(ctx: Context, input: { project_id: string; task_id: string }) {
  const task = getTask(ctx, input, true);
  if (!canManageProject(ctx, task.project_id) && ctx.actor.id !== task.assignee_id) {
    fail('forbidden', ['Only the task assignee or a project manager can edit context', 'Изменить контекст может только исполнитель или управляющий проектом']);
  }
  if (task.status === 'done') fail('conflict', ['Context is read-only for completed tasks', 'Контекст завершённой задачи доступен только для чтения']);
  return task;
}

export function taskExtras(ctx: Context, task: TaskScope) {
  const latest = ctx.db.prepare(`${handoffs} WHERE h.task_id = ? ORDER BY h.seq DESC LIMIT 1`)
    .get(task.id) as HandoffRow | undefined;
  const refs = ctx.db.prepare(`${codeRefs} WHERE r.task_id = ? ORDER BY r.created_at, r.rowid`)
    .all(task.id) as CodeRefRow[];
  return {
    files: filesForTarget(ctx, task, null),
    code_refs: refs.map(withAuthor),
    latest_handoff: latest ? handoffInfo(latest) : null,
  };
}

export const handlers: Record<string, Handler> = {
  ...fileHandlers,

  comment_add(ctx, input) {
    const task = getTask(ctx, input, true);
    const fileIds: string[] = input.file_ids ?? [];
    const body: string = input.body;
    if (!body.trim() && fileIds.length === 0) fail('validation', ['Add text or attach a file', 'Добавьте текст или прикрепите файл']);
    if (fileIds.length > 0) assertTaskAttachmentWritable(ctx, task);
    assertCommentDrafts(ctx, task.project_id, fileIds);

    const commentId = id();
    const seq = nextSeq(ctx, 'comments', task.id);
    ctx.db.prepare(`
      INSERT INTO comments(id, project_id, task_id, author_id, body, created_at, seq)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(commentId, task.project_id, task.id, ctx.actor.id, body, ctx.now, seq);
    for (const fileId of fileIds) attachDraft(ctx, task, fileId, commentId);

    const recipient = ctx.actor.role === 'agent'
      ? person(ctx, agentProfile(ctx, ctx.actor.id)!.owner_id)
      : task.assignee_id ? projectParticipant(ctx, task.project_id, task.assignee_id) : undefined;
    if (recipient) {
      const summary = [...body.trim()].slice(0, 240).join('') || undefined;
      const kind = ctx.actor.role === 'agent' ? 'agent_comment' : 'admin_comment';
      emit(ctx, task, recipient, kind, commentId, summary, {}, fileIds);
    }

    const row = ctx.db.prepare(`${comments} WHERE c.id = ?`).get(commentId) as CommentRow;
    return commentInfo(ctx, task, row);
  },

  comments_list(ctx, input) {
    const task = getTask(ctx, input);
    const result = keysetPage(
      input, cursorScope(ctx, 'comments_list'), ['number'],
      (previous, limit) => ctx.db.prepare(`
        ${comments}
        WHERE c.task_id = ? AND c.project_id = ? ${previous === null ? '' : 'AND c.seq > ?'}
        ORDER BY c.seq LIMIT ?
      `).all(task.id, task.project_id, ...(previous ?? []), limit) as CommentRow[],
      (row) => [row.seq],
    );
    return { items: result.items.map((row) => commentInfo(ctx, task, row)), next_cursor: result.next_cursor };
  },

  handoff_add(ctx, input) {
    const task = getWritableContextTask(ctx, input);
    const handoffId = id();
    const seq = nextSeq(ctx, 'handoffs', task.id);
    ctx.db.prepare(`
      INSERT INTO handoffs(id, task_id, author_id, created_at, seq, done, checked, next_step, remaining, location_note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(handoffId, task.id, ctx.actor.id, ctx.now, seq, input.done, input.checked,
      input.next_step, input.remaining, input.location_note ?? null);
    const row = ctx.db.prepare(`${handoffs} WHERE h.id = ?`).get(handoffId) as HandoffRow;
    return handoffInfo(row);
  },

  handoffs_list(ctx, input) {
    const task = getTask(ctx, input);
    const result = keysetPage(
      input, cursorScope(ctx, 'handoffs_list'), ['number'],
      (previous, limit) => ctx.db.prepare(`
        ${handoffs}
        WHERE h.task_id = ? ${previous === null ? '' : 'AND h.seq < ?'}
        ORDER BY h.seq DESC LIMIT ?
      `).all(task.id, ...(previous === null ? [] : [-Number(previous[0])]), limit) as HandoffRow[],
      // Existing handoff cursors encode the sequence as a negative number.
      (row) => [-row.seq],
    );
    return { items: result.items.map(handoffInfo), next_cursor: result.next_cursor };
  },

  code_ref_add(ctx, input) {
    const task = getWritableContextTask(ctx, input);
    const refId = id();
    ctx.db.prepare(`
      INSERT INTO code_refs(id, task_id, author_id, created_at, repo, branch, worktree, "commit", change_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(refId, task.id, ctx.actor.id, ctx.now, input.repo, input.branch ?? null,
      input.worktree ?? null, input.commit ?? null, input.change_url ?? null);
    const row = ctx.db.prepare(`${codeRefs} WHERE r.id = ?`).get(refId) as CodeRefRow;
    return withAuthor(row);
  },

  code_ref_remove(ctx, input) {
    const task = getWritableContextTask(ctx, input);
    const { changes } = ctx.db.prepare('DELETE FROM code_refs WHERE task_id = ? AND id = ?')
      .run(task.id, input.ref_id);
    if (changes === 0) fail('not_found', ['Code reference not found', 'Привязка к коду не найдена']);
    return { id: input.ref_id };
  },
};
