import { useEffect, useRef, useState } from 'react';
import { api, toLocal } from './api.js';
import type { Agent, Project } from './api.js';
import { language, locale, t, useLanguage } from './i18n.js';
import './board.css';

const statuses = ['todo', 'in_progress', 'review', 'done'] as const;
type Status = typeof statuses[number];

const assigneeVisibilityKey = 'tasks-mcp.board.show-assignees';

function readAssigneeVisibility() {
  try {
    return localStorage.getItem(assigneeVisibilityKey) === 'true';
  } catch {
    return false;
  }
}

let showAssigneesPreference = readAssigneeVisibility();

function statusLabel(status: Status) {
  return {
    todo: t('To do', 'К выполнению'),
    in_progress: t('In progress', 'В работе'),
    review: t('In review', 'На проверке'),
    done: t('Done', 'Готово'),
  }[status];
}

type Task = {
  id: string;
  number: number;
  title: string;
  status: Status;
  priority: 'high' | 'normal' | 'low';
  assignee_id: string | null;
  due_at: string | null;
  version: number;
};
type Page = { items: Task[]; next_cursor: string | null };
type Scope = Status | 'archive';
type RequestError = { failure: unknown; requestLanguage: ReturnType<typeof language> };
type PageState = { page?: Page; loading: boolean; error?: RequestError };
type Query = {
  project_id: string;
  status?: Status;
  assignee_id?: string | null;
  overdue?: true;
  search?: string;
  archived?: true;
};
type Props = {
  project: Project;
  agents: Agent[];
  refresh: number;
  getProjectDialogGeneration: () => number;
  onOpen: (id: string, requestedTransition?: 'review') => void;
  onCreate: () => void;
};

const iconPaths = {
  board: 'M3 4.5h18v15H3zM9 4.5v15m6-15v15',
  archive: 'M4 8h16v12H4zM3 4h18v4H3zm7 8h4',
  search: 'M15.5 15.5 21 21m-3.5-10.5a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  plus: 'M12 5v14M5 12h14',
  calendar: 'M4 6h16v15H4zM8 3v6m8-6v6M4 11h16',
  person: 'M5 20v-1a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v1M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  down: 'm6 9 6 6 6-6',
  high: 'm6 14 6-6 6 6',
  low: 'm6 10 6 6 6-6',
};

function Icon({ name }: { name: keyof typeof iconPaths }) {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d={iconPaths[name]} />
    </svg>
  );
}

function errorText({ failure: error, requestLanguage }: RequestError) {
  const failure = error as { code?: string; message?: string } | null;
  if (failure?.code === 'not_found' || failure?.code === 'forbidden') {
    return t('This data is unavailable. Your access may have changed.', 'Эти данные недоступны. Возможно, изменились права доступа.');
  }
  if (failure?.code === 'unauthenticated') return t('Your session has ended. Sign in again.', 'Сеанс завершён. Войдите снова.');
  if (!failure?.code || failure.code === 'network') {
    return t('Could not reach the server. Check your connection and try again.',
      'Не удалось связаться с сервером. Проверьте подключение и повторите попытку.');
  }
  return (requestLanguage === language() && failure.message) || t('Could not complete the action.', 'Не удалось выполнить действие.');
}

function useTaskPages(query: Query, scopes: Scope[], generation: string) {
  const [results, setResults] = useState<{ generation: string; pages: Partial<Record<Scope, PageState>> }>();
  const active = useRef<{ generation: string; pending: Set<Scope> } | null>(null);

  async function load(scope: Scope, cursor?: string) {
    const request = active.current;
    if (request?.generation !== generation || request.pending.has(scope)) return;
    request.pending.add(scope);
    function update(change: (previous?: PageState) => PageState) {
      if (active.current !== request) return;
      setResults(previous => {
        const pages = previous?.generation === generation ? previous.pages : {};
        return { generation, pages: { ...pages, [scope]: change(pages[scope]) } };
      });
    }
    update(previous => ({ page: previous?.page, loading: true }));
    const requestLanguage = language();
    try {
      const result = await api<Page>(scope === 'archive' ? 'tasks_list' : 'board_get', {
        ...query,
        ...(scope === 'archive' ? { archived: true } : { status: scope }),
        limit: 25,
        ...(cursor ? { cursor } : {}),
      });
      update(previous => {
        const items = cursor ? previous?.page?.items : undefined;
        if (!items) return { page: result, loading: false };
        const seen = new Set(items.map(task => task.id));
        return {
          page: { ...result, items: [...items, ...result.items.filter(task => !seen.has(task.id))] },
          loading: false,
        };
      });
    } catch (failure) {
      const code = (failure as { code?: string } | null)?.code;
      const accessLost = code === 'not_found' || code === 'forbidden' || code === 'unauthenticated';
      update(previous => ({ page: accessLost ? undefined : previous?.page, error: { failure, requestLanguage }, loading: false }));
    } finally {
      request.pending.delete(scope);
    }
  }

  useEffect(() => {
    active.current = { generation, pending: new Set() };
    for (const scope of scopes) void load(scope);
    return () => { active.current = null; };
  }, [generation]);

  return { pages: results?.generation === generation ? results.pages : {}, load };
}

function PageControls({ state, onLoad }: { state?: PageState; onLoad: (cursor?: string) => void }) {
  const { page, loading, error } = state ?? { loading: true };
  const cursor = page?.next_cursor;
  return (
    <>
      {loading && !page && <p className="board-placeholder" role="status">{t('Loading…', 'Загрузка…')}</p>}
      {error && (
        <div className="board-page-error">
          <p className="error" role="alert">{errorText(error)}</p>
          {!cursor && <button type="button" className="btn" onClick={() => onLoad()}>{t('Retry', 'Повторить')}</button>}
        </div>
      )}
      {cursor && (
        <button type="button" className="btn board-more" disabled={loading} onClick={() => onLoad(cursor)}>
          {loading ? t('Loading…', 'Загрузка…') : error ? t('Retry', 'Повторить') : t('Show more', 'Показать ещё')}
        </button>
      )}
    </>
  );
}

function TaskDetails({ task, assignee, onOpen }: { task: Task; assignee?: string; onOpen: () => void }) {
  const overdue = task.due_at && task.status !== 'done' && Date.parse(task.due_at) < Date.now();
  const local = task.due_at ? toLocal(task.due_at) : '';
  // toLocal already applies the configured time zone.
  const date = !local ? '' : language() === 'ru'
    ? `${local.slice(8, 10)}.${local.slice(5, 7)}.${local.slice(0, 4)}, ${local.slice(11, 16)}`
    : new Date(`${local}Z`).toLocaleString(locale(), {
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
    });
  const priority = task.priority === 'high' ? t('High priority', 'Высокий приоритет') : t('Low priority', 'Низкий приоритет');

  return (
    <>
      <div className="board-task-heading">
        <span className="board-task-number">#{task.number}</span>
        <button type="button" className="board-task-title" onClick={onOpen}>{task.title}</button>
        {task.priority !== 'normal' && (
          <span className="board-priority" data-priority={task.priority} title={priority}>
            <Icon name={task.priority} />
            <span className="board-sr-only">{priority}</span>
          </span>
        )}
      </div>
      {(assignee || task.due_at) && (
        <div className="board-task-facts">
          {assignee && (
            <span className="board-assignee" title={assignee}>
              <Icon name="person" /><span>{assignee}</span>
            </span>
          )}
          {task.due_at && (
            <span className="board-due" data-overdue={!!overdue}>
              <Icon name="calendar" />
              <time dateTime={task.due_at}>{date}</time>
              {overdue && <span className="board-overdue-text">{t('Overdue', 'Просрочено')}</span>}
            </span>
          )}
        </div>
      )}
    </>
  );
}

export default function Board(props: Props) {
  return <ProjectBoard key={props.project.id} {...props} />;
}

function ProjectBoard({ project, agents, refresh, getProjectDialogGeneration, onOpen, onCreate }: Props) {
  useLanguage();
  const [archive, setArchive] = useState(false);
  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [showAssignees, setShowAssignees] = useState(showAssigneesPreference);
  const [assigneeId, setAssigneeId] = useState('');
  const [status, setStatus] = useState<Status | ''>('');
  const [overdue, setOverdue] = useState(false);
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ number: number; destination: Status | 'restore' } | null>(null);
  const [actionError, setActionError] = useState<(RequestError & { taskId?: string }) | null>(null);
  const [dropTarget, setDropTarget] = useState<Status | null>(null);
  const dragged = useRef<Task | null>(null);
  const actionPending = useRef(false);
  const modalGeneration = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const projectAgents = agents.filter(agent => agent.project_ids.includes(project.id));
  const selectedAssignee = assigneeId === 'unassigned' || projectAgents.some(agent => agent.id === assigneeId)
    ? assigneeId : '';
  const normalizedSearch = search.trim().replace(/^#(?=\d+$)/, '');
  const query: Query = { project_id: project.id };
  if (selectedAssignee) query.assignee_id = selectedAssignee === 'unassigned' ? null : selectedAssignee;
  if (appliedSearch) query.search = appliedSearch;
  if (!archive && overdue) query.overdue = true;
  if (archive && status) query.status = status;
  const filtered = !!(selectedAssignee || status || appliedSearch || query.overdue);
  const columns = statuses.filter(column => !status || column === status);
  const scopes: Scope[] = archive ? ['archive'] : columns;
  const generation = JSON.stringify([refresh, reload, project.archived, query, scopes]);
  const { pages, load } = useTaskPages(query, scopes, generation);
  const empty = scopes.every(scope => {
    const state = pages[scope];
    return !state?.loading && !state?.error && state?.page?.next_cursor === null && state.page.items.length === 0;
  });

  useEffect(() => {
    const timer = setTimeout(() => setAppliedSearch(normalizedSearch), 250);
    return () => clearTimeout(timer);
  }, [normalizedSearch]);

  const current = useRef<symbol | null>(null);
  useEffect(() => {
    current.current = Symbol();
    return () => { current.current = null; };
  }, []);

  function openTask(taskId: string, requestedTransition?: 'review') {
    modalGeneration.current += 1;
    onOpen(taskId, requestedTransition);
  }

  function createTask() {
    modalGeneration.current += 1;
    onCreate();
  }

  async function changeTask(task: Task, destination: Status | 'restore') {
    if (project.archived || actionPending.current || task.status === destination) return;
    const scope = current.current;
    const modalAtStart = modalGeneration.current;
    const origin = document.activeElement;
    const args = { project_id: project.id, task_id: task.id, expected_version: task.version };
    actionPending.current = true;
    setPending(task.id);
    setNotice(null);
    setActionError(null);
    let requestLanguage = language();
    try {
      if (destination === 'review') {
        const projectDialogAtStart = getProjectDialogGeneration();
        const { terms } = await api<{ terms: { criteria: { id: string }[] } }>('task_get', {
          project_id: project.id,
          task_id: task.id,
        });
        if (current.current !== scope || getProjectDialogGeneration() !== projectDialogAtStart) return;
        if (terms.criteria.length) {
          if (modalGeneration.current === modalAtStart) openTask(task.id, destination);
          return;
        }
      }
      requestLanguage = language();
      if (destination === 'restore') await api('task_archive', { ...args, archived: false });
      else await api('task_move', { ...args, status: destination });
      if (current.current !== scope) return;
      setNotice({ number: task.number, destination });
    } catch (failure) {
      if (current.current !== scope) return;
      setActionError({
        failure,
        requestLanguage,
        taskId: (failure as { code?: string } | null)?.code === 'conflict' ? task.id : undefined,
      });
    } finally {
      actionPending.current = false;
      if (current.current === scope) setPending(null);
    }
    if (modalGeneration.current === modalAtStart
      && (document.activeElement === origin || document.activeElement === document.body)) heading.current?.focus();
    setReload(value => value + 1);
  }

  function clearDrag() {
    dragged.current = null;
    setDropTarget(null);
  }

  function resetFilters() {
    setSearch('');
    setAppliedSearch('');
    setAssigneeId('');
    setStatus('');
    setOverdue(false);
  }

  function toggleAssignees() {
    const next = !showAssignees;
    showAssigneesPreference = next;
    setShowAssignees(next);
    if (!next) setAssigneeId('');
    try {
      localStorage.setItem(assigneeVisibilityKey, String(next));
    } catch {
      // Keep the choice for this visit when storage is unavailable.
    }
  }

  function assignee(task: Task) {
    if (!showAssignees) return undefined;
    if (!task.assignee_id) return t('Unassigned', 'Не назначен');
    return agents.find(agent => agent.id === task.assignee_id)?.name
      ?? t('Unavailable assignee', 'Недоступный исполнитель');
  }

  const assigneeToggleLabel = t('Show assignees', 'Показывать исполнителей');
  const recoveryTaskId = actionError?.taskId;
  const createButton = !project.archived && (
    <button type="button" className="btn primary board-create" onClick={createTask}>
      <Icon name="plus" /> {t('New task', 'Новая задача')}
    </button>
  );
  const emptyState = empty && (
    <div className="board-empty">
      <span className="board-empty-icon"><Icon name={filtered ? 'search' : archive ? 'archive' : 'board'} /></span>
      <div role="status">
        <h2>{filtered ? t('No matching tasks', 'Задачи не найдены')
          : archive ? t('Archive is empty', 'Архив пуст') : t('No tasks yet', 'Задач пока нет')}</h2>
        <p>{filtered ? t('Change your search or reset the filters.', 'Измените запрос или сбросьте фильтры.')
          : archive ? t('This project has no archived tasks.', 'В этом проекте нет архивных задач.')
            : project.archived ? t('This project has no active tasks.', 'В этом проекте нет активных задач.')
              : t('Create the first task for this project.', 'Создайте первую задачу для этого проекта.')}</p>
      </div>
      {filtered
        ? <button type="button" className="btn" onClick={resetFilters}>{t('Reset filters', 'Сбросить фильтры')}</button>
        : !archive && createButton}
    </div>
  );

  return (
    <section className="task-board" aria-label={t('Kanban board', 'Канбан-доска')}>
      <header className="board-heading">
        <div className="board-heading-text">
          <h1 ref={heading} tabIndex={-1}>{project.name}</h1>
          {project.archived && <span className="board-readonly">{t('Archived project · read-only', 'Архивный проект · только чтение')}</span>}
        </div>
        <div className="board-views" role="group" aria-label={t('Task view', 'Представление задач')}>
          <button type="button" aria-pressed={!archive} onClick={() => setArchive(false)}>
            <Icon name="board" /> {t('Board', 'Доска')}
          </button>
          <button type="button" aria-pressed={archive} onClick={() => { clearDrag(); setArchive(true); }}>
            <Icon name="archive" /> {t('Archive', 'Архив')}
          </button>
          <button type="button" aria-label={assigneeToggleLabel} title={assigneeToggleLabel}
            aria-pressed={showAssignees} onClick={toggleAssignees}>
            <Icon name="person" />
          </button>
        </div>
        {(archive || filtered || !empty) && createButton}
      </header>

      <div className="board-filters" role="group" aria-label={t('Task filters', 'Фильтры задач')}>
        <label className="board-search">
          <span className="board-sr-only">{t('Search tasks', 'Поиск задач')}</span>
          <Icon name="search" />
          <input className="field" type="search" placeholder={t('Number or title', 'Номер или заголовок')} value={search}
            onChange={event => setSearch(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) setAppliedSearch(normalizedSearch);
            }} />
        </label>
        {showAssignees && (
          <select className="field" aria-label={t('Assignee', 'Исполнитель')} value={selectedAssignee}
            onChange={event => setAssigneeId(event.target.value)}>
            <option value="">{t('All assignees', 'Все исполнители')}</option>
            <option value="unassigned">{t('Unassigned', 'Не назначен')}</option>
            {projectAgents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select>
        )}
        <select className="field" aria-label={t('Status', 'Статус')} value={status} onChange={event => setStatus(event.target.value as Status | '')}>
          <option value="">{t('All statuses', 'Все статусы')}</option>
          {statuses.map(item => <option key={item} value={item}>{statusLabel(item)}</option>)}
        </select>
        {!archive && (
          <label className="board-overdue">
            <input type="checkbox" checked={overdue} onChange={event => setOverdue(event.target.checked)} />
            {t('Overdue', 'Просроченные')}
          </label>
        )}
        {(filtered || search) && <button type="button" className="btn board-clear" onClick={resetFilters}>{t('Reset', 'Сбросить')}</button>}
      </div>

      <div className="board-feedback" aria-live="polite" role="status">
        {notice && (notice.destination === 'restore'
          ? t(`Task #${notice.number} restored`, `Задача #${notice.number} восстановлена`)
          : t(`Task #${notice.number} moved to “${statusLabel(notice.destination)}”`,
            `Задача #${notice.number} перемещена в колонку «${statusLabel(notice.destination)}»`))}
      </div>
      {actionError && (
        <div className="board-action-error">
          <p className="error" role="alert">{recoveryTaskId
            ? t('Could not change the task: it may have been updated. Check its current state and try again.',
              'Не удалось изменить задачу: данные могли измениться. Проверьте её текущее состояние и повторите действие.')
            : errorText(actionError)}</p>
          {recoveryTaskId && (
            <button type="button" className="btn" onClick={() => openTask(recoveryTaskId)}>
              {t('Open current task card', 'Открыть актуальную карточку')}
            </button>
          )}
        </div>
      )}

      {archive ? (
        <section className="board-archive" aria-label={t('Task archive', 'Архив задач')}>
          <div className="board-archive-heading">
            <h2>{t('Task archive', 'Архив задач')}</h2>
            {!project.archived && <p>{t('Restored tasks return to the board.', 'Восстановленные задачи возвращаются на доску.')}</p>}
          </div>
          {!!pages.archive?.page?.items.length && (
            <ul className="board-archive-list">
              {pages.archive.page.items.map(task => (
                <li key={task.id} className="board-archive-row">
                  <div className="board-archive-details">
                    <TaskDetails task={task} assignee={assignee(task)} onOpen={() => openTask(task.id)} />
                  </div>
                  <span className="board-archive-status" data-status={task.status}>
                    <span className="board-dot" aria-hidden="true" />
                    {statusLabel(task.status)}
                  </span>
                  {!project.archived && (
                    <button type="button" className="btn" disabled={!!pending} onClick={() => void changeTask(task, 'restore')}>
                      {pending === task.id ? t('Restoring…', 'Восстановление…') : t('Restore', 'Восстановить')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          <PageControls state={pages.archive} onLoad={cursor => void load('archive', cursor)} />
          {emptyState}
        </section>
      ) : (
        <div className="board-columns" data-filtered={!!status} data-empty={empty}>
          {columns.map(column => {
            const state = pages[column];
            const items = state?.page?.items ?? [];
            const label = statusLabel(column);
            return (
              <section key={column} aria-label={label} className="board-column" data-status={column}
                data-drop-target={dropTarget === column}
                onDragOver={event => {
                  if (project.archived || !dragged.current || dragged.current.status === column || actionPending.current) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setDropTarget(column);
                }}
                onDragLeave={event => {
                  if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
                  setDropTarget(target => target === column ? null : target);
                }}
                onDrop={event => {
                  if (!dragged.current) return;
                  event.preventDefault();
                  const task = dragged.current;
                  clearDrag();
                  void changeTask(task, column);
                }}>
                <header className="board-column-heading">
                  <span className="board-dot" aria-hidden="true" />
                  <h2>{label}</h2>
                  <span className="board-count" aria-label={state?.page ? t(`Tasks loaded: ${items.length}`, `Загружено задач: ${items.length}`) : undefined}>
                    {state?.page ? `${items.length}${state.page.next_cursor ? '+' : ''}` : '—'}
                  </span>
                </header>
                {items.length > 0 && (
                  <ul className="board-cards">
                    {items.map(task => (
                      <li key={task.id} className="board-card" draggable={!project.archived && !pending}
                        onDragStart={event => {
                          if (project.archived || actionPending.current) {
                            event.preventDefault();
                            return;
                          }
                          dragged.current = task;
                          event.dataTransfer.effectAllowed = 'move';
                          event.dataTransfer.setData('text/plain', task.id);
                        }}
                        onDragEnd={clearDrag}>
                        <TaskDetails task={task} assignee={assignee(task)} onOpen={() => openTask(task.id)} />
                        {!project.archived && (
                          <label className="board-move">
                            <select aria-label={t(`Move task #${task.number}`, `Переместить задачу #${task.number}`)} value=""
                              disabled={!!pending}
                              onChange={event => {
                                if (event.target.value) void changeTask(task, event.target.value as Status);
                              }}>
                              <option value="" disabled>{pending === task.id ? t('Updating…', 'Обновление…') : t('Move', 'Переместить')}</option>
                              {statuses.filter(item => item !== task.status).map(item => (
                                <option key={item} value={item}>{statusLabel(item)}</option>
                              ))}
                            </select>
                            <Icon name="down" />
                          </label>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                <PageControls state={state} onLoad={cursor => void load(column, cursor)} />
              </section>
            );
          })}
        </div>
      )}
      {!archive && emptyState}
    </section>
  );
}
