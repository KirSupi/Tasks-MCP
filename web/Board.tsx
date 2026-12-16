import { useEffect, useRef, useState } from 'react';
import { Archive, CalendarDays, CircleCheck, CircleDashed, Columns2, Ellipsis, Eye, Filter, Plus, Search, SlidersHorizontal, UserRound, X } from 'lucide-react';
import { api, toLocal } from './api.js';
import type { Agent, Project } from './api.js';
import { Button } from './components/ui/button.js';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from './components/ui/dropdown-menu.js';
import { Input } from './components/ui/input.js';
import { Popover, PopoverContent, PopoverTrigger } from './components/ui/popover.js';
import { ProjectMark } from './components/ui/project-mark.js';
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
  alternateMark: boolean;
  agents: Agent[];
  refresh: number;
  getProjectDialogGeneration: () => number;
  onOpen: (id: string, requestedTransition?: 'review') => void;
  onCreate: () => void;
};

function StatusIcon({ status }: { status: Status }) {
  const Icon = { todo: CircleDashed, review: Eye, done: CircleCheck };
  if (status === 'in_progress') return <span className="board-status-icon" data-status={status}>
    <svg viewBox="0 0 18 18" width="16" height="16" aria-hidden="true">
      <circle cx="9" cy="9" r="6.2" fill="none" stroke="currentColor" strokeWidth="1.45" />
      <path d="M9 5.5a3.5 3.5 0 0 1 0 7Z" fill="currentColor" />
    </svg>
  </span>;
  const Glyph = Icon[status];
  return <span className="board-status-icon" data-status={status}><Glyph aria-hidden="true" size={16} /></span>;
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
          {!cursor && <Button variant="outline" onClick={() => onLoad()}>{t('Retry', 'Повторить')}</Button>}
        </div>
      )}
      {cursor && (
        <Button variant="outline" className="board-more" disabled={loading} onClick={() => onLoad(cursor)}>
          {loading ? t('Loading…', 'Загрузка…') : error ? t('Retry', 'Повторить') : t('Show more', 'Показать ещё')}
        </Button>
      )}
    </>
  );
}

function TaskDetails({ task, assignee, onOpen }: { task: Task; assignee?: string; onOpen: () => void }) {
  const overdue = task.due_at && task.status !== 'done' && Date.parse(task.due_at) < Date.now();
  const local = task.due_at ? toLocal(task.due_at) : '';
  // toLocal already applies the configured time zone.
  const date = local ? new Date(`${local}Z`) : null;
  const priority = {
    high: t('High priority', 'Высокий приоритет'),
    normal: t('Normal priority', 'Обычный приоритет'),
    low: t('Low priority', 'Низкий приоритет'),
  }[task.priority];

  return (
    <>
      <div className="board-task-heading">
        <span className="board-task-number">#{task.number}</span>
        <span className="board-priority" data-priority={task.priority} title={priority}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor"
            strokeWidth="1.8" strokeLinecap="round">
            <path d="M4 13V9m5 4V6m5 7V3" opacity=".35" />
            <path d={{ low: 'M4 13V9', normal: 'M4 13V9m5 4V6', high: 'M4 13V9m5 4V6m5 7V3' }[task.priority]} />
          </svg>
          <span className="board-sr-only">{priority}</span>
        </span>
      </div>
      <button type="button" className="board-task-title" onClick={onOpen}>{task.title}</button>
      {(assignee || date) && (
        <div className="board-task-facts">
          {date && (
            <span className="board-due" data-overdue={!!overdue}>
              <CalendarDays aria-hidden="true" size={12} />
              <span>
                <time dateTime={task.due_at ?? undefined}>
                  {date.toLocaleString(locale(), {
                    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
                  })}
                </time>
                {overdue && <>{' '}<span className="board-due-overdue">
                  <span aria-hidden="true">· </span><span>{t('Overdue', 'Просрочено')}</span>
                </span></>}
              </span>
            </span>
          )}
          {assignee && (
            <span className="board-assignee" title={assignee}>
              <UserRound aria-hidden="true" size={12} /><span>{assignee}</span>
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

function ProjectBoard({ project, alternateMark, agents, refresh, getProjectDialogGeneration, onOpen, onCreate }: Props) {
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
  const dragBlocked = useRef(false);
  const actionPending = useRef(false);
  const modalGeneration = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const boardScroll = useRef<HTMLDivElement>(null);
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
  const loaded = scopes.reduce((total, scope) => total + (pages[scope]?.page?.items.length ?? 0), 0);
  const partial = scopes.some(scope => pages[scope]?.page?.next_cursor);
  const fullyLoaded = scopes.every(scope => pages[scope]?.page && !pages[scope]?.error);

  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (event.key !== '/' || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable], [role="menu"], [role="dialog"]')) return;
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      searchField.current?.focus();
    }
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, []);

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

  function switchView(next: boolean) {
    if (next === archive) return;
    clearDrag();
    setArchive(next);
    boardScroll.current?.scrollTo(0, 0);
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
  const emptyState = empty && (
    <div className="board-empty">
      <div role="status">
        <h2>{filtered ? t('No matching tasks', 'Задачи не найдены') : t('Archive is empty', 'Архив пуст')}</h2>
        <p>{filtered ? t('Change your search or reset the filters.', 'Измените запрос или сбросьте фильтры.')
          : t('This project has no archived tasks.', 'В этом проекте нет архивных задач.')}</p>
      </div>
      {filtered && <Button variant="outline" onClick={() => { resetFilters(); searchField.current?.focus(); }}>
        {t('Reset filters', 'Сбросить фильтры')}
      </Button>}
    </div>
  );

  return (
    <section className="task-board" aria-label={t('Kanban board', 'Канбан-доска')}>
      <header className="board-heading">
        <div className="board-project-heading">
          <ProjectMark alternate={alternateMark} />
          <div className="board-heading-text">
            <h1 ref={heading} tabIndex={-1} title={project.name}>{project.name}</h1>
            <p>{project.archived ? t('Archived project · read-only', 'Архивный проект · только чтение')
              : t('Project workspace', 'Рабочее пространство проекта')}</p>
          </div>
          {!project.archived && !archive && <Button className="board-create" onClick={createTask}>
            <Plus aria-hidden="true" /> {t('New task', 'Новая задача')}
          </Button>}
        </div>
        <div className="board-toolbar">
          <div className="board-views" role="group" aria-label={t('Task view', 'Представление задач')}>
            <button type="button" aria-pressed={!archive} onClick={() => switchView(false)}>
              <Columns2 aria-hidden="true" /> {t('Board', 'Доска')}
            </button>
            <button type="button" aria-pressed={archive} onClick={() => switchView(true)}>
              <Archive aria-hidden="true" /> {t('Archive', 'Архив')}
            </button>
          </div>
          <div className="board-toolbar-actions" role="group" aria-label={t('Task controls', 'Управление задачами')}>
            <label className="board-search">
              <span className="board-sr-only">{t('Search tasks', 'Поиск задач')}</span>
              <Search aria-hidden="true" size={14} />
              <Input ref={searchField} type="search" placeholder={t('Search tasks…', 'Поиск задач…')} value={search}
                aria-keyshortcuts="/" autoComplete="off" onChange={event => setSearch(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) setAppliedSearch(normalizedSearch);
                }} />
              <kbd aria-hidden="true">/</kbd>
            </label>
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="outline" data-active={!!(selectedAssignee || status || query.overdue)}>
                  <Filter aria-hidden="true" /> {t('Filter', 'Фильтр')}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="board-filter-panel" aria-label={t('Task filters', 'Фильтры задач')}>
                <label className="board-filter-field">{t('Status', 'Статус')}
                  <select className="field" value={status} onChange={event => setStatus(event.target.value as Status | '')}>
                    <option value="">{t('All statuses', 'Все статусы')}</option>
                    {statuses.map(item => <option key={item} value={item}>{statusLabel(item)}</option>)}
                  </select>
                </label>
                {showAssignees && (
                  <label className="board-filter-field">{t('Assignee', 'Исполнитель')}
                    <select className="field" value={selectedAssignee} onChange={event => setAssigneeId(event.target.value)}>
                      <option value="">{t('All assignees', 'Все исполнители')}</option>
                      <option value="unassigned">{t('Unassigned', 'Не назначен')}</option>
                      {projectAgents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                    </select>
                  </label>
                )}
                {!archive && <label className="board-overdue">
                  <input type="checkbox" checked={overdue} onChange={event => setOverdue(event.target.checked)} />
                  {t('Overdue only', 'Только просроченные')}
                </label>}
                <Button variant="ghost" disabled={!filtered && !search} onClick={resetFilters}>
                  <X aria-hidden="true" /> {t('Clear filters', 'Сбросить фильтры')}
                </Button>
              </PopoverContent>
            </Popover>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" data-active={showAssignees}>
                  <SlidersHorizontal aria-hidden="true" /> {t('Display', 'Вид')}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuCheckboxItem checked={showAssignees} onCheckedChange={toggleAssignees}>
                  <UserRound aria-hidden="true" /> {assigneeToggleLabel}
                </DropdownMenuCheckboxItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </header>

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
            <Button variant="outline" onClick={() => openTask(recoveryTaskId)}>
              {t('Open current task card', 'Открыть актуальную карточку')}
            </Button>
          )}
        </div>
      )}

      <div className="board-scroll" data-testid="board-scroll" ref={boardScroll}>
      {!archive && empty && !filtered && <div className="board-empty-start" role="status">
        <h2>{t('No tasks yet', 'Задач пока нет')}</h2>
        <p>{project.archived ? t('This project has no active tasks.', 'В этом проекте нет активных задач.')
          : t('Create the first task for this project.', 'Создайте первую задачу для этого проекта.')}</p>
      </div>}
      {archive ? (
        <section className="board-archive" aria-label={t('Task archive', 'Архив задач')}>
          <div className="board-archive-heading">
            <h2>{t('Task archive', 'Архив задач')}</h2>
            {!project.archived && <p>{t('Restored tasks return to the board.', 'Восстановленные задачи возвращаются на доску.')}</p>}
          </div>
          {!!pages.archive?.page?.items.length && (
            <ul className="board-archive-list" role="list">
              {pages.archive.page.items.map(task => (
                <li key={task.id} className="board-archive-row">
                  <div className="board-archive-details">
                    <TaskDetails task={task} assignee={assignee(task)} onOpen={() => openTask(task.id)} />
                  </div>
                  <span className="board-archive-status" data-status={task.status}>
                    <StatusIcon status={task.status} />
                    {statusLabel(task.status)}
                  </span>
                  {!project.archived && (
                     <Button variant="outline" disabled={!!pending} onClick={() => void changeTask(task, 'restore')}>
                      {pending === task.id ? t('Restoring…', 'Восстановление…') : t('Restore', 'Восстановить')}
                     </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          <PageControls state={pages.archive} onLoad={cursor => void load('archive', cursor)} />
          {emptyState}
        </section>
      ) : empty && filtered ? emptyState : (
        <div className="board-columns" data-single={columns.length === 1}>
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
                  <StatusIcon status={column} />
                  <h2>{label}</h2>
                  <span className="board-count" aria-label={state?.page ? t(`Tasks loaded: ${items.length}`, `Загружено задач: ${items.length}`) : undefined}>
                    {state?.page ? `${items.length}${state.page.next_cursor ? '+' : ''}` : '—'}
                  </span>
                  {column === 'todo' && !project.archived && <Button variant="ghost" size="icon"
                    className="board-column-add" onClick={createTask} title={t('Add task', 'Добавить задачу')}
                    aria-label={t(`Add task to ${label}`, `Добавить задачу в колонку «${label}»`)}>
                    <Plus aria-hidden="true" />
                  </Button>}
                </header>
                {items.length > 0 && (
                   <ul className="board-cards" role="list">
                    {items.map(task => (
                       <li key={task.id} className="board-card" draggable={!project.archived && !pending}
                        onPointerDown={event => {
                          dragBlocked.current = event.target instanceof Element && !!event.target.closest('[data-card-action]');
                        }}
                        onDragStart={event => {
                          if (project.archived || actionPending.current || dragBlocked.current) {
                            event.preventDefault();
                            return;
                          }
                          dragged.current = task;
                          event.dataTransfer.effectAllowed = 'move';
                          event.dataTransfer.setData('text/plain', task.id);
                        }}
                        onDragEnd={clearDrag}>
                         <TaskDetails task={task} assignee={assignee(task)} onOpen={() => openTask(task.id)} />
                         {!project.archived && <DropdownMenu>
                           <DropdownMenuTrigger asChild>
                             <Button variant="ghost" size="icon" className="board-card-action" data-card-action=""
                               disabled={!!pending} title={t('Move task', 'Переместить задачу')}
                               aria-label={t(`Move task #${task.number}`, `Переместить задачу #${task.number}`)}>
                               <Ellipsis aria-hidden="true" />
                             </Button>
                           </DropdownMenuTrigger>
                           <DropdownMenuContent align="end">
                             <DropdownMenuLabel>{t('Move to', 'Переместить в')}</DropdownMenuLabel>
                             {statuses.filter(item => item !== task.status).map(item => (
                               <DropdownMenuItem key={item} onSelect={() => void changeTask(task, item)}>
                                 <StatusIcon status={item} /> {statusLabel(item)}
                               </DropdownMenuItem>
                             ))}
                           </DropdownMenuContent>
                         </DropdownMenu>}
                      </li>
                    ))}
                  </ul>
                )}
                {!items.length && state?.page && <div className="board-column-empty">
                  {t('No tasks', 'Нет задач')}
                </div>}
                <PageControls state={state} onLoad={cursor => void load(column, cursor)} />
              </section>
            );
          })}
        </div>
      )}
      </div>
      <footer className="board-footer">
        <span className="board-footer-project">{project.name}</span>
        {fullyLoaded && <span>
          {t(`${loaded}${partial ? '+' : ''} ${loaded === 1 && !partial ? 'task' : 'tasks'}`, `Задач: ${loaded}${partial ? '+' : ''}`)}
        </span>}
      </footer>
    </section>
  );
}
