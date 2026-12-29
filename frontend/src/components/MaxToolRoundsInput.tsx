import { useLanguage } from '../contexts/LanguageContext';
import {
  DEFAULT_MAX_TOOL_ROUNDS,
  MAX_MAX_TOOL_ROUNDS,
  MIN_MAX_TOOL_ROUNDS,
} from '../types/maxToolRounds';

/** Tool round budget of the native loop; empty = `inherited` (LLM config, else 40). */
export default function MaxToolRoundsInput({
  scope,
  value,
  inherited,
  onChange,
}: {
  scope: 'model' | 'agent';
  value: string;
  inherited?: number | null;
  onChange: (value: string) => void;
}) {
  const { t } = useLanguage();
  return (
    <label className="block text-xs text-dark-400 space-y-1.5">
      <span>{t('maxToolRounds.label')}</span>
      <input
        type="number"
        inputMode="numeric"
        min={MIN_MAX_TOOL_ROUNDS}
        max={MAX_MAX_TOOL_ROUNDS}
        step={1}
        value={value}
        placeholder={String(inherited ?? DEFAULT_MAX_TOOL_ROUNDS)}
        onChange={event => onChange(event.target.value)}
        className="w-full px-3 py-2 bg-dark-800 border border-dark-600 rounded-lg text-sm text-dark-100 focus:outline-none focus:border-indigo-500"
      />
      <span className="block text-dark-500">{t(`maxToolRounds.hint.${scope}`)}</span>
    </label>
  );
}
