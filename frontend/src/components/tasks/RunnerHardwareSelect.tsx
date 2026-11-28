import { useEffect, useState } from 'react';
import { api } from '../../api';
import { useLanguage } from '../../contexts/LanguageContext';
import { runnerCpus, runnerGpus, type RunnerHardware } from '../../types/runnerHardware';
import { errorMessage } from '../../utils/errors';

const cpuNames = {
  'amd-x64': 'AMD x64',
  'intel-x64': 'Intel x64',
  arm64: 'ARM64',
  'apple-silicon': 'Apple Silicon',
};
const gpuNames = { rocm: 'AMD ROCm', nvidia: 'NVIDIA', 'apple-silicon': 'Apple Silicon' };

export function RunnerHardwareSelect({
  value,
  legacyNode,
  onChange,
  disabled,
}: {
  value: RunnerHardware | null;
  legacyNode?: string | null;
  onChange: (hardware: RunnerHardware | null) => void | Promise<void>;
  disabled?: boolean;
}) {
  const { t } = useLanguage();
  const [profiles, setProfiles] = useState<{ hardware?: RunnerHardware; online: boolean }[] | null>(
    null
  );
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api
      .getRunnerNodes()
      .then(pools => {
        if (active) setProfiles(pools);
      })
      .catch(() => {
        if (active) setLoadError(true);
      });
    return () => {
      active = false;
    };
  }, []);
  async function save(next: RunnerHardware | null) {
    setSaving(true);
    setError('');
    try {
      await onChange(next);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }
  const apple = value?.cpu === 'apple-silicon';
  const matches =
    value && profiles?.filter(p => p.hardware?.cpu === value.cpu && p.hardware?.gpu === value.gpu);
  const availability =
    matches?.length === 0
      ? 'task.noHardwarePool'
      : matches && !matches.some(p => p.online)
        ? 'task.hardwareOffline'
        : null;
  const style = 'min-w-0 w-full rounded border border-dark-700 bg-dark-800 px-2 py-1 text-dark-100';
  return (
    <div>
      <div className="grid grid-cols-2 gap-3">
        <label className="grid gap-1 text-xs text-dark-400">
          {t('task.cpu')}
          <select
            className={style}
            value={value?.cpu ?? (legacyNode ? 'legacy' : '')}
            disabled={disabled || saving}
            onChange={event => {
              const cpu = runnerCpus.find(id => id === event.target.value);
              void save(
                cpu
                  ? { cpu, gpu: cpu === 'apple-silicon' ? 'apple-silicon' : (value?.gpu ?? 'none') }
                  : null
              );
            }}
          >
            <option value="">{t('task.autoNode')}</option>
            {legacyNode && !value && (
              <option value="legacy" disabled>
                {t('task.legacyNode')} ({legacyNode})
              </option>
            )}
            {runnerCpus.map(cpu => (
              <option key={cpu} value={cpu}>
                {cpuNames[cpu]}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-xs text-dark-400">
          {t('task.gpu')}
          <select
            className={style}
            value={value?.gpu ?? ''}
            disabled={!value || apple || disabled || saving}
            onChange={event => {
              const gpu = runnerGpus.find(id => id === event.target.value);
              if (value && gpu && !apple) void save({ ...value, gpu });
            }}
          >
            {!value && <option value="">{t('task.autoNode')}</option>}
            {runnerGpus.map(gpu => (
              <option key={gpu} value={gpu}>
                {gpu === 'none' ? t('task.noGpu') : gpuNames[gpu]}
              </option>
            ))}
          </select>
        </label>
      </div>
      {(error || loadError || availability) && (
        <p role="status" className="mt-1 text-xs text-amber-400">
          {error || (loadError ? t('task.nodesUnavailable') : availability && t(availability))}
        </p>
      )}
    </div>
  );
}
