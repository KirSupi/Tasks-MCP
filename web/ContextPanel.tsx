import { useEffect, useRef, useState } from "react";
import { GitBranch, History as HistoryIcon, MessagesSquare } from "lucide-react";
import { api } from "./api.js";
import type { Agent, Project } from "./api.js";
import { useChangeTarget } from "./ChangeTarget.js";
import { authorLabel, PageControls, PanelInputError, PanelTime, usePanelAction, usePanelDraft, usePanelIdentity, usePanelList, usePanelTarget, useRequestId } from "./Collaboration.js";
import type { PanelChanges, Principal, Scope } from "./Collaboration.js";
import { Button } from "./components/ui/button.js";
import { Input } from "./components/ui/input.js";
import { t } from "./i18n.js";
import "./panels.css";

type HandoffDraft = { done: string; checked: string; next_step: string; remaining: string; location_note: string };
type Handoff = Omit<HandoffDraft, "location_note"> & { location_note?: string | null; id: string; author: Principal; created_at: string };
type CodeDraft = { repo: string; branch: string; worktree: string; commit: string; change_url: string };
type CodeRef = { [Key in keyof CodeDraft]: string | null } & { id: string; author: Principal; created_at: string };
type Outcome = "passed" | "failed" | "not_checked";
type Status = "todo" | "in_progress" | "review" | "done";
type Review = {
  transition_id: string; terms_revision: number; out_of_scope: string; author: Principal; created_at: string;
  results: { criterion_id: string; text: string; outcome: Outcome; note: string }[];
};
type Transition = {
  id: string; from_status: Status | null; to_status: Status; author: Principal; created_at: string; review: Review | null;
  from_column_label?: { en: string; ru: string } | null; to_column_label?: { en: string; ru: string };
};
type Data = {
  task: { id: string; status: Status; archived: boolean; assignee_id: string | null; version: number };
  latest_handoff: Handoff | null;
  latest_review: Review | null;
  code_refs: CodeRef[];
  terms: { revision: number };
};
type Props = PanelChanges & { project: Project; data: Data };
type Label = (author: Principal) => string;
type Editable = PanelChanges & { scope: Scope; writable: boolean; label: Label };

const handoffFields: { key: keyof HandoffDraft; label: [string, string]; required: boolean }[] = [
  { key: "next_step", label: ["Next step", "Следующий шаг"], required: true },
  { key: "done", label: ["What was done", "Что сделано"], required: true },
  { key: "checked", label: ["What was checked", "Что проверено"], required: true },
  { key: "remaining", label: ["What’s left", "Что осталось"], required: true },
  { key: "location_note", label: ["Where to find changes", "Где искать изменения"], required: false },
];
const codeFields: { key: keyof CodeDraft; label: [string, string]; placeholder: string | [string, string] }[] = [
  { key: "repo", label: ["Repository", "Репозиторий"], placeholder: ["D:\\dev\\billing or /home/dev/billing", "D:\\dev\\billing или /home/dev/billing"] },
  { key: "branch", label: ["Branch", "Ветка"], placeholder: "feature/billing" },
  { key: "worktree", label: ["Worktree", "Рабочая копия"], placeholder: "/home/dev/billing-worktree" },
  { key: "commit", label: ["Commit", "Коммит"], placeholder: "a1b2c3d" },
  { key: "change_url", label: ["Change URL", "Ссылка на изменения"], placeholder: "https://…" },
];
const statusLabels: Record<Status, [string, string]> = {
  todo: ["To do", "К выполнению"],
  in_progress: ["In progress", "В работе"],
  review: ["In review", "На проверке"],
  done: ["Done", "Готово"],
};
const outcomeLabels: Record<Outcome, [string, string]> = {
  passed: ["Checked, passed", "Проверено, соответствует"],
  failed: ["Checked, failed", "Проверено, не соответствует"],
  not_checked: ["Not checked", "Не проверялось"],
};
const invalidChangeUrl = ["Enter a URL starting with http:// or https://.", "Введите ссылку, начинающуюся с http:// или https://."] as const;

export default function ContextPanel(props: Props) {
  return <ContextContent key={`${props.project.id}/${props.data.task.id}`} {...props} />;
}

function ContextContent({ project, data, ...changes }: Props) {
  const { task } = data;
  const scope = { project_id: project.id, task_id: task.id };
  const identity = usePanelIdentity();
  const [agents, setAgents] = useState<Agent[]>([]);
  const actor = identity.identity;
  const isAdmin = actor?.role === "admin";
  useEffect(() => {
    if (!isAdmin) return;
    let current = true;
    api<{ items: Agent[] }>("agents_list").then(({ items }) => {
      if (current) setAgents(items);
    }).catch(() => { /* Author IDs still identify records when names are unavailable. */ });
    return () => { current = false; };
  }, [isAdmin]);
  const label: Label = author => authorLabel(author, agents, actor);
  const readOnly = project.archived || task.archived;
  const writable = !readOnly && task.status !== "done" && !!actor && (isAdmin || task.assignee_id === actor.id);
  const editable = { scope, writable, label, ...changes };

  return <div className="task-panels">
    {readOnly && <p className="task-panels-note">{t("Archived · read-only", "Архив · только просмотр")}</p>}
    {!readOnly && task.status !== "done" && identity.error && <div className="row task-panels-actions">
      <span className="error" role="alert">{identity.error}</span>
      <Button variant="outline" onClick={identity.retry}>{t("Retry access check", "Повторить проверку доступа")}</Button>
    </div>}
    <Handoffs {...editable} latest={data.latest_handoff} />
    <CodeRefs {...editable} refs={data.code_refs} />
    <History scope={scope} revision={data.terms.revision} version={task.version} latest={data.latest_review} label={label} />
  </div>;
}

function HandoffDetails({ handoff, label, latest }: { handoff: Handoff; label: Label; latest?: boolean }) {
  return <article className={`task-panels-entry${latest ? " task-panels-feature" : ""}`}>
    <div className="task-panels-entry-head">
      <strong>{latest ? t("Latest handoff", "Последняя сводка") : label(handoff.author)}</strong>
      <PanelTime date={handoff.created_at} />
    </div>
    {latest && <p className="task-panels-meta">{label(handoff.author)}</p>}
    <p className="task-panels-kicker">{t("Next step", "Следующий шаг")}</p>
    <p className="task-panels-text">{handoff.next_step}</p>
    <details className="task-panels-details">
      <summary>{t("Full handoff", "Полная сводка")}</summary>
      <dl className="task-panels-definition">
        {handoffFields.filter(field => field.key !== "next_step" && handoff[field.key]).map(field => <div key={field.key}>
          <dt>{t(...field.label)}</dt><dd className="task-panels-text">{handoff[field.key]}</dd>
        </div>)}
      </dl>
    </details>
  </article>;
}

function Handoffs({ scope, writable, latest, label, onRefresh, onDraftChange, onPendingChange }: Editable & { latest: Handoff | null }) {
  const action = usePanelAction(onPendingChange);
  const request = useRequestId();
  const [showHistory, setShowHistory] = useState(false);
  const [draft, setDraft] = useState<HandoffDraft>();
  usePanelDraft(onDraftChange, "handoff", !!draft && Object.values(draft).some(Boolean));

  async function publish() {
    if (!draft) return;
    const { done, checked, next_step, remaining, location_note } = draft;
    const input = {
      ...scope, done: done.trim(), checked: checked.trim(), next_step: next_step.trim(), remaining: remaining.trim(),
      ...(location_note.trim() ? { location_note: location_note.trim() } : {}),
    };
    await api("handoff_add", { ...input, request_id: request.for(input) });
    request.clear();
    setDraft(undefined);
    onRefresh();
  }

  return <section className="task-panels-section" aria-label={t("Handoffs", "Передача контекста")}>
    <div className="task-panels-heading">
      <div><h3 className="task-panels-section-title"><MessagesSquare aria-hidden="true" />{t("Handoffs", "Передача контекста")}</h3>
        <p className="muted">{t("A summary for the next work session.", "Сводка для следующей рабочей сессии.")}</p></div>
      {writable && !draft && <Button variant="outline" onClick={() => setDraft({
        next_step: "", done: "", checked: "", remaining: "", location_note: "",
      })}>{t("Add handoff", "Добавить сводку")}</Button>}
    </div>
    {latest ? <HandoffDetails handoff={latest} label={label} latest /> : <p className="task-panels-empty">{t("No handoffs yet.", "Сводок пока нет.")}</p>}
    {writable && draft && <form className="task-panels-form" onSubmit={event => { event.preventDefault(); void action.run(publish); }}>
      <h4>{t("New handoff", "Новая сводка")}</h4>
      {handoffFields.map(field => <label className="task-panels-field" key={field.key}>
        <span>{t(...field.label)}{!field.required && <small>{t(" · optional", " · необязательно")}</small>}</span>
        <textarea className="ui-input task-card-grow" rows={2} maxLength={2000} required={field.required} disabled={action.busy}
          value={draft[field.key]} onChange={event => setDraft({ ...draft, [field.key]: event.target.value })} />
      </label>)}
      {action.error && <p className="error" role="alert">{action.error}</p>}
      <div className="row task-panels-actions">
        <Button type="submit"
          disabled={action.busy || handoffFields.some(field => field.required && !draft[field.key].trim())}>
          {action.busy ? t("Publishing…", "Публикация…") : t("Publish handoff", "Опубликовать сводку")}
        </Button>
        <Button variant="outline" disabled={action.busy} onClick={() => setDraft(undefined)}>{t("Close form", "Закрыть форму")}</Button>
      </div>
    </form>}
    <details className="task-panels-details" onToggle={event => setShowHistory(event.currentTarget.open)}>
      <summary>{t("Handoff history", "История сводок")}</summary>
      {showHistory && <HandoffHistory key={latest?.id} scope={scope} latestId={latest?.id} label={label} />}
    </details>
  </section>;
}

function HandoffHistory({ scope, latestId, label }: { scope: Scope; latestId?: string; label: Label }) {
  const page = usePanelList<Handoff>("handoffs_list", scope);
  const items = page.items.filter(item => item.id !== latestId);
  return <div className="task-panels-list">
    {items.map(item => <HandoffDetails key={item.id} handoff={item} label={label} />)}
    <PageControls page={{ ...page, items }} empty={page.cursor
      ? t("There are no previous handoffs on this page.", "На этой странице нет предыдущих сводок.")
      : t("No previous handoffs yet.", "Предыдущих сводок пока нет.")} />
  </div>;
}

function httpUrl(value?: string | null) {
  if (!value || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch { return null; }
}

function CopyValue({ label, value }: { label: string; value: string }) {
  const [status, setStatus] = useState<"copied" | "selected">();
  const input = useRef<HTMLInputElement>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setStatus("copied");
    } catch {
      input.current?.focus();
      input.current?.select();
      setStatus("selected");
    }
  }
  return <div>
    <div className="task-panels-copy">
      <label className="task-panels-field">
        <span>{label}</span>
        <Input readOnly value={value} ref={input} />
      </label>
      <Button variant="outline" aria-label={t(`Copy: ${label}`, `Копировать: ${label}`)} onClick={() => void copy()}>{t("Copy", "Копировать")}</Button>
    </div>
    {status && <small className="muted" role="status">{status === "copied"
      ? t("Copied", "Скопировано")
      : t("Text selected. Copy it manually.", "Текст выделен. Скопируйте его вручную.")}</small>}
  </div>;
}

function CodeRefs({ scope, writable, refs, label, onRefresh, onDraftChange, onPendingChange }: Editable & { refs: CodeRef[] }) {
  const action = usePanelAction(onPendingChange);
  const request = useRequestId();
  const [draft, setDraft] = useState<CodeDraft>();
  usePanelDraft(onDraftChange, "code", !!draft && Object.values(draft).some(Boolean));

  async function add() {
    if (!draft) return;
    const { repo, branch, worktree, commit, change_url } = draft;
    if (commit.trim() && !/^[0-9a-f]{7,64}$/i.test(commit.trim())) {
      throw new PanelInputError("Commit: enter 7 to 64 hexadecimal characters.", "Коммит: введите от 7 до 64 шестнадцатеричных знаков.");
    }
    if (change_url.trim() && !httpUrl(change_url.trim())) {
      throw new PanelInputError(...invalidChangeUrl);
    }
    const input = {
      ...scope, repo: repo.trim(), ...(branch.trim() ? { branch: branch.trim() } : {}),
      ...(worktree.trim() ? { worktree: worktree.trim() } : {}), ...(commit.trim() ? { commit: commit.trim() } : {}),
      ...(change_url.trim() ? { change_url: change_url.trim() } : {}),
    };
    await api("code_ref_add", { ...input, request_id: request.for(input) });
    request.clear();
    setDraft(undefined);
    onRefresh();
  }

  return <section className="task-panels-section" aria-label={t("Git references", "Привязки к Git")}>
    <div className="task-panels-heading">
      <div><h3 className="task-panels-section-title"><GitBranch aria-hidden="true" />{t("Git references", "Привязки к Git")}</h3>
        <p className="muted">{t("Local repositories and links to changes.", "Локальные репозитории и ссылки на изменения.")}</p></div>
      {writable && !draft && <Button variant="outline" disabled={action.busy}
        onClick={() => setDraft({ repo: "", branch: "", worktree: "", commit: "", change_url: "" })}>{t("Add Git reference", "Добавить привязку")}</Button>}
    </div>
    {refs.length ? <ul className="task-panels-list">{refs.map(ref => {
      const url = httpUrl(ref.change_url);
      return <li key={ref.id} className="task-panels-entry">
        <div className="task-panels-entry-head"><strong>{label(ref.author)}</strong><PanelTime date={ref.created_at} /></div>
        <div className="task-panels-fields">
          {codeFields.filter(field => field.key !== "change_url").map(field => {
            const value = ref[field.key];
            return value && <CopyValue key={field.key} label={t(...field.label)} value={value} />;
          })}
        </div>
        {url && <a className="task-panels-link" href={url} target="_blank" rel="noopener noreferrer">{t("Open changes ↗", "Открыть изменения ↗")}</a>}
        {writable && <Button variant="destructive" disabled={action.busy}
          onClick={() => void action.run(async () => {
            await api("code_ref_remove", { ...scope, ref_id: ref.id });
            onRefresh();
          })}>{t("Remove Git reference", "Удалить привязку")}</Button>}
      </li>;
    })}</ul> : <p className="task-panels-empty">{t("No Git references yet. You can use a local path without a remote repository.",
      "Привязок пока нет. Можно указать локальный путь — удалённый репозиторий не нужен.")}</p>}
    {action.error && <p className="error" role="alert">{action.error}</p>}
    {writable && draft && <form className="task-panels-form" onSubmit={event => { event.preventDefault(); void action.run(add); }}>
      <h4>{t("New Git reference", "Новая привязка")}</h4>
      <div className="task-panels-fields">
        {codeFields.map(field => <label className="task-panels-field" key={field.key}>
          <span>{t(...field.label)}</span>
           <Input type={field.key === "change_url" ? "url" : "text"} required={field.key === "repo"}
            maxLength={field.key === "commit" ? 64 : 2048}
            placeholder={typeof field.placeholder === "string" ? field.placeholder : t(...field.placeholder)}
            value={draft[field.key]} disabled={action.busy}
            onInvalid={field.key === "change_url" ? event => {
              event.currentTarget.setCustomValidity(t(...invalidChangeUrl));
            } : undefined}
            onChange={event => {
              event.currentTarget.setCustomValidity("");
              setDraft({ ...draft, [field.key]: event.target.value });
            }} />
        </label>)}
      </div>
      <div className="row task-panels-actions">
        <Button type="submit" disabled={action.busy || !draft.repo.trim()}>{action.busy ? t("Saving…", "Сохранение…") : t("Save Git reference", "Сохранить привязку")}</Button>
        <Button variant="outline" disabled={action.busy} onClick={() => setDraft(undefined)}>{t("Close form", "Закрыть форму")}</Button>
      </div>
    </form>}
  </section>;
}

function Report({ review, revision, label }: { review: Review; revision: number; label: Label }) {
  return <div className="task-panels-report">
    <div className="task-panels-entry-head">
      <strong>{t(`Terms revision ${review.terms_revision}`, `Редакция условий ${review.terms_revision}`)}</strong>
      <span className="task-panels-meta">{label(review.author)} · <PanelTime date={review.created_at} /></span>
    </div>
    {review.terms_revision !== revision && <p className="task-panels-note">
      {t(`Outdated report: the current terms revision is ${revision}.`, `Устаревший отчёт: текущая редакция условий — ${revision}.`)}
    </p>}
    {review.out_of_scope && <div><strong>{t("Out of scope", "Вне задачи")}</strong><p className="task-panels-text">{review.out_of_scope}</p></div>}
    {review.results.length ? <ul className="task-panels-list">{review.results.map(result => <li key={result.criterion_id} className="task-panels-result">
      <span className="task-panels-pill" data-state={result.outcome}>{t(...outcomeLabels[result.outcome])}</span>
      <p className="task-panels-text"><strong>{result.text}</strong></p>
      <p className="task-panels-text">{result.note}</p>
    </li>)}</ul> : <p className="muted">{t("This revision had no acceptance criteria.", "В этой редакции не было критериев приёмки.")}</p>}
  </div>;
}

function History({ scope, revision, version, latest, label }: {
  scope: Scope; revision: number; version: number; latest: Review | null; label: Label;
}) {
  const target = useChangeTarget();
  const targetId = target?.kind === "status_changed" || target?.kind === "review_requested" ? target.source_id : undefined;
  const page = usePanelList<Transition>("history_list", scope, { revision: version, targetId });
  const targetEntry = usePanelTarget(targetId, page.items);
  return <section className="task-panels-section" aria-label={t("History and reports", "История и отчёты")}>
    <h3>{t("Review reports", "Отчёты о проверке")}</h3>
    {latest ? <Report review={latest} revision={revision} label={label} /> : <p className="task-panels-empty">{t("No review reports yet.", "Отчётов о проверке пока нет.")}</p>}
    <h3 className="task-panels-section-title"><HistoryIcon aria-hidden="true" />{t("Status history", "История переходов")}</h3>
    <ol className="task-panels-list task-panels-timeline">
      {page.items.map(transition => <li key={transition.id} className="task-panels-entry" {...targetEntry(transition.id)}>
        <div className="task-panels-entry-head">
          <strong>{transition.from_status ? `${transition.from_column_label
            ? t(transition.from_column_label.en, transition.from_column_label.ru)
            : t(...statusLabels[transition.from_status])} →` : t("Created ·", "Создана ·")} {transition.to_column_label
            ? t(transition.to_column_label.en, transition.to_column_label.ru) : t(...statusLabels[transition.to_status])}</strong>
          <PanelTime date={transition.created_at} />
        </div>
        <p className="task-panels-meta">{label(transition.author)}</p>
        {transition.review && <details className="task-panels-details"
          open={target?.kind === "review_requested" && transition.id === targetId ? true : undefined}>
          <summary>{t(`Review report · revision ${transition.review.terms_revision}`, `Отчёт о проверке · редакция ${transition.review.terms_revision}`)}</summary>
          <Report review={transition.review} revision={revision} label={label} />
        </details>}
      </li>)}
    </ol>
    <PageControls page={page} empty={t("No status changes yet.", "Переходов пока нет.")} />
  </section>;
}
