import { useRef, useState, type KeyboardEvent } from 'react';
import { Bot, Check, Search, UserRound } from 'lucide-react';
import type { Person, ProjectAccess } from '../src/contracts.js';
import { Button } from './components/ui/button.js';
import { Input } from './components/ui/input.js';
import { Popover, PopoverContent, PopoverTrigger } from './components/ui/popover.js';
import { t } from './i18n.js';
import './assignment.css';

export type Participant = ProjectAccess['participants'][number];

export function assigneeName(id: string | null | undefined, participants: Participant[]) {
  if (!id) return t('Unassigned', 'Не назначен');
  const actor = participants.find(item => item.id === id);
  return actor ? participantName(actor, participants) : t('Unavailable assignee', 'Недоступный исполнитель');
}

function baseParticipantName(actor: Participant) {
  return actor.owner ? `${actor.name} · ${actor.owner.name}` : actor.name;
}

export function participantCollisionId(actor: Participant, participants: Participant[]) {
  const label = baseParticipantName(actor);
  return participants.some(other => other.id !== actor.id && baseParticipantName(other) === label) ? actor.id : null;
}

export function participantName(actor: Participant, participants: Participant[]) {
  const id = participantCollisionId(actor, participants);
  return id ? `${baseParticipantName(actor)} · ${id}` : baseParticipantName(actor);
}

export function AssigneeMark({ participant }: { participant?: Participant }) {
  const initials = participant?.name.trim().split(/\s+/).slice(0, 2)
    .map(word => Array.from(word)[0]).join('').toLocaleUpperCase();
  return <span className="assignment-mark" data-agent={participant?.role === 'agent'} aria-hidden="true">
    {initials || <UserRound size={12}/>}
  </span>;
}

export function AssigneePicker({ value, participants, identity, onChange, label, disabled, className }: {
  value: string | null; participants: Participant[]; identity: Person; onChange: (id: string | null) => void;
  label: string; disabled?: boolean; className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const participant = participants.find(actor => actor.id === value);
  const search = query.trim().toLocaleLowerCase();
  const visible = participants.filter(actor => participantName(actor, participants).toLocaleLowerCase().includes(search));
  const self = participants.find(actor => actor.id === identity.id);
  const participantId = participant ? participantCollisionId(participant, participants) : null;
  const qualifiedName = assigneeName(value, participants);
  const accessibleLabel = `${label}: ${qualifiedName}`;

  function choose(id: string | null) {
    setOpen(false);
    setQuery('');
    if (id !== value) onChange(id);
  }

  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key) || event.nativeEvent.isComposing) return;
    const choices = [...(panel.current?.querySelectorAll<HTMLButtonElement>('button[data-assignment-option]') ?? [])];
    const index = choices.findIndex(choice => choice === document.activeElement);
    if (event.key === 'Enter' && document.activeElement !== input.current) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Enter') choices[0]?.click();
    else if (event.key === 'ArrowDown') (choices[index + 1] ?? input.current)?.focus();
    else if (index === -1) choices.at(-1)?.focus();
    else (choices[index - 1] ?? input.current)?.focus();
  }

  function group(title: string, items: Participant[]) {
    if (!items.length) return null;
    return <div className="assignment-group" role="group" aria-label={title}>
      <p>{title}</p>
      {items.map(actor => {
        const id = participantCollisionId(actor, participants);
        return <button type="button" key={actor.id} data-assignment-option="" className="assignment-option"
          aria-pressed={actor.id === value} onClick={() => choose(actor.id)}>
          <AssigneeMark participant={actor}/>
          <span className="assignment-option-name">
            <strong>{actor.name}</strong>
            {actor.owner && <small>{t('Owner:', 'Владелец:')} {actor.owner.name}</small>}
            {id && <small>{id}</small>}
          </span>
          {actor.role === 'agent' && <Bot size={13} aria-hidden="true"/>}
          {actor.id === value && <Check size={14} aria-hidden="true"/>}
        </button>;
      })}
    </div>;
  }

  return <Popover open={open} onOpenChange={next => { setOpen(next); if (!next) setQuery(''); }}>
    <PopoverTrigger asChild>
      <Button variant="outline" className={`assignment-trigger ${className ?? ''}`} aria-label={accessibleLabel} title={accessibleLabel}
        data-card-action="" disabled={disabled}>
        <AssigneeMark participant={participant}/>
        <span className="assignment-trigger-copy">
          <span>{participant?.name ?? qualifiedName}</span>
          {participant?.owner && <small>{t('Owner:', 'Владелец:')} {participant.owner.name}</small>}
          {participantId && <small>{participantId}</small>}
        </span>
      </Button>
    </PopoverTrigger>
    <PopoverContent ref={panel} className="assignment-popover" align="start" collisionPadding={10} aria-label={t('Choose assignee', 'Выбрать исполнителя')}
      onOpenAutoFocus={event => { event.preventDefault(); input.current?.focus(); }} onKeyDown={keyboard}>
      <label className="assignment-search"><Search size={14} aria-hidden="true"/>
        <Input ref={input} value={query} onChange={event => setQuery(event.target.value)} autoComplete="off"
          aria-label={t('Search assignees', 'Поиск исполнителей')} placeholder={t('Search assignees', 'Поиск исполнителей')}/>
      </label>
      <div className="assignment-results">
        {!search && <div className="assignment-shortcuts">
          {self && <button type="button" className="assignment-option" data-assignment-option="" onClick={() => choose(self.id)}>
            <UserRound size={14} aria-hidden="true"/>{t('Assign to me', 'Назначить мне')}
          </button>}
          <button type="button" className="assignment-option" data-assignment-option="" onClick={() => choose(null)}>
            <span className="assignment-clear" aria-hidden="true">–</span>{t('Clear assignment', 'Снять назначение')}
          </button>
        </div>}
        {group(t('People', 'Люди'), visible.filter(actor => actor.role !== 'agent'))}
        {group(t('AI agents', 'ИИ-агенты'), visible.filter(actor => actor.role === 'agent'))}
        {!visible.length && <p className="assignment-empty muted" role="status">{t('No matching assignees', 'Исполнители не найдены')}</p>}
      </div>
    </PopoverContent>
  </Popover>;
}
