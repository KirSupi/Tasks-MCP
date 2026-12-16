import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Bell, File, Paperclip, RefreshCw, Send } from "lucide-react";
import { api, fromLocal, toLocal, uuid } from "./api.js";
import type { Agent, Project } from "./api.js";
import { useChangeTarget } from "./ChangeTarget.js";
import { Button } from "./components/ui/button.js";
import { Input } from "./components/ui/input.js";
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
type DraftReporter = (section: string, dirty: boolean) => void;
type PendingReporter = (delta: 1 | -1) => void;
export type PanelChanges = {
  onRefresh: () => void;
  onDraftChange: DraftReporter;
  onPendingChange: PendingReporter;
};
type Props = PanelChanges & {
  project: Project;
  agents: Agent[];
  task: Task & { created_by: Principal; created_at: string };
  files: FileInfo[];
  showDetails: boolean;
  detailsVisited: boolean;
};
type PendingFile = { key: string; requestId: string; file: File; uploaded?: FileInfo };

export function usePanelDraft(report: DraftReporter, section: string, dirty: boolean) {
  useEffect(() => { report(section, dirty); }, [report, section, dirty]);
}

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
  revision, targetId, retainDepth = false, discardOnRefresh = false,
}: { revision?: number | boolean; targetId?: string; retainDepth?: boolean; discardOnRefresh?: boolean } = {}) {
  const [page, setPage] = useState<Page<T>>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const pending = useRef(false);
  const loaded = useRef<Page<T> | undefined>(undefined);
  const publishedId = useRef<string | undefined>(undefined);

  async function load(cursor?: string) {
    const request = ++generation.current;
    if (!cursor && discardOnRefresh) {
      loaded.current = undefined;
      setPage(undefined);
    }
    const published = publishedId.current;
    const remainingTargets = new Set([targetId, published].filter(id => id !== undefined));
    const previous = loaded.current?.items ?? [];
    const items = cursor ? [...previous] : [];
    const minimum = retainDepth ? previous.length : 0;
    const known = new Set(items.map(item => item.id));
    for (const id of known) remainingTargets.delete(id);
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      let next = cursor ?? null;
      do {
        const result: Page<T> = await api<Page<T>>(operation, { project_id, task_id, ...(next ? { cursor: next } : {}) });
        if (request !== generation.current) return;
        for (const item of result.items) {
          remainingTargets.delete(item.id);
          if (known.has(item.id)) continue;
          known.add(item.id);
          items.push(item);
        }
        next = result.next_cursor;
      } while (next && (remainingTargets.size > 0 || items.length < minimum));
      // Commit the refreshed history only once the required pages have loaded.
      if (published && known.has(published)) publishedId.current = undefined;
      loaded.current = { items, next_cursor: next };
      setPage(loaded.current);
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
    loaded.current = undefined;
    publishedId.current = undefined;
    setPage(undefined);
  }, [operation, project_id, task_id]);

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
      const cursor = loaded.current?.next_cursor;
      if (!pending.current && cursor) void load(cursor);
    },
    reconcilePost(id: string) {
      publishedId.current = id;
      void load();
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
      <Button variant="outline" onClick={page.refresh}>{t("Retry loading", "Повторить загрузку")}</Button>
    </div>}
    {!page.busy && !page.error && !page.items.length && empty && <p className="task-panels-empty">{empty}</p>}
    {page.cursor && <Button variant="outline" disabled={page.busy} onClick={page.more}>{t("Show more", "Показать ещё")}</Button>}
  </>;
}

export function usePanelAction(onPendingChange?: PendingReporter) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ cause: unknown }>();
  const pending = useRef(false);
  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    onPendingChange?.(1);
    setBusy(true);
    setFailure(undefined);
    try { await action(); }
    catch (error) { setFailure({ cause: error }); }
    finally {
      pending.current = false;
      setBusy(false);
      onPendingChange?.(-1);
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
  const input = useRef<HTMLInputElement>(null);
  const labelId = useId();
  const count = pending.drafts.length;
  return <div className="task-panels-picker">
    <span id={labelId}>{label}</span>
    <input ref={input} type="file" hidden multiple disabled={busy} onChange={event => {
      pending.add(event.currentTarget.files);
      event.currentTarget.value = "";
    }} />
    <div className="task-panels-picker-actions">
      <Button variant="outline" disabled={busy} aria-describedby={labelId} onClick={() => input.current?.click()}>
        <Paperclip aria-hidden="true" />{t("Choose files", "Выбрать файлы")}
      </Button>
      <span className="muted" role="status">{count
        ? t(`Selected files: ${count}`, `Выбрано файлов: ${count}`)
        : t("No files selected", "Файлы не выбраны")}</span>
    </div>
    {count > 0 && <ul className="task-panels-list">
      {pending.drafts.map(({ key, file }) => <li key={key} className="task-panels-file">
        <span><strong>{file.name}</strong> <span className="muted">{bytes(file.size)}</span></span>
        <Button variant="outline" disabled={busy} aria-label={t(`Remove ${file.name}`, `Убрать ${file.name}`)} onClick={() => pending.remove(key)}>{t("Remove", "Убрать")}</Button>
      </li>)}
    </ul>}
  </div>;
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
      <strong className="task-panels-section-title"><File aria-hidden="true" />{file.name}</strong>
      <div className="task-panels-meta">{bytes(file.size_bytes)} · {file.mime_type} · {label(file.author)} · <PanelTime date={file.created_at} /></div>
      {download.error && <p className="error" role="alert">{download.error}</p>}
    </div>
    <Button variant="outline" disabled={download.busy} aria-label={t(`Download ${file.name}`, `Скачать ${file.name}`)}
      onClick={() => void download.run(() => downloadFile(projectId, file))}>{download.busy ? t("Downloading…", "Скачивание…") : t("Download", "Скачать")}</Button>
  </li>;
}

export default function Collaboration({ project, agents, task, files, showDetails, detailsVisited, ...changes }: Props) {
  const scope = { project_id: project.id, task_id: task.id };
  const readOnly = project.archived || task.archived;
  const identity = usePanelIdentity();
  const label = (actor: Principal) => authorLabel(actor, agents, identity.identity);
  return <div className="task-panels">
    <Discussion scope={scope} label={label} readOnly={readOnly} compact={!showDetails} task={task} {...changes} />
    {detailsVisited && <div className="task-panels task-panels-related" hidden={!showDetails}>
      <TaskFiles scope={scope} files={files} label={label} readOnly={readOnly} {...changes} />
      <Reminders scope={scope} agents={agents} task={task} identity={identity} label={label} readOnly={readOnly} {...changes} />
    </div>}
  </div>;
}

type SectionProps = PanelChanges & {
  scope: Scope;
  label: (actor: Principal) => string;
  readOnly: boolean;
};

function ActivityEntry({ name, date, children, files }: { name: string; date: string; children?: ReactNode; files?: ReactNode }) {
  const initials = name.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join("").toLocaleUpperCase();
  return <>
    <span className="task-panels-avatar" aria-hidden="true">{initials}</span>
    <div><strong>{name}</strong>{children}<PanelTime date={date} />{files}</div>
  </>;
}

function Discussion({ scope, label, readOnly, onRefresh, onDraftChange, onPendingChange, compact, task }: SectionProps & {
  compact: boolean; task: Props["task"];
}) {
  const target = useChangeTarget();
  const targetId = target?.kind === "admin_comment" || target?.kind === "agent_comment" ? target.source_id : undefined;
  const page = usePanelList<Comment>("comments_list", scope, { targetId, retainDepth: true });
  const targetEntry = usePanelTarget(targetId, page.items);
  const action = usePanelAction(onPendingChange);
  const request = useRequestId();
  const pending = usePendingFiles();
  const [body, setBody] = useState("");
  const [published, setPublished] = useState(false);
  const [showAttachments, setShowAttachments] = useState(false);
  const attachmentsId = useId();
  const heading = compact ? t("Activity", "Активность") : t("Discussion", "Обсуждение");
  const activityName = (actor: Principal) => label(actor).replace(/ · (?:admin|agent|админ|агент)$/, "");
  usePanelDraft(onDraftChange, "discussion", Boolean(body || pending.drafts.length));

  async function post() {
    setPublished(false);
    const file_ids: string[] = [];
    for (const draft of pending.drafts) file_ids.push((await uploadDraft(scope.project_id, draft)).id);
    const input = { ...scope, body: body.trim() ? body : "", file_ids };
    let added: Comment;
    try {
      added = await api<Comment>("comment_add", { ...input, request_id: request.for(input) });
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
    setShowAttachments(false);
    setPublished(true);
    page.reconcilePost(added.id);
    onRefresh();
  }

  return <section className="task-panels-section task-panels-discussion" aria-label={heading}>
    <div className="task-panels-heading">
      <h3>{heading}</h3>
      {!compact && <Button variant="outline" disabled={page.busy || action.busy} onClick={page.refresh}>
        <RefreshCw aria-hidden="true" />{t("Refresh comments", "Обновить комментарии")}
      </Button>}
    </div>
    <ul className="task-panels-list task-panels-timeline">
      {page.items.map(comment => <li key={comment.id} className="task-panels-entry task-panels-activity" {...targetEntry(comment.id)}>
        <ActivityEntry name={compact ? activityName(comment.author) : label(comment.author)} date={comment.created_at}
          files={!!comment.files.length && <ul className="task-panels-list">
            {comment.files.map(file => <FileRow key={file.id} file={file} projectId={scope.project_id} label={label} />)}
          </ul>}>
          {comment.body && <>{" "}<p className="task-panels-text">{comment.body}</p></>}
        </ActivityEntry>
      </li>)}
      {compact && !page.busy && !page.error && !page.items.length && <li className="task-panels-entry task-panels-activity">
        <ActivityEntry name={activityName(task.created_by)} date={task.created_at}>{" "}{t("created this task", "создал(а) задачу")}</ActivityEntry>
      </li>}
    </ul>
    <PageControls page={page} empty={compact ? "" : t("No comments yet.", "Комментариев пока нет.")} />
    {published && <p className="muted" role="status">{t("Comment posted.", "Комментарий опубликован.")}</p>}
    {!readOnly && <form className="task-panels-form task-panels-composer" onSubmit={event => { event.preventDefault(); void action.run(post); }}>
      <label className="task-panels-field">
        <span className={compact ? "task-card-visually-hidden" : undefined}>{t("Comment", "Комментарий")}</span>
        <textarea className="ui-input task-card-grow" rows={2} placeholder={t("Write a comment…", "Напишите комментарий…")} value={body}
          disabled={action.busy} onChange={event => { setBody(event.target.value); setPublished(false); }} />
      </label>
      <div id={attachmentsId} hidden={compact && !showAttachments && !pending.drafts.length}>
        <FilePicker label={t("Comment attachments", "Файлы к комментарию")} pending={pending} busy={action.busy} />
      </div>
      {action.error && <p className="error" role="alert">{action.error}</p>}
      <div className="task-panels-composer-actions">
        {compact && <Button variant="ghost" size="icon" disabled={action.busy}
          aria-label={t("Comment attachments", "Файлы к комментарию")} title={t("Comment attachments", "Файлы к комментарию")}
          aria-expanded={showAttachments || !!pending.drafts.length} aria-controls={attachmentsId}
          onClick={() => setShowAttachments(open => !open)}><Paperclip aria-hidden="true" /></Button>}
        <Button type="submit" variant={compact ? "outline" : "default"} disabled={action.busy || (!body.trim() && !pending.drafts.length)}>
          <Send aria-hidden="true" />{action.busy ? t("Posting…", "Публикация…") : t("Post comment", "Отправить комментарий")}
        </Button>
      </div>
    </form>}
  </section>;
}

function TaskFiles({ scope, files, label, readOnly, onRefresh, onDraftChange, onPendingChange }: SectionProps & { files: FileInfo[] }) {
  const pending = usePendingFiles();
  const action = usePanelAction(onPendingChange);
  usePanelDraft(onDraftChange, "files", Boolean(pending.drafts.length));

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
    <h3 className="task-panels-section-title"><Paperclip aria-hidden="true" />{t("Task files", "Файлы задачи")}</h3>
    {files.length ? <ul className="task-panels-list">
      {files.map(file => <FileRow key={file.id} file={file} projectId={scope.project_id} label={label} />)}
    </ul> : <p className="task-panels-empty">{t("No files attached to this task yet.", "К карточке ещё не прикрепили файлы.")}</p>}
    {!readOnly && <form className="task-panels-form" onSubmit={event => { event.preventDefault(); void action.run(attach); }}>
      <FilePicker label={t("Add files to the task", "Добавить файлы к задаче")} pending={pending} busy={action.busy} />
      {action.error && <p className="error" role="alert">{action.error}</p>}
      <Button type="submit" variant="outline" disabled={action.busy || !pending.drafts.length}>
        {action.busy ? t("Uploading…", "Загрузка…") : t("Attach to task", "Прикрепить к задаче")}
      </Button>
    </form>}
  </section>;
}

function Reminders({ scope, agents, task, identity, label, readOnly, onRefresh, onDraftChange, onPendingChange }: SectionProps & {
  agents: Agent[]; task: Task; identity: ReturnType<typeof usePanelIdentity>;
}) {
  const target = useChangeTarget();
  const targetId = target?.kind === "reminder_due" ? target.source_id : undefined;
  const closed = readOnly || task.status === "done";
  const page = usePanelList<Reminder>("reminders_list", scope, { targetId, revision: closed, discardOnRefresh: true });
  const targetEntry = usePanelTarget(targetId, page.items);
  const action = usePanelAction(onPendingChange);
  const request = useRequestId();
  const [form, setForm] = useState<{ existing?: Reminder; recipient: string; text: string; date?: string }>();
  useEffect(() => {
    if (closed) {
      request.clear();
      setForm(undefined);
    }
  }, [closed]);
  const originalDate = toLocal(form?.existing?.due_at ?? null);
  const date = form?.date ?? originalDate;
  usePanelDraft(onDraftChange, "reminders", !!form && (
    form.text !== (form.existing?.text ?? "") || date !== originalDate
    || form.recipient !== (form.existing?.recipient.id ?? identity.identity?.id)
  ));
  const actor = identity.identity;
  const admin = actor?.role === "admin";
  const canSet = !closed && !!actor && (admin || task.assignee_id === actor.id);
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
      <div><h3 className="task-panels-section-title"><Bell aria-hidden="true" />{t("Reminders", "Напоминания")}</h3><p className="muted">{t("Reminders appear in the inbox at the scheduled time.", "События во входящих в назначенное время.")}</p></div>
      <div className="row task-panels-actions">
        <Button variant="outline" disabled={page.busy || action.busy} onClick={page.refresh}>{t("Refresh reminders", "Обновить напоминания")}</Button>
        {canSet && !form && <Button variant="outline" disabled={action.busy}
          onClick={() => setForm({ recipient: actor.id, text: "" })}>{t("Create reminder", "Создать напоминание")}</Button>}
      </div>
    </div>
    {!readOnly && identity.error && <div className="row task-panels-actions">
      <span className="error" role="alert">{identity.error}</span>
      <Button variant="outline" onClick={identity.retry}>{t("Retry access check", "Повторить проверку доступа")}</Button>
    </div>}
    <ul className="task-panels-list">{page.items.map(reminder => <li key={reminder.id} className="task-panels-entry" {...targetEntry(reminder.id)}>
      <div className="task-panels-entry-head">
        <span className="task-panels-pill" data-state={reminder.state}>{reminderStates[reminder.state]}</span>
        <PanelTime date={reminder.due_at} />
      </div>
      <p className="task-panels-text">{reminder.text}</p>
      <p className="task-panels-meta">{t("Recipient:", "Получатель:")} {label(reminder.recipient)} · {t("Author:", "Автор:")} {label(reminder.author)}</p>
      {canCancel(reminder) && <div className="row task-panels-actions">
        {canSet && <Button variant="outline" disabled={page.busy || !!page.error || action.busy || !!form}
          onClick={() => setForm({ existing: reminder, recipient: reminder.recipient.id, text: reminder.text })}>{t("Edit", "Изменить")}</Button>}
        <Button variant="outline" disabled={page.busy || !!page.error || action.busy || form?.existing?.id === reminder.id} onClick={() => void action.run(async () => {
          await api("reminder_cancel", { ...scope, reminder_id: reminder.id });
          changed();
        })}>{t("Cancel reminder", "Отменить напоминание")}</Button>
      </div>}
    </li>)}</ul>
    <PageControls page={page} empty={t("No reminders yet.", "Напоминаний пока нет.")} />
    {action.error && <p className="error" role="alert">{action.error}</p>}
    {canSet && form && <form className="task-panels-form" onSubmit={event => { event.preventDefault(); void action.run(save); }}>
      <h4>{form.existing ? t("Edit reminder", "Изменение напоминания") : t("New reminder", "Новое напоминание")}</h4>
      <div className="task-panels-fields">
        <label className="task-panels-field">
          <span>{t("Recipient", "Получатель")}</span>
          {form.existing ? <span>{label(form.existing.recipient)}</span> : <select className="ui-input" value={form.recipient}
            disabled={action.busy} onChange={event => setForm({ ...form, recipient: event.target.value })}>
            {recipients.map(recipient => <option key={recipient.id} value={recipient.id}>
              {recipient.id === actor.id ? t("Myself", "Себе") : label(recipient)}
            </option>)}
          </select>}
        </label>
        <label className="task-panels-field">
          <span>{t("Date and time", "Дата и время")}</span>
          <Input type="datetime-local" required value={date} disabled={action.busy}
            onChange={event => setForm({ ...form, date: event.target.value })} />
        </label>
      </div>
      <label className="task-panels-field">
        <span>{t("Reminder text", "Текст напоминания")}</span>
        <textarea className="ui-input task-card-grow" rows={2} required value={form.text} disabled={action.busy}
          onChange={event => setForm({ ...form, text: event.target.value })} />
      </label>
      <div className="row task-panels-actions">
        <Button type="submit" disabled={action.busy || !form.text.trim() || !date}>
          {action.busy ? t("Saving…", "Сохранение…") : t("Save reminder", "Сохранить напоминание")}
        </Button>
        <Button variant="outline" disabled={action.busy} onClick={() => setForm(undefined)}>{t("Close form", "Закрыть форму")}</Button>
      </div>
    </form>}
  </section>;
}
