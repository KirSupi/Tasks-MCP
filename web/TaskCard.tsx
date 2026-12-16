import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ComponentProps, FormEvent, KeyboardEvent, RefObject } from 'react';
import { Archive, ArchiveRestore, CalendarDays, Check, ChevronDown, Ellipsis, Flag, Pencil, X } from 'lucide-react';
import Markdown from 'react-markdown';
import type { BoardColumn, BoardStatuses, Person, Principal, ProjectAccess, TaskStatus } from '../src/contracts.js';
import { api, ApiError, fromLocal, toLocal, uuid } from './api.js';
import type { Project } from './api.js';
import { AssigneeMark, AssigneePicker, assigneeName, participantName, type Participant } from './AssigneePicker.js';
import { behaviorLabel, columnLabel, ColumnIcon } from './board-statuses.js';
import { useChangeTarget } from './ChangeTarget.js';
import Collaboration from './Collaboration.js';
import type { PanelChanges } from './Collaboration.js';
import ContextPanel from './ContextPanel.js';
import { Button } from './components/ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './components/ui/dialog.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './components/ui/dropdown-menu.js';
import { Input } from './components/ui/input.js';
import { ProjectMark } from './components/ui/project-mark.js';
import { Sheet, SheetContent, SheetTitle } from './components/ui/sheet.js';
import { language, locale, t, useLanguage } from './i18n.js';
import './card.css';

export type TaskNavigationGuard = (proceed: () => void, cancel?: () => void) => void;

type Props = {
  project: Project;
  identity: Person;
  access?: ProjectAccess;
  taskId: string | null;
  requestedTransition?: BoardColumn;
  settings?: BoardStatuses;
  settingsFailure?: unknown;
  onReloadColumns: () => void;
  navigationGuard: RefObject<TaskNavigationGuard | null>;
  onClose: () => void;
  onChanged: () => void;
};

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
type Author = Principal;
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
  status: TaskStatus;
  column_id?: string;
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
  | { kind: 'review'; version: number; columnId: string; criteria: Criterion[]; answers: Record<string, Answer> };

const emptyFields: FieldDraft = { title: '', description: '', priority: 'normal', assignee_id: '', due_at: '' };
const noTerms: TermsDraft = { criteria: [], out_of_scope: '' };
const noAnswer: Answer = { outcome: '', note: '' };

function fieldsChanged(draft: FieldDraft, base: FieldDraft) {
  return (Object.keys(base) as (keyof FieldDraft)[]).some(field => draft[field] !== base[field]);
}

function termsChanged(draft: TermsDraft, base: TermsDraft) {
  return draft.out_of_scope !== base.out_of_scope || draft.criteria.length !== base.criteria.length
    || draft.criteria.some((criterion, index) =>
      criterion.id !== base.criteria[index].id || criterion.text !== base.criteria[index].text);
}

function editChanged(edit: Edit | null) {
  if (!edit) return false;
  if (edit.kind === 'fields') return fieldsChanged(edit.draft, fieldDraft(edit.base));
  if (edit.kind === 'terms') return termsChanged(edit.draft, draftTerms(edit.base));
  return Object.values(edit.answers).some(({ outcome, note }) => outcome !== '' || note !== '');
}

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
    return { ...edit, version: latest.task.version, criteria, answers };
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

function TaskFields({ draft, participants, identity, assign, busy, onChange, validation }: {
  draft: FieldDraft;
  participants: Participant[];
  identity: Person;
  assign: boolean;
  busy: boolean;
  onChange: (draft: FieldDraft) => void;
  validation: Validation;
}) {
  const descriptionId = useId();
  const hintId = `${descriptionId}-hint`;
  return <>
    <div className="task-card-field task-card-title-field">
      <label htmlFor={`${descriptionId}-title`}>{t('Title', 'Заголовок')}</label>
      <Input id={`${descriptionId}-title`} value={draft.title} required maxLength={200}
        {...fieldAttrs('title', validation)}
        onChange={event => onChange({ ...draft, title: event.target.value })} />
      <FieldMessage field="title" {...validation} />
    </div>
    <div className="task-card-field task-card-edit-description">
      <label htmlFor={descriptionId}>{t('Description', 'Описание')}</label>
      <textarea className="ui-input task-card-grow" id={descriptionId} rows={3} value={draft.description} maxLength={65_536}
        placeholder={t('Add a description…', 'Добавьте описание…')}
        {...fieldAttrs('description', validation, hintId)}
        onChange={event => onChange({ ...draft, description: event.target.value })} />
      <FieldMessage field="description" {...validation} />
      <small id={hintId} className="muted">{t('Markdown is supported.', 'Поддерживается Markdown.')}</small>
    </div>
    <div className="task-card-sidebar task-card-edit-properties">
      <h3>{t('Properties', 'Параметры')}</h3>
      <div className="task-card-fields-grid">
         <div className="task-card-field">{t('Assignee', 'Исполнитель')}
           {assign ? <AssigneePicker label={t('Assignee', 'Исполнитель')} identity={identity} participants={participants}
             disabled={busy} value={draft.assignee_id || null} onChange={id => onChange({ ...draft, assignee_id: id ?? '' })}/>
             : <span className="muted">{assigneeName(draft.assignee_id, participants)}</span>}
         </div>
        <label className="task-card-field">{t('Priority', 'Приоритет')}
          <select className="ui-input" value={draft.priority}
            onChange={event => onChange({ ...draft, priority: event.target.value as Priority })}>
            {Object.entries(priorityLabels()).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <div className="task-card-field">
          <label htmlFor={`${descriptionId}-due`}>{t('Due date', 'Срок')}</label>
          <Input id={`${descriptionId}-due`} type="datetime-local" value={draft.due_at}
            {...fieldAttrs('due_at', validation)}
            onChange={event => onChange({ ...draft, due_at: event.target.value })} />
          <FieldMessage field="due_at" {...validation} />
        </div>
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
      <Button variant="outline" disabled={draft.criteria.length >= 50}
        onClick={() => {
          const key = uuid();
          addedCriterion.current = key;
          onChange({ ...draft, criteria: [...draft.criteria, { key, text: '' }] });
        }}>
        {t('+ Add criterion', '+ Добавить критерий')}
      </Button>
    </div>
    {draft.criteria.length > 0 && <div className="task-card-form" ref={fields}>
      {draft.criteria.map((criterion, index) => {
        const field = `criterion-${criterion.key}`;
        return <div key={criterion.key} className="task-card-criterion-editor">
          <div className="task-card-field">
            <label htmlFor={`${id}-${field}`}>{t(`Criterion ${index + 1}`, `Критерий ${index + 1}`)}</label>
            <textarea className="ui-input task-card-grow" id={`${id}-${field}`} rows={2} value={criterion.text} required maxLength={1000}
              {...fieldAttrs(field, validation)}
              onChange={event => onChange({
                ...draft,
                criteria: draft.criteria.map(item => item.key === criterion.key ? { ...item, text: event.target.value } : item),
              })} />
            <FieldMessage field={field} {...validation} />
          </div>
          <Button variant="ghost" aria-label={t(`Remove criterion ${index + 1}`, `Удалить критерий ${index + 1}`)}
            onClick={() => onChange({ ...draft, criteria: draft.criteria.filter(item => item.key !== criterion.key) })}>
            {t('Remove', 'Удалить')}
          </Button>
        </div>;
      })}
    </div>}
    <label className="task-card-field">{t('Out of scope', 'Вне задачи')}
      <textarea className="ui-input task-card-grow" rows={2} value={draft.out_of_scope} maxLength={4000}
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

function displayDate(value: string | null, compact = false) {
  if (!value) return t('Not set', 'Не задан');
  const local = toLocal(value);
  // toLocal already applies the configured time zone.
  return !compact && language() === 'ru' ? local.replace('T', ' ')
    : new Date(`${local}Z`).toLocaleString(locale(), {
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
      hourCycle: compact ? 'h23' : undefined,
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

function TaskCardDialog({ project, identity, access, taskId, requestedTransition, settings, settingsFailure, onReloadColumns,
  navigationGuard, onClose, onChanged }: Props) {
  useLanguage();
  const target = useChangeTarget();
  const [cardId, setCardId] = useState(taskId);
  const [data, setData] = useState<CardData | null>(null);
  const [tab, setTab] = useState<Tab>(() => (target ? changeTabs.get(target.kind) : undefined) ?? 'overview');
  const [visitedTabs, setVisitedTabs] = useState(() => new Set<Tab>([tab]));
  const [focusedTab, setFocusedTab] = useState<Tab | null>(null);
  const [fields, setFields] = useState(emptyFields);
  const [initialTerms, setInitialTerms] = useState(noTerms);
  const [termsExpanded, setTermsExpanded] = useState(false);
  const [issue, setIssue] = useState<FieldIssue | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [targetColumnId, setTargetColumnId] = useState<string | null>(null);
  const [failure, setFailure] = useState<ReturnType<typeof errorInfo> | null>(null);
  const [loadError, setLoadError] = useState<ReturnType<typeof errorInfo> | null>(null);
  const [notice, setNotice] = useState<keyof ReturnType<typeof noticeMessages> | null>(null);
  const [loading, setLoading] = useState(Boolean(cardId));
  const [busy, setBusy] = useState(false);
  const [panelsBusy, setPanelsBusy] = useState(false);
  const [nestedDrafts, setNestedDrafts] = useState<Record<string, boolean>>({});
  const [discard, setDiscard] = useState<{ proceed: () => void; cancel?: () => void } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const origin = useRef(document.activeElement);
  const resumeFocus = useRef<HTMLElement | null>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const scrollArea = useRef<HTMLDivElement>(null);
  const tabButtons = useRef<Partial<Record<Tab, HTMLButtonElement>>>({});
  const id = useId();
  const formId = `${id}-form`;
  const validation = { issue, issueId: `${id}-issue` };
  const requestSequence = useRef(0);
  const pendingReview = useRef(requestedTransition);
  const mutationInProgress = useRef(false);
  const pendingPanelMutations = useRef(0);
  const createAttempt = useRef<{ payload: string; id: string } | null>(null);
  const editKind = edit?.kind;
  const participants = access?.participants ?? [];
  const capabilities = access?.capabilities;
  const task = data?.task;
  const archived = project.archived || Boolean(task?.archived);
  const writable = !archived && !!capabilities && (task?.status !== 'done' || capabilities.approve_tasks);
  const canAssign = writable && !!capabilities?.assign_tasks;
  const canEditTerms = writable && task?.status !== 'done' && (!data?.terms.locked_by_admin || capabilities?.edit_protected_terms);
  const columns = settings?.columns.filter(column => column.enabled) ?? [];
  const currentColumnId = task?.column_id ?? task?.status;
  const destinations = columns.filter(column => column.id === currentColumnId || capabilities?.approve_tasks || column.status !== 'done');
  const currentColumn = settings?.columns.find(column => column.id === currentColumnId);
  const destination = writable ? destinations.find(column => column.id === targetColumnId && column.id !== currentColumnId) : undefined;
  const nameOf = (column: BoardColumn) => columnLabel(column, settings?.defaults ?? []);
  const priorities = priorityLabels();
  const outcomes = outcomeLabels();
  const tabs = tabLabels();
  const knownActors = [...new Map([...(access?.authors ?? []), ...participants].map(actor => [actor.id, actor])).values()];
  const authorName = (author: Author) => {
    const entry = knownActors.find(actor => actor.id === author.id);
    if (entry) return participantName(entry, knownActors);
    if (author.id === identity.id) return identity.name;
    const id = author.id.slice(0, 8);
    return author.role === 'agent' ? t(`Agent ${id}`, `Агент ${id}`) : t(`Person ${id}`, `Человек ${id}`);
  };
  const assignee = assigneeName(task?.assignee_id, participants);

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
        const requested = pendingReview.current;
        pendingReview.current = undefined;
        if (!project.archived && !latest.task.archived) {
          if (latest.task.status !== 'review' && latest.terms.criteria.length) startReview(latest, requested.id);
          else setTargetColumnId(requested.id);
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
    if (editKind === 'review') root.current?.querySelector<HTMLElement>('.task-card-review-heading')?.focus();
    else if (editKind) root.current?.querySelector<HTMLElement>('form.task-card-form fieldset .ui-input')?.focus();
  }, [editKind]);

  useEffect(() => {
    if (issue) root.current?.querySelector<HTMLElement>(`[data-card-field="${issue.field}"]`)?.focus();
  }, [issue]);

  function selectTab(next: Tab) {
    if (next !== tab && scrollArea.current) scrollArea.current.scrollTop = 0;
    setTab(next);
    setVisitedTabs(current => current.has(next) ? current : new Set([...current, next]));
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

  const reportDraft = useCallback((section: string, dirty: boolean) => {
    setNestedDrafts(current => current[section] === dirty ? current : { ...current, [section]: dirty });
  }, []);
  const reportPending: PanelChanges['onPendingChange'] = useCallback(delta => {
    pendingPanelMutations.current += delta;
    setPanelsBusy(pendingPanelMutations.current > 0);
  }, []);
  const taskDirty = cardId
    ? editChanged(edit) || Boolean(destination)
    : fieldsChanged(fields, emptyFields) || termsChanged(initialTerms, noTerms);

  function requestDiscard(proceed: () => void, cancel?: () => void, scope = 'card') {
    if (mutationInProgress.current || pendingPanelMutations.current > 0) { cancel?.(); return; }
    const partialDate = root.current?.querySelector<HTMLInputElement>('[data-card-field="due_at"]')?.validity.badInput;
    const dirty = scope === 'edit' ? editChanged(edit) : taskDirty || Object.values(nestedDrafts).some(Boolean);
    if (!dirty && !partialDate) { proceed(); return; }
    if (!discard && document.activeElement instanceof HTMLElement) resumeFocus.current = document.activeElement;
    setDiscard({ proceed, cancel });
  }

  useEffect(() => {
    navigationGuard.current = requestDiscard;
    return () => { navigationGuard.current = null; };
  });

  function dismissDiscard(confirmed: boolean) {
    if (!discard) return;
    setDiscard(null);
    if (confirmed) {
      resumeFocus.current = null;
      discard.proceed();
    } else {
      discard.cancel?.();
    }
  }

  async function mutate(operation: () => Promise<void>) {
    if (mutationInProgress.current || pendingPanelMutations.current > 0) return;
    mutationInProgress.current = true;
    setBusy(true);
    setFailure(null);
    setNotice(null);
    const requestLanguage = language();
    try {
      await operation();
      onChanged();
    } catch (error) {
      if (error instanceof ApiError && error.details.field === 'column_id') onReloadColumns();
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
    if (!data || !edit || blocked || !writable) return;
    let patch: Partial<Fields> | null = {};
    const results: { criterion_id: string; outcome: Outcome; note: string }[] = [];
    if (edit.kind === 'fields') {
      const invalid = fieldsIssue(edit.draft);
      if (invalid) { setIssue(invalid); return; }
      patch = readFieldPatch(edit.draft, edit.base, event.currentTarget);
      if (!patch) return;
    } else if (edit.kind === 'terms') {
      if (!canEditTerms) return;
      const invalid = termsIssue(edit.draft);
      if (invalid) { setIssue(invalid); return; }
    } else {
      if (data.task.status === 'review' || !reviewColumn) return;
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
          updated = await api<Task>('task_move', {
            ...key, expected_version: edit.version, status: 'review', column_id: edit.columnId, results,
          });
          break;
        }
      }
      setData(current => current && { ...current, task: updated, terms });
      if (edit.kind === 'review') setTargetColumnId(null);
      setEdit(null);
      setIssue(null);
      setNotice(edit.kind === 'review' ? 'review' : 'saved');
      heading.current?.focus();
      await readCard(updated.id);
    });
  }

  function changeTask(operation: 'task_move' | 'task_archive', patch: { status: TaskStatus; column_id: string } | { archived: boolean }) {
    if (!task) return;
    void mutate(async () => {
      const updated = await api<Task>(operation, {
        project_id: project.id, task_id: task.id, expected_version: task.version, ...patch,
      });
      setData(current => current && { ...current, task: updated });
      if (operation === 'task_move') setTargetColumnId(null);
      setNotice(operation === 'task_archive' ? (updated.archived ? 'archived' : 'restored') : 'moved');
      await readCard(updated.id);
    });
  }

  function assignTask(id: string | null) {
    if (!task || !canAssign || blocked) return;
    void mutate(async () => {
      const updated = await api<Task>('task_update', {
        project_id: project.id, task_id: task.id, expected_version: task.version, patch: { assignee_id: id },
      });
      setData(current => current && { ...current, task: updated });
      setNotice('saved');
      await readCard(task.id);
    });
  }

  function move() {
    if (!data || !destination) return;
    if (destination.status === 'review' && data.task.status !== 'review' && data.terms.criteria.length) {
      startReview(data, destination.id);
    } else {
      changeTask('task_move', { status: destination.status, column_id: destination.id });
    }
  }

  function startReview(card: CardData, columnId: string) {
    selectTab('terms');
    setTargetColumnId(null);
    startEdit({ kind: 'review', columnId, version: card.task.version, criteria: card.terms.criteria, answers: {} });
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
    setFailure(null);
    setNotice(null);
    heading.current?.focus();
  }

  function refreshNested() {
    if (cardId) void readCard(cardId);
    onChanged();
  }

  const dismissBlocked = busy || panelsBusy;
  const blocked = dismissBlocked || loading || Boolean(cardId && failure?.conflict);
  const panelChanges = { onRefresh: refreshNested, onDraftChange: reportDraft, onPendingChange: reportPending };
  const reviewEdit = edit?.kind === 'review' ? edit : null;
  const reviewColumn = columns.find(column => column.id === reviewEdit?.columnId);
  const creating = !cardId && !project.archived;
  const submitLabel = creating ? t('Create task', 'Создать задачу')
    : edit?.kind === 'terms' ? t('Save terms', 'Сохранить условия')
      : edit?.kind === 'review' ? t('Submit for review', 'Передать на проверку') : t('Save', 'Сохранить');
   const submitDisabled = blocked || archived || (!creating && !writable)
     || (edit?.kind === 'terms' && !canEditTerms)
    || (edit?.kind === 'review' && (task?.status === 'review' || !reviewColumn));
  const overview = tab === 'overview';
  const showOverview = overview && edit?.kind !== 'fields';
  const startFieldEdit = () => {
    if (!task) return;
    selectTab('overview');
    startEdit({ kind: 'fields', base: task, draft: fieldDraft(task) });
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

  return <Sheet open onOpenChange={open => { if (!open) requestDiscard(onClose); }}>
    <SheetContent ref={root} className="task-card" overlayClassName="task-card-overlay" aria-modal="true"
      aria-describedby={undefined}
      onPointerDownOutside={event => {
        event.preventDefault();
        const pointer = event.detail.originalEvent;
        if (pointer.button === 0 && !pointer.ctrlKey) requestDiscard(onClose);
      }}
      onOpenAutoFocus={event => { event.preventDefault(); heading.current?.focus(); }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (origin.current instanceof HTMLElement && origin.current.isConnected && origin.current !== document.body) {
          origin.current.focus();
        } else {
          document.getElementById('main-content')?.focus();
        }
      }}>
      <header className="task-card-header">
        <ProjectMark />
        <strong className="task-card-project" title={project.name}>{project.name}</strong>
        <span className="muted" aria-hidden="true">/</span>
        <span className="task-card-number">{task ? `#${task.number}` : !cardId ? t('New task', 'Новая задача') : '…'}</span>
        <div className="task-card-header-actions">
           {task && !project.archived && capabilities?.archive_tasks && <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label={t('Task actions', 'Действия с задачей')} disabled={Boolean(edit)}>
                <Ellipsis aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={blocked} onSelect={() => changeTask('task_archive', { archived: !task.archived })}>
                {task.archived ? <ArchiveRestore aria-hidden="true" /> : <Archive aria-hidden="true" />}
                {task.archived ? t('Restore', 'Восстановить') : t('Archive', 'В архив')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>}
          <Button variant="ghost" size="icon" aria-label={t('Close task card', 'Закрыть карточку')}
            onClick={() => requestDiscard(onClose)} disabled={dismissBlocked}><X aria-hidden="true" /></Button>
        </div>
      </header>

      <div className="task-card-body" ref={scrollArea} onChange={clearFieldIssue}>
        <SheetTitle ref={heading} tabIndex={-1} className="task-card-title">
          {task?.title ?? (cardId ? t('Task card', 'Карточка задачи') : t('New task', 'Новая задача'))}
        </SheetTitle>
        {archived && <p className="task-card-archived muted">{project.archived ? t('Project archived', 'Проект в архиве') : t('Archived', 'В архиве')}</p>}
        {data && <div className="task-card-tabs" role="tablist" aria-label={t('Task card sections', 'Разделы карточки')}
          onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) setFocusedTab(null);
          }}>
          {tabOrder.map(key => <Button variant="ghost" role="tab" key={key}
            ref={element => { if (element) tabButtons.current[key] = element; else delete tabButtons.current[key]; }}
            id={`${id}-tab-${key}`} aria-controls={`${id}-panel-${key}`} aria-selected={tab === key}
            tabIndex={(edit ? tab : focusedTab ?? tab) === key ? 0 : -1}
            disabled={Boolean(edit) && tab !== key}
            onFocus={() => setFocusedTab(key)}
            onKeyDown={event => tabKeyboard(event, key)}
            onClick={() => selectTab(key)}>{tabs[key]}</Button>)}
        </div>}
        {failure && <div className="task-card-feedback error" role="alert">
          <p>{failure.conflict && t('Conflict: ', 'Конфликт: ')}{errorMessage(failure)}
            {failure.version !== undefined && t(` Current version: ${failure.version}.`, ` Текущая версия: ${failure.version}.`)}</p>
          {failure.conflict && cardId && <>
            {edit && <p>{t('Your changes are saved in the draft.', 'Ваши правки сохранены в черновике.')}</p>}
            <Button variant="outline" disabled={busy || loading}
              onClick={() => void readCard(cardId, true)}>{t('Refresh task card', 'Обновить карточку')}</Button>
          </>}
        </div>}
        {loadError && <div className="task-card-feedback error" role="alert">
          <p>{errorMessage(loadError)}</p>
          <Button variant="outline" disabled={busy || loading}
            onClick={() => cardId && void readCard(cardId, Boolean(failure?.conflict))}>{t('Retry loading', 'Повторить загрузку')}</Button>
        </div>}
        {notice && <p className="task-card-notice" role="status">{noticeMessages()[notice]}</p>}
        {settingsFailure != null && <div className="task-card-feedback error" role="alert">
          <p>{t('Could not load board columns.', 'Не удалось загрузить колонки доски.')}</p>
          <Button variant="outline" onClick={onReloadColumns}>{t('Reload columns', 'Обновить колонки')}</Button>
        </div>}
        {reviewEdit && settings && !reviewColumn && <p className="task-card-warning" role="alert">
          {t('The selected review column is unavailable. Cancel this submission and choose another column.',
            'Выбранная колонка проверки недоступна. Отмените отправку и выберите другую колонку.')}
        </p>}
        {cardId && !data && loading && <p className="muted" role="status">{t('Loading task card…', 'Загрузка карточки…')}</p>}

        {!cardId && (project.archived ? <p className="muted">{t('You cannot create tasks in an archived project.', 'В архивном проекте нельзя создавать задачи.')}</p> :
          <form className="task-card-form" id={formId} onSubmit={create} noValidate>
            <fieldset className="task-card-edit-grid" disabled={busy}>
              <legend className="task-card-visually-hidden">{t('New task fields', 'Поля новой задачи')}</legend>
               <TaskFields draft={fields} identity={identity} participants={participants} assign={canAssign}
                 busy={busy} onChange={setFields} validation={validation} />
              <div className="task-card-disclosure">
                <button type="button" className="task-card-disclosure-toggle"
                  aria-expanded={termsExpanded} aria-controls={`${id}-create-terms`}
                  aria-labelledby={`${id}-create-terms-label`} aria-describedby={`${id}-create-terms-hint`}
                  onClick={() => setTermsExpanded(!termsExpanded)}>
                  <span id={`${id}-create-terms-label`}>{t('Task terms', 'Условия работы')}</span>
                  <small id={`${id}-create-terms-hint`}>{initialTerms.criteria.length
                    ? t(`Acceptance criteria: ${initialTerms.criteria.length}`, `Критерии приёмки: ${initialTerms.criteria.length}`)
                    : t('Acceptance criteria and task scope', 'Критерии приёмки и границы задачи')}</small>
                   <ChevronDown size={14} aria-hidden="true" />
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
        {data && <div role="tabpanel" id={`${id}-panel-${tab}`} aria-labelledby={`${id}-tab-${tab}`} tabIndex={0}
          className={showOverview ? 'task-card-overview' : undefined}>
          {showOverview && <aside className="task-card-sidebar">
            <h3>{t('Properties', 'Параметры')}</h3>
            <dl className="task-card-properties">
              <div>
                <dt>
                   {!writable ? t('Status', 'Статус') : <label htmlFor={`${id}-status`}>{t('Status', 'Статус')}</label>}
                </dt>
                <dd>
                   {!writable ? <span className={`task-card-property task-card-status-${data.task.status}`}>
                     {currentColumn && <ColumnIcon icon={currentColumn.icon} color={currentColumn.color} />}
                     <span>{currentColumn ? nameOf(currentColumn) : behaviorLabel(data.task.status)}</span>
                   </span> : <select id={`${id}-status`} className="ui-input" disabled={busy || !settings}
                     value={destination?.id ?? currentColumnId} onChange={event => setTargetColumnId(event.target.value)}>
                     {!columns.some(column => column.id === currentColumnId) && <option value={currentColumnId}>
                       {currentColumn ? nameOf(currentColumn) : behaviorLabel(data.task.status)}
                     </option>}
                      {destinations.map(column => <option key={column.id} value={column.id}>{nameOf(column)}</option>)}
                  </select>}
                </dd>
              </div>
               <div><dt>{t('Assignee', 'Исполнитель')}</dt><dd className="task-card-property">
                 {canAssign ? <AssigneePicker value={data.task.assignee_id} participants={participants} identity={identity}
                   disabled={blocked} label={t('Assignee', 'Исполнитель')} onChange={assignTask}/>
                   : <><AssigneeMark participant={participants.find(actor => actor.id === task?.assignee_id)}/>{assignee}</>}
               </dd></div>
              <div><dt>{t('Priority', 'Приоритет')}</dt><dd className="task-card-property"><Flag aria-hidden="true" />{priorities[data.task.priority]}</dd></div>
              <div><dt>{t('Due date', 'Срок')}</dt><dd className="task-card-property task-card-due"><CalendarDays aria-hidden="true" />
                {data.task.due_at ? <time dateTime={data.task.due_at}>{displayDate(data.task.due_at, true)}</time> : displayDate(null)}
              </dd></div>
            </dl>
             {!archived && destination && <Button variant="outline" disabled={blocked}
               onClick={move}>{destination.status === 'review' && data.task.status !== 'review'
                ? t('Submit for review', 'Передать на проверку') : t('Change status', 'Изменить статус')}</Button>}
            <details className="task-card-metadata">
              <summary>{t('Task metadata', 'Сведения о задаче')}</summary>
              <dl>
                {data.latest_handoff && <div><dt>{t('Next step', 'Следующий шаг')}</dt><dd>{data.latest_handoff.next_step}</dd></div>}
                <div><dt>{t('Created by', 'Создал')}</dt><dd>{authorName(data.task.created_by)} · {displayDate(data.task.created_at)}</dd></div>
                <div><dt>{t('Updated', 'Обновлена')}</dt><dd>{displayDate(data.task.updated_at)} · {t(`Version ${data.task.version}`, `Версия ${data.task.version}`)}</dd></div>
              </dl>
            </details>
          </aside>}
          <div className="task-card-main">
            {edit?.kind === 'fields' && <form className="task-card-form" id={formId} onSubmit={saveEdit} noValidate>
              {notice && <details className="task-card-box">
                <summary>{t('Current task fields on the server', 'Актуальные поля на сервере')}</summary>
                <p><strong>{data.task.title}</strong></p>
                <RichText text={data.task.description} empty={t('No description.', 'Без описания.')} />
                <p>{assignee} · {priorities[data.task.priority]} · {displayDate(data.task.due_at)}</p>
              </details>}
              <fieldset className="task-card-edit-grid" disabled={busy}>
                <legend className="task-card-visually-hidden">{t('Edit task', 'Редактирование задачи')}</legend>
                 <TaskFields draft={edit.draft} identity={identity} participants={participants} assign={canAssign}
                   busy={busy} onChange={draft => setEdit({ ...edit, draft })}
                  validation={validation} />
              </fieldset>
            </form>}
            {showOverview && <>
              <section className="task-card-description">
                <h3>{t('Description', 'Описание')}</h3>
                <div className="task-card-description-surface">
                  <RichText text={data.task.description} empty={t('No description yet.', 'Описание пока не добавлено.')} />
                </div>
              </section>
              <section className="task-card-terms-preview">
                <h3>{t('Acceptance criteria', 'Критерии приёмки')}</h3>
                <CriteriaList criteria={data.terms.criteria} />
                <Button variant="outline" onClick={() => {
                  selectTab('terms');
                  tabButtons.current.terms?.focus({ preventScroll: true });
                }}>{t('View terms', 'Открыть условия')}</Button>
              </section>
            </>}

            {tab === 'terms' && <div className="task-card-form">
              {!reviewEdit && <section className="task-card-box task-card-form">
                <div className="task-card-section-heading">
                  <h3>{t('Task terms', 'Условия работы')}</h3>
                   {!edit && canEditTerms && <Button variant="outline"
                    disabled={blocked} onClick={() => startEdit({
                      kind: 'terms', version: data.task.version, base: data.terms, draft: draftTerms(data.terms),
                    })}>{t('Edit terms', 'Редактировать условия')}</Button>}
                </div>
                <p className="muted task-card-revision">{t(`Revision ${data.terms.revision}`, `Редакция ${data.terms.revision}`)}
                   {data.terms.locked_by_admin && <span>{t('Protected by a project manager', 'Защищены управляющим проектом')}</span>}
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
                        <select className="ui-input" id={`${id}-outcome-${criterion.id}`}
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
                        <textarea className="ui-input task-card-grow" id={`${id}-note-${criterion.id}`} rows={2} value={answer.note} required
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

            <div hidden={!showOverview && tab !== 'collaboration'}>
               <Collaboration project={project} participants={participants} identity={identity} label={authorName}
                 canAttach={writable} task={data.task} files={data.files}
                showDetails={tab === 'collaboration'} detailsVisited={visitedTabs.has('collaboration')} {...panelChanges} />
            </div>
            {visitedTabs.has('context') && <div hidden={tab !== 'context'}>
               <ContextPanel project={project} data={data} identity={identity} label={authorName}
                 manage={Boolean(capabilities?.manage_members)} {...panelChanges} />
            </div>}
          </div>
        </div>}
      </div>
      <footer className="task-card-footer">
        {creating ? <p className="task-card-create-hint muted">
          {t('You can add attachments after creating the task.', 'Вложения можно добавить после создания задачи.')}
        </p> : <p className="task-card-hint muted">{archived ? t('Read-only', 'Только просмотр') : t('Esc to close', 'Esc — закрыть')}</p>}
        <div className="task-card-actions">
          {creating || edit ? <Fragment key="form">
            <Button variant="outline" onClick={() => creating ? requestDiscard(onClose) : requestDiscard(cancelEdit, undefined, 'edit')}
              disabled={dismissBlocked}>{t('Cancel', 'Отмена')}</Button>
            <Button type="submit" form={formId} disabled={submitDisabled}>{submitLabel}</Button>
          </Fragment> : <Fragment key="view">
            <Button variant="outline" onClick={() => requestDiscard(onClose)} disabled={dismissBlocked}>{t('Close', 'Закрыть')}</Button>
             {task && writable && overview && <Button onClick={startFieldEdit} disabled={blocked}>
              <Pencil aria-hidden="true" />{t('Edit', 'Редактировать')}
            </Button>}
          </Fragment>}
        </div>
      </footer>
      <Dialog open={Boolean(discard)} onOpenChange={open => { if (!open) dismissDiscard(false); }}>
        <DialogContent className="task-card-discard" overlayClassName="task-card-discard-overlay" aria-modal="true"
          onOpenAutoFocus={event => { event.preventDefault(); keepEditing.current?.focus(); }}
          onCloseAutoFocus={event => {
            event.preventDefault();
            if (resumeFocus.current?.isConnected) resumeFocus.current.focus({ preventScroll: true });
            resumeFocus.current = null;
          }}>
          <DialogTitle>{t('Discard changes?', 'Отказаться от изменений?')}</DialogTitle>
          <DialogDescription>{t('Your unsaved changes will be lost.', 'Несохранённые изменения будут потеряны.')}</DialogDescription>
          <div className="task-card-actions">
            <Button ref={keepEditing} variant="outline" onClick={() => dismissDiscard(false)}>
              {t('Keep editing', 'Продолжить редактирование')}
            </Button>
            <Button variant="destructive" onClick={() => dismissDiscard(true)}>
              {t('Discard changes', 'Отказаться от изменений')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </SheetContent>
  </Sheet>;
}

function CriteriaList({ criteria }: { criteria: Criterion[] }) {
  return criteria.length ? <ol className="task-card-criteria">
    {criteria.map(criterion => <li key={criterion.id}>{criterion.text}</li>)}
  </ol> : <p className="muted">{t('No criteria yet.', 'Критериев пока нет.')}</p>;
}

function CurrentTerms({ terms }: { terms: Terms }) {
  return <>
    <h4>{t('Acceptance criteria', 'Критерии приёмки')}</h4>
    <CriteriaList criteria={terms.criteria} />
    <div className="task-card-scope">
      <h4>{t('Out of scope', 'Вне задачи')}</h4>
      <RichText text={terms.out_of_scope} empty={t('Scope is not specified.', 'Границы не указаны.')} />
    </div>
  </>;
}
