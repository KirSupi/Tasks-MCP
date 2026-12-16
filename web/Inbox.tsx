import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, toLocal, type Agent, type Project } from './api.js';
import type { ChangeTarget } from './ChangeTarget.js';
import { locale, t, useLanguage } from './i18n.js';
import './settings.css';

type InboxProps = {
  project: Project;
  agents: Agent[];
  onOpen: (id: string, target?: ChangeTarget) => void;
};

type Event = ChangeTarget & {
  id: string;
  task_id: string;
  task_number?: number;
  created_at: string;
  ack_at: string | null;
  summary: string;
};
type BriefEvent = Omit<Event, 'id' | 'ack_at'> & { event_id: string };
type Page<T> = { items: T[]; next_cursor: string | null };

const eventNames: Record<string, [string, string]> = {
  assigned: ['Task assigned', 'Задача назначена'],
  unassigned: ['Task unassigned', 'Назначение снято'],
  terms_changed: ['Terms changed', 'Условия изменились'],
  admin_comment: ['Administrator comment', 'Комментарий администратора'],
  agent_comment: ['Agent comment', 'Комментарий агента'],
  review_requested: ['Review requested', 'Задача передана на проверку'],
  status_changed: ['Status changed', 'Статус изменился'],
  reminder_due: ['Reminder', 'Напоминание'],
};
const statusNames: Record<string, [string, string]> = {
  todo: ['To do', 'К выполнению'],
  in_progress: ['In progress', 'В работе'],
  review: ['In review', 'На проверке'],
  done: ['Done', 'Готово'],
};

function summaryText(event: Event) {
  if (event.kind !== 'status_changed') return event.summary;
  // The brief feed only exposes the transition through its generated summary.
  const transition = /^(?:Task status|Статус задачи): (\w+) → (\w+)$/.exec(event.summary);
  if (!transition || !Object.hasOwn(statusNames, transition[1]) || !Object.hasOwn(statusNames, transition[2])) return event.summary;
  const change = `${t(...statusNames[transition[1]])} → ${t(...statusNames[transition[2]])}`;
  return t(`Task status: ${change}`, `Статус задачи: ${change}`);
}

function dateText(iso: string) {
  const local = toLocal(iso);
  const [day, time] = local.split('T');
  return locale() === 'ru-RU'
    ? `${day.split('-').reverse().join('.')}, ${time}`
    : new Date(`${local}Z`).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
}

async function readPage(projectId: string, agentId: string, unreadOnly: boolean, cursor: string | null): Promise<Page<Event>> {
  const input = { project_id: projectId, ...(cursor ? { cursor } : {}) };
  if (unreadOnly && !agentId) {
    const result = await api<Page<BriefEvent>>('changes_for_me', input);
    return {
      items: result.items.map(({ event_id, ...event }) => ({ ...event, id: event_id, ack_at: null })),
      next_cursor: result.next_cursor,
    };
  }
  return api<Page<Event>>('inbox_list', {
    ...input,
    unread_only: unreadOnly,
    ...(agentId ? { recipient: { role: 'agent', id: agentId } } : {}),
  });
}

function InboxEvents({ project, agentId, unreadOnly, onOpen }: {
  project: Project;
  agentId: string;
  unreadOnly: boolean;
  onOpen: InboxProps['onOpen'];
}) {
  const language = useLanguage();
  const [items, setItems] = useState<Event[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<'refresh' | 'more' | 'ack' | null>(null);
  const [error, setError] = useState<{ cause: unknown } | null>(null);
  const [acking, setAcking] = useState<string | null>(null);
  const pages = useRef(1);
  const active = useRef(false);
  const request = useRef<symbol | null>(null);
  const requestedLanguage = useRef(language);
  const projectId = project.id;

  const reloadPages = useCallback(async (token: symbol) => {
    const events: Event[] = [];
    let next: string | null = null;
    for (let index = 0; index < pages.current; index++) {
      const page = await readPage(projectId, agentId, unreadOnly, next);
      if (request.current !== token) return;
      events.push(...page.items);
      next = page.next_cursor;
      if (!next) break;
    }
    setItems(events);
    setCursor(next);
    setLoaded(true);
  }, [projectId, agentId, unreadOnly]);

  const run = useCallback(async (operation: NonNullable<typeof busy>, action: (token: symbol) => Promise<void>) => {
    if (!active.current || request.current) return;
    const token = Symbol();
    request.current = token;
    setBusy(operation);
    setError(null);
    try {
      await action(token);
    } catch (failure) {
      if (request.current === token) {
        if (failure instanceof ApiError && ['not_found', 'forbidden', 'unauthenticated'].includes(failure.code)) {
          setItems([]);
          setCursor(null);
          setLoaded(false);
          pages.current = 1;
        }
        setError({ cause: failure });
      }
    } finally {
      if (request.current === token) {
        request.current = null;
        setBusy(null);
        setAcking(null);
      }
    }
  }, []);

  useEffect(() => {
    active.current = true;
    void run('refresh', reloadPages);
    const timer = window.setInterval(() => { void run('refresh', reloadPages); }, 30_000);
    return () => {
      window.clearInterval(timer);
      active.current = false;
      request.current = null;
    };
  }, [reloadPages, run]);

  useEffect(() => {
    // Refresh server-generated summaries once the current operation has finished.
    if (request.current || requestedLanguage.current === language) return;
    requestedLanguage.current = language;
    void run('refresh', reloadPages);
  }, [language, busy, reloadPages, run]);

  function acknowledge(event: Event) {
    void run('ack', async token => {
      setAcking(event.id);
      const result = await api<{ items: { id: string; ack_at: string }[] }>('inbox_ack', {
        project_id: projectId,
        event_ids: [event.id],
      });
      if (request.current !== token) return;
      const confirmed = result.items.find(item => item.id === event.id);
      if (confirmed) {
        setItems(previous => unreadOnly
          ? previous.filter(item => item.id !== event.id)
          : previous.map(item => item.id === event.id ? { ...item, ack_at: confirmed.ack_at } : item));
      }
      await reloadPages(token);
    });
  }

  function loadMore() {
    if (!cursor) return;
    void run('more', async token => {
      const page = await readPage(projectId, agentId, unreadOnly, cursor);
      if (request.current !== token) return;
      pages.current += 1;
      setItems(previous => {
        const existing = new Set(previous.map(item => item.id));
        return [...previous, ...page.items.filter(item => !existing.has(item.id))];
      });
      setCursor(page.next_cursor);
    });
  }

  return <>
    <div className="workspace-admin-list-heading">
      <span className="muted" role="status">
        {loaded
          ? t(`Events shown: ${items.length.toLocaleString(locale())}`, `Показано событий: ${items.length}`)
          : busy ? t('Loading events…', 'Загрузка событий…') : t('Events not loaded', 'События не загружены')}
      </span>
      <button className="btn" type="button" aria-label={t('Refresh', 'Обновить')} disabled={busy !== null}
        onClick={() => { void run('refresh', reloadPages); }}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M20 5v6h-6M4 19v-6h6M20 11a8 8 0 0 0-14-5M4 13a8 8 0 0 0 14 5"/>
        </svg>
        {busy === 'refresh' ? t('Refreshing…', 'Обновление…') : t('Refresh', 'Обновить')}
      </button>
    </div>
    {error && <p className="error" role="alert">{error.cause instanceof Error ? error.cause.message : t('Could not refresh the inbox.', 'Не удалось обновить входящие.')}</p>}
    {loaded && items.length === 0 && <div className="workspace-admin-empty">
      <strong>{unreadOnly ? t('No unread events', 'Нет непрочитанных событий') : t('No event history yet', 'История пока пуста')}</strong>
      <p className="muted">{unreadOnly
        ? t('New events will appear here automatically.', 'Новые события появятся здесь автоматически.')
        : t('Events for the selected project and recipient will appear here.', 'Здесь будут события по выбранному проекту и получателю.')}</p>
    </div>}
    {items.length > 0 && <ul className="workspace-admin-events" aria-label={t('Events', 'События')}>
      {items.map(event => <li key={event.id} className="workspace-admin-event">
        <div className="workspace-admin-event-body">
          <div className="workspace-admin-event-meta">
            <span className="workspace-admin-status" data-tone={event.ack_at ? 'neutral' : 'accent'}>
              {Object.hasOwn(eventNames, event.kind) ? t(...eventNames[event.kind]) : t('Event', 'Событие')}
            </span>
            <time className="muted" dateTime={event.created_at}>{dateText(event.created_at)}</time>
          </div>
          <p>{summaryText(event)}</p>
          {event.ack_at
            ? <span className="muted">{t('Read:', 'Прочитано:')} <time dateTime={event.ack_at}>{dateText(event.ack_at)}</time></span>
            : <span className="muted">{t('Unread', 'Не прочитано')}</span>}
        </div>
        <div className="workspace-admin-actions">
          <button className="btn" type="button" onClick={() => onOpen(event.task_id, { kind: event.kind, source_id: event.source_id })}>
            {event.task_number == null
              ? t('Open task', 'Открыть задачу')
              : t(`Open task #${event.task_number}`, `Открыть задачу №${event.task_number}`)}
          </button>
          {!agentId && !event.ack_at && !project.archived && <button className="btn primary" type="button"
            disabled={busy !== null} onClick={() => acknowledge(event)}>
            {acking === event.id ? t('Marking as read…', 'Подтверждение…') : t('Mark as read', 'Отметить прочитанным')}
          </button>}
        </div>
      </li>)}
    </ul>}
    {cursor && <div className="workspace-admin-actions">
      <button className="btn" type="button" disabled={busy !== null} onClick={loadMore}>
        {busy === 'more' ? t('Loading…', 'Загрузка…') : t('Show more', 'Показать ещё')}
      </button>
    </div>}
  </>;
}

function ProjectInbox({ project, agents, onOpen }: InboxProps) {
  const [agentId, setAgentId] = useState('');
  const [unreadOnly, setUnreadOnly] = useState(true);
  const recipients = agents.filter(agent => agent.project_ids.includes(project.id));
  const recipient = recipients.find(agent => agent.id === agentId);
  return <section className="workspace-admin workspace-admin-inbox" aria-label={t('Inbox', 'Входящие')}>
    <div className="panel workspace-admin-card">
      <div className="workspace-admin-filters">
        <label className="workspace-admin-field">
          {t('Recipient', 'Получатель')}
          <select className="field" value={recipient?.id ?? ''} onChange={event => setAgentId(event.target.value)}>
            <option value="">{t('My inbox', 'Мои входящие')}</option>
            {recipients.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select>
        </label>
        <label className="workspace-admin-field">
          {t('Show', 'Показать')}
          <select className="field" value={unreadOnly ? 'unread' : 'all'} onChange={event => setUnreadOnly(event.target.value === 'unread')}>
            <option value="unread">{t('Unread', 'Непрочитанные')}</option>
            <option value="all">{t('All events', 'Все события')}</option>
          </select>
        </label>
      </div>
      {recipient && <p className="muted">{t('The agent’s inbox is read-only.', 'Входящие агента доступны только для просмотра.')}</p>}
      {!recipient && project.archived && <p className="muted">{t('Inbox events in archived projects are read-only.', 'В архивном проекте входящие доступны только для просмотра.')}</p>}
      <InboxEvents key={`${recipient?.id ?? 'self'}:${unreadOnly}`} project={project}
        agentId={recipient?.id ?? ''} unreadOnly={unreadOnly} onOpen={onOpen}/>
    </div>
  </section>;
}

export default function Inbox(props: InboxProps) {
  return <ProjectInbox key={props.project.id} {...props}/>;
}
