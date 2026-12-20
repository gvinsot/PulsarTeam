import { useState } from 'react';
import { useLanguage } from '../../contexts/LanguageContext';
import type { Board } from '../../types';

type Mode = NonNullable<Board['skillLoading']>;
type Props =
  | { scope: 'board'; value?: Mode; onSave: (mode: Mode) => Promise<void> }
  | { scope: 'agent'; value?: Mode | null; onSave: (mode: Mode | null) => void };

export default function SkillLoadingSelect(props: Props) {
  const { t } = useLanguage();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  async function save(value: string) {
    setFailed(false);
    setSaving(true);
    try {
      if (value === 'eager' || value === 'lazy') await props.onSave(value);
      else if (props.scope === 'agent') await props.onSave(null);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-1">
      <label className="flex flex-wrap items-center justify-between gap-2 text-sm text-dark-200">
        {t('skillLoading.label')}
        <select
          className="rounded-lg border border-dark-600 bg-dark-800 px-3 py-2 disabled:opacity-50"
          value={props.value ?? (props.scope === 'board' ? 'eager' : '')}
          disabled={saving}
          onChange={event => void save(event.target.value)}
        >
          {props.scope === 'agent' && <option value="">{t('skillLoading.inherit')}</option>}
          <option value="eager">{t('skillLoading.eager')}</option>
          <option value="lazy">{t('skillLoading.lazy')}</option>
        </select>
      </label>
      <p className="text-xs text-dark-400">{t('skillLoading.hint')}</p>
      {failed && (
        <p role="alert" className="text-xs text-red-400">
          {t('skillLoading.error')}
        </p>
      )}
    </div>
  );
}
