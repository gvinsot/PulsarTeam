import { useState } from 'react';
import { Link2, X } from 'lucide-react';
import { useLanguage } from '../../contexts/LanguageContext';
import { dependencyLabel, knownLinks } from './taskDependencies';
import type { StatusOption } from './taskConstants';
import type { TaskDependency, TaskSocketPayload } from '../../types';

const MAX_RESULTS = 8;
const SELECT_CLASS =
  'w-full min-w-0 px-2 py-1 bg-dark-800 border border-dark-700 rounded text-xs text-dark-200 focus:outline-none focus:border-indigo-500 disabled:opacity-50 transition-colors';

interface LinkListProps {
  title: string;
  hint: string;
  requiredLabel: string;
  links: TaskDependency[];
  onChange: (next: TaskDependency[]) => void | Promise<void>;
  /** Tasks that cannot be picked: the task itself and those linked already. */
  excluded: ReadonlySet<string>;
  boardTasks: TaskSocketPayload[];
  statusOptions: StatusOption[];
  disabled: boolean;
}

function LinkList({
  title,
  hint,
  requiredLabel,
  links,
  onChange,
  excluded,
  boardTasks,
  statusOptions,
  disabled,
}: LinkListProps) {
  const { t } = useLanguage();
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const locked = disabled || saving;
  const byId = new Map(boardTasks.map(task => [task.id, task]));
  // A task that left the board no longer blocks and cannot be saved again.
  const shown = knownLinks(links, boardTasks);

  const commit = async (next: TaskDependency[]) => {
    setSaving(true);
    try {
      await onChange(next);
    } finally {
      setSaving(false);
    }
  };
  const edit = (taskId: string, change: Partial<TaskDependency>) =>
    commit(shown.map(link => (link.taskId === taskId ? { ...link, ...change } : link)));

  const needle = query.trim().toLowerCase();
  const results = needle
    ? boardTasks
        .filter(
          task =>
            !excluded.has(task.id) &&
            !task.deletedAt &&
            `${task.title || ''} ${task.text || ''}`.toLowerCase().includes(needle)
        )
        .slice(0, MAX_RESULTS)
    : [];

  const stepOptions = (selected: string | null) => (
    <>
      {selected && !statusOptions.some(o => o.value === selected) && (
        <option value={selected}>{selected}</option>
      )}
      {statusOptions.map(o => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </>
  );

  return (
    <div className="space-y-1.5">
      <div className="text-xs font-semibold text-dark-300">{title}</div>
      <p className="text-[11px] text-dark-500 leading-relaxed">{hint}</p>
      {shown.map(link => {
        const task = byId.get(link.taskId);
        return (
          <div
            key={link.taskId}
            className="p-2 rounded-lg border border-dark-700 bg-dark-800/40 space-y-1.5"
          >
            <div className="flex items-center gap-2">
              <span className="flex-1 min-w-0 truncate text-xs text-dark-200">
                {task ? dependencyLabel(task) : link.taskId}
              </span>
              <button
                type="button"
                disabled={locked}
                onClick={() => commit(shown.filter(l => l.taskId !== link.taskId))}
                className="p-1 rounded text-dark-500 hover:text-red-400 hover:bg-dark-700 disabled:opacity-50 transition-colors"
                title={t('dependencies.remove')}
                aria-label={t('dependencies.remove')}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <label className="text-[11px] text-dark-400 space-y-0.5">
                <span>{requiredLabel}</span>
                <select
                  value={link.requiredStatus}
                  disabled={locked}
                  onChange={e => edit(link.taskId, { requiredStatus: e.target.value })}
                  className={SELECT_CLASS}
                >
                  {stepOptions(link.requiredStatus)}
                </select>
              </label>
              <label className="text-[11px] text-dark-400 space-y-0.5">
                <span>{t('dependencies.appliesTo')}</span>
                <select
                  value={link.appliesTo || ''}
                  disabled={locked}
                  onChange={e => edit(link.taskId, { appliesTo: e.target.value || null })}
                  className={SELECT_CLASS}
                >
                  <option value="">{t('dependencies.everyStep')}</option>
                  {stepOptions(link.appliesTo)}
                </select>
              </label>
            </div>
          </div>
        );
      })}
      <input
        type="search"
        value={query}
        disabled={locked || statusOptions.length === 0}
        onChange={e => setQuery(e.target.value)}
        onKeyDown={e => {
          // Enter must not submit the task form around this field.
          if (e.key === 'Enter') e.preventDefault();
        }}
        placeholder={t('dependencies.search')}
        aria-label={`${title}: ${t('dependencies.search')}`}
        className={SELECT_CLASS}
      />
      {needle && (
        <div className="rounded-lg border border-dark-700 overflow-hidden">
          {results.map(task => (
            <button
              key={task.id}
              type="button"
              disabled={locked}
              onClick={() => {
                setQuery('');
                commit([
                  ...shown,
                  {
                    taskId: task.id,
                    requiredStatus: statusOptions[statusOptions.length - 1].value,
                    appliesTo: null,
                  },
                ]);
              }}
              className="block w-full px-2 py-1.5 text-left text-xs text-dark-200 truncate hover:bg-dark-700 transition-colors"
            >
              {dependencyLabel(task)}
            </button>
          ))}
          {results.length === 0 && (
            <p className="px-2 py-1.5 text-xs text-dark-500 italic">{t('dependencies.noMatch')}</p>
          )}
        </div>
      )}
    </div>
  );
}

interface TaskDependenciesEditorProps {
  /** null while the task is being created. */
  taskId: string | null;
  boardTasks: TaskSocketPayload[];
  statusOptions: StatusOption[];
  /** The tasks this one waits for. */
  dependencies: TaskDependency[];
  onDependenciesChange: (next: TaskDependency[]) => void | Promise<void>;
  /** The tasks waiting for this one; each link's `taskId` is the parent's. */
  parents: TaskDependency[];
  onParentsChange: (next: TaskDependency[]) => void | Promise<void>;
  disabled?: boolean;
}

/** Edits a task's dependencies from either end: what it waits for, what waits for it. */
export default function TaskDependenciesEditor({
  taskId,
  boardTasks,
  statusOptions,
  dependencies,
  onDependenciesChange,
  parents,
  onParentsChange,
  disabled = false,
}: TaskDependenciesEditorProps) {
  const { t } = useLanguage();
  const excluded = new Set([...dependencies, ...parents].map(link => link.taskId));
  if (taskId) excluded.add(taskId);
  const shared = { excluded, boardTasks, statusOptions, disabled };
  return (
    <div className="flex items-start gap-2 py-2">
      <Link2 className="w-3.5 h-3.5 text-dark-500 mt-0.5 shrink-0" />
      <div className="flex-1 min-w-0 space-y-4">
        <LinkList
          {...shared}
          title={t('dependencies.title')}
          hint={t('dependencies.hint')}
          requiredLabel={t('dependencies.required')}
          links={dependencies}
          onChange={onDependenciesChange}
        />
        <LinkList
          {...shared}
          title={t('dependencies.parents')}
          hint={t('dependencies.parentsHint')}
          requiredLabel={t('dependencies.requiredSelf')}
          links={parents}
          onChange={onParentsChange}
        />
      </div>
    </div>
  );
}
