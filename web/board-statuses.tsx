import { Ban, Circle, CircleCheck, CircleDashed, CircleDot, CircleX, Clock, Eye, Flag, FlaskConical, List, Pause, Star, Zap } from 'lucide-react';
import type { BoardColumn, BoardStatuses, TaskStatus } from '../src/contracts.js';
import { language, t } from './i18n.js';

export const behaviors: TaskStatus[] = ['todo', 'in_progress', 'review', 'done'];

export function behaviorLabel(status: TaskStatus) {
  return {
    todo: t('To do', 'К выполнению'),
    in_progress: t('In progress', 'В работе'),
    review: t('In review', 'На проверке'),
    done: t('Done', 'Готово'),
  }[status];
}

export function columnLabel(column: BoardColumn, defaults: BoardStatuses['defaults']) {
  return column.name ?? defaults.find(item => item.id === column.id)?.labels[language()] ?? behaviorLabel(column.status);
}

export function defaultColumn(columns: BoardColumn[], status: TaskStatus) {
  return columns.find(column => column.enabled && column.id === status)
    ?? columns.find(column => column.enabled && column.status === status);
}

const icons = {
  circle: [Circle, 'Circle', 'Круг'],
  'circle-dashed': [CircleDashed, 'Dashed circle', 'Пунктирный круг'],
  'circle-dot': [CircleDot, 'Circle with dot', 'Круг с точкой'],
  eye: [Eye, 'Eye', 'Глаз'],
  'circle-check': [CircleCheck, 'Check mark', 'Галочка'],
  list: [List, 'List', 'Список'],
  ban: [Ban, 'Blocked', 'Запрет'],
  pause: [Pause, 'Pause', 'Пауза'],
  'flask-conical': [FlaskConical, 'Flask', 'Колба'],
  'circle-x': [CircleX, 'Cross', 'Крестик'],
  flag: [Flag, 'Flag', 'Флаг'],
  star: [Star, 'Star', 'Звезда'],
  clock: [Clock, 'Clock', 'Часы'],
  zap: [Zap, 'Lightning', 'Молния'],
} as const;

function iconOption(key: string) {
  return icons[key as keyof typeof icons] ?? icons.circle;
}

export function iconLabel(key: string) {
  const [, en, ru] = iconOption(key);
  return t(en, ru);
}

export function ColumnIcon({ icon, color, size = 16 }: { icon: string; color?: string; size?: number }) {
  const [Glyph] = iconOption(icon);
  return <Glyph className="column-icon" aria-hidden="true" size={size} style={{ color }} />;
}
