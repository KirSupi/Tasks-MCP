import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Archive, ArrowRight, BookOpen, Bot, ChevronRight, ChevronsUpDown, CircleCheck, CircleHelp, Columns2, Ellipsis, Folder, Inbox as InboxIcon, LogOut, Moon, PanelLeft, Pencil, Plus, RefreshCw, Settings as SettingsIcon, Sun, Users, X } from "lucide-react";
import Markdown from "react-markdown";
import { LanguageSelect } from "./Appearance.js";
import Board from "./Board.js";
import { ChangeTargetContext, type ChangeTarget } from "./ChangeTarget.js";
import { Button } from "./components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./components/ui/dialog.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./components/ui/dropdown-menu.js";
import { Input } from "./components/ui/input.js";
import { ProjectMark } from "./components/ui/project-mark.js";
import { Sheet, SheetClose, SheetContent, SheetTitle, SheetTrigger } from "./components/ui/sheet.js";
import Inbox from "./Inbox.js";
import Settings, { AgentSettings } from "./Settings.js";
import People from "./People.js";
import ProjectAccessDialog from "./ProjectAccess.js";
import type { BoardColumn, BoardStatuses, ManagedAgent, Person, ProjectAccess } from "../src/contracts.js";
import TaskCard, { type TaskNavigationGuard } from "./TaskCard.js";
import { api, ApiError, authStatus, bindActor, onSessionExpired, sessionLogin, sessionLogout, setTimezone, uuid } from "./api.js";
import type { Project } from "./api.js";
import { t, useLanguage } from "./i18n.js";
import { setWorkspaceTheme } from "./lib/appearance.js";
import { qualifiedName } from "./lib/display-name.js";

const icons = {
  board: Columns2, inbox: InboxIcon, projects: Folder, settings: SettingsIcon, people: Users, agents: Bot,
  help: BookOpen, add: Plus, refresh: RefreshCw, arrow: ArrowRight,
};
type IconName = keyof typeof icons;
type Page = "board" | "inbox" | "projects" | "people" | "agents" | "settings" | "help";
type Identity = Person & { auth_enabled: boolean };
type Workspace = { identity: Identity; projects: Project[]; agents: ManagedAgent[]; people: Person[] };
type ProjectEditor = { action: "create" } | { action: "rename" | "archive" | "restore"; project: Project };
type Startup = "loading" | "workspace" | "login" | "failed";

const pageLabels: Record<Page, readonly [string, string]> = {
  board: ["Board", "Доска"],
  inbox: ["Inbox", "Входящие"],
  projects: ["Projects", "Проекты"],
  people: ["People", "Люди"],
  agents: ["AI agents", "ИИ-агенты"],
  settings: ["Settings", "Настройки"],
  help: ["Help and skills", "Помощь и скиллы"],
};
const pageDescriptions: Record<Exclude<Page, "board" | "inbox">, readonly [string, string]> = {
  projects: ["Manage your active and archived projects.", "Управляйте активными и архивными проектами."],
  people: ["Personal accounts and workspace access.", "Личные учётные записи и доступ к пространству."],
  agents: ["Connections, ownership, and project access for MCP clients.", "Подключения, владельцы и доступ к проектам для MCP-клиентов."],
  settings: ["Appearance and credentials.", "Оформление и ключи."],
  help: ["Connect an MCP client and explore the built-in skills.", "Подключите MCP-клиент и изучите встроенные скиллы."],
};
function readPage(): Page {
  const hash = window.location.hash.slice(1);
  if (hash.startsWith("help/")) return "help";
  return Object.hasOwn(pageLabels, hash) ? hash as Page : "board";
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : t("The request failed.", "Не удалось выполнить запрос.");
}

function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  const Glyph = icons[name];
  return <Glyph aria-hidden="true" size={size} strokeWidth={1.75} />;
}

function BrandMark() {
  return <span className="shell-brand-mark" aria-hidden="true">
    <svg width="19" height="19" viewBox="0 0 18 18" fill="currentColor">
      <path d="M3 8.5 8.5 3H15l-5.5 5.5H3ZM3 15.5 8.5 10H15l-5.5 5.5H3Z" />
    </svg>
  </span>;
}

function Brand() {
  return <div className="shell-brand">
    <BrandMark />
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
        <Input id="first-project-name" value={name} placeholder={t("For example, Website update", "Например, Обновление сайта")}
          maxLength={200} required disabled={busy} onChange={event => setName(event.target.value)} />
        <Button type="submit" disabled={busy || !name.trim()}>{busy ? t("Creating…", "Создаём…") : t("Create project", "Создать проект")}</Button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
    <a className="shell-first-help" href="#help">{t("How to connect an agent", "Как подключить агента")} <Icon name="arrow" size={14} /></a>
  </section>;
}

function ProjectDialog({ editor, projects, onClose, onSaved }: {
  editor: ProjectEditor; projects: Project[]; onClose: () => void; onSaved: (project: Project) => void;
}) {
  const origin = useRef(document.activeElement);
  const request = useRef<{ name: string; id: string } | null>(null);
  const [name, setName] = useState(editor.action === "rename" ? editor.project.name : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const editingName = editor.action === "create" || editor.action === "rename";
  const displayName = editor.action === "create" ? "" : qualifiedName(editor.project, projects);
  const title = {
    create: t("New project", "Новый проект"),
    rename: t("Rename project", "Переименовать проект"),
    archive: t("Archive project", "Архивировать проект"),
    restore: t("Restore project", "Восстановить проект"),
  }[editor.action];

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

  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className="shell-project-dialog" aria-describedby={editingName ? undefined : "project-dialog-description"}
      onPointerDownOutside={event => event.preventDefault()}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (origin.current instanceof HTMLElement && origin.current.isConnected) origin.current.focus();
        else document.getElementById("main-content")?.focus();
      }}>
    <form className="stack" onSubmit={submit}>
      <div className="row shell-spread">
        <DialogTitle>{title}</DialogTitle>
        <Button variant="ghost" size="icon" title={t("Close", "Закрыть")} aria-label={t("Close", "Закрыть")} disabled={busy} onClick={onClose}><X aria-hidden="true" /></Button>
      </div>
      {editingName ? <label className="stack shell-label">{t("Project name", "Название проекта")}
        <Input value={name} onChange={event => setName(event.target.value)} placeholder={t("For example, Website redesign", "Например, Редизайн сайта")} maxLength={200} required autoFocus />
      </label> : <DialogDescription id="project-dialog-description" className="muted">
        {editor.action === "archive"
          ? t(`“${displayName}” will remain available in read-only mode. You can restore it from the archive.`,
            `«${displayName}» останется доступен для чтения. Вернуть проект в работу можно из архива.`)
          : t(`“${displayName}” will be available for work again.`, `«${displayName}» снова будет доступен для работы.`)}
      </DialogDescription>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row shell-dialog-actions">
        <Button variant="outline" disabled={busy} onClick={onClose}>{t("Cancel", "Отмена")}</Button>
        <Button type="submit" variant={editor.action === "archive" ? "destructive" : "default"} disabled={busy || (editingName && !name.trim())}>
          {busy ? t("Saving…", "Сохраняем…") : {
            create: t("Create project", "Создать проект"), rename: t("Save", "Сохранить"),
            archive: t("Archive", "Архивировать"), restore: t("Restore", "Восстановить"),
          }[editor.action]}
        </Button>
      </div>
    </form>
    </DialogContent>
  </Dialog>;
}

function ProjectsPage({ projects, selectedId, onOpen, onEdit, directory, onAccess }: {
  projects: Project[]; selectedId: string | null; onOpen: (id: string) => void; onEdit: (editor: ProjectEditor) => void;
  directory: Record<string, ProjectAccess>; onAccess: (id: string) => void;
}) {
  const active = projects.filter(project => !project.archived);
  const archived = projects.filter(project => project.archived);
  function renderGroup(items: Project[], title: string, empty: string) {
    return <section className="stack shell-project-group" aria-label={title}>
      <h2>{title} <span className="shell-count">{items.length}</span></h2>
      {items.length === 0 && <p className="shell-surface muted shell-list-empty">{empty}</p>}
      {items.map(project => {
        const access = directory[project.id];
        const displayName = qualifiedName(project, projects);
        return <article className="shell-surface shell-project-item" key={project.id}>
        <ProjectMark alternate={project.id !== selectedId} />
        <div className="shell-project-name">
          <h3><a href="#board" onClick={event => { event.preventDefault(); onOpen(project.id); }}>{displayName}</a></h3>
          {project.archived && <span className="shell-status"><Archive aria-hidden="true" />{t("Read-only", "Только чтение")}</span>}
          {!project.archived && project.id === selectedId && <span className="shell-status" data-tone="accent"><CircleCheck aria-hidden="true" />{t("Current project", "Текущий проект")}</span>}
          {access && <p className="project-owner muted">{t("Owner:", "Владелец:")} {qualifiedName(access.owner, access.participants.filter(actor => actor.role !== "agent"))}</p>}
        </div>
        <div className="project-row-actions">
          {access?.capabilities.manage_members && <Button variant="outline" onClick={() => onAccess(project.id)}>{t("Manage access", "Настроить доступ")}</Button>}
          {project.archived ? access?.capabilities.archive_project && <Button variant="outline" onClick={() => onEdit({ action: "restore", project })}
            aria-label={displayName !== project.name ? t(`Restore ${displayName}`, `Восстановить ${displayName}`) : undefined}>{t("Restore", "Восстановить")}</Button> :
            (access?.capabilities.rename_project || access?.capabilities.archive_project) && <ProjectActions project={project} displayName={displayName} access={access} onEdit={onEdit} />}
        </div>
      </article>;
      })}
    </section>;
  }

  return <div className="stack shell-page-stack">
    {renderGroup(active, t("Active", "Активные"), t("Create a project to get started.", "Создайте проект, чтобы начать работу."))}
    {renderGroup(archived, t("Archive", "Архив"), t("There are no archived projects yet.", "В архиве пока нет проектов."))}
  </div>;
}

function ProjectActions({ project, displayName, access, onEdit }: {
  project: Project; displayName: string; access: ProjectAccess; onEdit: (editor: ProjectEditor) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const selected = useRef<"rename" | "archive" | null>(null);
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button ref={trigger} variant="ghost" size="icon"
        aria-label={t(`Actions for project “${displayName}”`, `Действия проекта «${displayName}»`)}
        title={t("Project actions", "Действия проекта")}>
        <Ellipsis aria-hidden="true" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" onCloseAutoFocus={event => {
      const action = selected.current;
      if (!action) return;
      selected.current = null;
      event.preventDefault();
      trigger.current?.focus();
      onEdit({ action, project });
    }}>
      {access.capabilities.rename_project && <DropdownMenuItem onSelect={() => { selected.current = "rename"; }}><Pencil aria-hidden="true" />{t("Rename", "Переименовать")}</DropdownMenuItem>}
      {access.capabilities.archive_project && <DropdownMenuItem onSelect={() => { selected.current = "archive"; }}><Archive aria-hidden="true" />{t("Archive", "Архивировать")}</DropdownMenuItem>}
    </DropdownMenuContent>
  </DropdownMenu>;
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
    <section className="shell-surface shell-connect">
      <div>
        <h2>{t("Connect to MCP", "Подключение к MCP")}</h2>
        <p className="muted">{t("Streamable HTTP transport. Enter this address in your MCP client settings:", "Транспорт Streamable HTTP. Укажите этот адрес в настройках MCP-клиента:")}</p>
        <code>{window.location.origin}/mcp</code>
        <p className="muted">{authEnabled
          ? <>{t("Send the agent key in the", "Передайте ключ агента в заголовке")} <code>Authorization: Bearer …</code>{t(" header.", ".")}</>
          : <>{t("Send the registered agent ID in the", "Передайте ID зарегистрированного агента в заголовке")} <code>X-Agent-Id</code>{t(" header.", ".")}</>}</p>
        <a href="#agents">{t("Manage agents and access", "Управление агентами и доступом")} <Icon name="arrow" size={14} /></a>
      </div>
    </section>
    <section className="stack" aria-labelledby="skills-title">
      <div className="row shell-spread">
        <h2 id="skills-title">{t("Built-in skills", "Встроенные скиллы")}</h2>
        <Button variant="outline" onClick={() => {
          setListError(""); setDetailError(null); setSkill(null); setRefresh(value => value + 1);
        }}><Icon name="refresh" size={16} /> {t("Refresh", "Обновить")}</Button>
      </div>
      {listError && <p className="error" role="alert">{listError}</p>}
      {!listError && skills === null && <p className="muted" role="status">{t("Loading skills…", "Загружаем скиллы…")}</p>}
      {skills?.length === 0 && <p className="shell-surface muted shell-list-empty">{t("No built-in skills yet.", "Встроенных скиллов пока нет.")}</p>}
      {!!skills?.length && <div className="shell-skills">
        <div className="shell-skill-list">
          {skills.map(item =>
            <Button variant="outline" key={item.name} className="shell-surface shell-skill" aria-pressed={selected === item.name}
              aria-controls="skill-content" onClick={() => selectSkill(item.name)}>
              <span className="shell-skill-title"><strong lang="en">{skillTitles[item.name] ?? item.name}</strong><span className="shell-count">{item.version}</span></span>
              <span className="muted shell-skill-summary" lang="en">{item.summary}</span>
            </Button>)}
        </div>
        <article className="shell-surface shell-skill-content" id="skill-content" ref={article} tabIndex={-1}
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
  const [error, setError] = useState<{ text: string; language: ReturnType<typeof useLanguage> } | null>(null);
  const language = useLanguage();
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!key.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onLogin(key);
      setKey("");
    } catch (failure) {
      setError({ text: errorMessage(failure), language });
    } finally {
      setBusy(false);
    }
  }

  return <main className="shell-gate">
    <div className="shell-gate-main shell-surface stack">
      <div className="row shell-spread">
        <Brand />
        {startup === "login" && <ThemeButton />}
      </div>
      {startup === "login" ? <form className="stack shell-login" onSubmit={submit}>
        <div className="shell-login-heading">
          <h1>{t("Sign in to Tasks MCP", "Вход в Tasks MCP")}</h1>
          <p className="muted">{t("Use the personal key issued for your account to open your projects and inbox.", "Введите личный ключ вашей учётной записи, чтобы открыть свои проекты и входящие.")}</p>
        </div>
        <label className="stack shell-label">{t("Personal key", "Личный ключ")}
          <Input type="password" autoComplete="current-password" value={key}
            onChange={event => { setKey(event.target.value); setError(null); }}
            placeholder={t("Enter key", "Введите ключ")} required autoFocus />
        </label>
        {(error || message) && <p className="error" role="alert">{error
          ? error.language === language ? error.text : t("Sign-in failed.", "Не удалось войти.")
          : message}</p>}
        <Button type="submit" disabled={busy || !key.trim()}>{busy ? t("Signing in…", "Входим…") : t("Sign in", "Войти")}</Button>
        <LanguageSelect className="shell-login-language" />
      </form> : startup === "failed" ? <>
        <h1>{t("Could not open the workspace", "Не удалось открыть пространство")}</h1>
        <p className="error" role="alert">{message}</p>
        <Button onClick={onRetry}><Icon name="refresh" /> {t("Try again", "Повторить")}</Button>
      </> : <p className="muted" role="status">{t("Connecting to the workspace…", "Подключаем рабочее пространство…")}</p>}
    </div>
  </main>;
}

function ThemeButton() {
  function isDark() {
    const theme = document.documentElement.dataset.theme;
    return theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  }
  const [dark, setDark] = useState(isDark);

  useEffect(() => {
    const scheme = matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setDark(isDark());
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    scheme.addEventListener("change", sync);
    return () => {
      observer.disconnect();
      scheme.removeEventListener("change", sync);
    };
  }, []);

  const label = dark ? t("Switch to light mode", "Включить светлую тему") : t("Switch to dark mode", "Включить тёмную тему");
  return <Button variant="ghost" size="icon" title={label} aria-label={label}
    onClick={() => setWorkspaceTheme(dark ? "light" : "dark")}>
    {dark ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
  </Button>;
}

export default function App() {
  const language = useLanguage();
  const [startup, setStartup] = useState<Startup>("loading");
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [error, setError] = useState("");
  const [page, setPage] = useState<Page>(readPage);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [editor, setEditor] = useState<ProjectEditor | null>(null);
  const [accessId, setAccessId] = useState<string | null>(null);
  const [directory, setDirectory] = useState<Record<string, ProjectAccess>>({});
  const [accessError, setAccessError] = useState("");
  const [task, setTask] = useState<{
    id: string | null; projectId: string; target?: ChangeTarget; requestedTransition?: BoardColumn;
  } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [boardQuery, setBoardQuery] = useState({ key: '', revision: 0 });
  const [columnState, setColumnState] = useState<{
    projectId: string; refresh: number; query: typeof boardQuery; settings?: BoardStatuses; failure?: unknown;
  }>();
  const [settingsRefresh, setSettingsRefresh] = useState(0);
  const [updating, setUpdating] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [narrow, setNarrow] = useState(() => matchMedia("(max-width: 780px)").matches);
  const loadVersion = useRef(0);
  const editorOpen = useRef(false);
  const projectDialogGeneration = useRef(0);
  const taskNavigation = useRef<TaskNavigationGuard | null>(null);
  const acceptedHash = useRef(window.location.hash);
  const leaveTask = useCallback<TaskNavigationGuard>((proceed, cancel) => {
    if (taskNavigation.current) taskNavigation.current(proceed, cancel);
    else proceed();
  }, []);
  const refreshBoard = useCallback(() => setRefresh(value => value + 1), []);
  const updateBoardQuery = useCallback((key: string) => {
    setBoardQuery(previous => previous.key === key ? previous : { key, revision: previous.revision + 1 });
  }, []);

  const visibleProjects = workspace?.projects;
  useEffect(() => {
    if (!visibleProjects || startup !== "workspace") return;
    const ids = page === "projects" || page === "agents" ? visibleProjects.map(project => project.id) : projectId ? [projectId] : [];
    let active = true;
    setAccessError("");
    for (const id of ids) {
      api<ProjectAccess>("project_access_get", { project_id: id }).then(access => {
        if (active) setDirectory(current => ({ ...current, [id]: access }));
      }).catch(failure => {
        if (!active) return;
        setDirectory(current => {
          const next = { ...current };
          delete next[id];
          return next;
        });
        setAccessError(errorMessage(failure));
      });
    }
    return () => { active = false; };
  }, [visibleProjects, projectId, page, refresh, startup]);

  useEffect(() => {
    if (!projectId || startup !== "workspace") return;
    let current = true;
    api<BoardStatuses>("board_statuses_get", { project_id: projectId }).then(settings => {
      if (current) setColumnState({ projectId, refresh, query: boardQuery, settings });
    }).catch(failure => {
      if (current) setColumnState({ projectId, refresh, query: boardQuery, failure });
    });
    return () => { current = false; };
  }, [projectId, startup, refresh, boardQuery]);

  useEffect(() => {
    const query = matchMedia("(max-width: 780px)");
    function sync() {
      setNarrow(query.matches);
      if (!query.matches) setNavOpen(false);
    }
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    document.documentElement.lang = language;
    document.title = t("Tasks MCP — Workspace", "Tasks MCP — Рабочее пространство");
    document.querySelector('meta[name="description"]')?.setAttribute("content",
      t("A workspace for tasks, projects, and MCP agents.", "Рабочее пространство для задач, проектов и MCP-агентов."));
  }, [language]);

  const editProject = useCallback((next: ProjectEditor | null) => {
    if (!next) {
      editorOpen.current = false;
      setEditor(null);
      return;
    }
    leaveTask(() => {
      editorOpen.current = true;
      projectDialogGeneration.current += 1;
      setTask(null);
      setEditor(next);
    });
  }, [leaveTask]);

  const reload = useCallback(async (background = false) => {
    const version = ++loadVersion.current;
    setUpdating(true);
    setError("");
    if (!background) setStartup("loading");
    try {
      const identity = await api<Identity>("identity_get");
      if (version !== loadVersion.current) return;
      bindActor(identity.id);
      const [projects, agents, settings, people] = await Promise.all([
        api<{ items: Project[] }>("projects_list", { include_archived: true }),
        api<{ items: ManagedAgent[] }>("agent_directory"),
        api<{ timezone: string }>("settings_get"),
        identity.role === "admin" ? api<{ items: Person[] }>("people_list") : { items: [identity] },
      ]);
      if (version !== loadVersion.current) return;
      setTimezone(settings.timezone);
      setWorkspace({ identity, projects: projects.items, agents: agents.items, people: people.items });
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

  const onWorkspaceChanged = useCallback(() => { void reload(true); }, [reload]);

  useEffect(() => {
    void reload();
    const unsubscribe = onSessionExpired(() => { window.location.reload(); });
    const navigate = () => {
      const nextHash = window.location.hash;
      if (nextHash === acceptedHash.current) return;
      leaveTask(() => {
        if (window.location.hash !== nextHash) return;
        acceptedHash.current = nextHash;
        setPage(readPage());
        setTask(null);
        setNavOpen(false);
      }, () => {
        if (window.location.hash === nextHash) {
          window.history.replaceState(window.history.state, "", acceptedHash.current || window.location.pathname + window.location.search);
        }
      });
    };
    window.addEventListener("hashchange", navigate);
    return () => {
      loadVersion.current++;
      unsubscribe();
      window.removeEventListener("hashchange", navigate);
    };
  }, [reload, leaveTask]);

  function navigate(next: Page, nextProject?: string) {
    leaveTask(() => {
      setNavOpen(false);
      setPage(next);
      setTask(null);
      if (nextProject) setProjectId(nextProject);
      acceptedHash.current = `#${next}`;
      window.location.hash = next;
    });
  }

  function selectProject(id: string) {
    leaveTask(() => {
      setTask(null);
      setProjectId(id);
      setNavOpen(false);
    });
  }

  function savedProject(project: Project, created: boolean) {
    setWorkspace(previous => {
      if (!previous) return previous;
      const exists = previous.projects.some(item => item.id === project.id);
      const projects = exists ? previous.projects.map(item => item.id === project.id ? project : item) : [...previous.projects, project];
      return { ...previous, projects };
    });
    setRefresh(value => value + 1);
    if (created) navigate("board", project.id);
    editProject(null);
  }

  async function logout() {
    setLoggingOut(true);
    setError("");
    try {
      await sessionLogout();
      setWorkspace(null);
      setTask(null);
      setProjectId(null);
      setDirectory({});
      setAccessId(null);
      setColumnState(undefined);
      setBoardQuery({ key: "", revision: 0 });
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

  const { identity, projects, agents, people } = workspace;
  const project = projects.find(item => item.id === projectId) ?? null;
  const access = project ? directory[project.id] : undefined;
  const accessProject = accessId ? projects.find(item => item.id === accessId) : undefined;
  const accessDialog = accessProject ? directory[accessProject.id] : undefined;
  const activeProjects = projects.filter(item => !item.archived);
  const archivedProjects = projects.filter(item => item.archived);
  const alternateMark = (item: Project) => item.id !== projectId;
  const projectScreen = page === "board" || page === "inbox";
  const firstRun = projectScreen && !project;
  const activeColumns = columnState?.projectId === project?.id ? columnState : undefined;
  // Refresh the board's task pages once the matching column definitions arrive.
  const boardRefresh = activeColumns?.refresh ?? refresh;
  const openTask = (id: string | null, target?: ChangeTarget, requestedTransition?: BoardColumn) => {
    if (project && !editorOpen.current) leaveTask(() => {
      setTask({ id, projectId: project.id, target, requestedTransition });
    });
  };
  let content: ReactNode;
  if (page === "settings") content = <Settings key={settingsRefresh} projects={projects} agents={agents} people={people}
    identity={identity} authEnabled={identity.auth_enabled} onChanged={onWorkspaceChanged}/>;
  else if (page === "people") content = <People identity={identity} people={people} authEnabled={identity.auth_enabled} onChanged={onWorkspaceChanged}/>;
  else if (page === "agents") content = <AgentSettings projects={projects} agents={agents} people={people} identity={identity}
    authEnabled={identity.auth_enabled} onChanged={onWorkspaceChanged}
    ownerProjects={id => projects.filter(item => directory[item.id]?.participants.some(person => person.id === id))}/>;
  else if (page === "help") content = <HelpPage authEnabled={identity.auth_enabled} />;
  else if (page === "projects") content = <ProjectsPage projects={projects} selectedId={projectId}
    onOpen={id => navigate("board", id)} onEdit={editProject} directory={directory} onAccess={setAccessId} />;
  else if (!project) content = <FirstProject onCreated={created => savedProject(created, true)} />;
  else if (page === "inbox") content = <Inbox key={project.id} project={project}
    agents={agents.filter(agent => agent.owner.id === identity.id && agent.enrolled)} onOpen={openTask} />;
  else content = <Board key={project.id} project={project} alternateMark={alternateMark(project)} identity={identity} access={access}
    refresh={boardRefresh} settings={activeColumns?.settings}
    readyQuery={activeColumns?.query === boardQuery ? boardQuery : undefined} onQueryChange={updateBoardQuery}
    settingsFailure={activeColumns?.failure} onRefresh={refreshBoard}
    getProjectDialogGeneration={() => projectDialogGeneration.current}
    onOpen={(id, requestedTransition) => openTask(id, undefined, requestedTransition)}
    onCreate={() => { if (!project.archived) openTask(null); }} />;

  function navLink(destination: Page) {
    return <a className="shell-nav-item" href={`#${destination}`} aria-current={page === destination ? "page" : undefined}
      onClick={() => setNavOpen(false)}>
      <Icon name={destination} size={16} /><span>{t(...pageLabels[destination])}</span>
    </a>;
  }

  function addProject() {
    setNavOpen(false);
    editProject({ action: "create" });
  }

  const navigation = <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="shell-workspace" aria-label={t("Current project", "Текущий проект")} disabled={!projects.length}>
          <BrandMark /><span className="shell-nav-copy"><strong>Tasks</strong>
            <small>{t("Personal workspace", "Личное пространство")}</small></span>
          <ChevronsUpDown aria-hidden="true" size={16} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="shell-workspace-menu">
        <DropdownMenuRadioGroup value={projectId ?? ""} onValueChange={selectProject}>
          {activeProjects.map(item => <DropdownMenuRadioItem key={item.id} value={item.id}>
            <ProjectMark alternate={alternateMark(item)} /><span className="shell-menu-name">{item.name}</span>
          </DropdownMenuRadioItem>)}
          {!!archivedProjects.length && <>
            <DropdownMenuLabel>{t("Archive", "Архив")}</DropdownMenuLabel>
            {archivedProjects.map(item => <DropdownMenuRadioItem key={item.id} value={item.id}>
              <ProjectMark alternate={alternateMark(item)} /><span className="shell-menu-name">{item.name}</span>
            </DropdownMenuRadioItem>)}
          </>}
        </DropdownMenuRadioGroup>
        {!!projects.length && <DropdownMenuSeparator />}
        <DropdownMenuItem onSelect={addProject}><Plus aria-hidden="true" /> {t("New project", "Новый проект")}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>

    <nav aria-label={t("Workspace navigation", "Навигация пространства")}>
      <p className="shell-nav-label">{t("Workspace", "Пространство")}</p>
      {navLink("board")}
      {navLink("inbox")}
      {navLink("people")}
      {navLink("agents")}
    </nav>
    <div className="shell-nav-divider" />
    <nav className="shell-project-nav" aria-label={t("Projects", "Проекты")}>
      <div className="shell-project-nav-heading">
        <a href="#projects" aria-current={page === "projects" ? "page" : undefined}
          onClick={() => setNavOpen(false)}>{t("Projects", "Проекты")}</a>
        <Button variant="ghost" size="icon" aria-label={t("Add project", "Добавить проект")}
          title={t("Add project", "Добавить проект")} onClick={addProject}><Plus aria-hidden="true" /></Button>
      </div>
      <div className="shell-project-links">
        {activeProjects.map(item => <button key={item.id} type="button" className="shell-nav-item" title={item.name}
          aria-pressed={item.id === projectId} onClick={() => navigate("board", item.id)}>
          <ProjectMark alternate={alternateMark(item)} /><span>{item.name}</span>
        </button>)}
      </div>
    </nav>
    <div className="shell-bottom">
      <nav aria-label={t("Workspace tools", "Инструменты пространства")}>
        <a className="shell-nav-item" href="#help" aria-current={page === "help" ? "page" : undefined}
          title={t(...pageLabels.help)} onClick={() => setNavOpen(false)}>
          <CircleHelp aria-hidden="true" size={16} /><span>{t(...pageLabels.help)}</span>
        </a>
        {navLink("settings")}
      </nav>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className="shell-account" title={identity.name}>
            <span className="shell-avatar" aria-hidden="true">{identity.name.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join("").toLocaleUpperCase()}</span>
            <span className="shell-nav-copy"><strong>{identity.name}</strong>
              <small>{t("Personal account", "Личная учётная запись")}</small></span>
            <Ellipsis aria-hidden="true" size={16} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="top" className="shell-workspace-menu">
          <DropdownMenuItem disabled={updating || loggingOut} onSelect={async () => {
            if (await reload(true) && page === "settings") setSettingsRefresh(value => value + 1);
          }}><RefreshCw aria-hidden="true" /> {t("Refresh workspace", "Обновить пространство")}</DropdownMenuItem>
           {identity.auth_enabled && <DropdownMenuItem disabled={loggingOut} onSelect={() => leaveTask(() => {
             setNavOpen(false);
             void logout();
           })}><LogOut aria-hidden="true" /> {t("Sign out", "Выйти")}</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  </>;

  return <Sheet open={navOpen} onOpenChange={setNavOpen}><div className="shell" data-board={page === "board" && !firstRun}>
    <a className="shell-skip" href="#main-content" onClick={event => {
      event.preventDefault();
      document.getElementById("main-content")?.focus();
    }}>{t("Skip to content", "К содержимому")}</a>
    {!narrow ? <aside className="shell-sidebar">{navigation}</aside> :
      <SheetContent side="left" className="shell-sidebar shell-drawer" aria-describedby={undefined}>
        <SheetTitle className="shell-sr-only">{t("Workspace navigation", "Навигация пространства")}</SheetTitle>
        <SheetClose asChild>
          <Button variant="ghost" size="icon" className="shell-drawer-close"
            aria-label={t("Close navigation", "Закрыть навигацию")}><X aria-hidden="true" /></Button>
        </SheetClose>
        {navigation}
      </SheetContent>}
    <div className="shell-content">
      <header className="shell-topbar">
        <div className="shell-crumbs">
          {narrow && <SheetTrigger asChild>
            <Button variant="ghost" size="icon" className="shell-mobile-menu"
              title={t("Open navigation", "Открыть навигацию")} aria-label={t("Open navigation", "Открыть навигацию")}>
              <PanelLeft aria-hidden="true" />
            </Button>
          </SheetTrigger>}
          {page !== "board" ? <nav className="shell-breadcrumb" aria-label={t("Breadcrumb", "Навигационная цепочка")}>
            {page === "inbox" && project ? <>
              <ProjectMark alternate={alternateMark(project)} /><span className="shell-crumb-project" title={project.name}>{project.name}</span>
              <ChevronRight aria-hidden="true" size={13} />
            </> : <>
              <span className="shell-crumb-parent">{t("Workspace", "Пространство")}</span>
              <ChevronRight className="shell-crumb-parent" aria-hidden="true" size={13} />
            </>}
            <strong aria-current="page">{t(...pageLabels[page])}</strong>
          </nav> : narrow ? <strong>Tasks</strong> : project ? <>
            <span className="shell-crumb-parent">{t("Projects", "Проекты")}</span><span className="shell-crumb-parent" aria-hidden="true">/</span>
            <ProjectMark alternate={alternateMark(project)} /><strong title={project.name}>{project.name}</strong>
          </> : <strong>{t("Workspace", "Пространство")}</strong>}
        </div>
        {page !== "settings" && <ThemeButton />}
      </header>
      <main className={`shell-main${firstRun ? " shell-main-first" : ""}`} id="main-content" tabIndex={-1}>
        {page === "board" || firstRun ? <>
          {(error || accessError) && <p className="error shell-refresh-error" role="alert">{error || accessError}</p>}
          {content}
        </> : <div className="shell-secondary">
          <header className="shell-heading">
            <span className="shell-heading-icon"><Icon name={page} size={23} /></span>
            <div className="shell-heading-copy">
              <h1>{t(...pageLabels[page])}</h1>
              <p className="muted">{page === "inbox"
                ? t(`Task activity in ${project?.name ?? ""}`, `События задач проекта «${project?.name ?? ""}»`)
                : t(...pageDescriptions[page])}</p>
            </div>
            {page === "projects" && <Button className="shell-heading-action" onClick={() => editProject({ action: "create" })}>
              <Icon name="add" /> {t("New project", "Новый проект")}
            </Button>}
          </header>
          {(error || accessError) && <p className="error shell-refresh-error" role="alert">{error || accessError}</p>}
          {content}
        </div>}
      </main>
    </div>
    {editor && <ProjectDialog editor={editor} projects={projects} onClose={() => editProject(null)}
      onSaved={saved => savedProject(saved, editor.action === "create")} />}
    {accessProject && accessDialog && <ProjectAccessDialog key={accessProject.id} project={accessProject} access={accessDialog}
      people={identity.role === "admin" ? people : []} onClose={() => setAccessId(null)} onChanged={value => {
        setDirectory(current => ({ ...current, [accessProject.id]: value }));
        onWorkspaceChanged();
      }}/>}
    {!editor && task && project && task.projectId === project.id && <ChangeTargetContext.Provider value={task.target ?? null}>
      <TaskCard key={JSON.stringify([task.id, task.target, task.requestedTransition?.id])} project={project} identity={identity} access={access}
        settings={activeColumns?.settings} settingsFailure={activeColumns?.failure} onReloadColumns={refreshBoard}
        taskId={task.id} requestedTransition={task.requestedTransition} navigationGuard={taskNavigation}
        onClose={() => setTask(null)} onChanged={refreshBoard} />
    </ChangeTargetContext.Provider>}
  </div></Sheet>;
}
