import { useRef, useState } from 'react';
import { Copy, Plus } from 'lucide-react';
import type { OperationResult, Person } from '../src/contracts.js';
import { api } from './api.js';
import { Button } from './components/ui/button.js';
import { Input } from './components/ui/input.js';
import { t } from './i18n.js';
import { SecretDialog } from './Settings.js';

export function personRole(person: Person) {
  return person.role === 'admin' ? t('Administrator', 'Администратор') : t('Personal account', 'Личная учётная запись');
}

export default function People({ identity, people, authEnabled, onChanged }: {
  identity: Person; people: Person[]; authEnabled: boolean; onChanged: () => void;
}) {
  const [name, setName] = useState('');
  const [issued, setIssued] = useState<OperationResult<'person_create'> | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nameInput = useRef<HTMLInputElement>(null);
  const admin = identity.role === 'admin';

  async function copyId() {
    try {
      await navigator.clipboard.writeText(identity.id);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      setCopyFailed(true);
    }
  }

  async function create() {
    if (busy || !name.trim()) return;
    setBusy(true);
    setError('');
    try {
      setIssued(await api<OperationResult<'person_create'>>('person_create', { name: name.trim() }));
      setName('');
      onChanged();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('Could not create the account.', 'Не удалось создать учётную запись.'));
    } finally {
      setBusy(false);
    }
  }

  return <div className="workspace-admin">
    <section className="shell-surface workspace-admin-card">
      <div className="workspace-admin-section-heading">
        <h2>{t('My account', 'Моя учётная запись')}</h2>
        <p className="muted">{t('Share your ID with a project owner so they can add you. Keep your personal key private.', 'Поделитесь своим ID с владельцем проекта, чтобы он мог добавить вас. Личный ключ храните в секрете.')}</p>
      </div>
      <div className="workspace-admin-list-heading">
        <div><strong>{identity.name}</strong><p className="muted">{personRole(identity)}</p>
          <p className="workspace-admin-agent-id"><code>{identity.id}</code></p></div>
        <Button variant="outline" onClick={() => { void copyId(); }}><Copy aria-hidden="true"/>
          {copied ? t('My ID copied', 'Мой ID скопирован') : t('Copy my ID', 'Скопировать мой ID')}</Button>
      </div>
      {copyFailed && <p role="alert" className="error">{t('Select and copy your ID manually.', 'Выделите и скопируйте свой ID вручную.')}</p>}
      <div><a href="#settings">{t('Manage keys in Settings', 'Управление ключами в настройках')}</a></div>
    </section>
    {admin && <section className="shell-surface workspace-admin-card">
      <div className="workspace-admin-section-heading">
        <h2>{t('People and sign-in', 'Люди и вход')}</h2>
        <p className="muted">{t('Each person gets their own login and can see only projects they own or have been added to.', 'У каждого человека свой вход и доступ только к собственным проектам и проектам, куда его добавили.')}</p>
      </div>
      {authEnabled ? <form className="workspace-admin-form" onSubmit={event => { event.preventDefault(); void create(); }}>
        <div className="workspace-admin-inline-form">
          <label className="workspace-admin-field">{t('Display name', 'Отображаемое имя')}
            <Input ref={nameInput} value={name} onChange={event => setName(event.target.value)} required maxLength={200} disabled={busy}/>
          </label>
          <Button type="submit" disabled={busy || !name.trim()}><Plus aria-hidden="true"/>{t('Create person', 'Добавить человека')}</Button>
        </div>
      </form> : <div className="workspace-admin-empty">
        <strong>{t('Enable authentication to add people', 'Включите авторизацию, чтобы добавить людей')}</strong>
        <p><a href="#settings">{t('Open authentication settings', 'Открыть настройки авторизации')}</a></p>
      </div>}
      {error && <p role="alert" className="error">{error}</p>}
      <ul className="workspace-admin-list">{people.filter(person => person.id !== identity.id).map(person => <li key={person.id}>
        <strong>{person.name}</strong><p className="muted">{personRole(person)} · <code>{person.id}</code></p>
      </li>)}</ul>
    </section>}
    {issued && <SecretDialog secret={{ name: issued.person.name, secret: issued.key.secret }}
      onClose={() => setIssued(null)} returnFocus={() => nameInput.current}/>}
  </div>;
}
