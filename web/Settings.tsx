import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Copy, Plus } from 'lucide-react';
import { api, ApiError, toLocal, uuid, type Project } from './api.js';
import type { Agent, AgentConnection, CreatedKey, KeyInfo, ManagedAgent, Person, Principal } from '../src/contracts.js';
import Appearance from './Appearance.js';
import BoardColumns, { columnsEditorLabel } from './BoardColumns.js';
import { Button } from './components/ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './components/ui/dialog.js';
import { Input } from './components/ui/input.js';
import { language, locale, t } from './i18n.js';
import { qualifiedName } from './lib/display-name.js';
import './settings.css';

type Props = { projects: Project[]; onChanged: () => void; people: Person[]; identity: Person; authEnabled: boolean; agents: ManagedAgent[] };
type PreferencesData = { timezone: string; max_file_bytes: number; auth_enabled: boolean };
type Issue = { cause: unknown; requestedLanguage: ReturnType<typeof language> } | [string, string];

function errorMessage(issue: Issue) {
  if (Array.isArray(issue)) return t(...issue);
  if (issue.requestedLanguage === language() && issue.cause instanceof Error) return issue.cause.message;
  return t('Could not complete the operation.', 'Не удалось выполнить операцию.');
}

function keyDate(iso: string) {
  const local = toLocal(iso);
  const [day, time] = local.split('T');
  return locale() === 'ru-RU'
    ? `${day.split('-').reverse().join('.')}, ${time}`
    : new Date(`${local}Z`).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
}

function qualifiedAgent(agent: ManagedAgent, agents: ManagedAgent[], people: Person[]) {
  const name = `${agent.name} · ${qualifiedName(agent.owner, people)}`;
  return agents.some(other => other.id !== agent.id && other.name === agent.name) ? `${name} · ${agent.id}` : name;
}

export function Modal({ title, description, children, onClose, busy = false, returnFocus }: {
  title: string;
  description: string;
  children: ReactNode;
  onClose: () => void;
  busy?: boolean;
  returnFocus: () => HTMLElement | null;
}) {
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className="workspace-admin-modal"
      onPointerDownOutside={event => event.preventDefault()}
      onCloseAutoFocus={event => {
        event.preventDefault();
        const target = returnFocus();
        if (target?.isConnected && !target.matches(':disabled')) target.focus();
        else document.getElementById('main-content')?.focus();
      }}>
      <DialogTitle>{title}</DialogTitle>
      <DialogDescription className="muted">{description}</DialogDescription>
      {children}
    </DialogContent>
  </Dialog>;
}

function OwnerSelect({ people, identity, value, onChange, disabled }: Pick<Props, 'people' | 'identity'> & {
  value: string; onChange: (value: string) => void; disabled: boolean;
}) {
  const id = useId();
  if (identity.role !== 'admin' || !people.some(person => person.id !== identity.id)) return null;
  const selected = people.find(person => person.id === value);
  const ambiguous = selected && qualifiedName(selected, people) !== selected.name;
  return <div className="workspace-admin-field">
    <label htmlFor={id}>{t('Agent owner', 'Владелец агента')}</label>
    <select id={id} className="ui-input" value={value} onChange={event => onChange(event.target.value)} disabled={disabled}
      aria-describedby={ambiguous ? `${id}-identity` : undefined}>
      {people.map(person => <option key={person.id} value={person.id}>{qualifiedName(person, people)}</option>)}
    </select>
    {ambiguous && <small id={`${id}-identity`} className="muted">{t('Account ID:', 'ID учётной записи:')} <code>{selected.id}</code></small>}
  </div>;
}

function GrantFields({ projects, mode, selected, disabled, onMode, onSelection }: {
  projects: Project[]; mode: ManagedAgent['grant_mode']; selected: string[]; disabled: boolean;
  onMode: (value: ManagedAgent['grant_mode']) => void; onSelection: (ids: string[]) => void;
}) {
  return <>
    <label className="workspace-admin-field">{t('Access scope', 'Область доступа')}
      <select className="ui-input" disabled={disabled} value={mode}
        onChange={event => onMode(event.target.value === 'all' ? 'all' : 'selected')}>
        <option value="selected">{t('Selected projects', 'Выбранные проекты')}</option>
        <option value="all">{t('All owner projects', 'Все проекты владельца')}</option>
      </select>
    </label>
    {mode === 'all' ? <p className="muted">{t('Includes projects the owner can access now or in the future.', 'Включает проекты, доступные владельцу сейчас и в будущем.')}</p>
      : <fieldset className="workspace-admin-permissions" disabled={disabled}>
        <legend>{t('Projects the agent can access', 'Доступные агенту проекты')}</legend>
        {projects.length === 0 && <p className="muted">{t('No projects to choose from.', 'Нет проектов для выбора.')}</p>}
        {projects.map(project => <label key={project.id} className="workspace-admin-check">
          <input type="checkbox" checked={selected.includes(project.id)} onChange={event => {
            onSelection(event.target.checked ? [...selected, project.id] : selected.filter(id => id !== project.id));
          }}/>
          <span>{qualifiedName(project, projects)}{project.archived && <small className="muted">{t(' · archived', ' · архив')}</small>}</span>
        </label>)}
      </fieldset>}
  </>;
}

function NewAgent({ onChanged, identity, people }: Pick<Props, 'onChanged' | 'identity' | 'people'>) {
  const [name, setName] = useState('');
  const [result, setResult] = useState<Agent | null>(null);
  const [error, setError] = useState<Issue | null>(null);
  const [busy, setBusy] = useState(false);
  const [ownerId, setOwnerId] = useState(identity.id);
  const attempt = useRef<{ name: string; ownerId: string; id: string } | null>(null);

  async function create() {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    if (attempt.current?.name !== trimmed || attempt.current.ownerId !== ownerId) {
      attempt.current = { name: trimmed, ownerId, id: uuid() };
    }
    setError(null);
    setResult(null);
    setBusy(true);
    const requestedLanguage = language();
    try {
      const agent = await api<Agent>('agent_create', {
        request_id: attempt.current.id, name: trimmed, ...(ownerId !== identity.id ? { owner_id: ownerId } : {}),
      });
      setResult(agent);
      setName('');
      attempt.current = null;
      onChanged();
    } catch (cause) {
      setError({ cause, requestedLanguage });
    } finally {
      setBusy(false);
    }
  }

  return <form className="workspace-admin-form" onSubmit={event => { event.preventDefault(); void create(); }}>
    <div className="workspace-admin-inline-form">
      <OwnerSelect people={people} identity={identity} value={ownerId} onChange={setOwnerId} disabled={busy}/>
      <label className="workspace-admin-field">
        {t('Agent name', 'Имя агента')}
        <Input value={name} required maxLength={200} disabled={busy}
          placeholder={t('For example, Build', 'Например, Сборка')} onChange={event => setName(event.target.value)}/>
      </label>
      <Button type="submit" disabled={busy || !name.trim()}><Plus aria-hidden="true" />
        {busy ? t('Creating…', 'Создание…') : t('Create agent', 'Создать агента')}
      </Button>
    </div>
    {error && <p className="error" role="alert">{errorMessage(error)}</p>}
    {result && <p className="workspace-admin-note" role="status">
      {t(`Agent “${result.name}” was created. Open its access settings below to select projects.`,
        `Агент «${result.name}» создан. Откройте его карточку доступа ниже, чтобы выбрать проекты.`)}
    </p>}
  </form>;
}

type GrantSnapshot = Pick<ManagedAgent, 'project_ids' | 'selected_project_ids' | 'grant_mode'>;

function AgentAccess({ agent, agentLabel, ownerLabel, projects, onChanged, connections }: {
  agent: ManagedAgent; agentLabel: string; ownerLabel: string; connections: AgentConnection[];
} & Pick<Props, 'projects' | 'onChanged'>) {
  const [baseline, setBaseline] = useState<GrantSnapshot | null>(null);
  const [draft, setDraft] = useState<string[] | null>(null);
  const [mode, setMode] = useState<ManagedAgent['grant_mode']>(agent.grant_mode);
  const [confirm, setConfirm] = useState(false);
  const [revoke, setRevoke] = useState<AgentConnection | null>(null);
  const [error, setError] = useState<Issue | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<GrantSnapshot | null>(null);
  const [reloadRequired, setReloadRequired] = useState(false);
  const [latestProjects, setLatestProjects] = useState<Project[]>([]);
  const [copied, setCopied] = useState(false);
  const manageAccess = useRef<HTMLButtonElement>(null);
  const saveAccess = useRef<HTMLButtonElement>(null);
  const current = saved ?? agent;
  const shownProjects = agent.enrolled ? current.project_ids : current.selected_project_ids;
  const editing = baseline !== null;
  const original = baseline?.selected_project_ids ?? current.selected_project_ids;
  const selected = draft ?? original;
  const changed = mode !== baseline?.grant_mode || selected.length !== original.length || selected.some(id => !original.includes(id));
  const removed = mode === 'selected' ? (baseline?.project_ids ?? []).filter(id => !selected.includes(id)) : [];
  const knownProjects = [...new Map([...latestProjects, ...projects].map(project => [project.id, project])).values()];
  const projectName = (id: string) => {
    const project = knownProjects.find(item => item.id === id);
    return project ? qualifiedName(project, knownProjects) : id;
  };
  const removedNames = removed.map(projectName).join(', ');

  useEffect(() => { setSaved(null); }, [agent.project_ids]);

  async function reloadAccess(requestedLanguage: ReturnType<typeof language>) {
    setReloadRequired(true);
    setConfirm(false);
    try {
      const [directory, projectList] = await Promise.all([
        api<{ items: ManagedAgent[] }>('agent_directory'),
        api<{ items: Project[] }>('projects_list', { include_archived: true }),
      ]);
      const latest = directory.items.find(item => item.id === agent.id);
      if (!latest) {
        onChanged();
        return;
      }
      setLatestProjects(projectList.items);
      setBaseline(latest);
      setSaved(latest);
      setMode(latest.grant_mode);
      setDraft(null);
      setReloadRequired(false);
      setError(['Access changed. The latest access is loaded; review it and reapply your changes.',
        'Доступ изменился. Проверьте загруженные настройки и внесите изменения заново.']);
      onChanged();
    } catch (cause) {
      setError({ cause, requestedLanguage });
    }
  }

  async function save() {
    if (!baseline || !changed || busy || reloadRequired) return;
    setBusy(true);
    setError(null);
    const requestedLanguage = language();
    try {
      const updated = await api<Agent>('agent_access_set', {
        agent_id: agent.id,
        project_ids: selected,
        grant_mode: mode,
        expected_grant_mode: baseline.grant_mode,
        expected_project_ids: baseline.selected_project_ids,
        expected_effective_project_ids: baseline.project_ids,
      });
      setSaved({ project_ids: updated.project_ids, selected_project_ids: selected, grant_mode: mode });
      setDraft(null);
      setConfirm(false);
      setBaseline(null);
      onChanged();
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'conflict') {
        await reloadAccess(requestedLanguage);
      } else {
        setError({ cause: failure, requestedLanguage });
      }
    } finally {
      setBusy(false);
    }
  }

  async function copyId() {
    try {
      await navigator.clipboard.writeText(agent.id);
      setCopied(true);
    } catch {
      setError(['Could not copy the ID. You can select and copy it manually.', 'Не удалось скопировать ID. Его можно выделить и скопировать вручную.']);
    }
  }

  async function revokeConnection() {
    if (!revoke || busy) return;
    setBusy(true);
    setError(null);
    const requestedLanguage = language();
    try {
      await api('agent_connection_revoke', { connection_id: revoke.id });
      setRevoke(null);
      onChanged();
    } catch (cause) {
      setError({ cause, requestedLanguage });
    } finally {
      setBusy(false);
    }
  }

  return <li className="workspace-admin-agent">
    <div className="workspace-admin-list-heading">
      <div>
        <strong>{agent.name}</strong>
        <p className="muted">{t('Owner:', 'Владелец:')} {ownerLabel}
          {!agent.enrolled && <> · {t('Pending connection', 'Ожидает подключения')}</>}</p>
        <p className="muted workspace-admin-agent-id">{t('Agent ID:', 'ID агента:')} <code>{agent.id}</code></p>
      </div>
      <div className="workspace-admin-actions">
        <Button variant="ghost" onClick={() => { void copyId(); }}><Copy aria-hidden="true" />
          {copied ? t('ID copied', 'ID скопирован') : t('Copy ID', 'Скопировать ID')}
        </Button>
        <Button variant="outline" ref={manageAccess} aria-expanded={editing} disabled={busy} onClick={() => {
          setBaseline(editing ? null : current);
          setMode(current.grant_mode);
          setDraft(null);
          setError(null);
        }}>{editing ? t('Cancel', 'Отмена') : t('Manage access', 'Настроить доступ')}</Button>
      </div>
    </div>
    {!editing && <div className="workspace-admin-tags">
      {current.grant_mode === 'all' && <span className="shell-status" data-tone="accent">{t('All owner projects', 'Все проекты владельца')}</span>}
      {shownProjects.length === 0 && current.grant_mode === 'selected' && <span className="muted">{t('No project access', 'Нет доступа к проектам')}</span>}
      {shownProjects.map(id => {
        const project = projects.find(item => item.id === id);
        return <span className="workspace-admin-tag" key={id}>{projectName(id)}{project?.archived && t(' · archived', ' · архив')}</span>;
      })}
    </div>}
    {editing && <form className="workspace-admin-form" onSubmit={event => {
       event.preventDefault();
       if (reloadRequired) return;
      if (removed.length) {
        setError(null);
        setConfirm(true);
      } else {
        void save();
      }
    }}>
       <GrantFields projects={projects} mode={mode} selected={selected} disabled={busy || reloadRequired} onMode={setMode} onSelection={setDraft}/>
       <div className="workspace-admin-actions">
         {reloadRequired && <Button variant="outline" disabled={busy} onClick={async () => {
           setBusy(true);
           await reloadAccess(language());
           setBusy(false);
         }}>{t('Reload access', 'Обновить доступ')}</Button>}
         <Button ref={saveAccess} type="submit" disabled={busy || reloadRequired || !changed}>
          {busy ? t('Saving…', 'Сохранение…') : t('Save access', 'Сохранить доступ')}
        </Button>
      </div>
    </form>}
    {connections.map(connection => <div className="workspace-admin-list-heading" key={connection.id}>
       <div><small className="muted">{connection.revoked_at ? t('Connection revoked', 'Подключение отозвано') : t('Connection issued', 'Подключение создано')}
         {' · '}{keyDate(connection.revoked_at ?? connection.created_at)}</small>
         {connections.length > 1 && <p className="muted">{t('Connection ID:', 'ID подключения:')} {connection.id}</p>}
       </div>
      {!connection.revoked_at && <Button variant="outline" disabled={busy} onClick={() => { setError(null); setRevoke(connection); }}>
        {t('Revoke connection', 'Отозвать подключение')}
      </Button>}
    </div>)}
    {!confirm && !revoke && error && <p className="error" role="alert">{errorMessage(error)}</p>}
    {revoke && <Modal title={t('Revoke connection?', 'Отозвать подключение?')}
       description={t('The client will be disconnected. Any separate keys for this agent will still work.', 'Клиент будет отключён. Отдельные ключи этого агента останутся действующими.')}
       onClose={() => setRevoke(null)} busy={busy} returnFocus={() => manageAccess.current}>
       <p className="muted">{t('Agent:', 'Агент:')} {agentLabel} · {t('Connection ID:', 'ID подключения:')} <code>{revoke.id}</code></p>
      {error && <p className="error" role="alert">{errorMessage(error)}</p>}
      <div className="workspace-admin-actions">
        <Button variant="outline" disabled={busy} onClick={() => setRevoke(null)}>{t('Cancel', 'Отмена')}</Button>
        <Button variant="destructive" disabled={busy} onClick={() => { void revokeConnection(); }}>{t('Revoke connection', 'Отозвать подключение')}</Button>
      </div>
    </Modal>}
    {confirm && <Modal title={t('Revoke project access?', 'Отозвать доступ к проектам?')}
       description={t(`Agent “${agentLabel}” will lose access to these projects: ${removedNames}.`, `Агент «${agentLabel}» потеряет доступ к проектам: ${removedNames}.`)}
      onClose={() => setConfirm(false)} busy={busy} returnFocus={() => saveAccess.current ?? manageAccess.current}>
      <p className="muted">{t('Active assignments will be removed and pending reminders will be canceled.', 'Активные назначения будут сняты, ожидающие напоминания отменены.')}</p>
      {error && <p className="error" role="alert">{errorMessage(error)}</p>}
      <div className="workspace-admin-actions">
        <Button variant="outline" disabled={busy} onClick={() => setConfirm(false)}>{t('Cancel', 'Отмена')}</Button>
        <Button variant="destructive" disabled={busy} onClick={() => { void save(); }}>
          {busy ? t('Saving…', 'Сохранение…') : t('Revoke access', 'Отозвать доступ')}
        </Button>
      </div>
    </Modal>}
  </li>;
}

export function SecretDialog({ secret, subject, onClose, returnFocus, connection = false }: {
  secret: { name: string; secret: string }; subject?: string; onClose: () => void;
  returnFocus: () => HTMLElement | null; connection?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [shown, setShown] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (copyFailed && shown) input.current?.select();
  }, [copyFailed, shown]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(secret.secret);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      setShown(true);
      setCopyFailed(true);
    }
  }

  return <Modal title={connection ? t('Connection created', 'Подключение создано') : t('Key created', 'Ключ создан')} onClose={onClose} returnFocus={returnFocus}
     description={connection
       ? t('Copy and save the connection secret now. You won’t be able to view it again.', 'Скопируйте и сохраните секрет подключения сейчас. Посмотреть его повторно не получится.')
       : t('Copy and save the secret key now. You won’t be able to view it again.', 'Скопируйте и сохраните секретный ключ сейчас. Посмотреть его повторно не получится.')}>
    <p className="muted">{secret.name}{subject && <> · {subject}</>}</p>
    {connection && <>
      <p className="muted">{t('In your client, add a Streamable HTTP MCP server. Use this URL and set the Authorization header to Bearer followed by the connection secret. The first connection registers this agent.', 'Добавьте в клиенте MCP-сервер с потоковым HTTP. Укажите этот URL и заголовок Authorization: Bearer и секрет подключения. Агент зарегистрируется при первом подключении.')}</p>
      <label className="workspace-admin-field">{t('MCP server URL', 'URL сервера MCP')}
        <Input value={new URL('/mcp', location.origin).href} readOnly onFocus={event => event.target.select()}/>
      </label>
    </>}
    <label className="workspace-admin-field">
      {connection ? t('Connection secret', 'Секрет подключения') : t('Secret key', 'Секретный ключ')}
      <Input className="workspace-admin-secret" ref={input} type={shown ? 'text' : 'password'} value={secret.secret} readOnly
        spellCheck={false} autoComplete="off" onFocus={event => { if (shown) event.target.select(); }}/>
    </label>
    {copyFailed && <p className="error" role="alert">{t('Copy the selected key manually.', 'Скопируйте выделенный ключ вручную.')}</p>}
    <div className="workspace-admin-actions">
      <Button variant="ghost" onClick={() => setShown(value => !value)} aria-pressed={shown}>{shown ? t('Hide secret', 'Скрыть секрет') : t('Reveal secret', 'Показать секрет')}</Button>
       <Button variant="outline" onClick={onClose}>{t('Close', 'Закрыть')}</Button>
       <Button onClick={() => { void copy(); }}><Copy aria-hidden="true" />{copied ? t('Copied', 'Скопировано') : t('Copy key', 'Скопировать ключ')}</Button>
    </div>
  </Modal>;
}

export function AgentSettings({ projects, agents, people, identity, authEnabled, onChanged, ownerProjects }: Props & {
  ownerProjects: (ownerId: string) => Project[];
}) {
  const [connections, setConnections] = useState<AgentConnection[]>([]);
  const [error, setError] = useState<Issue | null>(null);
  const [revision, setRevision] = useState(0);
  const [dialog, setDialog] = useState(false);
  const [name, setName] = useState('');
  const [ownerId, setOwnerId] = useState(identity.id);
  const [mode, setMode] = useState<ManagedAgent['grant_mode']>('selected');
  const [selected, setSelected] = useState<string[]>([]);
  const [secret, setSecret] = useState<{ name: string; secret: string; owner: Person } | null>(null);
  const [busy, setBusy] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const refresh = () => {
    setRevision(value => value + 1);
    onChanged();
  };
  const available = (id: string) => id === identity.id ? projects : ownerProjects(id);
  const pendingEnrollment = agents.some(agent => !agent.enrolled
    && connections.some(connection => connection.agent_id === agent.id && !connection.revoked_at));

  useEffect(() => {
    let current = true;
    const requestedLanguage = language();
    api<{ items: AgentConnection[] }>('agent_connections_list').then(({ items }) => {
      if (current) setConnections(items);
    }).catch(cause => {
      if (current) setError({ cause, requestedLanguage });
    });
    return () => { current = false; };
  }, [revision, agents]);

  useEffect(() => {
    if (!pendingEnrollment) return;
    let current = true;
    let checking = false;
    async function checkEnrollment() {
      if (checking || document.visibilityState === 'hidden') return;
      checking = true;
      try {
        const { items } = await api<{ items: ManagedAgent[] }>('agent_directory');
        if (current && items.some(agent => agent.enrolled && agents.some(previous => previous.id === agent.id && !previous.enrolled))) {
          onChanged();
        }
      } catch {
        // Leave manual refresh available if a background check fails.
      } finally {
        checking = false;
      }
    }
    const timer = window.setInterval(() => { void checkEnrollment(); }, 4000);
    window.addEventListener('focus', checkEnrollment);
    return () => {
      current = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', checkEnrollment);
    };
  }, [agents, onChanged, pendingEnrollment]);

  async function issueConnection() {
    const owner = ownerId === identity.id ? identity : people.find(person => person.id === ownerId);
    if (!name.trim() || !owner || busy) return;
    setBusy(true);
    setError(null);
    const requestedLanguage = language();
    try {
      const { secret } = await api<AgentConnection & { secret: string }>('agent_connection_create', {
        name: name.trim(), project_ids: mode === 'selected' ? selected : [], grant_mode: mode,
        ...(ownerId === identity.id ? {} : { owner_id: ownerId }),
      });
      setDialog(false);
      setSecret({ name: name.trim(), secret, owner });
      refresh();
    } catch (cause) {
      setError({ cause, requestedLanguage });
    } finally {
      setBusy(false);
    }
  }

  return <section className="workspace-admin" aria-label={t('AI agents', 'ИИ-агенты')}>
    <section className="shell-surface workspace-admin-card">
      <div className="workspace-admin-section-heading">
        <h2>{t('Connect an AI agent', 'Подключение ИИ-агента')}</h2>
        <p className="muted">{t('Issue a separate connection for each MCP client. It registers its agent the first time it connects, with only the access you choose.', 'Выдайте отдельное подключение каждому MCP-клиенту. При первом соединении он зарегистрирует агента с выбранным доступом.')}</p>
      </div>
      <div className="workspace-admin-actions">
        {authEnabled ? <Button ref={trigger} onClick={() => {
          setOwnerId(identity.id); setName(''); setSelected([]); setMode('selected'); setError(null); setDialog(true);
        }}><Plus aria-hidden="true"/>{t('New connection', 'Новое подключение')}</Button>
          : <a href="#settings">{t('Enable authentication in Settings to issue connections', 'Включите авторизацию в настройках, чтобы выдавать подключения')}</a>}
        <Button variant="outline" onClick={refresh}>{t('Refresh agents', 'Обновить агентов')}</Button>
      </div>
    </section>
    <section className="shell-surface workspace-admin-card">
      <div className="workspace-admin-section-heading">
        <h2>{t('Agent access', 'Доступ агентов')}</h2>
        <p className="muted">{t('Manage projects for existing agents. If you register an agent manually, issue its key in Settings when authentication is on.', 'Управляйте доступом существующих агентов. При ручной регистрации выдайте ключ в настройках, если включена авторизация.')}</p>
      </div>
      <NewAgent onChanged={refresh} identity={identity} people={people}/>
      {agents.length === 0 ? <p className="muted">{t('No agents yet', 'Агентов пока нет')}</p>
        : <ul className="workspace-admin-list">
          {agents.map(agent => <AgentAccess key={agent.id} agent={agent} projects={available(agent.owner.id)}
            agentLabel={qualifiedAgent(agent, agents, people)} ownerLabel={qualifiedName(agent.owner, people)}
            connections={connections.filter(connection => connection.agent_id === agent.id)} onChanged={refresh}/>)}
        </ul>}
      {error && !dialog && <p className="error" role="alert">{errorMessage(error)}</p>}
    </section>
    {dialog && <Modal title={t('New connection', 'Новое подключение')}
      description={t('Choose an identity and project access for this MCP client.', 'Выберите имя и доступ к проектам для этого MCP-клиента.')}
      busy={busy} returnFocus={() => trigger.current} onClose={() => { setDialog(false); setError(null); }}>
      <form className="workspace-admin-form" onSubmit={event => { event.preventDefault(); void issueConnection(); }}>
        <label className="workspace-admin-field">{t('Agent name', 'Имя агента')}
          <Input required autoFocus maxLength={200} value={name} disabled={busy} onChange={event => setName(event.target.value)}/>
        </label>
        <OwnerSelect people={people} identity={identity} value={ownerId} disabled={busy}
          onChange={id => { setOwnerId(id); setSelected([]); }}/>
        <GrantFields projects={available(ownerId)} mode={mode} selected={selected} disabled={busy}
          onMode={setMode} onSelection={setSelected}/>
        {error && <p className="error" role="alert">{errorMessage(error)}</p>}
        <div className="workspace-admin-actions">
          <Button variant="outline" disabled={busy} onClick={() => { setDialog(false); setError(null); }}>{t('Cancel', 'Отмена')}</Button>
          <Button type="submit" disabled={busy || !name.trim()}>{t('Create connection', 'Создать подключение')}</Button>
        </div>
      </form>
    </Modal>}
    {secret && <SecretDialog connection secret={secret} subject={qualifiedName(secret.owner, people)}
      onClose={() => setSecret(null)} returnFocus={() => trigger.current}/>}
  </section>;
}

function Security({ agents, people, identity, authEnabled, onChanged }: Omit<Props, 'projects'>) {
  const [keys, setKeys] = useState<KeyInfo[] | null>(null);
  const [ownerId, setOwnerId] = useState('');
  const [name, setName] = useState('');
  const [secret, setSecret] = useState<CreatedKey | null>(null);
  const [revoke, setRevoke] = useState<KeyInfo | null>(null);
  const [switchTo, setSwitchTo] = useState<boolean | null>(null);
  const [adminKey, setAdminKey] = useState('');
  const [showRevoked, setShowRevoked] = useState(false);
  const [error, setError] = useState<Issue | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState<Issue | null>(null);
  const keyName = useRef<HTMLInputElement>(null);
  const authToggle = useRef<HTMLButtonElement>(null);
  const revokeTrigger = useRef<HTMLButtonElement | null>(null);
  const admin = identity.role === 'admin';
  const otherPeople = people.filter(person => person.id !== identity.id);
  const enrolledAgents = agents.filter(agent => agent.enrolled);
  const chosenAgent = enrolledAgents.find(agent => agent.id === ownerId);
  const chosenPerson = otherPeople.find(person => person.id === ownerId);
  const owner: Principal | null = chosenAgent ? { role: 'agent', id: chosenAgent.id }
    : chosenPerson ? { role: chosenPerson.role, id: chosenPerson.id }
      : ownerId ? null : { role: identity.role, id: identity.id };
  const adminKeyCount = keys?.filter(key => key.owner.role === 'admin' && key.revoked_at === null).length ?? 0;

  function ownerName(principal: Principal) {
    const agent = agents.find(item => item.id === principal.id);
    const person = principal.id === identity.id ? identity : people.find(item => item.id === principal.id);
    return agent ? qualifiedAgent(agent, agents, people) : person ? qualifiedName(person, people) : principal.id;
  }

  useEffect(() => {
    let cancelled = false;
    const requestedLanguage = language();
    api<{ items: KeyInfo[] }>('keys_list').then(list => {
      if (cancelled) return;
      setKeys(list.items);
    }).catch(cause => {
      if (!cancelled) setLoadError({ cause, requestedLanguage });
    });
    return () => { cancelled = true; };
  }, [loadAttempt]);

  async function create() {
    if (!name.trim() || !owner || busy) return;
    setBusy(true);
    setError(null);
    const requestedLanguage = language();
    try {
      const result = await api<CreatedKey>('key_create', { owner, name: name.trim() });
      const { secret: issuedSecret, ...info } = result;
      setKeys(previous => [...(previous ?? []), info]);
      setSecret({ ...info, secret: issuedSecret });
      setName('');
    } catch (cause) {
      setError({ cause, requestedLanguage });
    } finally {
      setBusy(false);
    }
  }

  async function revokeKey() {
    if (!revoke || busy) return;
    setBusy(true);
    setError(null);
    const requestedLanguage = language();
    try {
      const result = await api<Pick<KeyInfo, 'id' | 'revoked_at'>>('key_revoke', { key_id: revoke.id });
      setKeys(previous => previous?.map(key => key.id === result.id ? { ...key, revoked_at: result.revoked_at } : key) ?? null);
      setRevoke(null);
      onChanged();
    } catch (cause) {
      setError({ cause, requestedLanguage });
    } finally {
      setBusy(false);
    }
  }

  function closeSwitch() {
    setSwitchTo(null);
    setAdminKey('');
    setError(null);
  }

  async function changeAuth() {
    if (switchTo === null || !adminKey.trim() || busy) return;
    setBusy(true);
    setError(null);
    const requestedLanguage = language();
    try {
      await api('auth_set', { enabled: switchTo, admin_key: adminKey.trim() });
      closeSwitch();
      onChanged();
    } catch (cause) {
      setAdminKey('');
      setError({ cause, requestedLanguage });
    } finally {
      setBusy(false);
    }
  }

  const visibleKeys = keys?.filter(key => showRevoked || key.revoked_at === null);
  return <section className="shell-surface workspace-admin-card" aria-labelledby="settings-security">
    <div className="workspace-admin-section-heading">
      <p className="workspace-admin-eyebrow">{t('Security', 'Безопасность')}</p>
      <h2 id="settings-security">{admin ? t('Keys and authentication', 'Ключи и авторизация') : t('Keys', 'Ключи')}</h2>
      <p className="muted">{t('People sign in with personal keys. AI agents use separate keys for MCP. To rotate a key, create and save its replacement before revoking the old key.', 'Люди входят с личными ключами. ИИ-агенты подключаются по MCP с отдельными ключами. Для замены сначала создайте и сохраните новый ключ, а затем отзовите старый.')}</p>
    </div>
    {admin && <div className="workspace-admin-auth">
      <div>
        <strong>{t('Require authentication', 'Обязательная авторизация')}</strong>
        {authEnabled !== undefined && <span className="workspace-admin-status" data-tone={authEnabled ? 'success' : 'neutral'}>
          {authEnabled ? t('Enabled', 'Включена') : t('Disabled', 'Выключена')}
        </span>}
        <p className="muted">{authEnabled
          ? t('A valid key is required to sign in or connect.', 'Для входа и подключения требуется действующий ключ.')
          : t('In trusted mode, the browser acts as the local administrator and agents connect using their IDs.',
            'В доверенном режиме браузер работает от имени локального администратора, а агенты подключаются по ID.')}</p>
        {authEnabled === false && keys && adminKeyCount === 0 && <p className="workspace-admin-auth-tip">
          {t('Create and save an administrator key first.', 'Сначала создайте ключ администратора и сохраните его.')}
        </p>}
        {authEnabled && otherPeople.length > 0 && <p className="muted">
          {t('Authentication stays on when the workspace has personal accounts.', 'Когда в пространстве есть личные учётные записи, авторизация обязательна.')}
        </p>}
      </div>
      {!(authEnabled && otherPeople.length > 0) && <Button variant="outline" ref={authToggle} disabled={busy || (!authEnabled && adminKeyCount === 0)}
        onClick={() => { setError(null); setSwitchTo(!authEnabled); }}>
        {authEnabled ? t('Disable authentication', 'Отключить авторизацию') : t('Enable authentication', 'Включить авторизацию')}
      </Button>}
    </div>}
    {loadError && <div className="workspace-admin-list-heading">
      <p className="error" role="alert">{errorMessage(loadError)}</p>
      <Button variant="outline" onClick={() => { setLoadError(null); setLoadAttempt(loadAttempt + 1); }}>{t('Retry loading keys', 'Повторить загрузку ключей')}</Button>
    </div>}
    <form className="workspace-admin-form" onSubmit={event => { event.preventDefault(); void create(); }}>
      <div className="workspace-admin-inline-form">
         <div className="workspace-admin-field">
           <label htmlFor="settings-key-owner">{t('Key owner', 'Владелец ключа')}</label>
           <select id="settings-key-owner" className="ui-input" value={ownerId} disabled={busy || !keys}
             onChange={event => setOwnerId(event.target.value)} aria-describedby={ownerId && owner ? 'settings-key-owner-selected' : undefined}>
             <option value="">{t('My account', 'Моя учётная запись')}</option>
             {!owner && <option value={ownerId} disabled>{t('Account unavailable', 'Учётная запись недоступна')} · {ownerId}</option>}
             {otherPeople.length > 0 && <optgroup label={t('People', 'Люди')}>
               {otherPeople.map(person => <option key={person.id} value={person.id}>{qualifiedName(person, people)}</option>)}
             </optgroup>}
             {enrolledAgents.length > 0 && <optgroup label={t('AI agents', 'ИИ-агенты')}>
               {enrolledAgents.map(agent => <option key={agent.id} value={agent.id}>{qualifiedAgent(agent, agents, people)}</option>)}
            </optgroup>}
           </select>
           {ownerId && owner && <small id="settings-key-owner-selected" className="muted">{ownerName(owner)}</small>}
         </div>
        <label className="workspace-admin-field">
          {t('Key name', 'Название ключа')}
          <Input ref={keyName} value={name} required maxLength={200} disabled={busy || !keys}
            placeholder={t('For example, Workstation', 'Например, Рабочая станция')} onChange={event => setName(event.target.value)}/>
        </label>
         <Button type="submit" disabled={busy || !keys || !owner || !name.trim()}><Plus aria-hidden="true" />{t('Create key', 'Создать ключ')}</Button>
      </div>
      {error && !revoke && switchTo === null && <p className="error" role="alert">{errorMessage(error)}</p>}
    </form>
    {keys && <>
      <div className="workspace-admin-list-heading">
        <strong>{t('Keys', 'Ключи')}</strong>
        <label className="workspace-admin-check">
          <input type="checkbox" checked={showRevoked} onChange={event => setShowRevoked(event.target.checked)}/>
          {t('Show revoked keys', 'Показать отозванные')}
        </label>
      </div>
      {visibleKeys?.length === 0 && <p className="muted">{showRevoked ? t('No keys yet.', 'Ключей пока нет.') : t('No active keys.', 'Нет действующих ключей.')}</p>}
      <ul className="workspace-admin-list">
        {visibleKeys?.map(key => {
          const lastAdmin = authEnabled && key.owner.role === 'admin' && adminKeyCount === 1;
           const duplicateKey = keys.some(other => other.id !== key.id && other.owner.id === key.owner.id && other.name === key.name);
          return <li key={key.id} className="workspace-admin-key">
            <div>
              <strong>{key.name}</strong>
               <p className="muted">{ownerName(key.owner)} · {t('Created', 'Создан')} <time dateTime={key.created_at}>{keyDate(key.created_at)}</time></p>
               {duplicateKey && <p className="muted">{t('Key ID:', 'ID ключа:')} <code>{key.id}</code></p>}
              {key.revoked_at && <p className="muted">{t('Revoked', 'Отозван')} <time dateTime={key.revoked_at}>{keyDate(key.revoked_at)}</time></p>}
            </div>
            <div className="workspace-admin-actions">
              <span className="workspace-admin-status" data-tone={key.revoked_at ? 'neutral' : 'success'}>
                {key.revoked_at ? t('Revoked', 'Отозван') : t('Active', 'Действует')}
              </span>
              {!key.revoked_at && (lastAdmin
                ? <small className="muted">{t('Last administrator key', 'Последний ключ администратора')}</small>
                 : <Button variant="destructive" disabled={busy} onClick={event => {
                   revokeTrigger.current = event.currentTarget;
                   setError(null);
                   setRevoke(key);
                 }}>
                  {t('Revoke', 'Отозвать')}
                 </Button>)}
            </div>
          </li>;
        })}
      </ul>
    </>}
    {!keys && !loadError && <p className="muted" role="status">{t('Loading keys…', 'Загрузка ключей…')}</p>}
     {secret && <SecretDialog secret={secret} subject={ownerName(secret.owner)} onClose={() => setSecret(null)} returnFocus={() => keyName.current}/>}
    {revoke && <Modal title={t('Revoke key?', 'Отозвать ключ?')}
      description={t(`The key “${revoke.name}” will stop working and any sessions using it will end.`,
        `Ключ «${revoke.name}» перестанет действовать. Связанные с ним сеансы будут завершены.`)}
       onClose={() => { setRevoke(null); setError(null); }} busy={busy}
       returnFocus={() => revokeTrigger.current?.isConnected ? revokeTrigger.current : keyName.current}>
       <p className="muted">{t('Owner:', 'Владелец:')} {ownerName(revoke.owner)} · {t('Key ID:', 'ID ключа:')} <code>{revoke.id}</code></p>
      {error && <p className="error" role="alert">{errorMessage(error)}</p>}
      <div className="workspace-admin-actions">
        <Button variant="outline" onClick={() => { setRevoke(null); setError(null); }} disabled={busy}>{t('Cancel', 'Отмена')}</Button>
        <Button variant="destructive" disabled={busy} onClick={() => { void revokeKey(); }}>
          {busy ? t('Revoking…', 'Отзыв…') : t('Revoke key', 'Отозвать ключ')}
        </Button>
      </div>
    </Modal>}
    {switchTo !== null && <Modal title={switchTo ? t('Enable authentication', 'Включить авторизацию') : t('Disable authentication', 'Отключить авторизацию')}
      onClose={closeSwitch} busy={busy} returnFocus={() => authToggle.current}
      description={switchTo
        ? t('Current sessions will end. You’ll need an administrator key the next time you sign in.',
          'Текущие сеансы будут завершены. Для следующего входа понадобится ключ администратора.')
        : t('Current sessions will end. The browser will return to trusted mode and agents will connect using their IDs.',
          'Текущие сеансы будут завершены. Браузер вернётся в доверенный режим, а агенты будут подключаться по ID.')}>
      <form className="workspace-admin-form" onSubmit={event => { event.preventDefault(); void changeAuth(); }}>
        <label className="workspace-admin-field">
          {t('Valid administrator key', 'Действующий ключ администратора')}
          <Input type="password" value={adminKey} required autoComplete="off" disabled={busy}
            onChange={event => setAdminKey(event.target.value)}/>
        </label>
        {error && <p className="error" role="alert">{errorMessage(error)}</p>}
        <div className="workspace-admin-actions">
          <Button variant="outline" disabled={busy} onClick={closeSwitch}>{t('Cancel', 'Отмена')}</Button>
          <Button type="submit" disabled={busy || !adminKey.trim()}>
            {busy ? t('Saving…', 'Сохранение…') : switchTo ? t('Enable', 'Включить') : t('Disable', 'Отключить')}
          </Button>
        </div>
      </form>
    </Modal>}
  </section>;
}

function Preferences({ settings, onSettings, onChanged }: {
  settings: PreferencesData;
  onSettings: (settings: PreferencesData) => void;
  onChanged: Props['onChanged'];
}) {
  const [timezone, setTimezone] = useState(settings.timezone);
  const [fileBytes, setFileBytes] = useState(String(settings.max_file_bytes));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<Issue | null>(null);
  const bytes = Number(fileBytes);
  const valid = Number.isSafeInteger(bytes) && bytes >= 1 && timezone.trim().length > 0;
  const changed = timezone.trim() !== settings.timezone || bytes !== settings.max_file_bytes;

  async function save() {
    if (!valid || !changed || busy) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    const requestedLanguage = language();
    try {
      const patch: { timezone?: string; max_file_bytes?: number } = {};
      if (timezone.trim() !== settings.timezone) patch.timezone = timezone.trim();
      if (bytes !== settings.max_file_bytes) patch.max_file_bytes = bytes;
      const result = await api<PreferencesData>('settings_update', { patch });
      setTimezone(result.timezone);
      setFileBytes(String(result.max_file_bytes));
      onSettings(result);
      onChanged();
      setSaved(true);
    } catch (cause) {
      setError({ cause, requestedLanguage });
    } finally {
      setBusy(false);
    }
  }

  return <form className="workspace-admin-form" onSubmit={event => { event.preventDefault(); void save(); }}>
    <div className="workspace-admin-inline-form">
      <label className="workspace-admin-field">
        {t('Time zone', 'Часовой пояс')}
        <Input list="settings-timezones" value={timezone} required placeholder={t('UTC', 'Europe/Moscow')} disabled={busy}
          aria-describedby="settings-timezone-help"
          onChange={event => { setTimezone(event.target.value); setSaved(false); }}/>
        <small id="settings-timezone-help" className="muted">{t('For example, UTC or Europe/Moscow.', 'Например, UTC или Europe/Moscow.')}</small>
        <datalist id="settings-timezones">
          {['UTC', 'Europe/Moscow', 'Europe/Berlin', 'Asia/Yekaterinburg', 'Asia/Novosibirsk', 'Asia/Vladivostok'].map(zone =>
            <option value={zone} key={zone}/>)}
        </datalist>
      </label>
      <label className="workspace-admin-field">
        {t('Maximum attachment size (bytes)', 'Максимальный размер вложения, байт')}
        <Input type="number" min="1" step="1" value={fileBytes} required disabled={busy}
          aria-describedby="settings-file-limit-help"
          onChange={event => { setFileBytes(event.target.value); setSaved(false); }}/>
        <small id="settings-file-limit-help" className="muted">{t('1 MiB = 1,048,576 bytes.', '1 МиБ = 1 048 576 байт.')}</small>
      </label>
    </div>
    {error && <p className="error" role="alert">{errorMessage(error)}</p>}
    <div className="workspace-admin-actions">
      <Button type="submit" disabled={!valid || !changed || busy}>
        {busy ? t('Saving…', 'Сохранение…') : t('Save settings', 'Сохранить настройки')}
      </Button>
      {saved && <span className="workspace-admin-status" data-tone="success" role="status">{t('Settings saved', 'Настройки сохранены')}</span>}
    </div>
  </form>;
}

export default function Settings({ projects, agents, people, identity, authEnabled, onChanged }: Props) {
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [settings, setSettings] = useState<PreferencesData | null>(null);
  const [error, setError] = useState<Issue | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    if (identity.role !== 'admin') return;
    let cancelled = false;
    const requestedLanguage = language();
    api<PreferencesData>('settings_get').then(result => {
      if (!cancelled) setSettings(result);
    }).catch(cause => {
      if (!cancelled) setError({ cause, requestedLanguage });
    });
    return () => { cancelled = true; };
  }, [loadAttempt, identity.role]);

  return <section className="workspace-admin" aria-label={t('Settings', 'Настройки')}>
    <Appearance/>
    {identity.role === 'admin' && <section className="shell-surface workspace-admin-card" aria-labelledby="settings-board-columns">
      <div className="workspace-admin-section-heading">
        <p className="workspace-admin-eyebrow">{t('Workflow', 'Рабочий процесс')}</p>
        <h2 id="settings-board-columns">{columnsEditorLabel()}</h2>
        <p className="muted">{t('Set global board columns or customize them for a project.',
          'Задайте общие колонки доски или настройте их для отдельного проекта.')}</p>
      </div>
      <Button variant="outline" onClick={() => setColumnsOpen(true)}>{columnsEditorLabel()}</Button>
      {columnsOpen && <BoardColumns projects={projects} onSaved={onChanged} onClose={() => setColumnsOpen(false)} />}
    </section>}
    <Security agents={agents} people={people} identity={identity} authEnabled={authEnabled} onChanged={onChanged}/>
    {identity.role === 'admin' && <section className="shell-surface workspace-admin-card" aria-labelledby="settings-preferences">
      <div className="workspace-admin-section-heading">
        <p className="workspace-admin-eyebrow">{t('Installation settings', 'Параметры установки')}</p>
        <h2 id="settings-preferences">{t('Dates and attachments', 'Даты и вложения')}</h2>
        <p className="muted">{t('The time zone is used for entering and displaying dates. The size limit applies to each file.',
          'Часовой пояс используется для ввода и отображения дат. Лимит применяется к каждому файлу.')}</p>
      </div>
      {error && <div className="workspace-admin-list-heading">
        <p className="error" role="alert">{errorMessage(error)}</p>
        <Button variant="outline" onClick={() => { setError(null); setLoadAttempt(loadAttempt + 1); }}>{t('Retry loading settings', 'Повторить загрузку настроек')}</Button>
      </div>}
      {!settings && !error && <p className="muted" role="status">{t('Loading settings…', 'Загрузка настроек…')}</p>}
      {settings && <Preferences settings={settings} onChanged={onChanged}
        onSettings={setSettings}/>}
    </section>}
  </section>;
}
