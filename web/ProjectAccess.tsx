import { useRef, useState } from 'react';
import type { Person, Project, ProjectAccess as Access } from '../src/contracts.js';
import { api } from './api.js';
import { Button } from './components/ui/button.js';
import { Input } from './components/ui/input.js';
import { t } from './i18n.js';
import { qualifiedName } from './lib/display-name.js';
import { Modal } from './Settings.js';

type Action = { kind: 'remove' | 'transfer'; id: string };
const uuidPattern = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

export default function ProjectAccess({ project, access, people, onChanged, onClose }: {
  project: Project; access: Access; people: Person[]; onChanged: (access: Access) => void; onClose: () => void;
}) {
  const origin = useRef(document.activeElement);
  const [invite, setInvite] = useState('');
  const [transfer, setTransfer] = useState('');
  const [confirm, setConfirm] = useState<Action | null>(null);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const members = access.participants.filter(person => person.role !== 'agent' && person.id !== access.owner.id);
  const directory = [...new Map([...people, ...members, access.owner].map(person => [person.id, person])).values()];
  const available = people.filter(person => person.role === 'human' && !access.participants.some(member => member.id === person.id));
  const candidates = directory.filter(person => person.id !== access.owner.id);
  const targetPerson = confirm && directory.find(person => person.id === confirm.id);
  const target = targetPerson ? qualifiedName(targetPerson, directory) : confirm?.id;

  async function change(kind: 'invite' | Action['kind'], id: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const scope = { project_id: project.id, person_id: id.trim() };
      const next = kind === 'transfer' ? await api<Access>('project_owner_set', scope)
        : await api<Access>('project_member_set', { ...scope, enabled: kind === 'invite' });
      onChanged(next);
      setInvite('');
      setTransfer('');
      setConfirm(null);
      setStatus(t('Project access updated', 'Доступ к проекту обновлён'));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('Could not update project access.', 'Не удалось обновить доступ.'));
    } finally {
      setBusy(false);
    }
  }

  return <Modal title={confirm ? confirm.kind === 'remove' ? t('Remove project access?', 'Отозвать доступ к проекту?')
    : t('Transfer project ownership?', 'Передать владение проектом?') : t('Project access', 'Доступ к проекту')}
    description={confirm ? confirm.kind === 'remove'
      ? t(`${target} and their agents will lose access. Their assignments and scheduled reminders will be cleared.`,
        `${target} и его агенты потеряют доступ. Их назначения и запланированные напоминания будут удалены.`)
      : t(`${target} will become the owner of ${project.name}. The previous owner keeps access as a member.`,
        `${target} станет владельцем проекта «${project.name}». Прежний владелец сохранит доступ как участник.`)
      : project.name}
    onClose={() => { if (confirm) { setConfirm(null); setError(''); } else onClose(); }}
    busy={busy} returnFocus={() => origin.current instanceof HTMLElement ? origin.current : null}>
    {confirm ? <div className="workspace-admin-actions">
      <Button variant="outline" disabled={busy} onClick={() => { setConfirm(null); setError(''); }}>{t('Cancel', 'Отмена')}</Button>
      <Button variant="destructive" disabled={busy} onClick={() => { void change(confirm.kind, confirm.id); }}>
        {confirm.kind === 'remove' ? t('Remove access', 'Отозвать доступ') : t('Transfer ownership', 'Передать владение')}
      </Button>
    </div> : <>
      <div className="stack">
        <p><span className="muted">{t('Owner:', 'Владелец:')}</span> <strong>{qualifiedName(access.owner, directory)}</strong></p>
        <ul className="project-access-members" aria-label={t('Project members', 'Участники проекта')}>
          {members.map(member => {
            const name = qualifiedName(member, directory);
            return <li key={member.id} className="row shell-spread">
              <strong>{name}</strong>
              {member.role === 'admin' ? <small className="muted">{t('Administrator', 'Администратор')}</small>
                : access.capabilities.manage_members && <Button variant="ghost" disabled={busy}
                  onClick={() => { setError(''); setConfirm({ kind: 'remove', id: member.id }); }}
                  aria-label={t(`Remove ${name}`, `Исключить: ${name}`)}>{t('Remove', 'Исключить')}</Button>}
            </li>;
          })}
        </ul>
      </div>
      {access.capabilities.manage_members && !project.archived && <>
        <form className="workspace-admin-form" onSubmit={event => { event.preventDefault(); void change('invite', invite); }}>
          <label className="workspace-admin-field">{t('Invite by person ID', 'Добавить по ID человека')}
            <Input value={invite} onChange={event => setInvite(event.target.value)} pattern={uuidPattern}
              required disabled={busy} placeholder={t('Paste the ID they shared', 'Вставьте ID, которым поделились с вами')}/>
          </label>
          {available.length > 0 && <label className="workspace-admin-field">{t('Or choose a person', 'Или выберите человека')}
            <select className="ui-input" value={available.some(person => person.id === invite) ? invite : ''} disabled={busy} onChange={event => setInvite(event.target.value)}>
              <option value="">{t('Choose an account', 'Выберите учётную запись')}</option>
              {available.map(person => <option key={person.id} value={person.id}>{person.name} · {person.id}</option>)}
            </select>
          </label>}
          <div className="workspace-admin-actions"><Button type="submit" disabled={busy || !invite}>{t('Add member', 'Добавить участника')}</Button></div>
        </form>
        <form className="workspace-admin-form" onSubmit={event => {
          event.preventDefault();
          setError('');
          setConfirm({ kind: 'transfer', id: transfer });
        }}>
          <label className="workspace-admin-field">{t('New owner ID', 'ID нового владельца')}
            <Input value={transfer} onChange={event => setTransfer(event.target.value)} pattern={uuidPattern}
              required disabled={busy} placeholder={t('Paste a person ID', 'Вставьте ID человека')}/>
          </label>
          {candidates.length > 0 && <label className="workspace-admin-field">{t('Or choose the new owner', 'Или выберите нового владельца')}
            <select className="ui-input" value={candidates.some(person => person.id === transfer) ? transfer : ''} disabled={busy} onChange={event => setTransfer(event.target.value)}>
              <option value="">{t('Choose an account', 'Выберите учётную запись')}</option>
              {candidates.map(person => <option key={person.id} value={person.id}>{person.name} · {person.id}</option>)}
            </select>
          </label>}
          <div className="workspace-admin-actions"><Button type="submit" variant="outline" disabled={busy || !transfer}>
            {t('Transfer ownership', 'Передать владение')}
          </Button></div>
        </form>
      </>}
      {status && <p className="workspace-admin-note" role="status">{status}</p>}
      <div className="workspace-admin-actions"><Button variant="outline" disabled={busy} onClick={onClose}>{t('Close', 'Закрыть')}</Button></div>
    </>}
    {error && <p className="error" role="alert">{error}</p>}
  </Modal>;
}
