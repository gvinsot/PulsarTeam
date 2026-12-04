import { useLanguage } from '../contexts/LanguageContext';
import {
  reasoningEfforts,
  isReasoningEffort,
  type ReasoningEffort,
} from '../types/reasoningEffort';

export default function ReasoningEffortSelect({
  value,
  onChange,
  scope,
  disabled = false,
}: {
  value?: ReasoningEffort | null;
  onChange: (value: ReasoningEffort | null) => void;
  scope: 'model' | 'agent' | 'task';
  disabled?: boolean;
}) {
  const { t } = useLanguage();
  return (
    <label className="block text-xs text-dark-400 space-y-1.5">
      <span>{t('effort.label')}</span>
      <select
        value={value ?? ''}
        disabled={disabled}
        onChange={event => {
          const next = event.target.value;
          if (next === '') onChange(null);
          else if (isReasoningEffort(next)) onChange(next);
        }}
        className="w-full px-3 py-2 bg-dark-800 border border-dark-600 rounded-lg text-sm text-dark-100 focus:outline-none focus:border-indigo-500 disabled:opacity-50"
      >
        <option value="">{t(`effort.inherit.${scope}`)}</option>
        {reasoningEfforts.map(effort => (
          <option key={effort} value={effort}>
            {t(`effort.${effort}`)}
          </option>
        ))}
      </select>
      <span className="block text-dark-500">{t('effort.hint')}</span>
    </label>
  );
}
