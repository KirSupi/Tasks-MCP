import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Copy, Plus } from 'lucide-react';
import { api, ApiError, toLocal, uuid, type Agent, type Project } from './api.js';
import Appearance from './Appearance.js';
import BoardColumns, { columnsEditorLabel } from './BoardColumns.js';
import { Button } from './components/ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './components/ui/dialog.js';
import { Input } from './components/ui/input.js';
import { language, locale, t } from './i18n.js';
import './settings.css';

type Props = { projects: Project[]; agents: Agent[]; onChanged: () => void };
type Principal = { id: string; role: 'admin' | 'agent' };
type KeyInfo = { id: string; name: string; owner: Principal; created_at: string; revoked_at: string | null };
type NewKey = KeyInfo & { secret: string };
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

function Modal({ title, description, children, onClose, busy = false, returnFocus }: {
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

function NewAgent({ onChanged }: Pick<Props, 'onChanged'>) {
  const [name, setName] = useState('');
  const [result, setResult] = useState<Agent | null>(null);
  const [error, setError] = useState<Issue | null>(null);
  const [busy, setBusy] = useState(false);
  const attempt = useRef<{ name: string; id: string } | null>(null);

  async function create() {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    if (attempt.current?.name !== trimmed) attempt.current = { name: trimmed, id: uuid() };
    setError(null);
    setResult(null);
    setBusy(true);
    const requestedLanguage = language();
    try {
      const agent = await api<Agent>('agent_create', { request_id: attempt.current.id, name: trimmed });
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

function AgentAccess({ agent, projects, onChanged }: { agent: Agent } & Pick<Props, 'projects' | 'onChanged'>) {
  const [baseline, setBaseline] = useState<string[] | null>(null);
  const [draft, setDraft] = useState<string[] | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<Issue | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<string[] | null>(null);
  const [copied, setCopied] = useState(false);
  const manageAccess = useRef<HTMLButtonElement>(null);
  const saveAccess = useRef<HTMLButtonElement>(null);
  const current = saved ?? agent.project_ids;
  const editing = baseline !== null;
  const original = baseline ?? current;
  const selected = draft ?? original;
  const changed = selected.length !== original.length || selected.some(id => !original.includes(id));
  const removed = original.filter(id => !selected.includes(id));
  const removedNames = removed.map(id => projects.find(project => project.id === id)?.name ?? id).join(', ');

  useEffect(() => { setSaved(null); }, [agent.project_ids]);

  async function save() {
    if (!baseline || !changed || busy) return;
    const conflictMessage: Issue = ['The agent’s access has changed. Refresh the workspace, check the current project list, and reapply your changes.',
      'Доступ агента изменился. Обновите пространство, проверьте актуальный список проектов и внесите изменения заново.'];
    setBusy(true);
    setError(null);
    let requestedLanguage = language();
    try {
      const { items } = await api<{ items: Agent[] }>('agents_list');
      const latest = items.find(item => item.id === agent.id)?.project_ids;
      if (!latest || latest.length !== baseline.length || latest.some(id => !baseline.includes(id))) {
        setConfirm(false);
        setError(conflictMessage);
        return;
      }
      requestedLanguage = language();
      const updated = await api<Agent>('agent_access_set', {
        agent_id: agent.id,
        project_ids: selected,
        expected_project_ids: baseline,
      });
      setSaved(updated.project_ids);
      setDraft(null);
      setConfirm(false);
      setBaseline(null);
      onChanged();
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'conflict') {
        setConfirm(false);
        setError(conflictMessage);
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

  return <li className="workspace-admin-agent">
    <div className="workspace-admin-list-heading">
      <div>
        <strong>{agent.name}</strong>
        <p className="muted workspace-admin-agent-id">{t('Agent ID:', 'ID агента:')} <code>{agent.id}</code></p>
      </div>
      <div className="workspace-admin-actions">
        <Button variant="ghost" onClick={() => { void copyId(); }}><Copy aria-hidden="true" />
          {copied ? t('ID copied', 'ID скопирован') : t('Copy ID', 'Скопировать ID')}
        </Button>
        <Button variant="outline" ref={manageAccess} aria-expanded={editing} disabled={busy} onClick={() => {
          setBaseline(editing ? null : current);
          setDraft(null);
          setError(null);
        }}>{editing ? t('Cancel', 'Отмена') : t('Manage access', 'Настроить доступ')}</Button>
      </div>
    </div>
    {!editing && <div className="workspace-admin-tags">
      {current.length === 0 && <span className="muted">{t('No project access', 'Нет доступа к проектам')}</span>}
      {current.map(id => {
        const project = projects.find(item => item.id === id);
        return <span className="workspace-admin-tag" key={id}>{project?.name ?? id}{project?.archived && t(' · archived', ' · архив')}</span>;
      })}
    </div>}
    {editing && <form className="workspace-admin-form" onSubmit={event => {
      event.preventDefault();
      if (removed.length) {
        setError(null);
        setConfirm(true);
      } else {
        void save();
      }
    }}>
      <fieldset className="workspace-admin-permissions" disabled={busy}>
        <legend>{t('Projects the agent can access', 'Доступные агенту проекты')}</legend>
        {projects.length === 0 && <p className="muted">{t('No projects to choose from.', 'Нет проектов для выбора.')}</p>}
        {projects.map(project => <label key={project.id} className="workspace-admin-check">
          <input type="checkbox" checked={selected.includes(project.id)} onChange={event => {
            setDraft(event.target.checked ? [...selected, project.id] : selected.filter(id => id !== project.id));
          }}/>
          <span>{project.name}{project.archived && <small className="muted">{t(' · archived', ' · архив')}</small>}</span>
        </label>)}
      </fieldset>
      <div className="workspace-admin-actions">
        <Button ref={saveAccess} type="submit" disabled={busy || !changed}>
          {busy ? t('Saving…', 'Сохранение…') : t('Save access', 'Сохранить доступ')}
        </Button>
      </div>
    </form>}
    {!confirm && error && <p className="error" role="alert">{errorMessage(error)}</p>}
    {confirm && <Modal title={t('Revoke project access?', 'Отозвать доступ к проектам?')}
      description={t(`Agent “${agent.name}” will lose access to these projects: ${removedNames}.`, `Агент «${agent.name}» потеряет доступ к проектам: ${removedNames}.`)}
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

function SecretDialog({ secret, onClose, returnFocus }: {
  secret: NewKey; onClose: () => void; returnFocus: () => HTMLElement | null;
}) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(secret.secret);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      input.current?.select();
      setCopyFailed(true);
    }
  }

  return <Modal title={t('Key created', 'Ключ создан')} onClose={onClose} returnFocus={returnFocus}
    description={t(`Save the key “${secret.name}” somewhere safe. It’s only shown once.`, `Сохраните ключ «${secret.name}» в безопасном месте. Он показывается только сейчас.`)}>
    <label className="workspace-admin-field">
      {t('Secret key', 'Секретный ключ')}
      <Input className="workspace-admin-secret" ref={input} value={secret.secret} readOnly
        spellCheck={false} autoComplete="off" onFocus={event => event.target.select()}/>
    </label>
    {copyFailed && <p className="error" role="alert">{t('Copy the selected key manually.', 'Скопируйте выделенный ключ вручную.')}</p>}
    <div className="workspace-admin-actions">
      <Button variant="outline" onClick={() => { void copy(); }}><Copy aria-hidden="true" />{copied ? t('Copied', 'Скопировано') : t('Copy key', 'Скопировать ключ')}</Button>
      <Button onClick={onClose}>{t('Close', 'Закрыть')}</Button>
    </div>
  </Modal>;
}

function Security({ agents, authEnabled, onAuthChanged, onChanged }: Pick<Props, 'agents' | 'onChanged'> & {
  authEnabled: boolean | undefined;
  onAuthChanged: (enabled: boolean) => void;
}) {
  const [keys, setKeys] = useState<KeyInfo[] | null>(null);
  const [adminId, setAdminId] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [name, setName] = useState('');
  const [secret, setSecret] = useState<NewKey | null>(null);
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
  const agentOwner = agents.find(agent => agent.id === ownerId);
  const adminKeyCount = keys?.filter(key => key.owner.role === 'admin' && key.revoked_at === null).length ?? 0;

  useEffect(() => {
    let cancelled = false;
    const requestedLanguage = language();
    Promise.all([api<{ items: KeyInfo[] }>('keys_list'), api<Principal>('identity_get')]).then(([list, identity]) => {
      if (cancelled) return;
      setKeys(list.items);
      setAdminId(identity.id);
    }).catch(cause => {
      if (!cancelled) setLoadError({ cause, requestedLanguage });
    });
    return () => { cancelled = true; };
  }, [loadAttempt]);

  async function create() {
    if (!name.trim() || !adminId || busy) return;
    setBusy(true);
    setError(null);
    const requestedLanguage = language();
    try {
      const owner: Principal = agentOwner ? { role: 'agent', id: agentOwner.id } : { role: 'admin', id: adminId };
      const result = await api<NewKey>('key_create', { owner, name: name.trim() });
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
      const result = await api<{ auth_enabled: boolean }>('auth_set', { enabled: switchTo, admin_key: adminKey.trim() });
      onAuthChanged(result.auth_enabled);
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
      <h2 id="settings-security">{t('Keys and authentication', 'Ключи и авторизация')}</h2>
      <p className="muted">{t('Administrators use keys to sign in to the browser. Agents use keys to connect over MCP.', 'Ключи администратора используются для входа в браузере, ключи агентов — для подключения по MCP.')}</p>
    </div>
    <div className="workspace-admin-auth">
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
      </div>
      <Button variant="outline" ref={authToggle} disabled={busy || authEnabled === undefined || (!authEnabled && adminKeyCount === 0)}
        onClick={() => { setError(null); setSwitchTo(!authEnabled); }}>
        {authEnabled ? t('Disable authentication', 'Отключить авторизацию') : t('Enable authentication', 'Включить авторизацию')}
      </Button>
    </div>
    {loadError && <div className="workspace-admin-list-heading">
      <p className="error" role="alert">{errorMessage(loadError)}</p>
      <Button variant="outline" onClick={() => { setLoadError(null); setLoadAttempt(loadAttempt + 1); }}>{t('Retry loading keys', 'Повторить загрузку ключей')}</Button>
    </div>}
    <form className="workspace-admin-form" onSubmit={event => { event.preventDefault(); void create(); }}>
      <div className="workspace-admin-inline-form">
        <label className="workspace-admin-field">
          {t('Key owner', 'Владелец ключа')}
          <select className="ui-input" value={agentOwner?.id ?? ''} disabled={busy || !keys}
            onChange={event => setOwnerId(event.target.value)}>
            <option value="">{t('Administrator', 'Администратор')}</option>
            {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select>
        </label>
        <label className="workspace-admin-field">
          {t('Key name', 'Название ключа')}
          <Input ref={keyName} value={name} required maxLength={200} disabled={busy || !keys}
            placeholder={t('For example, Workstation', 'Например, Рабочая станция')} onChange={event => setName(event.target.value)}/>
        </label>
        <Button type="submit" disabled={busy || !keys || !name.trim()}><Plus aria-hidden="true" />{t('Create key', 'Создать ключ')}</Button>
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
          const owner = key.owner.role === 'admin'
            ? t('Administrator', 'Администратор')
            : agents.find(agent => agent.id === key.owner.id)?.name ?? t('Agent', 'Агент');
          return <li key={key.id} className="workspace-admin-key">
            <div>
              <strong>{key.name}</strong>
              <p className="muted">{owner} · {t('Created', 'Создан')} <time dateTime={key.created_at}>{keyDate(key.created_at)}</time></p>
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
    {secret && <SecretDialog secret={secret} onClose={() => setSecret(null)} returnFocus={() => keyName.current}/>}
    {revoke && <Modal title={t('Revoke key?', 'Отозвать ключ?')}
      description={t(`The key “${revoke.name}” will stop working and any sessions using it will end.`,
        `Ключ «${revoke.name}» перестанет действовать. Связанные с ним сеансы будут завершены.`)}
      onClose={() => { setRevoke(null); setError(null); }} busy={busy}
      returnFocus={() => revokeTrigger.current?.isConnected ? revokeTrigger.current : keyName.current}>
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

export default function Settings({ projects, agents, onChanged }: Props) {
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [settings, setSettings] = useState<PreferencesData | null>(null);
  const [error, setError] = useState<Issue | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const requestedLanguage = language();
    api<PreferencesData>('settings_get').then(result => {
      if (!cancelled) setSettings(result);
    }).catch(cause => {
      if (!cancelled) setError({ cause, requestedLanguage });
    });
    return () => { cancelled = true; };
  }, [loadAttempt]);

  return <section className="workspace-admin" aria-label={t('Settings', 'Настройки')}>
    <Appearance/>
    <section className="shell-surface workspace-admin-card" aria-labelledby="settings-board-columns">
      <div className="workspace-admin-section-heading">
        <p className="workspace-admin-eyebrow">{t('Workflow', 'Рабочий процесс')}</p>
        <h2 id="settings-board-columns">{columnsEditorLabel()}</h2>
        <p className="muted">{t('Set global board columns or customize them for a project.',
          'Задайте общие колонки доски или настройте их для отдельного проекта.')}</p>
      </div>
      <Button variant="outline" onClick={() => setColumnsOpen(true)}>{columnsEditorLabel()}</Button>
      {columnsOpen && <BoardColumns projects={projects} onSaved={onChanged} onClose={() => setColumnsOpen(false)} />}
    </section>
    <section className="shell-surface workspace-admin-card" aria-labelledby="settings-agents">
      <div className="workspace-admin-section-heading">
        <p className="workspace-admin-eyebrow">{t('Project access', 'Доступ к проектам')}</p>
        <h2 id="settings-agents">{t('Agents', 'Агенты')}</h2>
        <p className="muted">{t('Each agent has its own ID, project access, and inbox.', 'У каждого агента свой ID, набор доступных проектов и входящие.')}</p>
      </div>
      <NewAgent onChanged={onChanged}/>
      {agents.length === 0
        ? <div className="workspace-admin-empty"><strong>{t('No agents yet', 'Агентов пока нет')}</strong>
          <p className="muted">{t('Create your first agent to grant it access to projects.', 'Создайте первого агента, чтобы выдать доступ к проектам.')}</p></div>
        : <ul className="workspace-admin-list">
          {agents.map(agent => <AgentAccess key={agent.id} agent={agent} projects={projects} onChanged={onChanged}/>)}
        </ul>}
    </section>
    <Security agents={agents} authEnabled={settings?.auth_enabled} onChanged={onChanged}
      onAuthChanged={auth_enabled => setSettings(previous => previous && { ...previous, auth_enabled })}/>
    <section className="shell-surface workspace-admin-card" aria-labelledby="settings-preferences">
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
        onSettings={result => setSettings(previous => ({ ...result, auth_enabled: previous?.auth_enabled ?? result.auth_enabled }))}/>}
    </section>
  </section>;
}
