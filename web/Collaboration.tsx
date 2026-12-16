import { useEffect, useRef, useState } from "react";
import { api, fromLocal, toLocal, uuid } from "./api.js";
import type { Agent, Project } from "./api.js";
import { useChangeTarget } from "./ChangeTarget.js";
import { locale, t } from "./i18n.js";
import "./panels.css";

export type Principal = { role: "admin" | "agent"; id: string };
export type Scope = { project_id: string; task_id: string };
type Identity = Principal & { name: string };
type Task = { id: string; status: string; archived: boolean; assignee_id: string | null };
type FileInfo = { id: string; name: string; mime_type: string; size_bytes: number; author: Principal; created_at: string };
type Comment = { id: string; author: Principal; body: string; files: FileInfo[]; created_at: string };
type Reminder = {
  id: string; recipient: Principal; author: Principal; text: string; due_at: string;
  state: "scheduled" | "issued" | "cancelled";
};
type Page<T> = { items: T[]; next_cursor: string | null };
type Props = { project: Project; agents: Agent[]; task: Task; files: FileInfo[]; onRefresh: () => void };
type PendingFile = { key: string; requestId: string; file: File; uploaded?: FileInfo };

export class PanelInputError extends Error {
  constructor(en: string, readonly ru: string) {
    super(en);
  }
}

export function errorText(error: unknown) {
  if (error instanceof PanelInputError) return t(error.message, error.ru);
  return error instanceof Error ? error.message : t("Could not complete the request. Try again.", "Не удалось выполнить запрос. Попробуйте ещё раз.");
}

function errorCode(error: unknown) {
  return (error as { code?: string } | null)?.code;
}

export function usePanelIdentity() {
  const [identity, setIdentity] = useState<Identity>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  function retry() {
    setError("");
    setAttempt(value => value + 1);
  }
  useEffect(() => {
    let current = true;
    api<Identity>("identity_get").then(result => {
      if (current) setIdentity(result);
    }).catch(error => {
      if (current) setError(errorText(error));
    });
    return () => { current = false; };
  }, [attempt]);
  return { identity, error, retry };
}

export function usePanelList<T extends { id: string }>(operation: string, { project_id, task_id }: Scope, {
  revision, targetId,
}: { revision?: number; targetId?: string } = {}) {
  const [page, setPage] = useState<Page<T>>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const pending = useRef(false);

  async function load(cursor?: string) {
    const request = ++generation.current;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      let next = cursor;
      do {
        const current = next;
        const result = await api<Page<T>>(operation, { project_id, task_id, ...(current ? { cursor: current } : {}) });
        if (request !== generation.current) return;
        setPage(previous => {
          if (!current || !previous) return result;
          const known = new Set(previous.items.map(item => item.id));
          return { ...result, items: [...previous.items, ...result.items.filter(item => !known.has(item.id))] };
        });
        next = !cursor && targetId && !result.items.some(item => item.id === targetId)
          ? result.next_cursor ?? undefined : undefined;
      } while (next);
    } catch (error) {
      if (request === generation.current) setError(errorText(error));
    } finally {
      if (request === generation.current) {
        pending.current = false;
        setBusy(false);
      }
    }
  }

  useEffect(() => {
    void load();
    return () => { generation.current++; };
  }, [operation, project_id, task_id, revision, targetId]);

  return {
    items: page?.items ?? [],
    cursor: page?.next_cursor,
    busy,
    error,
    refresh: () => load(),
    more: () => {
      if (!pending.current && page?.next_cursor) void load(page.next_cursor);
    },
    record(item: T) {
      setPage(previous => {
        if (!previous) return previous;
        if (previous.items.some(entry => entry.id === item.id)) {
          return { ...previous, items: previous.items.map(entry => entry.id === item.id ? item : entry) };
        }
        return previous.next_cursor ? previous : { ...previous, items: [...previous.items, item] };
      });
    },
  };
}

export function usePanelTarget(targetId: string | undefined, items: readonly { id: string }[]) {
  const entry = useRef<HTMLLIElement>(null);
  const focusedId = useRef<string | undefined>(undefined);
  const found = targetId !== undefined && items.some(item => item.id === targetId);

  useEffect(() => {
    const element = entry.current;
    if (!found || !element || focusedId.current === targetId) return;
    focusedId.current = targetId;
    element.focus({ preventScroll: true });
    element.scrollIntoView({
      block: "nearest",
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
  }, [found, targetId]);

  return (id: string) => id === targetId ? {
    ref: entry,
    tabIndex: -1,
    style: { backgroundColor: "var(--accent-soft)", outline: "1px solid var(--accent)", outlineOffset: -1 },
  } : undefined;
}

export function PageControls({ page, empty }: {
  page: { items: readonly unknown[]; cursor?: string | null; busy: boolean; error: string; refresh: () => void; more: () => void };
  empty: string;
}) {
  return <>
    {page.busy && <p className="muted" role="status">{t("Loading…", "Загрузка…")}</p>}
    {page.error && <div className="row task-panels-actions">
      <span className="error" role="alert">{page.error}</span>
      <button type="button" className="btn" onClick={page.refresh}>{t("Retry loading", "Повторить загрузку")}</button>
    </div>}
    {!page.busy && !page.error && !page.items.length && <p className="task-panels-empty">{empty}</p>}
    {page.cursor && <button type="button" className="btn" disabled={page.busy} onClick={page.more}>{t("Show more", "Показать ещё")}</button>}
  </>;
}

export function usePanelAction() {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ cause: unknown }>();
  const pending = useRef(false);
  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailure(undefined);
    try { await action(); }
    catch (error) { setFailure({ cause: error }); }
    finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { busy, error: failure ? errorText(failure.cause) : "", run };
}

export function useRequestId() {
  const last = useRef<{ signature: string; id: string } | undefined>(undefined);
  return {
    for(input: object) {
      const signature = JSON.stringify(input);
      if (last.current?.signature !== signature) last.current = { signature, id: uuid() };
      return last.current.id;
    },
    clear() { last.current = undefined; },
  };
}

export function authorLabel(author: Principal, agents: Agent[] = [], identity?: Identity) {
  if (author.role === "admin") {
    return identity?.id === author.id
      ? t(`${identity.name} · admin`, `${identity.name} · админ`)
      : t("Admin", "Админ");
  }
  const name = agents.find(agent => agent.id === author.id)?.name;
  const shortId = author.id.slice(0, 8);
  return name ? t(`${name} · agent`, `${name} · агент`) : t(`Agent ${shortId}`, `Агент ${shortId}`);
}

export function PanelTime({ date }: { date: string }) {
  const local = toLocal(date);
  const display = locale() === "ru-RU"
    ? local.replace("T", " ")
    : new Date(`${local}Z`).toLocaleString(locale(), { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
  return <time dateTime={date}>{display}</time>;
}

function bytes(size: number) {
  if (size < 1024) return `${size} ${t("B", "Б")}`;
  const unit = size < 1024 ** 2 ? 1024 : 1024 ** 2;
  const amount = new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(size / unit);
  return `${amount} ${unit === 1024 ? t("KiB", "КиБ") : t("MiB", "МиБ")}`;
}

function readBase64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(new PanelInputError("Could not read the selected file.", "Не удалось прочитать выбранный файл."));
    reader.readAsDataURL(file);
  });
}

async function uploadDraft(projectId: string, draft: PendingFile): Promise<FileInfo> {
  if (draft.uploaded) return draft.uploaded;
  const input = {
    project_id: projectId, name: draft.file.name, mime_type: draft.file.type || "application/octet-stream",
    data_base64: await readBase64(draft.file),
  };
  try {
    draft.uploaded = await api<FileInfo>("file_upload", { ...input, request_id: draft.requestId });
  } catch (error) {
    if (errorCode(error) === "gone") {
      draft.requestId = uuid();
      draft.uploaded = await api<FileInfo>("file_upload", { ...input, request_id: draft.requestId });
    } else if (errorCode(error) === "file_too_large") {
      const message = errorText(error);
      throw new Error(t(`“${draft.file.name}”: ${message}`, `«${draft.file.name}»: ${message}`));
    } else throw error;
  }
  return draft.uploaded;
}

function usePendingFiles() {
  const [drafts, setDrafts] = useState<PendingFile[]>([]);
  return {
    drafts,
    add(files: FileList | null) {
      const added = Array.from(files ?? [], file => ({ key: uuid(), requestId: uuid(), file }));
      setDrafts(current => [...current, ...added]);
    },
    remove(key: string) { setDrafts(current => current.filter(draft => draft.key !== key)); },
    clear() { setDrafts([]); },
  };
}

function FilePicker({ label, pending, busy }: { label: string; pending: ReturnType<typeof usePendingFiles>; busy: boolean }) {
  return <>
    <label className="task-panels-field">
      <span>{label}</span>
      <input className="field" type="file" multiple disabled={busy} onChange={event => {
        pending.add(event.currentTarget.files);
        event.currentTarget.value = "";
      }} />
    </label>
    {!!pending.drafts.length && <ul className="task-panels-list">
      {pending.drafts.map(({ key, file }) => <li key={key} className="task-panels-file">
        <span><strong>{file.name}</strong> <span className="muted">{bytes(file.size)}</span></span>
        <button type="button" className="btn" disabled={busy} aria-label={t(`Remove ${file.name}`, `Убрать ${file.name}`)} onClick={() => pending.remove(key)}>{t("Remove", "Убрать")}</button>
      </li>)}
    </ul>}
  </>;
}

async function downloadFile(projectId: string, file: FileInfo) {
  const chunks: ArrayBuffer[] = [];
  let offset: number | null = 0;
  do {
    const block: { data_base64: string; next_offset: number | null } = await api("file_read", {
      project_id: projectId, file_id: file.id, offset,
    });
    const decoded = atob(block.data_base64);
    chunks.push(Uint8Array.from(decoded, character => character.charCodeAt(0)).buffer);
    offset = block.next_offset;
  } while (offset !== null);
  const url = URL.createObjectURL(new Blob(chunks, { type: file.mime_type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function FileRow({ file, projectId, label }: { file: FileInfo; projectId: string; label: (actor: Principal) => string }) {
  const download = usePanelAction();
  return <li className="task-panels-file">
    <div>
      <strong>{file.name}</strong>
      <div className="task-panels-meta">{bytes(file.size_bytes)} · {file.mime_type} · {label(file.author)} · <PanelTime date={file.created_at} /></div>
      {download.error && <p className="error" role="alert">{download.error}</p>}
    </div>
    <button type="button" className="btn" disabled={download.busy} aria-label={t(`Download ${file.name}`, `Скачать ${file.name}`)}
      onClick={() => void download.run(() => downloadFile(projectId, file))}>{download.busy ? t("Downloading…", "Скачивание…") : t("Download", "Скачать")}</button>
  </li>;
}

export default function Collaboration(props: Props) {
  return <CollaborationContent key={`${props.project.id}/${props.task.id}`} {...props} />;
}

function CollaborationContent({ project, agents, task, files, onRefresh }: Props) {
  const scope = { project_id: project.id, task_id: task.id };
  const readOnly = project.archived || task.archived;
  const identity = usePanelIdentity();
  const label = (actor: Principal) => authorLabel(actor, agents, identity.identity);
  return <div className="task-panels">
    {readOnly && <p className="task-panels-note">{t("Archived · read-only", "Архив · только просмотр")}</p>}
    <Discussion scope={scope} label={label} readOnly={readOnly} onRefresh={onRefresh} />
    <TaskFiles scope={scope} files={files} label={label} readOnly={readOnly} onRefresh={onRefresh} />
    <Reminders scope={scope} agents={agents} task={task} identity={identity} label={label} readOnly={readOnly} onRefresh={onRefresh} />
  </div>;
}

type SectionProps = { scope: Scope; label: (actor: Principal) => string; readOnly: boolean; onRefresh: () => void };

function Discussion({ scope, label, readOnly, onRefresh }: SectionProps) {
  const target = useChangeTarget();
  const targetId = target?.kind === "admin_comment" || target?.kind === "agent_comment" ? target.source_id : undefined;
  const page = usePanelList<Comment>("comments_list", scope, { targetId });
  const targetEntry = usePanelTarget(targetId, page.items);
  const action = usePanelAction();
  const request = useRequestId();
  const pending = usePendingFiles();
  const [body, setBody] = useState("");
  const [published, setPublished] = useState(false);

  async function post() {
    setPublished(false);
    const file_ids: string[] = [];
    for (const draft of pending.drafts) file_ids.push((await uploadDraft(scope.project_id, draft)).id);
    const input = { ...scope, body: body.trim() ? body : "", file_ids };
    try {
      const added = await api<Comment>("comment_add", { ...input, request_id: request.for(input) });
      page.record(added);
    } catch (error) {
      if (errorCode(error) === "not_found" || errorCode(error) === "gone") {
        for (const draft of pending.drafts) {
          draft.uploaded = undefined;
          draft.requestId = uuid();
        }
      }
      throw error;
    }
    request.clear();
    setBody("");
    pending.clear();
    setPublished(true);
    if (page.cursor === undefined) void page.refresh();
    onRefresh();
  }

  return <section className="task-panels-section" aria-label={t("Discussion", "Обсуждение")}>
    <div className="task-panels-heading">
      <h3>{t("Discussion", "Обсуждение")}</h3>
      <button type="button" className="btn" disabled={page.busy || action.busy} onClick={page.refresh}>{t("Refresh comments", "Обновить комментарии")}</button>
    </div>
    <ul className="task-panels-list task-panels-timeline">{page.items.map(comment => <li key={comment.id} className="task-panels-entry" {...targetEntry(comment.id)}>
      <div className="task-panels-entry-head"><strong>{label(comment.author)}</strong><PanelTime date={comment.created_at} /></div>
      {comment.body && <p className="task-panels-text">{comment.body}</p>}
      {!!comment.files.length && <ul className="task-panels-list">
        {comment.files.map(file => <FileRow key={file.id} file={file} projectId={scope.project_id} label={label} />)}
      </ul>}
    </li>)}</ul>
    <PageControls page={page} empty={t("No comments yet.", "Комментариев пока нет.")} />
    {published && <p className="muted" role="status">{t("Comment posted.", "Комментарий опубликован.")}</p>}
    {!readOnly && <form className="task-panels-form" onSubmit={event => { event.preventDefault(); void action.run(post); }}>
      <label className="task-panels-field">
        <span>{t("Comment", "Комментарий")}</span>
        <textarea className="field" rows={3} placeholder={t("Write a comment or attach a file", "Напишите замечание или приложите файл")} value={body}
          disabled={action.busy} onChange={event => { setBody(event.target.value); setPublished(false); }} />
      </label>
      <FilePicker label={t("Comment attachments", "Файлы к комментарию")} pending={pending} busy={action.busy} />
      {action.error && <p className="error" role="alert">{action.error}</p>}
      <button type="submit" className="btn primary" disabled={action.busy || (!body.trim() && !pending.drafts.length)}>
        {action.busy ? t("Posting…", "Публикация…") : t("Post comment", "Отправить комментарий")}
      </button>
    </form>}
  </section>;
}

function TaskFiles({ scope, files, label, readOnly, onRefresh }: SectionProps & { files: FileInfo[] }) {
  const pending = usePendingFiles();
  const action = usePanelAction();

  async function attach() {
    let attached = false;
    try {
      for (const draft of pending.drafts) {
        const file = await uploadDraft(scope.project_id, draft);
        try {
          await api("file_attach", { ...scope, file_id: file.id });
        } catch (error) {
          if (errorCode(error) === "not_found" || errorCode(error) === "gone") {
            draft.uploaded = undefined;
            draft.requestId = uuid();
          }
          throw error;
        }
        pending.remove(draft.key);
        attached = true;
      }
    } finally {
      if (attached) onRefresh();
    }
  }

  return <section className="task-panels-section" aria-label={t("Task files", "Файлы задачи")}>
    <h3>{t("Task files", "Файлы задачи")}</h3>
    {files.length ? <ul className="task-panels-list">
      {files.map(file => <FileRow key={file.id} file={file} projectId={scope.project_id} label={label} />)}
    </ul> : <p className="task-panels-empty">{t("No files attached to this task yet.", "К карточке ещё не прикрепили файлы.")}</p>}
    {!readOnly && <form className="task-panels-form" onSubmit={event => { event.preventDefault(); void action.run(attach); }}>
      <FilePicker label={t("Add files to the task", "Добавить файлы к задаче")} pending={pending} busy={action.busy} />
      {action.error && <p className="error" role="alert">{action.error}</p>}
      <button type="submit" className="btn" disabled={action.busy || !pending.drafts.length}>
        {action.busy ? t("Uploading…", "Загрузка…") : t("Attach to task", "Прикрепить к задаче")}
      </button>
    </form>}
  </section>;
}

function Reminders({ scope, agents, task, identity, label, readOnly, onRefresh }: SectionProps & {
  agents: Agent[]; task: Task; identity: ReturnType<typeof usePanelIdentity>;
}) {
  const target = useChangeTarget();
  const targetId = target?.kind === "reminder_due" ? target.source_id : undefined;
  const page = usePanelList<Reminder>("reminders_list", scope, { targetId });
  const targetEntry = usePanelTarget(targetId, page.items);
  const action = usePanelAction();
  const request = useRequestId();
  const [form, setForm] = useState<{ existing?: Reminder; recipient: string; text: string; date?: string }>();
  const originalDate = toLocal(form?.existing?.due_at ?? null);
  const date = form?.date ?? originalDate;
  const actor = identity.identity;
  const admin = actor?.role === "admin";
  const canSet = !readOnly && task.status !== "done" && !!actor && (admin || task.assignee_id === actor.id);
  const members = agents.filter(agent => agent.project_ids.includes(scope.project_id));
  const recipients: Principal[] = actor ? [actor, ...(admin ? members.map(agent => ({ role: "agent" as const, id: agent.id })) : [])] : [];
  const reminderStates: Record<Reminder["state"], string> = {
    scheduled: t("Scheduled", "Запланировано"),
    issued: t("Sent", "Выдано"),
    cancelled: t("Canceled", "Отменено"),
  };

  function canCancel(reminder: Reminder) {
    return !readOnly && reminder.state === "scheduled" && !!actor
      && (admin || (reminder.author.id === actor.id && reminder.recipient.id === actor.id));
  }

  function changed() {
    void page.refresh();
    onRefresh();
  }

  async function save() {
    if (!form || !canSet) return;
    const due_at = form.existing && date === originalDate ? form.existing.due_at : fromLocal(date);
    if (!due_at) throw new PanelInputError("Enter a valid date and time.", "Укажите корректные дату и время.");
    const recipient = form.existing?.recipient ?? recipients.find(item => item.id === form.recipient);
    if (!recipient) throw new PanelInputError("Choose a recipient for the reminder.", "Выберите получателя напоминания.");
    const input = {
      ...scope, recipient: { id: recipient.id, role: recipient.role }, text: form.text.trim(), due_at,
      ...(form.existing ? { reminder_id: form.existing.id } : {}),
    };
    await api("reminder_set", { ...input, request_id: request.for(input) });
    request.clear();
    setForm(undefined);
    changed();
  }

  return <section className="task-panels-section" aria-label={t("Reminders", "Напоминания")}>
    <div className="task-panels-heading">
      <div><h3>{t("Reminders", "Напоминания")}</h3><p className="muted">{t("Reminders appear in the inbox at the scheduled time.", "События во входящих в назначенное время.")}</p></div>
      <div className="row task-panels-actions">
        <button type="button" className="btn" disabled={page.busy || action.busy} onClick={page.refresh}>{t("Refresh reminders", "Обновить напоминания")}</button>
        {canSet && !form && <button type="button" className="btn" disabled={action.busy}
          onClick={() => setForm({ recipient: actor.id, text: "" })}>{t("Create reminder", "Создать напоминание")}</button>}
      </div>
    </div>
    {!readOnly && identity.error && <div className="row task-panels-actions">
      <span className="error" role="alert">{identity.error}</span>
      <button type="button" className="btn" onClick={identity.retry}>{t("Retry access check", "Повторить проверку доступа")}</button>
    </div>}
    <ul className="task-panels-list">{page.items.map(reminder => <li key={reminder.id} className="task-panels-entry" {...targetEntry(reminder.id)}>
      <div className="task-panels-entry-head">
        <span className="task-panels-pill" data-state={reminder.state}>{reminderStates[reminder.state]}</span>
        <PanelTime date={reminder.due_at} />
      </div>
      <p className="task-panels-text">{reminder.text}</p>
      <p className="task-panels-meta">{t("Recipient:", "Получатель:")} {label(reminder.recipient)} · {t("Author:", "Автор:")} {label(reminder.author)}</p>
      {canCancel(reminder) && <div className="row task-panels-actions">
        {canSet && <button type="button" className="btn" disabled={action.busy || !!form}
          onClick={() => setForm({ existing: reminder, recipient: reminder.recipient.id, text: reminder.text })}>{t("Edit", "Изменить")}</button>}
        <button type="button" className="btn" disabled={action.busy || form?.existing?.id === reminder.id} onClick={() => void action.run(async () => {
          await api("reminder_cancel", { ...scope, reminder_id: reminder.id });
          changed();
        })}>{t("Cancel reminder", "Отменить напоминание")}</button>
      </div>}
    </li>)}</ul>
    <PageControls page={page} empty={t("No reminders yet.", "Напоминаний пока нет.")} />
    {action.error && <p className="error" role="alert">{action.error}</p>}
    {canSet && form && <form className="task-panels-form" onSubmit={event => { event.preventDefault(); void action.run(save); }}>
      <h4>{form.existing ? t("Edit reminder", "Изменение напоминания") : t("New reminder", "Новое напоминание")}</h4>
      <div className="task-panels-fields">
        <label className="task-panels-field">
          <span>{t("Recipient", "Получатель")}</span>
          {form.existing ? <span>{label(form.existing.recipient)}</span> : <select className="field" value={form.recipient}
            disabled={action.busy} onChange={event => setForm({ ...form, recipient: event.target.value })}>
            {recipients.map(recipient => <option key={recipient.id} value={recipient.id}>
              {recipient.id === actor.id ? t("Myself", "Себе") : label(recipient)}
            </option>)}
          </select>}
        </label>
        <label className="task-panels-field">
          <span>{t("Date and time", "Дата и время")}</span>
          <input className="field" type="datetime-local" required value={date} disabled={action.busy}
            onChange={event => setForm({ ...form, date: event.target.value })} />
        </label>
      </div>
      <label className="task-panels-field">
        <span>{t("Reminder text", "Текст напоминания")}</span>
        <textarea className="field" rows={2} required value={form.text} disabled={action.busy}
          onChange={event => setForm({ ...form, text: event.target.value })} />
      </label>
      <div className="row task-panels-actions">
        <button type="submit" className="btn primary" disabled={action.busy || !form.text.trim() || !date}>
          {action.busy ? t("Saving…", "Сохранение…") : t("Save reminder", "Сохранить напоминание")}
        </button>
        <button type="button" className="btn" disabled={action.busy} onClick={() => setForm(undefined)}>{t("Close form", "Закрыть форму")}</button>
      </div>
    </form>}
  </section>;
}
