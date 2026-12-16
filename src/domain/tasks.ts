import type {
  BoardColumn, Criterion, ReviewResult, ReviewSnapshot, Task, TaskPriority as Priority, TaskStatus as Status,
  TaskTerms as Terms, Transition,
} from '../contracts.js';
import { agentProfile, canManageProject, person, projectOwner, projectParticipant } from '../authorization.js';
import { fail, id, type Context, type Handler, type Principal } from '../core.js';
import { columnForId, columnLabels, moveColumn, projectColumns } from './board-statuses.js';
import { taskExtras } from './collaboration.js';
import { cursorScope, emit, getTask, keysetPage } from './shared.js';

type TaskRow = Omit<Task, 'archived' | 'created_by' | 'column_id'> & {
  archived: number;
  column_id: string | null;
  created_by_id: string;
  created_by_role: Principal['role'];
};

type CriterionInput = { id?: string; text: string };
type ReviewInput = Omit<ReviewResult, 'text'>;
type TransitionRow = Omit<Transition, 'author' | 'review' | 'to_column_id' | 'from_column_label' | 'to_column_label'> & {
  author_id: string;
  author_role: Principal['role'];
  review_json: string | null;
  to_column_id: string | null;
  from_column_label: string | null;
  to_column_label: string | null;
};

type TaskFilters = {
  project_id: string;
  archived?: boolean;
  status?: Status;
  column_id?: string;
  assignee_id?: string | null;
  overdue?: boolean;
  search?: string;
  limit?: number;
  cursor?: string;
};

const priorityOrder: Record<Priority, number> = { high: 0, normal: 1, low: 2 };
const priorityRank = `CASE t.priority ${Object.entries(priorityOrder)
  .map(([priority, rank]) => `WHEN '${priority}' THEN ${rank}`).join(' ')} END`;
const taskQueryDatabases = new WeakSet<Context['db']>();
const agentMoves: Record<Status, readonly Status[]> = {
  todo: ['in_progress'],
  in_progress: ['in_progress', 'review'],
  review: ['in_progress', 'review'],
  done: [],
};

function asTask({ archived, created_by_id, created_by_role, column_id, ...row }: TaskRow): Task {
  return { ...row, column_id: column_id ?? row.status, archived: !!archived, created_by: { id: created_by_id, role: created_by_role } };
}

function registerTaskQueryFunctions(db: Context['db']): void {
  if (taskQueryDatabases.has(db)) return;
  // Preserve JavaScript's Unicode case folding and UTF-16 substring matching.
  db.function('task_title_contains', { deterministic: true }, (title, search) =>
    Number(String(title).toLowerCase().includes(JSON.parse(String(search)))));
  db.function('task_deadline_ms', { deterministic: true }, (dueAt) =>
    dueAt === null ? null : Date.parse(String(dueAt)));
  taskQueryDatabases.add(db);
}

function taskList(ctx: Context, input: TaskFilters, board: boolean) {
  if (!board && input.archived && !canManageProject(ctx, input.project_id)) {
    fail('forbidden', ['Only a project manager can list archived tasks', 'Список архивных задач доступен только управляющим проектом']);
  }
  const conditions = ['t.project_id = ?', 't.archived = ?'];
  const params: (string | number | null)[] = [input.project_id, Number(!board && !!input.archived)];
  if (input.status !== undefined) {
    conditions.push('t.status = ?');
    params.push(input.status);
  }
  if (input.column_id !== undefined) {
    columnForId(projectColumns(ctx, input.project_id), input.column_id, input.status);
    conditions.push('COALESCE(t.column_id, t.status) = ?');
    params.push(input.column_id);
  }
  if (input.assignee_id !== undefined) {
    conditions.push('t.assignee_id IS ?');
    params.push(input.assignee_id);
  }
  const search = input.search?.toLowerCase();
  const overdue = board && input.overdue;
  if (search || overdue) registerTaskQueryFunctions(ctx.db);
  if (search) {
    conditions.push('(CAST(t.number AS TEXT) = ? OR task_title_contains(t.title, ?))');
    params.push(search, JSON.stringify(search)); // Round-trip lone surrogates in the search string.
  }
  if (overdue) {
    conditions.push("t.status <> 'done' AND task_deadline_ms(t.due_at) < ?");
    params.push(Date.parse(ctx.now));
  }

  const ordering = board ? `${priorityRank}, t.number` : 't.number';
  const after = board ? `(${ordering}) > (?, ?)` : 't.number > ?';
  const result = keysetPage(
    input, cursorScope(ctx, board ? 'board_get' : 'tasks_list'), board ? ['number', 'number'] : ['number'],
    (previous, limit) => ctx.db.prepare(`
      WITH selected AS MATERIALIZED (
        SELECT t.id FROM tasks AS t
        WHERE ${conditions.join(' AND ')} ${previous === null ? '' : `AND ${after}`}
        ORDER BY ${ordering}
        LIMIT ?
      )
      SELECT t.*, p.role AS created_by_role
      FROM selected JOIN tasks AS t ON t.id = selected.id JOIN principals AS p ON p.id = t.created_by_id
      ORDER BY ${ordering}
    `).all(...params, ...(previous ?? []), limit) as unknown as TaskRow[],
    (task) => board ? [priorityOrder[task.priority], task.number] : [task.number],
  );
  return { ...result, items: result.items.map(asTask) };
}

function checkVersion(task: Task, expected: number): void {
  if (task.version !== expected) {
    fail('conflict', ['Task has already changed', 'Задача уже изменена'], { current_version: task.version });
  }
}

function requireEditor(ctx: Context, task: Task): void {
  if (ctx.actor.role === 'agent' && task.assignee_id !== ctx.actor.id) {
    fail('forbidden', ['Only the assignee or an administrator can edit the task', 'Изменить задачу может только её исполнитель или администратор']);
  }
}

function checkAssignee(ctx: Context, projectId: string, assigneeId: string | null): void {
  if (assigneeId !== null && !projectParticipant(ctx, projectId, assigneeId)) {
    fail('validation', ['The assignee must be a project member', 'Исполнитель должен быть участником проекта'], { field: 'assignee_id' });
  }
}

function utcDeadline(dueAt: string | null): string | null {
  if (dueAt === null) return null;
  const date = new Date(dueAt);
  if (!Number.isFinite(date.getTime())) fail('validation', ['Invalid task due date', 'Недопустимый срок задачи'], { field: 'due_at' });
  return date.toISOString();
}

function assignmentEvents(ctx: Context, task: Task, previousId: string | null): void {
  if (previousId === task.assignee_id) return;
  const source = id();
  const previous = previousId === null ? undefined : projectParticipant(ctx, task.project_id, previousId);
  const assignee = task.assignee_id === null ? undefined : projectParticipant(ctx, task.project_id, task.assignee_id);
  if (previous) emit(ctx, task, previous, 'unassigned', source);
  if (assignee) emit(ctx, task, assignee, 'assigned', source);
}

function currentTerms(ctx: Context, taskId: string): Terms {
  const row = ctx.db.prepare(`
    SELECT revision, criteria_json, out_of_scope, locked_by_admin
    FROM task_terms WHERE task_id = ? ORDER BY revision DESC LIMIT 1
  `).get(taskId);
  if (!row) return { revision: 1, criteria: [], out_of_scope: '', locked_by_admin: false };
  return {
    revision: row.revision as number,
    criteria: JSON.parse(row.criteria_json as string),
    out_of_scope: row.out_of_scope as string,
    locked_by_admin: !!row.locked_by_admin,
  };
}

function insertTerms(ctx: Context, taskId: string, terms: Terms): void {
  ctx.db.prepare(`
    INSERT INTO task_terms(task_id, revision, criteria_json, out_of_scope, locked_by_admin, author_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(taskId, terms.revision, JSON.stringify(terms.criteria), terms.out_of_scope,
    Number(terms.locked_by_admin), ctx.actor.id, ctx.now);
}

function reviewSnapshot(ctx: Context, taskId: string, transitionId: string, results: ReviewInput[] = []): ReviewSnapshot {
  const terms = currentTerms(ctx, taskId);
  const byId = new Map(results.map((result) => [result.criterion_id, result]));
  if (results.length !== terms.criteria.length || byId.size !== results.length) {
    fail('validation', ['Provide one result for each current criterion', 'Укажите по одному результату на каждый актуальный критерий'], { field: 'results' });
  }
  return {
    transition_id: transitionId,
    terms_revision: terms.revision,
    out_of_scope: terms.out_of_scope,
    author: ctx.actor,
    created_at: ctx.now,
    results: terms.criteria.map(({ id: criterionId, text }) => {
      const result = byId.get(criterionId);
      if (!result) fail('validation', ['Provide one result for each current criterion', 'Укажите по одному результату на каждый актуальный критерий'], { field: 'results' });
      return { ...result, text };
    }),
  };
}

function appendTransition(
  ctx: Context, taskId: string, from: BoardColumn | null, to: BoardColumn, results?: ReviewInput[],
): string {
  const transitionId = id();
  const review = to.status === 'review' && from?.status !== 'review' ? reviewSnapshot(ctx, taskId, transitionId, results) : null;
  ctx.db.prepare(`
    INSERT INTO task_transitions (
      id, task_id, from_status, to_status, author_id, created_at, seq, review_json,
      from_column_id, to_column_id, from_column_label, to_column_label
    )
    VALUES (?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM task_transitions WHERE task_id = ?), ?, ?, ?, ?, ?)
  `).run(transitionId, taskId, from?.status ?? null, to.status, ctx.actor.id, ctx.now, taskId,
    review && JSON.stringify(review), from?.id ?? null, to.id,
    from && JSON.stringify(columnLabels(from.id, from.name)), JSON.stringify(columnLabels(to.id, to.name)));
  return transitionId;
}

function cancelReminders(ctx: Context, taskId: string): void {
  ctx.db.prepare("UPDATE reminders SET state = 'cancelled' WHERE task_id = ? AND state = 'scheduled'").run(taskId);
}

const taskCreate: Handler = (ctx, input) => {
  const assignee = input.assignee_id ?? null;
  if (ctx.actor.role === 'agent' && assignee !== null && assignee !== ctx.actor.id) {
    fail('forbidden', ['An agent can only assign a new task to themselves', 'Агент может назначить новую задачу только себе']);
  }
  checkAssignee(ctx, input.project_id, assignee);
  const taskId = id();
  const column = moveColumn(projectColumns(ctx, input.project_id), 'todo');
  ctx.db.prepare(`
    INSERT INTO tasks(id, project_id, number, title, description, priority, assignee_id, due_at,
      created_by_id, created_at, updated_at, column_id)
    VALUES (?, ?, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = ?),
      ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(taskId, input.project_id, input.project_id, input.title, input.description ?? '',
     input.priority ?? 'normal', assignee, utcDeadline(input.due_at ?? null), ctx.actor.id, ctx.now, ctx.now, column.id);
  insertTerms(ctx, taskId, {
    revision: 1,
    criteria: (input.criteria ?? []).map(({ text }: CriterionInput) => ({ id: id(), text })),
    out_of_scope: input.out_of_scope ?? '',
    locked_by_admin: canManageProject(ctx, input.project_id) && (input.criteria !== undefined || input.out_of_scope !== undefined),
  });
  appendTransition(ctx, taskId, null, column);
  const task: Task = getTask(ctx, { project_id: input.project_id, task_id: taskId });
  assignmentEvents(ctx, task, null);
  return task;
};

const taskUpdate: Handler = (ctx, input) => {
  const task: Task = getTask(ctx, input, true);
  requireEditor(ctx, task);
  const patch = input.patch;
  if ((task.status === 'done' && !canManageProject(ctx, task.project_id)) ||
      (ctx.actor.role === 'agent' && patch.assignee_id !== undefined)) {
    fail('forbidden', ['You cannot reassign or edit this task', 'Вы не можете переназначить или изменить эту задачу']);
  }
  checkVersion(task, input.expected_version);
  const title = patch.title ?? task.title;
  const description = patch.description ?? task.description;
  const priority = patch.priority ?? task.priority;
  const dueAt = patch.due_at === undefined ? task.due_at : utcDeadline(patch.due_at);
  const assignee = patch.assignee_id === undefined ? task.assignee_id : patch.assignee_id;
  if (patch.assignee_id !== undefined) checkAssignee(ctx, task.project_id, assignee);
  if (title === task.title && description === task.description && priority === task.priority &&
      dueAt === task.due_at && assignee === task.assignee_id) {
    return task;
  }
  ctx.db.prepare(`
    UPDATE tasks SET title = ?, description = ?, priority = ?, due_at = ?, assignee_id = ?,
      version = version + 1, updated_at = ? WHERE id = ?
  `).run(title, description, priority, dueAt, assignee, ctx.now, task.id);
  const updated: Task = getTask(ctx, input);
  assignmentEvents(ctx, updated, task.assignee_id);
  return updated;
};

const taskClaim: Handler = (ctx, input) => {
  const task: Task = getTask(ctx, input, true);
  if (ctx.actor.role === 'admin') fail('forbidden', ['Use task assignment for the administrator', 'Для администратора используйте назначение задачи']);
  if (task.version !== input.expected_version || task.assignee_id !== null || task.status !== 'todo') {
    fail('conflict', ['Task is no longer available to claim', 'Задача больше не доступна для взятия в работу'], {
      current_version: task.version, assignee_id: task.assignee_id,
    });
  }
  const columns = projectColumns(ctx, task.project_id);
  const target = moveColumn(columns, 'in_progress');
  ctx.db.prepare(`
    UPDATE tasks SET assignee_id = ?, status = 'in_progress', column_id = ?, version = version + 1, updated_at = ?
    WHERE id = ?
  `).run(ctx.actor.id, target.id, ctx.now, task.id);
  appendTransition(ctx, task.id, columnForId(columns, task.column_id), target);
  return getTask(ctx, input);
};

const taskMove: Handler = (ctx, input) => {
  const task: Task = getTask(ctx, input, true);
  requireEditor(ctx, task);
  checkVersion(task, input.expected_version);
  const status: Status = input.status;
  if (!canManageProject(ctx, task.project_id) && (task.status === 'done' || status === 'done')) {
    fail('forbidden', ['Only a project manager can approve or reopen a task', 'Принять или переоткрыть задачу может только управляющий проектом']);
  }
  const columns = projectColumns(ctx, task.project_id);
  const target = moveColumn(columns, status, input.column_id);
  if (target.id === task.column_id) return task;
  const entersReview = status === 'review' && task.status !== 'review';
  if (!entersReview && input.results !== undefined) {
    fail('validation', ['Results are only allowed when submitting for review', 'Результаты допустимы только при передаче на проверку'], { field: 'results' });
  }
  if (ctx.actor.role === 'agent') {
    if (status === 'todo') {
      fail('forbidden', ['Only an administrator can make this transition', 'Этот переход доступен только администратору']);
    }
    if (!agentMoves[task.status].includes(status)) {
      fail('conflict', ['This transition is unavailable from the current task status', 'Переход недоступен из текущего статуса задачи']);
    }
  }
  const transitionId = appendTransition(ctx, task.id, columnForId(columns, task.column_id), target, input.results);
  ctx.db.prepare(`
    UPDATE tasks SET status = ?, column_id = ?, version = version + 1, updated_at = ? WHERE id = ?
  `).run(status, target.id, ctx.now, task.id);
  if (status === 'done' && task.status !== 'done') cancelReminders(ctx, task.id);
  const assignee = task.assignee_id === null ? undefined : projectParticipant(ctx, task.project_id, task.assignee_id);
  if (task.status !== status && assignee) {
    emit(ctx, task, assignee, 'status_changed', transitionId,
      undefined, { from_status: task.status, to_status: status });
  }
  if (ctx.actor.role === 'agent' && entersReview) {
    const owner = person(ctx, agentProfile(ctx, ctx.actor.id)!.owner_id);
    emit(ctx, task, owner, 'review_requested', transitionId);
    emit(ctx, task, projectOwner(ctx, task.project_id), 'review_requested', transitionId);
  } else if (entersReview && assignee?.id === ctx.actor.id) {
    emit(ctx, task, projectOwner(ctx, task.project_id), 'review_requested', transitionId);
  }
  return getTask(ctx, input);
};

const taskArchive: Handler = (ctx, input) => {
  const task: Task = getTask(ctx, input);
  checkVersion(task, input.expected_version);
  if (task.archived === input.archived) return task;
  let assignee = task.assignee_id;
  if (!input.archived && assignee !== null && !projectParticipant(ctx, task.project_id, assignee)) assignee = null;
  ctx.db.prepare(`
    UPDATE tasks SET archived = ?, assignee_id = ?, version = version + 1, updated_at = ? WHERE id = ?
  `).run(Number(input.archived), assignee, ctx.now, task.id);
  if (input.archived) cancelReminders(ctx, task.id);
  return getTask(ctx, input);
};

const taskTermsSet: Handler = (ctx, input) => {
  const task: Task = getTask(ctx, input, true);
  requireEditor(ctx, task);
  const current = currentTerms(ctx, task.id);
  const managing = canManageProject(ctx, task.project_id);
  if (current.locked_by_admin && !managing) {
    fail('forbidden', ['Only a project manager can edit protected task terms', 'Защищённые условия может изменить только управляющий проектом']);
  }
  if (task.status === 'done') fail('conflict', ['Terms are read-only for completed tasks', 'Условия завершённой задачи доступны только для чтения']);
  checkVersion(task, input.expected_version);
  const original = new Map(current.criteria.map(({ id, text }) => [id, text]));
  const retainedIds = new Set<string>();
  const added_ids: string[] = [];
  const edited_ids: string[] = [];
  const requested: CriterionInput[] = input.criteria;
  const criteria = requested.map(({ id: criterionId, text }): Criterion => {
    if (criterionId === undefined) {
      const newId = id();
      added_ids.push(newId);
      return { id: newId, text };
    }
    if (!original.has(criterionId) || retainedIds.has(criterionId)) {
      fail('validation', ['Each existing criterion must have a unique ID from the current terms', 'У каждого критерия должен быть уникальный ID из текущих условий'], { field: 'criteria' });
    }
    retainedIds.add(criterionId);
    if (text !== original.get(criterionId)) edited_ids.push(criterionId);
    return { id: criterionId, text };
  });
  const removed_ids = current.criteria.filter(({ id }) => !retainedIds.has(id)).map(({ id }) => id);
  const out_of_scope_changed = input.out_of_scope !== current.out_of_scope;
  const locked_by_admin = current.locked_by_admin || managing;
  const criteriaChanged = criteria.length !== current.criteria.length ||
    criteria.some(({ id, text }, i) => id !== current.criteria[i].id || text !== current.criteria[i].text);
  if (!criteriaChanged && !out_of_scope_changed && locked_by_admin === current.locked_by_admin) {
    return { task, terms: current };
  }
  const terms: Terms = { criteria, revision: current.revision + 1, out_of_scope: input.out_of_scope, locked_by_admin };
  insertTerms(ctx, task.id, terms);
  ctx.db.prepare('UPDATE tasks SET version = version + 1, updated_at = ? WHERE id = ?').run(ctx.now, task.id);
  const assignee = task.assignee_id === null ? undefined : projectParticipant(ctx, task.project_id, task.assignee_id);
  if (assignee) {
    emit(ctx, task, assignee, 'terms_changed', id(), undefined, {
      added_ids, edited_ids, removed_ids, out_of_scope_changed, revision: terms.revision, locked_by_admin,
    });
  }
  return { task: getTask(ctx, input), terms };
};

const taskGet: Handler = (ctx, input) => {
  const task: Task = getTask(ctx, input);
  const latest = ctx.db.prepare(`
    SELECT review_json FROM task_transitions
    WHERE task_id = ? AND review_json IS NOT NULL ORDER BY seq DESC LIMIT 1
  `).get(task.id);
  return {
    task,
    terms: currentTerms(ctx, task.id),
    latest_review: latest ? JSON.parse(latest.review_json as string) : null,
    ...taskExtras(ctx, task),
  };
};

const historyList: Handler = (ctx, input) => {
  const task: Task = getTask(ctx, input);
  const result = keysetPage(
    input, cursorScope(ctx, 'history_list'), ['number'],
    (previous, limit) => ctx.db.prepare(`
      SELECT t.id, t.task_id, t.from_status, t.to_status, t.created_at, t.seq,
        t.author_id, p.role AS author_role, t.review_json,
        t.from_column_id, t.to_column_id, t.from_column_label, t.to_column_label
      FROM task_transitions AS t JOIN principals AS p ON p.id = t.author_id
      WHERE t.task_id = ? ${previous === null ? '' : 'AND t.seq > ?'}
      ORDER BY t.seq LIMIT ?
    `).all(task.id, ...(previous ?? []), limit) as TransitionRow[],
    (row) => [row.seq],
  );
  const items: Transition[] = result.items.map(({
    author_id, author_role, review_json, from_column_label, to_column_label, ...row
  }) => {
    const from_column_id = row.from_column_id ?? row.from_status;
    const to_column_id = row.to_column_id ?? row.to_status;
    return {
      ...row,
      from_column_id,
      to_column_id,
      from_column_label: from_column_label === null
        ? (from_column_id === null ? null : columnLabels(from_column_id))
        : JSON.parse(from_column_label),
      to_column_label: to_column_label === null ? columnLabels(to_column_id) : JSON.parse(to_column_label),
      author: { id: author_id, role: author_role },
      review: review_json === null ? null : JSON.parse(review_json),
    };
  });
  return { items, next_cursor: result.next_cursor };
};

export const handlers: Record<string, Handler> = {
  board_get: (ctx, input) => taskList(ctx, input, true),
  tasks_list: (ctx, input) => taskList(ctx, input, false),
  task_get: taskGet,
  task_create: taskCreate,
  task_update: taskUpdate,
  task_claim: taskClaim,
  task_move: taskMove,
  task_archive: taskArchive,
  task_terms_set: taskTermsSet,
  history_list: historyList,
};
