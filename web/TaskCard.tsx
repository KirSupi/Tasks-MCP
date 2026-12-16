import { useEffect, useId, useRef, useState } from 'react';
import type { ComponentProps, FormEvent, KeyboardEvent } from 'react';
import Markdown from 'react-markdown';
import { api, fromLocal, toLocal, uuid } from './api.js';
import type { Agent, Project } from './api.js';
import { useChangeTarget } from './ChangeTarget.js';
import Collaboration from './Collaboration.js';
import ContextPanel from './ContextPanel.js';
import { language, locale, t, useLanguage } from './i18n.js';
import './card.css';

type Props = {
  project: Project;
  agents: Agent[];
  taskId: string | null;
  requestedTransition?: 'review';
  onClose: () => void;
  onChanged: () => void;
};

const statusLabels = () => ({
  todo: t('To do', 'К выполнению'),
  in_progress: t('In progress', 'В работе'),
  review: t('In review', 'На проверке'),
  done: t('Done', 'Готово'),
});
const priorityLabels = () => ({ low: t('Low', 'Низкий'), normal: t('Normal', 'Обычный'), high: t('High', 'Высокий') });
const outcomeLabels = () => ({
  passed: t('Meets criterion', 'Соответствует'),
  failed: t('Does not meet criterion', 'Не соответствует'),
  not_checked: t('Not checked', 'Не проверялось'),
});
const tabLabels = () => ({
  overview: t('Details', 'Детали'),
  terms: t('Terms and review', 'Условия и проверка'),
  collaboration: t('Discussion and files', 'Обсуждение и файлы'),
  context: t('Context and history', 'Контекст и история'),
});

type Status = keyof ReturnType<typeof statusLabels>;
type Priority = keyof ReturnType<typeof priorityLabels>;
type Outcome = keyof ReturnType<typeof outcomeLabels>;
const tabOrder = ['overview', 'terms', 'collaboration', 'context'] as const;
type Tab = typeof tabOrder[number];
const changeTabs = new Map<string, Tab>([
  ['admin_comment', 'collaboration'],
  ['agent_comment', 'collaboration'],
  ['reminder_due', 'collaboration'],
  ['status_changed', 'context'],
  ['review_requested', 'context'],
  ['terms_changed', 'terms'],
]);
type Author = { id: string; role: 'admin' | 'agent' };
type Fields = {
  title: string;
  description: string;
  priority: Priority;
  assignee_id: string | null;
  due_at: string | null;
};
type Task = Fields & {
  id: string;
  number: number;
  status: Status;
  archived: boolean;
  version: number;
  created_by: Author;
  created_at: string;
  updated_at: string;
};
type Criterion = { id: string; text: string };
type Terms = { revision: number; criteria: Criterion[]; out_of_scope: string; locked_by_admin: boolean };
type Answer = { outcome: Outcome | ''; note: string };
type Review = {
  transition_id: string;
  terms_revision: number;
  out_of_scope: string;
  author: Author;
  created_at: string;
  results: { criterion_id: string; text: string; outcome: Outcome; note: string }[];
};
type CardData = {
  task: Task;
  terms: Terms;
  files: ComponentProps<typeof Collaboration>['files'];
  latest_review: Review | null;
  latest_handoff: ComponentProps<typeof ContextPanel>['data']['latest_handoff'];
  code_refs: ComponentProps<typeof ContextPanel>['data']['code_refs'];
};
type CriteriaDraft = { key: string; id?: string; text: string };
type TermsDraft = { criteria: CriteriaDraft[]; out_of_scope: string };
type FieldDraft = Omit<Fields, 'assignee_id' | 'due_at'> & { assignee_id: string; due_at: string };
const issueMessages = () => ({
  title: t('Enter a title.', 'Введите заголовок.'),
  description: t('Shorten the description to 64 KiB.', 'Сократите описание до 64 КиБ.'),
  criterion: t('Enter a criterion or remove this row.', 'Введите критерий или удалите эту строку.'),
  date: t('Check the date and time.', 'Проверьте дату и время.'),
  invalidDue: t('Enter a valid due date and time.', 'Укажите действительные дату и время срока.'),
  outcome: t('Select a review result.', 'Выберите результат проверки.'),
  note: t('Add an explanation for the result.', 'Добавьте пояснение к результату.'),
});
type FieldIssue = { field: string; message: keyof ReturnType<typeof issueMessages> };
const noticeMessages = () => ({
  reloaded: t('The latest data has been loaded. Review it and save your changes again if needed.',
    'Актуальные данные загружены. Проверьте их и при необходимости сохраните свои правки повторно.'),
  created: t('Task created. You can now attach files.', 'Задача создана. Теперь к ней можно прикрепить файлы.'),
  review: t('Task submitted for review.', 'Задача передана на проверку.'),
  saved: t('Changes saved.', 'Изменения сохранены.'),
  archived: t('Task archived.', 'Задача в архиве.'),
  restored: t('Task restored.', 'Задача восстановлена.'),
  moved: t('Status changed.', 'Статус изменён.'),
});
type Validation = { issue: FieldIssue | null; issueId: string };
type Edit =
  | { kind: 'fields'; base: Task; draft: FieldDraft }
  | { kind: 'terms'; version: number; base: Terms; draft: TermsDraft }
  | { kind: 'review'; version: number; criteria: Criterion[]; answers: Record<string, Answer> };

const emptyFields: FieldDraft = { title: '', description: '', priority: 'normal', assignee_id: '', due_at: '' };
const noTerms: TermsDraft = { criteria: [], out_of_scope: '' };
const noAnswer: Answer = { outcome: '', note: '' };

function fieldDraft(task: Task): FieldDraft {
  const { title, description, priority, assignee_id, due_at } = task;
  return { title, description, priority, assignee_id: assignee_id ?? '', due_at: toLocal(due_at) };
}

function draftTerms(terms: Terms): TermsDraft {
  return {
    criteria: terms.criteria.map(criterion => ({ ...criterion, key: criterion.id })),
    out_of_scope: terms.out_of_scope,
  };
}

function termsInput(terms: TermsDraft) {
  return {
    criteria: terms.criteria.map(({ id, text }) => ({ ...(id ? { id } : {}), text: text.trim() })),
    out_of_scope: terms.out_of_scope,
  };
}

function fieldPatch(draft: FieldDraft, base?: Task): Partial<Fields> | null {
  const prev = base && fieldDraft(base);
  const patch: Partial<Fields> = {};
  if (!prev || draft.title !== prev.title) patch.title = draft.title.trim();
  if (!prev || draft.description !== prev.description) patch.description = draft.description;
  if (!prev || draft.priority !== prev.priority) patch.priority = draft.priority;
  if (!prev || draft.assignee_id !== prev.assignee_id) patch.assignee_id = draft.assignee_id || null;
  if (!prev || draft.due_at !== prev.due_at) {
    patch.due_at = draft.due_at ? fromLocal(draft.due_at) : null;
    if (draft.due_at && !patch.due_at) return null;
  }
  return patch;
}

function rebase(edit: Edit | null, latest: CardData): Edit | null {
  if (!edit) return null;
  if (edit.kind === 'fields') {
    const base = fieldDraft(edit.base);
    const draft = fieldDraft(latest.task);
    for (const key of Object.keys(base) as (keyof FieldDraft)[]) {
      if (edit.draft[key] !== base[key]) Object.assign(draft, { [key]: edit.draft[key] });
    }
    return { kind: 'fields', base: latest.task, draft };
  }
  if (edit.kind === 'review') {
    const previousText = new Map(edit.criteria.map(({ id, text }) => [id, text]));
    const criteria = latest.terms.criteria;
    const answers: Record<string, Answer> = {};
    for (const { id, text } of criteria) {
      const answer = edit.answers[id];
      if (answer && previousText.get(id) === text) answers[id] = answer;
    }
    return { kind: 'review', version: latest.task.version, criteria, answers };
  }
  const oldText = new Map(edit.base.criteria.map(({ id, text }) => [id, text]));
  const currentText = new Map(latest.terms.criteria.map(({ id, text }) => [id, text]));
  const criteria: CriteriaDraft[] = [];
  for (const criterion of edit.draft.criteria) {
    if (!criterion.id) {
      criteria.push(criterion);
      continue;
    }
    const changed = criterion.text !== oldText.get(criterion.id);
    const current = currentText.get(criterion.id);
    if (current !== undefined) criteria.push({ ...criterion, text: changed ? criterion.text : current });
    else if (changed) criteria.push({ key: criterion.key, text: criterion.text });
  }
  for (const criterion of latest.terms.criteria) {
    if (!oldText.has(criterion.id)) criteria.push({ ...criterion, key: criterion.id });
  }
  return {
    kind: 'terms',
    version: latest.task.version,
    base: latest.terms,
    draft: {
      criteria,
      out_of_scope: edit.draft.out_of_scope === edit.base.out_of_scope
        ? latest.terms.out_of_scope : edit.draft.out_of_scope,
    },
  };
}

function RichText({ text, empty }: { text: string; empty: string }) {
  return text.trim()
    ? <div className="task-card-markdown"><Markdown skipHtml>{text}</Markdown></div>
    : <p className="muted">{empty}</p>;
}

function fieldAttrs(field: string, { issue, issueId }: Validation, hint?: string) {
  const invalid = issue?.field === field;
  return {
    'data-card-field': field,
    'aria-invalid': invalid || undefined,
    'aria-describedby': invalid ? (hint ? `${hint} ${issueId}` : issueId) : hint,
  };
}

function FieldMessage({ field, issue, issueId }: Validation & { field: string }) {
  return issue?.field === field
    ? <span className="task-card-field-error" id={issueId} role="alert">{issueMessages()[issue.message]}</span>
    : null;
}

function fieldsIssue(draft: FieldDraft): FieldIssue | null {
  if (!draft.title.trim()) return { field: 'title', message: 'title' };
  if (new TextEncoder().encode(draft.description).length > 65_536) {
    return { field: 'description', message: 'description' };
  }
  return null;
}

function termsIssue(draft: TermsDraft): FieldIssue | null {
  const emptyCriterion = draft.criteria.find(({ text }) => !text.trim());
  return emptyCriterion
    ? { field: `criterion-${emptyCriterion.key}`, message: 'criterion' }
    : null;
}

function TaskFields({ draft, agents, onChange, validation }: {
  draft: FieldDraft;
  agents: Agent[];
  onChange: (draft: FieldDraft) => void;
  validation: Validation;
}) {
  const descriptionId = useId();
  const hintId = `${descriptionId}-hint`;
  return <>
    <div className="task-card-field">
      <label htmlFor={`${descriptionId}-title`}>{t('Title', 'Заголовок')}</label>
      <input className="field" id={`${descriptionId}-title`} value={draft.title} required maxLength={200}
        {...fieldAttrs('title', validation)}
        onChange={event => onChange({ ...draft, title: event.target.value })} />
      <FieldMessage field="title" {...validation} />
    </div>
    <div className="task-card-field">
      <label htmlFor={descriptionId}>{t('Description', 'Описание')}</label>
      <textarea className="field" id={descriptionId} rows={3} value={draft.description} maxLength={65_536}
        {...fieldAttrs('description', validation, hintId)}
        onChange={event => onChange({ ...draft, description: event.target.value })} />
      <FieldMessage field="description" {...validation} />
      <small id={hintId} className="muted">{t('Markdown is supported.', 'Поддерживается Markdown.')}</small>
    </div>
    <div className="task-card-fields-grid">
      <label className="task-card-field">{t('Assignee', 'Исполнитель')}
        <select className="field" value={draft.assignee_id}
          onChange={event => onChange({ ...draft, assignee_id: event.target.value })}>
          <option value="">{t('Unassigned', 'Не назначен')}</option>
          {draft.assignee_id && !agents.some(agent => agent.id === draft.assignee_id) &&
            <option value={draft.assignee_id}>{t('Agent unavailable', 'Агент недоступен')}</option>}
          {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select>
      </label>
      <label className="task-card-field">{t('Priority', 'Приоритет')}
        <select className="field" value={draft.priority}
          onChange={event => onChange({ ...draft, priority: event.target.value as Priority })}>
          {Object.entries(priorityLabels()).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <div className="task-card-field">
        <label htmlFor={`${descriptionId}-due`}>{t('Due date', 'Срок')}</label>
        <input className="field" id={`${descriptionId}-due`} type="datetime-local" value={draft.due_at}
          {...fieldAttrs('due_at', validation)}
          onChange={event => onChange({ ...draft, due_at: event.target.value })} />
        <FieldMessage field="due_at" {...validation} />
      </div>
    </div>
  </>;
}

function TermsFields({ draft, onChange, validation }: {
  draft: TermsDraft;
  onChange: (draft: TermsDraft) => void;
  validation: Validation;
}) {
  const id = useId();
  const addedCriterion = useRef<string | null>(null);
  const fields = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (addedCriterion.current) {
      fields.current?.querySelector<HTMLElement>(`[data-card-field="criterion-${addedCriterion.current}"]`)?.focus();
      addedCriterion.current = null;
    }
  }, [draft.criteria]);

  return <>
    <div className="task-card-section-heading">
      <h4>{t('Acceptance criteria', 'Критерии приёмки')}</h4>
      <button type="button" className="btn" disabled={draft.criteria.length >= 50}
        onClick={() => {
          const key = uuid();
          addedCriterion.current = key;
          onChange({ ...draft, criteria: [...draft.criteria, { key, text: '' }] });
        }}>
        {t('+ Add criterion', '+ Добавить критерий')}
      </button>
    </div>
    {draft.criteria.length > 0 && <div className="task-card-form" ref={fields}>
      {draft.criteria.map((criterion, index) => {
        const field = `criterion-${criterion.key}`;
        return <div key={criterion.key} className="task-card-criterion-editor">
          <div className="task-card-field">
            <label htmlFor={`${id}-${field}`}>{t(`Criterion ${index + 1}`, `Критерий ${index + 1}`)}</label>
            <textarea className="field" id={`${id}-${field}`} rows={2} value={criterion.text} required maxLength={1000}
              {...fieldAttrs(field, validation)}
              onChange={event => onChange({
                ...draft,
                criteria: draft.criteria.map(item => item.key === criterion.key ? { ...item, text: event.target.value } : item),
              })} />
            <FieldMessage field={field} {...validation} />
          </div>
          <button type="button" className="btn" aria-label={t(`Remove criterion ${index + 1}`, `Удалить критерий ${index + 1}`)}
            onClick={() => onChange({ ...draft, criteria: draft.criteria.filter(item => item.key !== criterion.key) })}>
            {t('Remove', 'Удалить')}
          </button>
        </div>;
      })}
    </div>}
    <label className="task-card-field">{t('Out of scope', 'Вне задачи')}
      <textarea className="field" rows={2} value={draft.out_of_scope} maxLength={4000}
        onChange={event => onChange({ ...draft, out_of_scope: event.target.value })} />
    </label>
  </>;
}

function ReviewSnapshot({ review, revision, authorName }: {
  review: Review;
  revision: number;
  authorName: (author: Author) => string;
}) {
  const outcomes = outcomeLabels();
  return <section className="task-card-box">
    <h3>{t('Latest review report', 'Последний отчёт о проверке')}</h3>
    <p className="muted">{authorName(review.author)} · {displayDate(review.created_at)} · {t(`Revision ${review.terms_revision}`, `Редакция ${review.terms_revision}`)}</p>
    {review.terms_revision !== revision &&
      <p className="task-card-warning">{t('This report is outdated because the terms changed. Move the task back to In progress before submitting it again.',
        'Отчёт устарел: условия изменились. Для новой сдачи верните задачу в работу.')}</p>}
    {review.results.length === 0 ? <p className="muted">{t('This revision had no criteria.', 'В этой редакции не было критериев.')}</p> :
      <ol className="task-card-criteria">
        {review.results.map(result => <li key={result.criterion_id}>
          <strong>{result.text}</strong>
          <span className={`task-card-outcome task-card-outcome-${result.outcome}`}>{outcomes[result.outcome]}</span>
          <p>{result.note}</p>
        </li>)}
      </ol>}
    {review.out_of_scope && <div className="task-card-scope">
      <h4>{t('Out of scope at submission', 'Вне задачи на момент сдачи')}</h4>
      <RichText text={review.out_of_scope} empty="" />
    </div>}
  </section>;
}

function displayDate(value: string | null) {
  if (!value) return t('Not set', 'Не задан');
  const local = toLocal(value);
  // toLocal already applies the configured time zone.
  return language() === 'ru' ? local.replace('T', ' ')
    : new Date(`${local}Z`).toLocaleString(locale(), {
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
    });
}

function errorInfo(error: unknown, requestLanguage: ReturnType<typeof language>) {
  const failure = error as { code?: string; message?: string; details?: { current_version?: number } } | null;
  return {
    conflict: failure?.code === 'conflict',
    message: failure?.message,
    requestLanguage,
    version: failure?.details?.current_version,
  };
}

function errorMessage(error: ReturnType<typeof errorInfo>) {
  return (error.requestLanguage === language() && error.message)
    || t('Could not complete the operation.', 'Не удалось выполнить операцию.');
}

export default function TaskCard(props: Props) {
  return <TaskCardDialog key={`${props.project.id}:${props.taskId ?? ''}`} {...props} />;
}

function TaskCardDialog({ project, agents, taskId, requestedTransition, onClose, onChanged }: Props) {
  useLanguage();
  const target = useChangeTarget();
  const [cardId, setCardId] = useState(taskId);
  const [data, setData] = useState<CardData | null>(null);
  const [tab, setTab] = useState<Tab>(() => (target ? changeTabs.get(target.kind) : undefined) ?? 'overview');
  const [focusedTab, setFocusedTab] = useState<Tab | null>(null);
  const [fields, setFields] = useState(emptyFields);
  const [initialTerms, setInitialTerms] = useState(noTerms);
  const [termsExpanded, setTermsExpanded] = useState(false);
  const [issue, setIssue] = useState<FieldIssue | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [targetStatus, setTargetStatus] = useState<Status | null>(null);
  const [failure, setFailure] = useState<ReturnType<typeof errorInfo> | null>(null);
  const [loadError, setLoadError] = useState<ReturnType<typeof errorInfo> | null>(null);
  const [notice, setNotice] = useState<keyof ReturnType<typeof noticeMessages> | null>(null);
  const [loading, setLoading] = useState(Boolean(cardId));
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const scrollArea = useRef<HTMLDivElement>(null);
  const tabButtons = useRef<Partial<Record<Tab, HTMLButtonElement>>>({});
  const id = useId();
  const formId = `${id}-form`;
  const validation = { issue, issueId: `${id}-issue` };
  const requestSequence = useRef(0);
  const pendingReview = useRef(requestedTransition === 'review');
  const mutationInProgress = useRef(false);
  const createAttempt = useRef<{ payload: string; id: string } | null>(null);
  const editKind = edit?.kind;
  const projectAgents = agents.filter(agent => agent.project_ids.includes(project.id));
  const task = data?.task;
  const archived = project.archived || Boolean(task?.archived);
  const statuses = statusLabels();
  const priorities = priorityLabels();
  const outcomes = outcomeLabels();
  const tabs = tabLabels();
  const authorName = (author: Author) => author.role === 'admin' ? t('Administrator', 'Администратор')
    : agents.find(agent => agent.id === author.id)?.name ?? t('Agent', 'Агент');
  const assignee = task?.assignee_id
    ? agents.find(agent => agent.id === task.assignee_id)?.name ?? t('Agent unavailable', 'Агент недоступен')
    : t('Unassigned', 'Не назначен');

  async function readCard(id: string, preserveDraft = false) {
    const sequence = ++requestSequence.current;
    setLoading(true);
    setLoadError(null);
    const requestLanguage = language();
    try {
      const latest = await api<CardData>('task_get', { project_id: project.id, task_id: id });
      if (sequence !== requestSequence.current) return;
      setData(latest);
      if (pendingReview.current) {
        pendingReview.current = false;
        if (!project.archived && !latest.task.archived && latest.task.status !== 'review') {
          if (latest.terms.criteria.length) startReview(latest);
          else setTargetStatus('review');
        }
      }
      if (preserveDraft) {
        setEdit(current => rebase(current, latest));
        setIssue(null);
        setFailure(null);
        setNotice('reloaded');
      }
    } catch (error) {
      if (sequence === requestSequence.current) setLoadError(errorInfo(error, requestLanguage));
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (cardId) void readCard(cardId);
    return () => { requestSequence.current += 1; };
  }, [cardId]);

  useEffect(() => {
    const previousFocus = document.activeElement;
    heading.current?.focus();
    return () => {
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  useEffect(() => {
    if (editKind === 'review') root.current?.querySelector<HTMLElement>('.task-card-review-heading')?.focus();
    else if (editKind) root.current?.querySelector<HTMLElement>('form.task-card-form fieldset .field')?.focus();
  }, [editKind]);

  useEffect(() => {
    if (issue) root.current?.querySelector<HTMLElement>(`[data-card-field="${issue.field}"]`)?.focus();
  }, [issue]);

  function selectTab(next: Tab) {
    if (next !== tab && scrollArea.current) scrollArea.current.scrollTop = 0;
    setTab(next);
  }

  function tabKeyboard(event: KeyboardEvent<HTMLButtonElement>, current: Tab) {
    const enabled = edit ? [tab] : tabOrder;
    const index = enabled.indexOf(current);
    let next: Tab;
    switch (event.key) {
      case 'ArrowRight': next = enabled[(index + 1) % enabled.length]; break;
      case 'ArrowLeft': next = enabled[(index - 1 + enabled.length) % enabled.length]; break;
      case 'Home': next = enabled[0]; break;
      case 'End': next = enabled[enabled.length - 1]; break;
      default: return;
    }
    event.preventDefault();
    tabButtons.current[next]?.focus();
  }

  function keyboard(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (!mutationInProgress.current) onClose();
    }
    if (event.key !== 'Tab') return;
    const focusable = [...(root.current?.querySelectorAll<HTMLElement>(
      'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]',
    ) ?? [])].filter(element => element.tabIndex >= 0 && !element.matches(':disabled') && element.getClientRects().length > 0);
    const first = focusable[0];
    const last = focusable.at(-1);
    if (event.shiftKey && (document.activeElement === first || document.activeElement === heading.current)) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  }

  async function mutate(operation: () => Promise<void>) {
    if (mutationInProgress.current) return;
    mutationInProgress.current = true;
    setBusy(true);
    setFailure(null);
    setNotice(null);
    const requestLanguage = language();
    try {
      await operation();
      onChanged();
    } catch (error) {
      setFailure(errorInfo(error, requestLanguage));
      if (scrollArea.current) scrollArea.current.scrollTop = 0;
    } finally {
      mutationInProgress.current = false;
      setBusy(false);
    }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || cardId || project.archived) return;
    const invalid = fieldsIssue(fields) ?? termsIssue(initialTerms);
    if (invalid) {
      if (invalid.field.startsWith('criterion-')) setTermsExpanded(true);
      setIssue(invalid);
      return;
    }
    const patch = readFieldPatch(fields, undefined, event.currentTarget);
    if (!patch) return;
    void mutate(async () => {
      const input = {
        project_id: project.id,
        ...patch,
        ...(initialTerms.criteria.length || initialTerms.out_of_scope.trim() ? termsInput(initialTerms) : {}),
      };
      const payload = JSON.stringify(input);
      if (createAttempt.current?.payload !== payload) createAttempt.current = { payload, id: uuid() };
      const created = await api<Task>('task_create', { ...input, request_id: createAttempt.current.id });
      createAttempt.current = null;
      setCardId(created.id);
      setLoading(true);
      selectTab('collaboration');
      setNotice('created');
      heading.current?.focus();
    });
  }

  function readFieldPatch(draft: FieldDraft, base: Task | undefined, form: HTMLFormElement) {
    if (form.querySelector<HTMLInputElement>('[data-card-field="due_at"]')?.validity.badInput) {
      setIssue({ field: 'due_at', message: 'date' });
      return null;
    }
    try {
      const patch = fieldPatch(draft, base);
      if (!patch) setIssue({ field: 'due_at', message: 'invalidDue' });
      return patch;
    } catch {
      setIssue({ field: 'due_at', message: 'date' });
      return null;
    }
  }

  function saveEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data || !edit || blocked || archived) return;
    let patch: Partial<Fields> | null = {};
    const results: { criterion_id: string; outcome: Outcome; note: string }[] = [];
    if (edit.kind === 'fields') {
      const invalid = fieldsIssue(edit.draft);
      if (invalid) { setIssue(invalid); return; }
      patch = readFieldPatch(edit.draft, edit.base, event.currentTarget);
      if (!patch) return;
    } else if (edit.kind === 'terms') {
      if (data.task.status === 'done') return;
      const invalid = termsIssue(edit.draft);
      if (invalid) { setIssue(invalid); return; }
    } else {
      if (data.task.status === 'review') return;
      for (const criterion of data.terms.criteria) {
        const answer = edit.answers[criterion.id];
        if (!answer?.outcome) {
          setIssue({ field: `outcome-${criterion.id}`, message: 'outcome' });
          return;
        }
        if (!answer.note.trim()) {
          setIssue({ field: `note-${criterion.id}`, message: 'note' });
          return;
        }
        results.push({ criterion_id: criterion.id, outcome: answer.outcome, note: answer.note.trim() });
      }
    }
    const key = { project_id: project.id, task_id: data.task.id };
    void mutate(async () => {
      let updated: Task;
      let terms = data.terms;
      switch (edit.kind) {
        case 'fields': {
          updated = patch && Object.keys(patch).length
            ? await api<Task>('task_update', { ...key, expected_version: edit.base.version, patch })
            : data.task;
          break;
        }
        case 'terms': {
          const result = await api<{ task: Task; terms: Terms }>('task_terms_set', {
            ...key, expected_version: edit.version, ...termsInput(edit.draft),
          });
          updated = result.task;
          terms = result.terms;
          break;
        }
        case 'review': {
          updated = await api<Task>('task_move', { ...key, expected_version: edit.version, status: 'review', results });
          break;
        }
      }
      setData(current => current && { ...current, task: updated, terms });
      setEdit(null);
      setIssue(null);
      setTargetStatus(null);
      setNotice(edit.kind === 'review' ? 'review' : 'saved');
      heading.current?.focus();
      await readCard(updated.id);
    });
  }

  function changeTask(operation: 'task_move' | 'task_archive', patch: { status: Status } | { archived: boolean }) {
    if (!task) return;
    void mutate(async () => {
      const updated = await api<Task>(operation, {
        project_id: project.id, task_id: task.id, expected_version: task.version, ...patch,
      });
      setData(current => current && { ...current, task: updated });
      setTargetStatus(null);
      setNotice(operation === 'task_archive' ? (updated.archived ? 'archived' : 'restored') : 'moved');
      await readCard(updated.id);
    });
  }

  function move() {
    if (!data || !targetStatus || targetStatus === data.task.status) return;
    if (targetStatus === 'review' && data.terms.criteria.length) {
      startReview(data);
    } else {
      changeTask('task_move', { status: targetStatus });
    }
  }

  function startReview(card: CardData) {
    selectTab('terms');
    startEdit({ kind: 'review', version: card.task.version, criteria: card.terms.criteria, answers: {} });
  }

  function startEdit(next: Edit) {
    setEdit(next);
    setIssue(null);
    setFailure(null);
    setNotice(null);
  }

  function cancelEdit() {
    setEdit(null);
    setIssue(null);
    setTargetStatus(null);
    setFailure(null);
    setNotice(null);
    heading.current?.focus();
  }

  function refreshNested() {
    if (cardId) void readCard(cardId);
    onChanged();
  }

  const blocked = busy || loading || Boolean(cardId && failure?.conflict);
  const reviewEdit = edit?.kind === 'review' ? edit : null;
  const creating = !cardId && !project.archived;
  const submitLabel = creating ? t('Create task', 'Создать задачу')
    : edit?.kind === 'terms' ? t('Save terms', 'Сохранить условия')
      : edit?.kind === 'review' ? t('Submit for review', 'Передать на проверку') : t('Save', 'Сохранить');
  const submitDisabled = blocked || archived
    || (edit?.kind === 'terms' && task?.status === 'done')
    || (edit?.kind === 'review' && task?.status === 'review');
  const panelAttrs = {
    role: 'tabpanel',
    id: `${id}-panel-${tab}`,
    'aria-labelledby': `${id}-tab-${tab}`,
    tabIndex: 0,
  };

  function clearFieldIssue(event: FormEvent<HTMLDivElement>) {
    if (event.target instanceof HTMLElement && event.target.dataset.cardField === issue?.field) setIssue(null);
  }

  function changeTerms(draft: TermsDraft, apply: (draft: TermsDraft) => void) {
    if (issue?.field.startsWith('criterion-') && !draft.criteria.some(item => `criterion-${item.key}` === issue.field)) {
      setIssue(null);
    }
    apply(draft);
  }

  return <div className="dialog-backdrop task-card-backdrop"
    onClick={event => { if (event.target === event.currentTarget && !mutationInProgress.current) onClose(); }}>
    <section ref={root} className="dialog task-card" role="dialog" aria-modal="true"
      aria-labelledby={`${id}-title`} onKeyDown={keyboard}>
      <header className="task-card-header">
        <div className="task-card-heading">
          <p className="task-card-project">{project.name}{task && <span>{t(` · Task #${task.number}`, ` · Задача #${task.number}`)}</span>}</p>
          <h2 id={`${id}-title`} ref={heading} tabIndex={-1} title={task?.title}>
            {task?.title ?? (cardId ? t('Task card', 'Карточка задачи') : t('New task', 'Новая задача'))}
          </h2>
          {task && <div className="task-card-state">
            <span className={`task-card-status task-card-status-${task.status}`}>{statuses[task.status]}</span>
            {archived && <span className="muted">{project.archived ? t('Project archived', 'Проект в архиве') : t('Archived', 'В архиве')}</span>}
          </div>}
        </div>
        <button type="button" className="btn task-card-close" aria-label={t('Close task card', 'Закрыть карточку')}
          onClick={onClose} disabled={busy}>×</button>
      </header>

      {data && <div className="task-card-tabs" role="tablist" aria-label={t('Task card sections', 'Разделы карточки')}
        onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocusedTab(null);
        }}>
        {tabOrder.map(key => <button type="button" role="tab" key={key}
          ref={element => { if (element) tabButtons.current[key] = element; else delete tabButtons.current[key]; }}
          id={`${id}-tab-${key}`} aria-controls={`${id}-panel-${key}`} aria-selected={tab === key}
          tabIndex={(edit ? tab : focusedTab ?? tab) === key ? 0 : -1}
          disabled={Boolean(edit) && tab !== key}
          onFocus={() => setFocusedTab(key)}
          onKeyDown={event => tabKeyboard(event, key)}
          onClick={() => selectTab(key)}>{tabs[key]}</button>)}
      </div>}

      <div className="task-card-body" ref={scrollArea} onChange={clearFieldIssue}>
        {failure && <div className="task-card-feedback error" role="alert">
          <p>{failure.conflict && t('Conflict: ', 'Конфликт: ')}{errorMessage(failure)}
            {failure.version !== undefined && t(` Current version: ${failure.version}.`, ` Текущая версия: ${failure.version}.`)}</p>
          {failure.conflict && cardId && <>
            {edit && <p>{t('Your changes are saved in the draft.', 'Ваши правки сохранены в черновике.')}</p>}
            <button className="btn" type="button" disabled={busy || loading}
              onClick={() => void readCard(cardId, true)}>{t('Refresh task card', 'Обновить карточку')}</button>
          </>}
        </div>}
        {loadError && <div className="task-card-feedback error" role="alert">
          <p>{errorMessage(loadError)}</p>
          <button className="btn" type="button" disabled={busy || loading}
            onClick={() => cardId && void readCard(cardId, Boolean(failure?.conflict))}>{t('Retry loading', 'Повторить загрузку')}</button>
        </div>}
        {notice && <p className="task-card-notice" role="status">{noticeMessages()[notice]}</p>}
        {cardId && !data && loading && <p className="muted" role="status">{t('Loading task card…', 'Загрузка карточки…')}</p>}

        {!cardId && (project.archived ? <p className="muted">{t('You cannot create tasks in an archived project.', 'В архивном проекте нельзя создавать задачи.')}</p> :
          <form className="task-card-form" id={formId} onSubmit={create} noValidate>
            <fieldset className="task-card-form" disabled={busy}>
              <legend className="task-card-visually-hidden">{t('New task fields', 'Поля новой задачи')}</legend>
              <TaskFields draft={fields} agents={projectAgents} onChange={setFields} validation={validation} />
              <div className="task-card-disclosure">
                <button type="button" className="task-card-disclosure-toggle"
                  aria-expanded={termsExpanded} aria-controls={`${id}-create-terms`}
                  aria-labelledby={`${id}-create-terms-label`} aria-describedby={`${id}-create-terms-hint`}
                  onClick={() => setTermsExpanded(!termsExpanded)}>
                  <span id={`${id}-create-terms-label`}>{t('Task terms', 'Условия работы')}</span>
                  <small id={`${id}-create-terms-hint`}>{initialTerms.criteria.length
                    ? t(`Acceptance criteria: ${initialTerms.criteria.length}`, `Критерии приёмки: ${initialTerms.criteria.length}`)
                    : t('Acceptance criteria and task scope', 'Критерии приёмки и границы задачи')}</small>
                  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none">
                    <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
                <div id={`${id}-create-terms`} className="task-card-disclosure-content" hidden={!termsExpanded}>
                  <div className="task-card-form">
                    <TermsFields draft={initialTerms} onChange={draft => changeTerms(draft, setInitialTerms)}
                      validation={validation} />
                  </div>
                </div>
              </div>
            </fieldset>
          </form>)}

        {data && tabOrder.filter(key => key !== tab).map(key =>
          <div key={key} role="tabpanel" id={`${id}-panel-${key}`} aria-labelledby={`${id}-tab-${key}`} hidden />)}
        {data && tab === 'overview' && <div {...panelAttrs}>
          {edit?.kind === 'fields' ? <form className="task-card-form" id={formId} onSubmit={saveEdit} noValidate>
            {notice && <details className="task-card-box">
              <summary>{t('Current task fields on the server', 'Актуальные поля на сервере')}</summary>
              <p><strong>{data.task.title}</strong></p>
              <RichText text={data.task.description} empty={t('No description.', 'Без описания.')} />
              <p>{assignee} · {priorities[data.task.priority]} · {displayDate(data.task.due_at)}</p>
            </details>}
            <fieldset className="task-card-form" disabled={busy}>
              <legend className="task-card-visually-hidden">{t('Edit task', 'Редактирование задачи')}</legend>
              <TaskFields draft={edit.draft} agents={projectAgents} onChange={draft => setEdit({ ...edit, draft })}
                validation={validation} />
            </fieldset>
          </form> : <div className="task-card-overview">
            <section className="task-card-description">
              <div className="task-card-section-heading">
                <h3>{t('Description', 'Описание')}</h3>
                {!archived && <button type="button" className="btn" disabled={blocked}
                  onClick={() => startEdit({ kind: 'fields', base: data.task, draft: fieldDraft(data.task) })}>
                  {t('Edit', 'Редактировать')}
                </button>}
              </div>
              <RichText text={data.task.description} empty={t('No description yet.', 'Описание пока не добавлено.')} />
            </section>
            <aside className="task-card-sidebar">
              <h3>{t('Task properties', 'Параметры задачи')}</h3>
              <dl>
                <div><dt>{t('Assignee', 'Исполнитель')}</dt><dd>{assignee}</dd></div>
                {data.latest_handoff && <div><dt>{t('Next step', 'Следующий шаг')}</dt><dd>{data.latest_handoff.next_step}</dd></div>}
                <div><dt>{t('Priority', 'Приоритет')}</dt><dd>{priorities[data.task.priority]}</dd></div>
                <div><dt>{t('Due date', 'Срок')}</dt><dd>{displayDate(data.task.due_at)}</dd></div>
                <div><dt>{t('Created by', 'Создал')}</dt><dd>{authorName(data.task.created_by)} · {displayDate(data.task.created_at)}</dd></div>
                <div><dt>{t('Updated', 'Обновлена')}</dt><dd>{displayDate(data.task.updated_at)} · {t(`Version ${data.task.version}`, `Версия ${data.task.version}`)}</dd></div>
              </dl>
              {!archived && <div className="task-card-status-controls">
                <label className="task-card-field">{t('Status', 'Статус')}
                  <select className="field" disabled={busy} value={targetStatus ?? data.task.status}
                    onChange={event => setTargetStatus(event.target.value as Status)}>
                    {Object.entries(statuses).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
                  </select>
                </label>
                <button type="button" className="btn" disabled={!targetStatus || targetStatus === data.task.status || blocked}
                  onClick={move}>{targetStatus === 'review'
                    ? t('Submit for review', 'Передать на проверку') : t('Change status', 'Изменить статус')}</button>
              </div>}
              {!project.archived && <button type="button" className={`btn${data.task.archived ? '' : ' danger'}`}
                disabled={blocked} onClick={() => changeTask('task_archive', { archived: !data.task.archived })}>
                {data.task.archived ? t('Restore', 'Восстановить') : t('Archive', 'В архив')}
              </button>}
            </aside>
          </div>}
        </div>}

        {data && tab === 'terms' && <div className="task-card-form" {...panelAttrs}>
          {!reviewEdit && <section className="task-card-box task-card-form">
            <div className="task-card-section-heading">
              <h3>{t('Task terms', 'Условия работы')}</h3>
              {!edit && !archived && data.task.status !== 'done' && <button type="button" className="btn"
                disabled={blocked} onClick={() => startEdit({
                  kind: 'terms', version: data.task.version, base: data.terms, draft: draftTerms(data.terms),
                })}>{t('Edit terms', 'Редактировать условия')}</button>}
            </div>
            <p className="muted task-card-revision">{t(`Revision ${data.terms.revision}`, `Редакция ${data.terms.revision}`)}
              {data.terms.locked_by_admin && <span>{t('Locked by an administrator', 'Защищены администратором')}</span>}
            </p>
            {edit?.kind === 'terms' ? <form className="task-card-form" id={formId} onSubmit={saveEdit} noValidate>
              {notice && <details className="task-card-box">
                <summary>{t('Current terms on the server', 'Актуальные условия на сервере')}</summary>
                <CurrentTerms terms={data.terms} />
              </details>}
              <fieldset className="task-card-form" disabled={busy}>
                <legend className="task-card-visually-hidden">{t('Edit terms', 'Редактирование условий')}</legend>
                <TermsFields draft={edit.draft}
                  onChange={draft => changeTerms(draft, next => setEdit({ ...edit, draft: next }))}
                  validation={validation} />
              </fieldset>
            </form> : <CurrentTerms terms={data.terms} />}
          </section>}
          {reviewEdit && <form className="task-card-form" id={formId} onSubmit={saveEdit} noValidate>
            <h3 className="task-card-review-heading" tabIndex={-1}>{t('Review results', 'Результаты проверки')}</h3>
            <p className="muted">{t('Select a result for each criterion and explain what you checked or why you skipped it.',
              'Укажите результат по каждому критерию и опишите, что проверили или почему пропустили проверку.')}</p>
            {data.terms.out_of_scope && <details className="task-card-box">
              <summary>{t('Out of scope', 'Вне задачи')}</summary>
              <RichText text={data.terms.out_of_scope} empty="" />
            </details>}
            <fieldset className="task-card-form" disabled={busy}>
              <legend className="task-card-visually-hidden">{t('Results by criterion', 'Результаты по критериям')}</legend>
              {reviewEdit.criteria.map((criterion, index) => {
                const answer = reviewEdit.answers[criterion.id] ?? noAnswer;
                const update = (next: Answer) => setEdit({
                  ...reviewEdit, answers: { ...reviewEdit.answers, [criterion.id]: next },
                });
                return <div key={criterion.id} className="task-card-review-item">
                  <h4>{index + 1}. {criterion.text}</h4>
                  <div className="task-card-field">
                    <label htmlFor={`${id}-outcome-${criterion.id}`}>{t('Result', 'Результат')}</label>
                    <select className="field" id={`${id}-outcome-${criterion.id}`}
                      value={answer.outcome} required
                      {...fieldAttrs(`outcome-${criterion.id}`, validation)}
                      onChange={event => update({ ...answer, outcome: event.target.value as Answer['outcome'] })}>
                      <option value="">{t('Select a result', 'Выберите результат')}</option>
                      {Object.entries(outcomes).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
                    </select>
                    <FieldMessage field={`outcome-${criterion.id}`} {...validation} />
                  </div>
                  <div className="task-card-field">
                    <label htmlFor={`${id}-note-${criterion.id}`}>{t('Explanation', 'Пояснение')}</label>
                    <textarea className="field" id={`${id}-note-${criterion.id}`} rows={2} value={answer.note} required
                      maxLength={2000}
                      {...fieldAttrs(`note-${criterion.id}`, validation)}
                      onChange={event => update({ ...answer, note: event.target.value })} />
                    <FieldMessage field={`note-${criterion.id}`} {...validation} />
                  </div>
                </div>;
              })}
            </fieldset>
            {data.task.status === 'review' && <p className="task-card-warning">
              {t('The task is already in review. Move it back to In progress before submitting a new report.',
                'Задача уже на проверке. Чтобы отправить новый отчёт, сначала верните её в работу.')}
            </p>}
          </form>}
          {!reviewEdit && data.latest_review && <ReviewSnapshot review={data.latest_review} revision={data.terms.revision}
            authorName={authorName} />}
        </div>}

        {data && tab === 'collaboration' && <div {...panelAttrs}>
          <Collaboration project={project} agents={agents} task={data.task} files={data.files} onRefresh={refreshNested} />
        </div>}
        {data && tab === 'context' && <div {...panelAttrs}>
          <ContextPanel project={project} data={data} onRefresh={refreshNested} />
        </div>}
      </div>
      {(creating || edit) && <footer className="task-card-footer">
        {creating && <p className="muted">{t('You can add attachments after creating the task.', 'Вложения можно добавить после создания задачи.')}</p>}
        <div className="task-card-actions">
          <button type="button" className="btn" onClick={creating ? onClose : cancelEdit} disabled={busy}>{t('Cancel', 'Отмена')}</button>
          <button type="submit" form={formId} className="btn primary" disabled={submitDisabled}>{submitLabel}</button>
        </div>
      </footer>}
    </section>
  </div>;
}

function CurrentTerms({ terms }: { terms: Terms }) {
  return <>
    <h4>{t('Acceptance criteria', 'Критерии приёмки')}</h4>
    {terms.criteria.length ? <ol className="task-card-criteria">
      {terms.criteria.map(criterion => <li key={criterion.id}>{criterion.text}</li>)}
    </ol> : <p className="muted">{t('No criteria yet.', 'Критериев пока нет.')}</p>}
    <div className="task-card-scope">
      <h4>{t('Out of scope', 'Вне задачи')}</h4>
      <RichText text={terms.out_of_scope} empty={t('Scope is not specified.', 'Границы не указаны.')} />
    </div>
  </>;
}
