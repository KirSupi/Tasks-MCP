import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import Markdown from "react-markdown";
import Board from "./Board.js";
import { ChangeTargetContext, type ChangeTarget } from "./ChangeTarget.js";
import Inbox from "./Inbox.js";
import Settings from "./Settings.js";
import TaskCard from "./TaskCard.js";
import { api, ApiError, authStatus, onSessionExpired, sessionLogin, sessionLogout, setTimezone, uuid } from "./api.js";
import type { Agent, Project } from "./api.js";
import { t, useLanguage } from "./i18n.js";

const icons = {
  board: <><rect x="3" y="4" width="18" height="16" rx="3" /><path d="M9 4v16m6-16v16" /></>,
  inbox: <><path d="M3 13 6.6 5h10.8l3.6 8v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /><path d="M3 13h5l2 3h4l2-3h5" /></>,
  projects: <><path d="M3 8V6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z" /><path d="M3 9h18" /></>,
  settings: <><path d="M4 7h16M4 12h16M4 17h16" /><path d="M8 5v4m8 1v4m-5 1v4" /></>,
  help: <><path d="M12 6a8 8 0 0 0-8-2v14a8 8 0 0 1 8 2 8 8 0 0 1 8-2V4a8 8 0 0 0-8 2Zm0 0v14" /></>,
  add: <path d="M12 5v14M5 12h14" />,
  logout: <path d="M10 4H5v16h5m4-12 4 4-4 4m-5-4h9" />,
  refresh: <><path d="M20 7v5h-5M4 17v-5h5" /><path d="M5.5 8a7 7 0 0 1 11.6-2L20 9m-16 6 2.9 3A7 7 0 0 0 18.5 16" /></>,
  arrow: <path d="M5 12h14m-6-6 6 6-6 6" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  more: <path d="M5 12h.01m6.99 0h.01m6.99 0h.01" strokeWidth="3" />,
};
type IconName = keyof typeof icons;
type Page = "board" | "inbox" | "projects" | "settings" | "help";
type Identity = { id: string; role: "admin"; name: string; auth_enabled: boolean };
type Workspace = { identity: Identity; projects: Project[]; agents: Agent[] };
type ProjectEditor = { action: "create" } | { action: "rename" | "archive" | "restore"; project: Project };
type Startup = "loading" | "workspace" | "login" | "failed";

const pageLabels: Record<Page, readonly [string, string]> = {
  board: ["Board", "Доска"],
  inbox: ["Inbox", "Входящие"],
  projects: ["Projects", "Проекты"],
  settings: ["Settings", "Настройки"],
  help: ["Help and skills", "Помощь и скиллы"],
};
const navGroups: Page[][] = [["board", "inbox"], ["projects", "settings", "help"]];
const brandUrl = new URL("./brand.svg", import.meta.url).href;

function readPage(): Page {
  const hash = window.location.hash.slice(1);
  if (hash.startsWith("help/")) return "help";
  return Object.hasOwn(pageLabels, hash) ? hash as Page : "board";
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : t("The request failed.", "Не удалось выполнить запрос.");
}

function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">{icons[name]}</svg>;
}

function Brand() {
  return <div className="shell-brand">
    <img src={brandUrl} width="27" height="27" alt="" />
    <strong>Tasks <span>MCP</span></strong>
  </div>;
}

type ProjectRequest = { current: { name: string; id: string } | null };

function createProject(name: string, request: ProjectRequest) {
  if (request.current?.name !== name) request.current = { name, id: uuid() };
  return api<Project>("project_create", { name, request_id: request.current.id });
}

function FirstProject({ onCreated }: { onCreated: (project: Project) => void }) {
  const request = useRef<ProjectRequest["current"]>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setError("");
    try {
      onCreated(await createProject(name.trim(), request));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return <section className="shell-first" aria-labelledby="first-project-title">
    <svg className="shell-first-art" viewBox="0 0 252 122" fill="none" strokeWidth="1.25" strokeLinecap="round"
      strokeLinejoin="round" aria-hidden="true">
      <g className="shell-art-lines">
        <rect x="10" y="12" width="232" height="95" rx="5" />
        <path d="M10 33h232M87 12v95m77-95v95" />
        <path d="M22 23h20m57 0h20m57 0h20" />
        <rect x="20" y="43" width="55" height="21" rx="2" />
        <path d="M27 51h24m-24 5h15" />
        <rect x="20" y="72" width="55" height="21" rx="2" />
        <path d="M27 80h19m-19 5h28" />
        <rect x="97" y="43" width="55" height="21" rx="2" />
        <path d="M104 51h26m-26 5h13" />
        <rect x="174" y="43" width="55" height="21" rx="2" />
        <path d="M181 51h23m-23 5h15" />
      </g>
      <g className="shell-art-move">
        <path d="M107 73h36a7 7 0 0 1 7 7v11" strokeDasharray="2 4" />
        <path d="m146 87 4 4 4-4" />
        <rect x="159" y="80" width="55" height="23" rx="2" transform="rotate(-9 159 80)" />
        <path d="m168 87 25-4m-24 10 14-2" />
      </g>
    </svg>
    <h1 id="first-project-title">{t("Create your first project", "Создайте первый проект")}</h1>
    <p className="muted">{t("Your project will have a task board and an inbox for the team.", "В проекте будут доска задач и входящие для команды.")}</p>
    <form className="shell-first-form" onSubmit={submit}>
      <label htmlFor="first-project-name">{t("Project name", "Название проекта")}</label>
      <div className="shell-first-input">
        <input id="first-project-name" className="field" value={name} placeholder={t("For example, Website update", "Например, Обновление сайта")}
          maxLength={200} required disabled={busy} onChange={event => setName(event.target.value)} />
        <button className="btn primary" disabled={busy || !name.trim()}>{busy ? t("Creating…", "Создаём…") : t("Create project", "Создать проект")}</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
    <a className="shell-first-help" href="#help">{t("How to connect an agent", "Как подключить агента")} <Icon name="arrow" size={14} /></a>
  </section>;
}

function ProjectDialog({ editor, onClose, onSaved }: {
  editor: ProjectEditor; onClose: () => void; onSaved: (project: Project) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const request = useRef<{ name: string; id: string } | null>(null);
  const [name, setName] = useState(editor.action === "rename" ? editor.project.name : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const editingName = editor.action === "create" || editor.action === "rename";
  const title = {
    create: t("New project", "Новый проект"),
    rename: t("Rename project", "Переименовать проект"),
    archive: t("Archive project", "Архивировать проект"),
    restore: t("Restore project", "Восстановить проект"),
  }[editor.action];

  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const projectName = name.trim();
    if (busy || (editingName && !projectName)) return;
    setBusy(true);
    setError("");
    try {
      let project: Project;
      if (editor.action === "create") {
        project = await createProject(projectName, request);
      } else if (editor.action === "rename") {
        project = await api("project_rename", { project_id: editor.project.id, name: projectName });
      } else {
        project = await api("project_archive", { project_id: editor.project.id, archived: editor.action === "archive" });
      }
      onSaved(project);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return <dialog className="dialog shell-project-dialog" ref={ref} aria-labelledby="project-dialog-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <form className="stack" onSubmit={submit}>
      <div className="row shell-spread">
        <h2 id="project-dialog-title">{title}</h2>
        <button type="button" className="btn shell-icon-btn" title={t("Close", "Закрыть")} aria-label={t("Close", "Закрыть")} disabled={busy} onClick={onClose}><Icon name="close" /></button>
      </div>
      {editingName ? <label className="stack shell-label">{t("Project name", "Название проекта")}
        <input className="field" value={name} onChange={event => setName(event.target.value)} placeholder={t("For example, Website redesign", "Например, Редизайн сайта")} maxLength={200} required autoFocus />
      </label> : <p className="muted">
        {editor.action === "archive"
          ? t(`“${editor.project.name}” will remain available in read-only mode. You can restore it from the archive.`,
            `«${editor.project.name}» останется доступен для чтения. Вернуть проект в работу можно из архива.`)
          : t(`“${editor.project.name}” will be available for work again.`, `«${editor.project.name}» снова будет доступен для работы.`)}
      </p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row shell-dialog-actions">
        <button type="button" className="btn" disabled={busy} onClick={onClose}>{t("Cancel", "Отмена")}</button>
        <button className={`btn ${editor.action === "archive" ? "danger" : "primary"}`} disabled={busy || (editingName && !name.trim())}>
          {busy ? t("Saving…", "Сохраняем…") : {
            create: t("Create project", "Создать проект"), rename: t("Save", "Сохранить"),
            archive: t("Archive", "Архивировать"), restore: t("Restore", "Восстановить"),
          }[editor.action]}
        </button>
      </div>
    </form>
  </dialog>;
}

function ProjectsPage({ projects, selectedId, onOpen, onEdit }: {
  projects: Project[]; selectedId: string | null; onOpen: (id: string) => void; onEdit: (editor: ProjectEditor) => void;
}) {
  const active = projects.filter(project => !project.archived);
  const archived = projects.filter(project => project.archived);
  function renderGroup(items: Project[], title: string, empty: string) {
    return <section className="stack shell-project-group" aria-label={title}>
      <h2>{title} <span className="muted">{items.length}</span></h2>
      {items.length === 0 && <p className="muted shell-list-empty">{empty}</p>}
      {items.map(project => <article className="shell-project-item" key={project.id}>
        <span className="muted"><Icon name="projects" /></span>
        <div className="shell-project-name">
          <h3><a href="#board" onClick={event => { event.preventDefault(); onOpen(project.id); }}>{project.name}</a></h3>
          {project.archived && <span className="muted">{t("Read-only", "Только чтение")}</span>}
          {!project.archived && project.id === selectedId && <span className="muted">{t("Current project", "Текущий проект")}</span>}
        </div>
        {project.archived ? <button className="btn" onClick={() => onEdit({ action: "restore", project })}>{t("Restore", "Восстановить")}</button> :
          <details className="shell-project-menu"
            onBlur={event => {
              if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
            }}
            onKeyDown={event => {
              if (event.key !== "Escape" || !event.currentTarget.open) return;
              event.preventDefault();
              event.currentTarget.open = false;
              event.currentTarget.querySelector("summary")?.focus();
            }}>
            <summary className="btn shell-icon-btn" aria-label={t(`Actions for project “${project.name}”`, `Действия проекта «${project.name}»`)} title={t("Project actions", "Действия проекта")}>
              <Icon name="more" size={17} />
            </summary>
            <div className="shell-project-menu-items">
              {(["rename", "archive"] as const).map(action => <button type="button" key={action} onClick={event => {
                const menu = event.currentTarget.closest("details");
                if (menu) {
                  menu.open = false;
                  menu.querySelector("summary")?.focus();
                }
                onEdit({ action, project });
              }}>{action === "rename" ? t("Rename", "Переименовать") : t("Archive", "Архивировать")}</button>)}
            </div>
          </details>}
      </article>)}
    </section>;
  }

  return <div className="stack shell-page-stack">
    {renderGroup(active, t("Active", "Активные"), t("Create a project to get started.", "Создайте проект, чтобы начать работу."))}
    {renderGroup(archived, t("Archive", "Архив"), t("There are no archived projects yet.", "В архиве пока нет проектов."))}
  </div>;
}

type SkillInfo = { name: string; version: string; summary: string };
type Skill = Pick<SkillInfo, "name" | "version"> & { markdown: string };
const skillTitles: Partial<Record<string, string>> = {
  "start-session": "Start a session",
  "task-work": "Work on a task",
  feedback: "Respond to feedback and set reminders",
};

function skillFromHash() {
  return /^#help\/([a-z0-9-]+)$/.exec(window.location.hash)?.[1];
}

function withoutSkillMetadata(markdown: string) {
  return markdown.replace(/^\uFEFF?---[ \t]*\r?\n(?:(?!---[ \t]*(?:\r?\n|$))[^\n]*\n)*---[ \t]*(?:\r?\n|$)/, "");
}

function HelpPage({ authEnabled }: { authEnabled: boolean }) {
  const [skills, setSkills] = useState<SkillInfo[] | null>(null);
  const [requested, setRequested] = useState(skillFromHash);
  const selected = skills?.find(item => item.name === requested)?.name ?? skills?.[0]?.name;
  const [skill, setSkill] = useState<Skill | null>(null);
  const [listError, setListError] = useState("");
  const [detailError, setDetailError] = useState<{ name: string; message: string } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const article = useRef<HTMLElement>(null);

  useEffect(() => {
    const readSelection = () => setRequested(skillFromHash());
    window.addEventListener("hashchange", readSelection);
    return () => window.removeEventListener("hashchange", readSelection);
  }, []);

  useEffect(() => {
    let current = true;
    api<{ items: SkillInfo[] }>("skills_list").then(({ items }) => {
      if (current) setSkills(items);
    }).catch(failure => { if (current) setListError(errorMessage(failure)); });
    return () => { current = false; };
  }, [refresh]);

  useEffect(() => {
    if (!selected) return;
    let current = true;
    api<Skill>("skill_get", { name: selected })
      .then(result => { if (current) setSkill(result); })
      .catch(failure => { if (current) setDetailError({ name: selected, message: errorMessage(failure) }); });
    return () => { current = false; };
  }, [selected, refresh]);

  function selectSkill(name: string) {
    if (selected !== name) {
      setDetailError(null);
      setSkill(null);
      setRequested(name);
      window.location.hash = `help/${name}`;
    }
    article.current?.focus({ preventScroll: true });
    article.current?.scrollIntoView({ block: "start" });
  }

  const ready = skill !== null && skill.name === selected;
  const detailMessage = detailError?.name === selected ? detailError?.message : undefined;

  return <div className="stack shell-page-stack">
    <section className="panel shell-connect">
      <span className="shell-feature-icon"><Icon name="help" /></span>
      <div>
        <h2>{t("Connect to MCP", "Подключение к MCP")}</h2>
        <p className="muted">{t("Streamable HTTP transport. Enter this address in your MCP client settings:", "Транспорт Streamable HTTP. Укажите этот адрес в настройках MCP-клиента:")}</p>
        <code>{window.location.origin}/mcp</code>
        <p className="muted">{authEnabled
          ? <>{t("Send the agent key in the", "Передайте ключ агента в заголовке")} <code>Authorization: Bearer …</code>{t(" header.", ".")}</>
          : <>{t("Send the registered agent ID in the", "Передайте ID зарегистрированного агента в заголовке")} <code>X-Agent-Id</code>{t(" header.", ".")}</>}</p>
        <a href="#settings">{t("Manage agents and access", "Управление агентами и доступом")} <Icon name="arrow" size={14} /></a>
      </div>
    </section>
    <section className="stack" aria-labelledby="skills-title">
      <div className="row shell-spread">
        <h2 id="skills-title">{t("Built-in skills", "Встроенные скиллы")}</h2>
        <button className="btn" onClick={() => {
          setListError(""); setDetailError(null); setSkill(null); setRefresh(value => value + 1);
        }}><Icon name="refresh" size={16} /> {t("Refresh", "Обновить")}</button>
      </div>
      {listError && <p className="error" role="alert">{listError}</p>}
      {!listError && skills === null && <p className="muted" role="status">{t("Loading skills…", "Загружаем скиллы…")}</p>}
      {skills?.length === 0 && <p className="panel muted shell-list-empty">{t("No built-in skills yet.", "Встроенных скиллов пока нет.")}</p>}
      {!!skills?.length && <div className="shell-skills">
        <div className="stack">
          {skills.map(item =>
            <button type="button" key={item.name} className="panel shell-skill" aria-pressed={selected === item.name}
              aria-controls="skill-content" onClick={() => selectSkill(item.name)}>
              <span className="row shell-spread"><strong lang="en">{skillTitles[item.name] ?? item.name}</strong><span className="badge">{item.version}</span></span>
              <span className="muted" lang="en">{item.summary}</span>
            </button>)}
        </div>
        <article className="panel shell-skill-content" id="skill-content" ref={article} tabIndex={-1}
          aria-label={t("Skill instructions", "Инструкция скилла")} aria-busy={!ready && !detailMessage}>
          {detailMessage ? <p className="error" role="alert">{detailMessage}</p> : ready
            ? <div className="shell-skill-markdown" lang="en">
              <Markdown skipHtml components={{
                a: ({ href, children, title }) => {
                  const sibling = /^(?:\.\.\/|\.\/)?([a-z0-9-]+)\/SKILL\.md(?:#.*)?$/.exec(href ?? "")?.[1];
                  if (!sibling) return href ? <a href={href} title={title}>{children}</a> : <>{children}</>;
                  if (!skills.some(item => item.name === sibling)) return <>{children}</>;
                  return <a href={`#help/${sibling}`} title={title} onClick={event => {
                    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    selectSkill(sibling);
                  }}>{children}</a>;
                },
              }}>{withoutSkillMetadata(skill.markdown)}</Markdown>
            </div> : <p className="muted" role="status">{t("Loading instructions…", "Загружаем инструкцию…")}</p>}
        </article>
      </div>}
    </section>
  </div>;
}

function Gate({ startup, message, onLogin, onRetry }: {
  startup: Startup; message: string; onLogin: (key: string) => Promise<void>; onRetry: () => void;
}) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!key.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      await onLogin(key);
      setKey("");
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return <main className="shell-gate">
    <div className="shell-gate-main stack">
      <Brand />
      {startup === "login" ? <form className="stack shell-login" onSubmit={submit}>
        <h1>{t("Sign in to Tasks MCP", "Вход в Tasks MCP")}</h1>
        <p className="muted">{t("Enter the administrator key to open the workspace.", "Введите ключ администратора, чтобы открыть рабочее пространство.")}</p>
        <label className="stack shell-label">{t("Administrator key", "Ключ администратора")}
          <input className="field" type="password" autoComplete="current-password" value={key}
            onChange={event => setKey(event.target.value)} placeholder={t("Enter key", "Введите ключ")} required autoFocus />
        </label>
        {(error || message) && <p className="error" role="alert">{error || message}</p>}
        <button className="btn primary" disabled={busy || !key.trim()}>{busy ? t("Signing in…", "Входим…") : t("Sign in", "Войти")}</button>
      </form> : startup === "failed" ? <>
        <h1>{t("Could not open the workspace", "Не удалось открыть пространство")}</h1>
        <p className="error" role="alert">{message}</p>
        <button className="btn primary" onClick={onRetry}><Icon name="refresh" /> {t("Try again", "Повторить")}</button>
      </> : <p className="muted" role="status">{t("Connecting to the workspace…", "Подключаем рабочее пространство…")}</p>}
    </div>
  </main>;
}

export default function App() {
  const language = useLanguage();
  const [startup, setStartup] = useState<Startup>("loading");
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [error, setError] = useState("");
  const [page, setPage] = useState<Page>(readPage);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [editor, setEditor] = useState<ProjectEditor | null>(null);
  const [task, setTask] = useState<{
    id: string | null; projectId: string; target?: ChangeTarget; requestedTransition?: "review";
  } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [settingsRefresh, setSettingsRefresh] = useState(0);
  const [updating, setUpdating] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const loadVersion = useRef(0);
  const editorOpen = useRef(false);
  const projectDialogGeneration = useRef(0);

  useEffect(() => {
    document.documentElement.lang = language;
    document.title = t("Tasks MCP — Workspace", "Tasks MCP — Рабочее пространство");
    document.querySelector('meta[name="description"]')?.setAttribute("content",
      t("A workspace for tasks, projects, and MCP agents.", "Рабочее пространство для задач, проектов и MCP-агентов."));
  }, [language]);

  const editProject = useCallback((next: ProjectEditor | null) => {
    editorOpen.current = next !== null;
    if (next) {
      projectDialogGeneration.current += 1;
      setTask(null);
    }
    setEditor(next);
  }, []);

  const reload = useCallback(async (background = false) => {
    const version = ++loadVersion.current;
    setUpdating(true);
    setError("");
    if (!background) setStartup("loading");
    try {
      const identity = await api<Identity>("identity_get");
      const [projects, agents, settings] = await Promise.all([
        api<{ items: Project[] }>("projects_list", { include_archived: true }),
        api<{ items: Agent[] }>("agents_list"),
        api<{ timezone: string }>("settings_get"),
      ]);
      if (version !== loadVersion.current) return;
      setTimezone(settings.timezone);
      setWorkspace({ identity, projects: projects.items, agents: agents.items });
      setProjectId(previous => projects.items.some(item => item.id === previous)
        ? previous : (projects.items.find(item => !item.archived) ?? projects.items[0])?.id ?? null);
      setRefresh(value => value + 1);
      setStartup("workspace");
      return true;
    } catch (failure) {
      if (version !== loadVersion.current) return;
      if (failure instanceof ApiError && failure.code === "unauthenticated") {
        setWorkspace(null);
        setTask(null);
        editProject(null);
        try {
          const status = await authStatus();
          if (version !== loadVersion.current) return;
          if (!status.auth_enabled) {
            setError(t("The sign-in mode changed. Connect again.", "Режим входа изменился. Подключитесь снова."));
            setStartup("failed");
          } else {
            setStartup("login");
          }
        } catch (statusError) {
          if (version !== loadVersion.current) return;
          setError(errorMessage(statusError));
          setStartup("failed");
        }
      } else {
        setError(errorMessage(failure));
        if (!background) setStartup("failed");
      }
    } finally {
      if (version === loadVersion.current) setUpdating(false);
    }
  }, [editProject]);

  useEffect(() => {
    void reload();
    const unsubscribe = onSessionExpired(() => { void reload(true); });
    const navigate = () => { setPage(readPage()); setTask(null); };
    window.addEventListener("hashchange", navigate);
    return () => {
      loadVersion.current++;
      unsubscribe();
      window.removeEventListener("hashchange", navigate);
    };
  }, [reload]);

  function navigate(next: Page) {
    setPage(next);
    setTask(null);
    window.location.hash = next;
  }

  function selectProject(id: string) {
    setTask(null);
    setProjectId(id);
  }

  function savedProject(project: Project, created: boolean) {
    setWorkspace(previous => {
      if (!previous) return previous;
      const exists = previous.projects.some(item => item.id === project.id);
      const projects = exists ? previous.projects.map(item => item.id === project.id ? project : item) : [...previous.projects, project];
      return { ...previous, projects };
    });
    setRefresh(value => value + 1);
    if (created) {
      selectProject(project.id);
      navigate("board");
    }
    editProject(null);
  }

  async function logout() {
    setLoggingOut(true);
    setError("");
    try {
      await sessionLogout();
      setWorkspace(null);
      setTask(null);
      editProject(null);
      await reload();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setLoggingOut(false);
    }
  }

  if (startup !== "workspace" || !workspace) return <Gate startup={startup} message={error}
    onLogin={async key => { await sessionLogin(key); await reload(); }} onRetry={() => { void reload(); }} />;

  const { identity, projects, agents } = workspace;
  const project = projects.find(item => item.id === projectId) ?? null;
  const projectScreen = page === "board" || page === "inbox";
  const firstRun = projectScreen && !project;
  const openTask = (id: string | null, target?: ChangeTarget, requestedTransition?: "review") => {
    if (project && !editorOpen.current) setTask({ id, projectId: project.id, target, requestedTransition });
  };
  let content: ReactNode;
  if (page === "settings") content = <Settings key={settingsRefresh} projects={projects} agents={agents} onChanged={() => { void reload(true); }} />;
  else if (page === "help") content = <HelpPage authEnabled={identity.auth_enabled} />;
  else if (page === "projects") content = <ProjectsPage projects={projects} selectedId={projectId}
    onOpen={id => { selectProject(id); navigate("board"); }} onEdit={editProject} />;
  else if (!project) content = <FirstProject onCreated={created => savedProject(created, true)} />;
  else if (page === "inbox") content = <Inbox key={project.id} project={project} agents={agents} onOpen={openTask} />;
  else content = <Board key={project.id} project={project} agents={agents} refresh={refresh}
    getProjectDialogGeneration={() => projectDialogGeneration.current}
    onOpen={(id, requestedTransition) => openTask(id, undefined, requestedTransition)}
    onCreate={() => { if (!project.archived) openTask(null); }} />;

  return <div className="shell">
    <a className="shell-skip" href="#main-content" onClick={event => {
      event.preventDefault();
      document.getElementById("main-content")?.focus();
    }}>{t("Skip to content", "К содержимому")}</a>
    <aside className="shell-sidebar">
      <Brand />
      <div className="shell-selector">
        <div className="shell-selector-title">
          <label htmlFor="shell-project-select">{t("Current project", "Текущий проект")}</label>
          <button className="shell-side-add" type="button" title={t("Add project", "Добавить проект")} aria-label={t("Add project", "Добавить проект")}
            onClick={() => editProject({ action: "create" })}><Icon name="add" size={16} /></button>
        </div>
        <select id="shell-project-select" className="field" value={project?.id ?? ""} disabled={!projects.length}
          onChange={event => selectProject(event.target.value)}>
          {!projects.length && <option value="">{t("No projects", "Нет проектов")}</option>}
          {projects.some(item => !item.archived) && <optgroup label={t("Active", "Активные")}>
            {projects.filter(item => !item.archived).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </optgroup>}
          {projects.some(item => item.archived) && <optgroup label={t("Archive", "Архив")}>
            {projects.filter(item => item.archived).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </optgroup>}
        </select>
      </div>
      <nav className="shell-nav" aria-label={t("Main navigation", "Основная навигация")}>
        {navGroups.map(group => <div className="shell-nav-group" key={group[0]}>
          {group.map(destination => <a key={destination} href={`#${destination}`} aria-current={page === destination ? "page" : undefined}>
            <Icon name={destination} size={17} /><span>{t(...pageLabels[destination])}</span>
          </a>)}
        </div>)}
      </nav>
      <div className="shell-account">
        <strong title={identity.name}>{identity.name}</strong>
        <button className="shell-side-add" type="button" title={t("Refresh workspace", "Обновить пространство")} aria-label={t("Refresh workspace", "Обновить пространство")}
          disabled={updating || loggingOut} onClick={async () => {
            if (await reload(true) && page === "settings") setSettingsRefresh(value => value + 1);
          }}><Icon name="refresh" size={16} /></button>
        {identity.auth_enabled && <button className="shell-side-add" title={t("Sign out", "Выйти")} aria-label={t("Sign out", "Выйти")}
          disabled={loggingOut} onClick={() => { void logout(); }}><Icon name="logout" size={17} /></button>}
      </div>
    </aside>
    <main className={`shell-main${firstRun ? " shell-main-first" : ""}`} id="main-content" tabIndex={-1}>
      {page !== "board" && !firstRun && <header className="shell-heading">
        <h1>{t(...pageLabels[page])}</h1>
        {page === "inbox" && project && <span className="muted shell-heading-context">{project.name}</span>}
        {page === "projects" && <button className="btn primary" onClick={() => editProject({ action: "create" })}>
          <Icon name="add" /> {t("New project", "Новый проект")}
        </button>}
      </header>}
      {error && <p className="error shell-refresh-error" role="alert">{error}</p>}
      {content}
    </main>
    {editor && <ProjectDialog editor={editor} onClose={() => editProject(null)}
      onSaved={saved => savedProject(saved, editor.action === "create")} />}
    {!editor && task && project && task.projectId === project.id && <ChangeTargetContext.Provider value={task.target ?? null}>
      <TaskCard key={JSON.stringify([task.id, task.target, task.requestedTransition])} project={project} agents={agents}
        taskId={task.id} requestedTransition={task.requestedTransition}
        onClose={() => setTask(null)} onChanged={() => setRefresh(value => value + 1)} />
    </ChangeTargetContext.Provider>}
  </div>;
}
