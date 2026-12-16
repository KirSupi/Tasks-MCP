import { useId, useState } from 'react';
import { Button } from './components/ui/button.js';
import { setLanguage, t, useLanguage } from './i18n.js';
import './appearance-controls.css';

const themes = [
  { value: 'system', label: ['System', 'Системная'] },
  { value: 'light', label: ['Light', 'Светлая'] },
  { value: 'dark', label: ['Dark', 'Тёмная'] },
] as const;

const styles = [
  { value: 'standard', label: ['Standard', 'Стандартный'] },
  { value: 'minimal', label: ['Minimal', 'Минимальный'] },
] as const;

const densities = [
  { value: 'comfortable', label: ['Comfortable', 'Комфортная'] },
  { value: 'compact', label: ['Compact', 'Компактная'] },
] as const;

const accents = [
  { value: 'vermilion', label: ['Vermilion', 'Киноварь'] },
  { value: 'blue', label: ['Blue', 'Синий'] },
  { value: 'teal', label: ['Teal', 'Бирюзовый'] },
] as const;

type Option<Value extends string> = { value: Value; label: readonly [string, string] };
type Preferences = {
  theme: typeof themes[number]['value'];
  style: typeof styles[number]['value'];
  density: typeof densities[number]['value'];
  accent: typeof accents[number]['value'];
};

// Keep these defaults and the storage key in sync with the bootstrap in index.html.
const storageKey = 'tasks-mcp.appearance';
const defaults: Preferences = {
  theme: 'system',
  style: 'standard',
  density: 'comfortable',
  accent: 'vermilion',
};

function readAppearance(): Preferences {
  // The document keeps live values even if storage is unavailable or Settings remounts.
  const { dataset } = document.documentElement;
  return {
    theme: themes.find(option => option.value === dataset.theme)?.value ?? defaults.theme,
    style: styles.find(option => option.value === dataset.style)?.value ?? defaults.style,
    density: densities.find(option => option.value === dataset.density)?.value ?? defaults.density,
    accent: accents.find(option => option.value === dataset.accent)?.value ?? defaults.accent,
  };
}

function AppearanceChoices<Value extends string>({ legend, kind, options, value, onChange }: {
  legend: string;
  kind: 'theme' | 'style' | 'accent';
  options: readonly Option<Value>[];
  value: Value;
  onChange: (value: Value) => void;
}) {
  const id = useId();
  return <fieldset className="appearance-group">
    <legend>{legend}</legend>
    <div className="appearance-choices" data-kind={kind}>
      {options.map(option => <label className="appearance-choice" key={option.value}>
        {kind !== 'accent' && <span className="appearance-preview" data-preview={option.value} aria-hidden="true">
          <span className="appearance-preview-sidebar"><i/><i/><i/></span>
          <span className="appearance-preview-body"><i/><i/><i/></span>
        </span>}
        <span className="appearance-choice-label">
          <input type="radio" name={id} value={option.value} checked={value === option.value}
            onChange={() => onChange(option.value)}/>
          {kind === 'accent' && <span className="appearance-swatch" data-swatch={option.value} aria-hidden="true"/>}
          <span>{t(...option.label)}</span>
        </span>
      </label>)}
    </div>
  </fieldset>;
}

export function LanguageSelect({ className }: { className: string }) {
  const language = useLanguage();
  return <label className={className}>
    <span>{t('Language', 'Язык')}</span>
    <select className="ui-input" value={language} onChange={event => {
      setLanguage(event.currentTarget.value === 'ru' ? 'ru' : 'en');
    }}>
      <option value="en" lang="en">English</option>
      <option value="ru" lang="ru">Русский</option>
    </select>
  </label>;
}

export default function Appearance() {
  const headingId = useId();
  const [preferences, setPreferences] = useState(readAppearance);
  const [status, setStatus] = useState<'reset' | 'unavailable' | ''>('');

  function apply(next: Preferences, reset = false) {
    Object.assign(document.documentElement.dataset, next);
    setPreferences(next);
    try {
      if (reset) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, JSON.stringify(next));
      setStatus(reset ? 'reset' : '');
    } catch {
      setStatus('unavailable');
    }
  }

  return <section className="shell-surface workspace-admin-card appearance-controls" aria-labelledby={headingId}>
    <div className="workspace-admin-section-heading">
      <p className="workspace-admin-eyebrow">{t('Personal preferences', 'Личные настройки')}</p>
      <h2 id={headingId}>{t('Appearance', 'Внешний вид')}</h2>
      <p className="muted">{t('Changes apply immediately and are saved in this browser.', 'Изменения применяются сразу и сохраняются в этом браузере.')}</p>
    </div>
    <div className="appearance-grid">
      <AppearanceChoices legend={t('Theme', 'Тема')} kind="theme" options={themes} value={preferences.theme}
        onChange={theme => apply({ ...preferences, theme })}/>
      <AppearanceChoices legend={t('Style', 'Стиль')} kind="style" options={styles} value={preferences.style}
        onChange={style => apply({ ...preferences, style })}/>
      <AppearanceChoices legend={t('Accent color', 'Цвет акцента')} kind="accent" options={accents} value={preferences.accent}
        onChange={accent => apply({ ...preferences, accent })}/>
      <div className="appearance-selects">
        <label className="workspace-admin-field">
          {t('Interface density', 'Плотность интерфейса')}
          <select className="ui-input" value={preferences.density} onChange={event => {
            const selected = densities.find(option => option.value === event.currentTarget.value);
            if (selected) apply({ ...preferences, density: selected.value });
          }}>
            {densities.map(option => <option key={option.value} value={option.value}>{t(option.label[0], option.label[1])}</option>)}
          </select>
        </label>
        <LanguageSelect className="workspace-admin-field" />
      </div>
    </div>
    <div className="workspace-admin-actions">
      <Button variant="outline" onClick={() => apply(defaults, true)}>{t('Reset appearance', 'Сбросить оформление')}</Button>
      <p className="muted" role="status">{{
        reset: t('Appearance reset.', 'Оформление сброшено.'),
        unavailable: t('The browser could not save your appearance. It will apply until you reload.', 'Браузер не сохранил оформление. Оно действует до перезагрузки страницы.'),
        '': '',
      }[status]}</p>
    </div>
  </section>;
}
