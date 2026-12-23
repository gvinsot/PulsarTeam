import { useState } from 'react';
import { Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import { useLanguage } from '../../contexts/LanguageContext';
import type { AppUser, BoardTab, NewBoard, Project } from '../../types';
import { boardTypes, campaignProjects } from './boardTypes';

interface Props {
  tabs: BoardTab[];
  projects: Project[];
  projectFilter: string;
  user?: AppUser | null;
  editWorkflow?: boolean;
  onCreate: (board: NewBoard) => Promise<void>;
  onClose: () => void;
}

const field =
  'mt-2 block w-full rounded-lg border border-dark-600 bg-dark-900 px-3 py-2 text-sm text-dark-100';

export default function CreateBoardDialog({
  tabs,
  projects,
  projectFilter,
  user,
  editWorkflow,
  onCreate,
  onClose,
}: Props) {
  const { t } = useLanguage();
  const [type, setType] = useState<BoardTab['type']>('kanban');
  const [name, setName] = useState(
    () => t('boards.default') + ' ' + (tabs.filter(b => b.type === 'kanban').length + 1)
  );
  const options = campaignProjects(projects, projectFilter, user);
  const [chosenProject, setChosenProject] = useState('');
  const projectId = options.find(p => p.id === chosenProject)?.id ?? options[0]?.id ?? '';
  const existing =
    type === 'video_campaign' && tabs.some(b => b.type === type && b.project_id === projectId);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const disabled = saving || (type === 'kanban' ? !name.trim() : !projectId);

  return (
    <Dialog
      open
      onClose={() => {
        if (!saving) onClose();
      }}
      className="relative z-[150]"
    >
      <div className="fixed inset-0 bg-black/60 backdrop-blur-sm" aria-hidden="true" />
      <div className="fixed inset-0 flex items-center justify-center p-3">
        <DialogPanel className="max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-xl border border-dark-700 bg-dark-800 p-5 text-sm text-dark-200 shadow-xl">
          <DialogTitle className="mb-4 text-base font-semibold">{t('boards.new')}</DialogTitle>
          <form
            className="space-y-4"
            onSubmit={async event => {
              event.preventDefault();
              if (disabled) return;
              setFailed(false);
              setSaving(true);
              try {
                await onCreate(
                  type === 'kanban'
                    ? { type, name: name.trim(), projectId: projectFilter || undefined }
                    : { type, projectId }
                );
                onClose();
              } catch {
                setFailed(true);
                setSaving(false);
              }
            }}
          >
            <div className="grid grid-cols-2 gap-2">
              {Object.values(boardTypes).map(({ type: value, label, icon: Icon }) => (
                <button
                  key={value}
                  type="button"
                  disabled={saving}
                  aria-pressed={type === value}
                  onClick={() => {
                    setType(value);
                    setFailed(false);
                  }}
                  className="flex flex-col items-center gap-2 rounded-lg border border-dark-600 px-2 py-4 hover:bg-dark-700 aria-pressed:border-indigo-400 aria-pressed:bg-indigo-500/15 aria-pressed:text-indigo-300"
                >
                  <Icon size={20} />
                  {t(label)}
                </button>
              ))}
            </div>
            {type === 'kanban' ? (
              <label className="block">
                {t('boards.name')}
                <input
                  className={field}
                  required
                  maxLength={100}
                  disabled={saving}
                  value={name}
                  onChange={e => setName(e.target.value)}
                />
              </label>
            ) : options.length ? (
              <>
                <label className="block">
                  {t('boards.project')}
                  <select
                    className={field}
                    disabled={saving || !!projectFilter}
                    value={projectId}
                    onChange={e => setChosenProject(e.target.value)}
                  >
                    {options.map(p => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <p className="text-xs text-dark-300">{t('boards.campaignHint')}</p>
              </>
            ) : (
              <p>{t('boards.noProject')}</p>
            )}
            {failed && (
              <p role="alert" className="text-red-400">
                {t('boards.failed')}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={onClose}
                className="rounded-lg px-3 py-2 hover:bg-dark-700"
              >
                {t('boards.cancel')}
              </button>
              <button
                disabled={disabled}
                className="rounded-lg bg-indigo-600 px-3 py-2 font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {t(
                  existing
                    ? 'boards.open'
                    : editWorkflow && type === 'kanban'
                      ? 'boards.next'
                      : 'boards.create'
                )}
              </button>
            </div>
          </form>
        </DialogPanel>
      </div>
    </Dialog>
  );
}
