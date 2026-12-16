import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Columns2, GripVertical, Plus, RotateCcw, X } from 'lucide-react';
import type { BoardColumn, BoardColumnImpact, BoardStatuses, OperationArgs, TaskStatus } from '../src/contracts.js';
import { api, ApiError, uuid, type Project } from './api.js';
import { behaviorLabel, behaviors, columnLabel, ColumnIcon, iconLabel } from './board-statuses.js';
import { Button } from './components/ui/button.js';
import { Input } from './components/ui/input.js';
import { Popover, PopoverContent, PopoverTrigger } from './components/ui/popover.js';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from './components/ui/sheet.js';
import { t, useLanguage } from './i18n.js';
import './board-columns.css';

type SaveInput = OperationArgs<'board_statuses_set'>;
type Result = BoardStatuses & { affected: BoardColumnImpact[] };
type Proposal = { input: SaveInput; result: Result };
type Props = {
  project?: Project;
  projects?: Project[];
  quick?: boolean;
  onClose: () => void;
  onSaved: (settings: BoardStatuses) => void;
  onReloaded?: (settings: BoardStatuses) => void;
};

const palette = ['#64748B', '#2563EB', '#0891B2', '#0F766E', '#16A34A', '#A16207', '#C2410C', '#DB2777', '#9333EA', '#7C3AED'];
const emptyColumn = { name: '', status: 'todo' as TaskStatus, color: '#7C3AED', icon: 'flag', enabled: true };

export const columnsEditorLabel = () => t('Board & statuses', 'Доска и статусы');

function AppearanceFields({ value, icons, onChange }: {
  value: Pick<BoardColumn, 'color' | 'icon'>;
  icons: string[];
  onChange: (patch: Partial<Pick<BoardColumn, 'color' | 'icon'>>) => void;
}) {
  const validColor = /^#[0-9a-f]{6}$/i.test(value.color) ? value.color : undefined;
  return <div className="columns-appearance">
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" aria-label={t('Color', 'Цвет')} title={t('Color', 'Цвет')}>
          <span className="columns-swatch" style={{ backgroundColor: validColor }} />
          <span className="columns-appearance-label">{value.color}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="columns-picker" aria-label={t('Column color', 'Цвет колонки')}>
        <strong>{t('Palette', 'Палитра')}</strong>
        <div className="columns-palette">
          {palette.map(color => <button type="button" key={color} title={color} aria-label={color}
            aria-pressed={validColor?.toUpperCase() === color} onClick={() => onChange({ color })}>
            <span className="columns-swatch" style={{ backgroundColor: color }} />
          </button>)}
        </div>
        <label>{t('Custom hex', 'Свой HEX')}
          <Input value={value.color} maxLength={7} spellCheck={false} onChange={event => onChange({ color: event.target.value })} />
        </label>
      </PopoverContent>
    </Popover>
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="icon" title={iconLabel(value.icon)}
          aria-label={t(`Icon: ${iconLabel(value.icon)}`, `Значок: ${iconLabel(value.icon)}`)}>
          <ColumnIcon icon={value.icon} color={validColor} />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="columns-picker" aria-label={t('Column icon', 'Значок колонки')}>
        <strong>{t('Choose an icon', 'Выберите значок')}</strong>
        <div className="columns-palette">
          {icons.map(icon => <button type="button" key={icon} aria-label={iconLabel(icon)} title={iconLabel(icon)}
            aria-pressed={value.icon === icon} onClick={() => onChange({ icon })}><ColumnIcon icon={icon} /></button>)}
        </div>
      </PopoverContent>
    </Popover>
  </div>;
}

export default function BoardColumns({ project, projects, quick = false, onClose, onSaved, onReloaded }: Props) {
  useLanguage();
  const [scope, setScope] = useState(project?.id ?? 'global');
  const [adding, setAdding] = useState(quick);
  const origin = useRef(document.activeElement);
  const title = useRef<HTMLHeadingElement>(null);
  const pending = useRef(false);
  const scopedProject = project ?? projects?.find(item => item.id === scope);
  return <Sheet open onOpenChange={open => { if (!open && !pending.current) onClose(); }}>
    <SheetContent className="columns-sheet" onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus(); }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (origin.current instanceof HTMLElement && origin.current.isConnected) origin.current.focus();
      }}>
      <header className="columns-sheet-header">
        <span className="columns-sheet-mark"><Columns2 aria-hidden="true" size={20} /></span>
        <div>
          <SheetTitle ref={title} tabIndex={-1}>{columnsEditorLabel()}</SheetTitle>
          <SheetDescription>{t('Arrange the columns people see on the board.', 'Настройте колонки, которые видны на доске.')}</SheetDescription>
        </div>
        <Button variant="ghost" size="icon" onClick={() => { if (!pending.current) onClose(); }} aria-label={t('Close columns', 'Закрыть колонки')}><X /></Button>
      </header>
      <div className="columns-scope">
        {projects ? <label>{t('Settings scope', 'Область настроек')}
          <select className="field" value={scope} onChange={event => {
            if (pending.current) return;
            setAdding(false);
            setScope(event.target.value);
          }}>
            <option value="global">{t('Global defaults', 'Общие настройки')}</option>
            {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label> : <div>
          <span>{t('Project scope', 'Настройки проекта')}</span>
          <strong title={project?.name}>{project?.name}</strong>
        </div>}
      </div>
      <ColumnDraft key={scope} projectId={scopedProject?.id} readOnly={scopedProject?.archived ?? false} adding={adding} setAdding={setAdding}
        pending={pending} onSaved={onSaved} onReloaded={onReloaded} onClose={onClose} />
    </SheetContent>
  </Sheet>;
}

function ColumnDraft({ projectId, readOnly, adding, setAdding, pending, onSaved, onReloaded, onClose }: {
  projectId?: string;
  readOnly: boolean;
  adding: boolean;
  setAdding: (value: boolean) => void;
  pending: { current: boolean };
  onSaved: Props['onSaved'];
  onReloaded: Props['onReloaded'];
  onClose: Props['onClose'];
}) {
  const [settings, setSettings] = useState<BoardStatuses>();
  const [columns, setColumns] = useState<BoardColumn[]>([]);
  const [newColumn, setNewColumn] = useState(emptyColumn);
  const [failure, setFailure] = useState<unknown>();
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [proposal, setProposal] = useState<Proposal>();
  const [replacements, setReplacements] = useState<Record<string, string>>({});
  const [dropTarget, setDropTarget] = useState<string>();
  const [orderNotice, setOrderNotice] = useState('');
  const dragged = useRef<string | null>(null);
  const newName = useRef<HTMLInputElement>(null);
  const confirmation = useRef<HTMLHeadingElement>(null);
  const draftBody = useRef<HTMLDivElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const args = { project_id: projectId };

  useEffect(() => {
    let current = true;
    api<BoardStatuses>('board_statuses_get', { project_id: projectId }).then(result => {
      if (!current) return;
      setSettings(result);
      setColumns(result.columns);
      if (attempt > 0) onReloaded?.(result);
    }).catch(error => { if (current) setFailure(error); });
    return () => { current = false; };
  }, [projectId, attempt]);

  useEffect(() => { if (adding && settings) newName.current?.focus(); }, [adding, settings]);
  useEffect(() => { if (proposal) confirmation.current?.focus(); }, [proposal]);

  const stale = failure instanceof ApiError && failure.code === 'conflict' && failure.details.field !== 'remaps';
  const remapsChanged = failure instanceof ApiError && failure.code === 'conflict' && failure.details.field === 'remaps';
  const error = failure instanceof Error ? failure.message : t('Could not load or save columns.', 'Не удалось загрузить или сохранить колонки.');
  const defaults = settings?.defaults ?? [];
  const label = (column: BoardColumn) => columnLabel(column, defaults);
  const dirty = !!settings && JSON.stringify(columns) !== JSON.stringify(settings.columns);

  function reload() {
    setSettings(undefined);
    setFailure(undefined);
    setProposal(undefined);
    setReplacements({});
    setAttempt(value => value + 1);
  }

  function update(id: string, patch: Partial<BoardColumn>) {
    setColumns(current => current.map(column => column.id === id ? { ...column, ...patch } : column));
  }

  function reorder(id: string, index: number) {
    const from = columns.findIndex(column => column.id === id);
    const moved = columns[from];
    if (!moved || from === index || index < 0 || index >= columns.length) return;
    const next = [...columns];
    next.splice(from, 1);
    next.splice(index, 0, moved);
    setColumns(next);
    setOrderNotice(t(`${label(moved)} moved to position ${index + 1}.`, `«${label(moved)}»: новая позиция ${index + 1}.`));
  }

  function add() {
    if (!newColumn.name.trim() || !/^#[0-9a-f]{6}$/i.test(newColumn.color)) return;
    setColumns(current => [...current, { ...newColumn, id: uuid(), name: newColumn.name.trim() }]);
    setNewColumn(emptyColumn);
    setAdding(false);
    requestAnimationFrame(() => saveButton.current?.focus());
  }

  async function run(operation: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await operation();
    } catch (error) {
      setFailure(error);
      draftBody.current?.scrollTo(0, 0);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function commit(input: SaveInput) {
    const result = await api<Result>('board_statuses_set', input);
    onSaved(result);
    onClose();
  }

  function preview(input: SaveInput, confirming = false) {
    void run(async () => {
      const result = await api<Result>('board_statuses_set', { ...input, preview: true });
      setReplacements({});
      if (confirming || result.affected.length || input.columns === null) setProposal({ input, result });
      else await commit(input);
    });
  }

  const validationField = failure instanceof ApiError && typeof failure.details.field === 'string' ? failure.details.field : '';
  const save = () => {
    if (!settings) return;
    const normalized = columns.map(column => ({ ...column, name: column.name?.trim() ?? null }));
    preview({ ...args, expected_version: settings.version, columns: normalized });
  };
  const confirm = () => {
    if (!proposal) return;
    const remaps = proposal.result.affected.map(impact => ({
      from_column_id: impact.column_id, to_column_id: replacements[impact.column_id], expected_count: impact.count,
    }));
    void run(() => commit({ ...proposal.input, remaps }));
  };
  const reset = proposal?.input.columns === null;

  return <>
    <div className="columns-body" ref={draftBody}>
      {failure != null && <div className="columns-message">
        <p className="error" role="alert">{stale
          ? t('Columns changed elsewhere. Reload the latest settings to edit again.', 'Колонки изменились. Загрузите актуальные настройки, чтобы продолжить.')
          : remapsChanged ? t('The affected tasks changed. Check the new counts before saving.', 'Список затронутых задач изменился. Проверьте новые количества перед сохранением.')
            : error}</p>
        {(stale || !settings) && <Button variant="outline" onClick={reload}>{t('Reload columns', 'Обновить колонки')}</Button>}
        {remapsChanged && proposal && <Button variant="outline" onClick={() => preview(proposal.input, true)} disabled={busy}>
          {t('Refresh impact', 'Пересчитать перенос')}
        </Button>}
      </div>}
      {!settings && failure == null && <p className="muted" role="status">{t('Loading columns…', 'Загрузка колонок…')}</p>}
      {settings && readOnly && <div className="columns-list">
        <p className="muted">{t('Archived project · read-only', 'Архивный проект · только чтение')}</p>
        {columns.map(column => <div className="columns-inheritance" key={column.id}>
          <div className="row"><ColumnIcon icon={column.icon} color={column.color}/><strong>{label(column)}</strong></div>
          <small className="muted">{behaviorLabel(column.status)}{!column.enabled && t(' · Disabled', ' · Отключена')}</small>
        </div>)}
      </div>}
      {settings && !readOnly && !proposal && <>
        <div className="columns-inheritance">
          <div>
            <strong>{projectId ? settings.inherited ? t('Inherits global defaults', 'Наследует общие настройки')
              : t('Project override', 'Локальные настройки проекта') : t('Global defaults', 'Общие настройки')}</strong>
            <p>{projectId ? settings.inherited
              ? t('Saving changes creates an independent copy for this project.', 'При сохранении проект получит собственный список колонок.')
              : t('These columns apply only to this project.', 'Эти колонки действуют только в этом проекте.')
              : t('Used by new projects and projects without their own settings.', 'Для новых проектов и проектов без собственных настроек.')}</p>
          </div>
          {projectId && !settings.inherited && <Button variant="outline" disabled={busy || stale}
            onClick={() => preview({ ...args, expected_version: settings.version, columns: null })}>
            <RotateCcw aria-hidden="true" /> {t('Return to global defaults', 'Вернуть общие настройки')}
          </Button>}
        </div>
        <fieldset className="columns-fields" disabled={busy || stale}>
          {adding && <div className="columns-add">
            <h3>{t('New column', 'Новая колонка')}</h3>
            <div className="columns-add-fields">
              <label>{t('Name', 'Название')}
                <Input ref={newName} aria-label={t('New column name', 'Название новой колонки')}
                  maxLength={200} value={newColumn.name} onChange={event => setNewColumn({ ...newColumn, name: event.target.value })}
                  onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); add(); } }} />
              </label>
              <label>{t('Behavior', 'Поведение')}
                <select className="field" aria-label={t('New column behavior', 'Поведение новой колонки')}
                  value={newColumn.status} onChange={event => setNewColumn({ ...newColumn, status: event.target.value as TaskStatus })}>
                  {behaviors.map(status => <option key={status} value={status}>{behaviorLabel(status)}</option>)}
                </select>
              </label>
              <AppearanceFields value={newColumn} icons={settings.icons} onChange={patch => setNewColumn(current => ({ ...current, ...patch }))} />
            </div>
            <div className="columns-actions">
              <Button variant="ghost" onClick={() => setAdding(false)}>{t('Cancel', 'Отмена')}</Button>
              <Button onClick={add} disabled={!newColumn.name.trim() || !/^#[0-9a-f]{6}$/i.test(newColumn.color)}>
                <Plus aria-hidden="true" /> {t('Add column', 'Добавить колонку')}
              </Button>
            </div>
          </div>}
          <div className="columns-list-heading">
            <div><h3>{t('Workflow columns', 'Колонки процесса')}</h3>
              <p data-reorder-help="drag">{t('Drag or use the arrows to reorder. Disabled columns stay in the list.',
                'Перетащите колонку или используйте стрелки. Отключённые колонки остаются в списке.')}</p>
              <p data-reorder-help="arrows">{t('Use the arrows to reorder. Disabled columns stay in the list.',
                'Используйте стрелки для изменения порядка. Отключённые колонки остаются в списке.')}</p>
            </div>
            {!adding && <Button variant="outline" onClick={() => setAdding(true)}>
              <Plus aria-hidden="true" /> {t('Add column', 'Добавить колонку')}
            </Button>}
          </div>
          <span className="shell-sr-only" role="status">{orderNotice}</span>
          <div className="columns-list">
            {columns.map((column, index) => {
              const shown = label(column);
              const preset = defaults.find(item => item.id === column.id);
              return <div key={column.id} className="columns-row" role="group" aria-label={shown}
                data-enabled={column.enabled} data-drop={dropTarget === column.id}
                onDragOver={event => {
                  if (!dragged.current || dragged.current === column.id) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setDropTarget(column.id);
                }}
                onDragLeave={event => {
                  if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDropTarget(undefined);
                }}
                onDrop={event => {
                  if (!dragged.current) return;
                  event.preventDefault();
                  reorder(dragged.current, index);
                  dragged.current = null;
                  setDropTarget(undefined);
                }}>
                <div className="columns-order">
                  <Button variant="ghost" size="icon" className="columns-grip" aria-label={t('Drag to reorder', 'Перетащить')}
                    title={t('Drag to reorder', 'Перетащить')} tabIndex={-1} draggable
                    onDragStart={event => {
                      dragged.current = column.id;
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', column.id);
                    }}
                    onDragEnd={() => { dragged.current = null; setDropTarget(undefined); }}><GripVertical aria-hidden="true" /></Button>
                  <Button variant="ghost" size="icon" aria-label={t('Move up', 'Выше')} title={t('Move up', 'Выше')}
                    disabled={index === 0} onClick={() => reorder(column.id, index - 1)}><ArrowUp aria-hidden="true" /></Button>
                  <Button variant="ghost" size="icon" aria-label={t('Move down', 'Ниже')} title={t('Move down', 'Ниже')}
                    disabled={index === columns.length - 1} onClick={() => reorder(column.id, index + 1)}><ArrowDown aria-hidden="true" /></Button>
                </div>
                <div className="columns-name">
                  <ColumnIcon icon={column.icon} color={column.color} />
                  <div>
                    <Input aria-label={t('Name', 'Название')} title={shown} maxLength={200}
                      placeholder={preset ? columnLabel(preset, defaults) : undefined} value={column.name ?? ''}
                      aria-invalid={validationField === `columns.${index}.name` || undefined}
                      onChange={event => update(column.id, { name: event.target.value || (preset ? null : '') })} />
                    <small>{behaviorLabel(column.status)} · {preset ? t('Preset', 'Шаблон') : t('Custom', 'Своя колонка')}</small>
                  </div>
                </div>
                <AppearanceFields value={column} icons={settings.icons} onChange={patch => update(column.id, patch)} />
                <label className="columns-enabled">
                  <input type="checkbox" role="switch" checked={column.enabled}
                    aria-label={t(`Enable ${shown}`, `Включить «${shown}»`)}
                    onChange={event => update(column.id, { enabled: event.target.checked })} />
                </label>
              </div>;
            })}
          </div>
        </fieldset>
      </>}
      {proposal && <section className="columns-confirmation">
        <h3 ref={confirmation} tabIndex={-1}>{reset ? t('Return to global defaults?', 'Вернуть общие настройки?')
          : proposal.result.affected.length ? t('Move tasks before saving', 'Перенос задач перед сохранением')
            : t('No tasks need to move', 'Перенос задач не требуется')}</h3>
        {(reset || proposal.result.affected.length > 0) && <p>{reset
          ? t('This project will use the current global columns and inherit future changes.', 'Проект вернётся к общим колонкам и будет наследовать будущие изменения.')
          : t('Choose an enabled replacement with the same behavior for every affected column.', 'Для каждой затронутой колонки выберите включённую замену с тем же поведением.')}</p>}
        {proposal.result.affected.length > 0 && <p className="muted">{t('Counts include archived tasks.', 'В количество входят задачи из архива.')}</p>}
        {proposal.result.affected.map(impact => {
          const source = settings?.columns.find(column => column.id === impact.column_id);
          const name = source ? label(source) : impact.column_id;
          return <div key={impact.column_id} className="columns-remap">
            <strong>{name}</strong>
            <span>{t(`Tasks to move: ${impact.count}`, `Задач для переноса: ${impact.count}`)}</span>
            <label>{t(`Move tasks from “${name}”`, `Перенести задачи из «${name}»`)}
              <select className="field" value={replacements[impact.column_id] ?? ''} disabled={busy || stale || remapsChanged}
                onChange={event => setReplacements(current => ({ ...current, [impact.column_id]: event.target.value }))}>
                <option value="">{t('Choose a replacement', 'Выберите замену')}</option>
                {proposal.result.columns.filter(column => impact.target_column_ids.includes(column.id)).map(column =>
                  <option key={column.id} value={column.id}>{label(column)}</option>)}
              </select>
            </label>
          </div>;
        })}
      </section>}
    </div>
    <footer className="columns-footer">
      <Button variant="ghost" disabled={busy} onClick={() => {
        if (!proposal) { onClose(); return; }
        setProposal(undefined);
        if (!stale) setFailure(undefined);
       }}>{proposal ? t('Back', 'Назад') : readOnly ? t('Close', 'Закрыть') : t('Cancel', 'Отмена')}</Button>
       {!readOnly && (proposal ? <Button onClick={confirm} disabled={busy || stale || remapsChanged
        || proposal.result.affected.some(impact => !replacements[impact.column_id])}>
        {reset ? t('Confirm reset', 'Подтвердить сброс') : proposal.result.affected.length
          ? t('Confirm move', 'Подтвердить перенос') : t('Save columns', 'Сохранить колонки')}
      </Button> : <Button ref={saveButton} onClick={save} disabled={busy || stale || !dirty || adding}>
        {t('Save columns', 'Сохранить колонки')}
       </Button>)}
    </footer>
  </>;
}
