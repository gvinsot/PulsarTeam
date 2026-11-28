import { useEffect, useState } from 'react';
import { api } from '../../api';
import { useLanguage } from '../../contexts/LanguageContext';
import { errorMessage } from '../../utils/errors';

export function RunnerNodeSelect({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (node: string) => void | Promise<void>;
  disabled?: boolean;
}) {
  const { t } = useLanguage();
  const [pools, setPools] = useState<{ runner: string; node: string }[]>([]);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api
      .getRunnerNodes()
      .then(result => {
        if (active) setPools(result);
      })
      .catch(() => {
        if (active) setLoadError(true);
      });
    return () => {
      active = false;
    };
  }, []);
  const nodes = Array.from(new Set(pools.map(pool => pool.node))).sort();
  return (
    <div>
      <label className="flex items-center justify-between gap-3 text-xs text-dark-400">
        {t('task.runnerNode')}
        <select
          className="min-w-0 rounded border border-dark-700 bg-dark-800 px-2 py-1 text-dark-100"
          value={value}
          disabled={disabled || saving}
          onChange={async event => {
            setSaving(true);
            setError('');
            try {
              await onChange(event.target.value);
            } catch (err) {
              setError(errorMessage(err));
            } finally {
              setSaving(false);
            }
          }}
        >
          <option value="">{t('task.autoNode')}</option>
          {value && !nodes.includes(value) && (
            <option value={value} disabled>
              {value}
            </option>
          )}
          {nodes.map(node => (
            <option key={node} value={node}>
              {node} (
              {pools
                .filter(pool => pool.node === node)
                .map(pool => pool.runner)
                .join(', ')}
              )
            </option>
          ))}
        </select>
      </label>
      {(error || loadError) && (
        <p role="alert" className="mt-1 text-xs text-amber-400">
          {error || t('task.nodesUnavailable')}
        </p>
      )}
    </div>
  );
}
