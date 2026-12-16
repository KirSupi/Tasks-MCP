import type { BoardColumn, BoardColumnImpact, BoardStatuses, ColumnLabels, OperationArgs, TaskStatus } from '../contracts.js';
import { fail, id, type Context, type Handler } from '../core.js';

const icons = [
  'circle', 'circle-dashed', 'circle-dot', 'eye', 'circle-check', 'list', 'ban',
  'pause', 'flask-conical', 'circle-x', 'flag', 'star', 'clock', 'zap',
];

const defaults: BoardStatuses['defaults'] = [
  { id: 'todo', status: 'todo', name: null, color: '#64748b', icon: 'circle-dashed', enabled: true,
    labels: { en: 'To do', ru: 'К выполнению' } },
  { id: 'in_progress', status: 'in_progress', name: null, color: '#3b82f6', icon: 'circle-dot', enabled: true,
    labels: { en: 'In progress', ru: 'В работе' } },
  { id: 'review', status: 'review', name: null, color: '#a855f7', icon: 'eye', enabled: true,
    labels: { en: 'In review', ru: 'На проверке' } },
  { id: 'done', status: 'done', name: null, color: '#22c55e', icon: 'circle-check', enabled: true,
    labels: { en: 'Done', ru: 'Готово' } },
  { id: 'backlog', status: 'todo', name: null, color: '#64748b', icon: 'list', enabled: false,
    labels: { en: 'Backlog', ru: 'Бэклог' } },
  { id: 'blocked', status: 'in_progress', name: null, color: '#ef4444', icon: 'ban', enabled: false,
    labels: { en: 'Blocked', ru: 'Заблокировано' } },
  { id: 'on_hold', status: 'in_progress', name: null, color: '#f59e0b', icon: 'pause', enabled: false,
    labels: { en: 'On hold', ru: 'На паузе' } },
  { id: 'testing', status: 'review', name: null, color: '#14b8a6', icon: 'flask-conical', enabled: false,
    labels: { en: 'Testing', ru: 'Тестирование' } },
  { id: 'cancelled', status: 'done', name: null, color: '#94a3b8', icon: 'circle-x', enabled: false,
    labels: { en: 'Cancelled', ru: 'Отменено' } },
];

const presets = new Map(defaults.map((column) => [column.id, column]));
const behaviors: readonly TaskStatus[] = ['todo', 'in_progress', 'review', 'done'];
const remapDatabases = new WeakSet<Context['db']>();

function loadBoard(ctx: Context, projectId?: string) {
  const row = ctx.db.prepare(`
    SELECT s.board_columns_json AS global_columns, s.board_columns_version AS global_version,
      p.board_columns_json AS project_columns, p.board_columns_version AS project_version
    FROM settings AS s LEFT JOIN projects AS p ON p.id = ?
    WHERE s.id = 1
  `).get(projectId ?? null)!;
  const global: BoardColumn[] = row.global_columns === null
    ? defaults.map(({ labels: _labels, ...column }) => column)
    : JSON.parse(String(row.global_columns));
  const columns: BoardColumn[] = row.project_columns === null ? global : JSON.parse(String(row.project_columns));
  return {
    columns,
    global,
    // The reset preview also depends on global settings for a detached project.
    version: `${projectId ?? 'global'}:${row.project_version ?? 0}:${row.global_version}`,
    inherited: projectId !== undefined && row.project_columns === null,
  };
}

function response({ columns, version, inherited }: Pick<BoardStatuses, 'columns' | 'version' | 'inherited'>): BoardStatuses {
  return {
    columns, version, inherited,
    defaults: defaults.map((column) => ({ ...column, labels: { ...column.labels } })),
    icons: [...icons],
  };
}

export function projectColumns(ctx: Context, projectId: string): BoardColumn[] {
  return loadBoard(ctx, projectId).columns;
}

export function columnLabels(columnId: string, name: string | null = null): ColumnLabels {
  if (name !== null) return { en: name, ru: name };
  const labels = presets.get(columnId)?.labels;
  return labels ? { ...labels } : { en: columnId, ru: columnId };
}

export function columnForId(columns: BoardColumn[], columnId: string, status?: TaskStatus): BoardColumn {
  const column = columns.find(({ id }) => id === columnId);
  if (!column || (status !== undefined && column.status !== status)) {
    fail('validation', ['Column is unknown or does not match the status', 'Колонка неизвестна или не соответствует статусу'], {
      field: 'column_id',
    });
  }
  return column;
}

export function moveColumn(columns: BoardColumn[], status: TaskStatus, columnId?: string): BoardColumn {
  if (columnId !== undefined) {
    const column = columnForId(columns, columnId, status);
    if (!column.enabled) fail('validation', ['Column is disabled', 'Колонка отключена'], { field: 'column_id' });
    return column;
  }
  return columns.find((column) => column.id === status && column.enabled)
    ?? columns.find((column) => column.status === status && column.enabled)!;
}

function validateColumns(ctx: Context, current: BoardColumn[], columns: BoardColumn[]): void {
  const seen = new Set<string>();
  const enabled = new Set<TaskStatus>();
  const names = { en: new Set<string>(), ru: new Set<string>() };
  const findKey = ctx.db.prepare('SELECT status FROM custom_board_column_keys WHERE id = ?');
  for (const [index, column] of columns.entries()) {
    const field = `columns.${index}`;
    if (seen.has(column.id)) {
      fail('validation', ['Column IDs must be unique', 'Идентификаторы колонок должны быть уникальными'], { field: `${field}.id` });
    }
    seen.add(column.id);
    const preset = presets.get(column.id);
    const status = preset?.status ?? findKey.get(column.id)?.status;
    if (status !== undefined && status !== column.status) {
      fail('validation', ['Column behavior cannot be changed', 'Поведение колонки нельзя изменить'], { field: `${field}.status` });
    }
    if (!icons.includes(column.icon)) {
      fail('validation', ['Unknown column icon', 'Неизвестный значок колонки'], { field: `${field}.icon` });
    }
    if (!preset && column.name === null) {
      fail('validation', ['Custom columns require a name', 'У пользовательской колонки должно быть название'], { field: `${field}.name` });
    }
    const labels = columnLabels(column.id, column.name);
    for (const language of ['en', 'ru'] as const) {
      const normalized = labels[language].normalize('NFC').toLowerCase();
      if (names[language].has(normalized)) {
        fail('validation', ['Column names must be unique', 'Названия колонок должны быть уникальными'], { field: `${field}.name` });
      }
      names[language].add(normalized);
    }
    if (column.enabled) enabled.add(column.status);
  }
  if (current.some(({ id }) => !seen.has(id))) {
    fail('validation', ['Disable columns instead of removing them', 'Отключайте колонки вместо их удаления'], { field: 'columns' });
  }
  if (behaviors.some((status) => !enabled.has(status))) {
    fail('validation', ['Each behavior needs an enabled column', 'Для каждого поведения нужна включённая колонка'], { field: 'columns' });
  }
}

const columnMatch = 'COALESCE(t.column_id, t.status) = ?';
const scopeMatch = (projectId?: string) => projectId !== undefined
  ? 't.project_id = ?'
  : `EXISTS (SELECT 1 FROM projects AS p WHERE p.id = t.project_id AND p.board_columns_json IS NULL)`;
const columnScope = (columnId: string, projectId?: string) => projectId === undefined ? [columnId] : [columnId, projectId];

function impact(ctx: Context, current: BoardColumn[], next: BoardColumn[], projectId?: string): BoardColumnImpact[] {
  const nextEnabled = next.filter(({ enabled }) => enabled);
  const nextIds = new Set(nextEnabled.map(({ id }) => id));
  const count = ctx.db.prepare(`SELECT COUNT(*) AS n FROM tasks AS t WHERE ${columnMatch} AND ${scopeMatch(projectId)}`);
  return current.flatMap((column) => {
    if (!column.enabled || nextIds.has(column.id)) return [];
    const n = Number(count.get(...columnScope(column.id, projectId))?.n);
    return n === 0 ? [] : [{
      column_id: column.id,
      status: column.status,
      count: n,
      target_column_ids: nextEnabled.filter(({ status }) => status === column.status).map(({ id }) => id),
    }];
  });
}

function applyRemaps(
  ctx: Context, input: OperationArgs<'board_statuses_set'>, current: BoardColumn[],
  next: BoardColumn[], affected: BoardColumnImpact[],
): void {
  const remaps = input.remaps ?? [];
  const seen = new Set<string>();
  for (const [i, remap] of remaps.entries()) {
    if (seen.has(remap.from_column_id)) {
      fail('validation', ['Choose one replacement per column', 'Выберите одну замену для каждой колонки'], {
        field: `remaps.${i}.from_column_id`,
      });
    }
    seen.add(remap.from_column_id);
    const from = current.find(({ id, enabled }) => id === remap.from_column_id && enabled);
    if (!from || next.some(({ id, enabled }) => id === from.id && enabled)) {
      fail('validation', ['The source column must be disabled by this edit', 'Исходная колонка должна отключаться этим изменением'], {
        field: `remaps.${i}.from_column_id`,
      });
    }
    if (!next.some(({ id, enabled, status }) => id === remap.to_column_id && enabled && status === from.status)) {
      fail('validation', ['Choose an enabled replacement with the same behavior', 'Выберите включённую замену с тем же поведением'], {
        field: `remaps.${i}.to_column_id`,
      });
    }
  }
  const counts = new Map(affected.map(({ column_id, count }) => [column_id, count]));
  if (remaps.length !== affected.length || remaps.some(({ from_column_id, expected_count }) => counts.get(from_column_id) !== expected_count)) {
    fail('conflict', ['Confirm replacements for the affected tasks', 'Подтвердите замену колонок для затронутых задач'], {
      field: 'remaps', affected,
    });
  }
  if (!remaps.length) return;
  if (!remapDatabases.has(ctx.db)) {
    ctx.db.function('board_transition_id', id);
    remapDatabases.add(ctx.db);
  }
  const scope = `${columnMatch} AND ${scopeMatch(input.project_id)}`;
  const transition = ctx.db.prepare(`
    INSERT INTO task_transitions (
      id, task_id, from_status, to_status, author_id, created_at, seq,
      from_column_id, to_column_id, from_column_label, to_column_label
    )
    SELECT board_transition_id(), t.id, t.status, t.status, ?, ?,
      (SELECT COALESCE(MAX(seq), 0) + 1 FROM task_transitions WHERE task_id = t.id),
      ?, ?, ?, ?
    FROM tasks AS t WHERE ${scope}
  `);
  const update = ctx.db.prepare(`
    UPDATE tasks AS t SET column_id = ?, version = version + 1, updated_at = ?
    WHERE ${scope}
  `);
  for (const { from_column_id, to_column_id } of remaps) {
    const from = current.find(({ id }) => id === from_column_id)!;
    const to = next.find(({ id }) => id === to_column_id)!;
    const key = columnScope(from.id, input.project_id);
    transition.run(ctx.actor.id, ctx.now, from.id, to.id,
      JSON.stringify(columnLabels(from.id, from.name)), JSON.stringify(columnLabels(to.id, to.name)), ...key);
    update.run(to.id, ctx.now, ...key);
  }
}

function setBoard(ctx: Context, input: OperationArgs<'board_statuses_set'>) {
  const current = loadBoard(ctx, input.project_id);
  if (input.expected_version !== current.version) {
    fail('conflict', ['Board settings have already changed', 'Настройки доски уже изменены'], { current_version: current.version });
  }
  if (input.columns === null && input.project_id === undefined) {
    fail('validation', ['Only a project can inherit board settings', 'Наследовать настройки доски может только проект'], { field: 'columns' });
  }
  const columns = input.columns ?? current.global;
  if (input.columns !== null) validateColumns(ctx, current.columns, columns);
  const affected = impact(ctx, current.columns, columns, input.project_id);
  if (input.preview) return { ...response({ columns, version: current.version, inherited: input.columns === null }), affected };

  applyRemaps(ctx, input, current.columns, columns, affected);
  const register = ctx.db.prepare('INSERT INTO custom_board_column_keys(id, status) VALUES (?, ?) ON CONFLICT (id) DO NOTHING');
  for (const column of columns) if (!presets.has(column.id)) register.run(column.id, column.status);
  const json = input.columns === null ? null : JSON.stringify(columns);
  if (input.project_id === undefined) {
    ctx.db.prepare('UPDATE settings SET board_columns_json = ?, board_columns_version = board_columns_version + 1 WHERE id = 1')
      .run(json);
  } else {
    ctx.db.prepare('UPDATE projects SET board_columns_json = ?, board_columns_version = board_columns_version + 1 WHERE id = ?')
      .run(json, input.project_id);
  }
  return { ...response(loadBoard(ctx, input.project_id)), affected };
}

export const handlers: Record<string, Handler> = {
  board_statuses_get: (ctx, input) => response(loadBoard(ctx, input.project_id)),
  board_statuses_set: setBoard,
};
