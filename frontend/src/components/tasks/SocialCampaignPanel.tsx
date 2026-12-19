import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import { RefreshCw, X } from 'lucide-react';
import { api } from '../../api';
import { useLanguage } from '../../contexts/LanguageContext';
import { errorMessage } from '../../utils/errors';
import type { SocialChannel, SocialProvider } from '../../types';
import { campaignStatuses, campaignUpdate, canManageCampaign } from './socialCampaign';

const networkNames = { instagram: 'Instagram Reels', youtube: 'YouTube' };
const networks = ['instagram', 'youtube'] as const;
const button =
  'rounded-lg border border-dark-600 px-3 py-1.5 text-xs text-dark-200 hover:bg-dark-700 disabled:opacity-50';
const field =
  'mt-1 block w-full rounded-lg border border-dark-600 bg-dark-900 px-3 py-2 text-sm text-dark-100';

/** Video campaigns belong to a project; every board of the project shares them. */
export default function SocialCampaignPanel({
  projectId,
  user,
  onClose,
}: {
  projectId: string;
  user?: { userId: string; role: string } | null;
  onClose: () => void;
}) {
  const { t } = useLanguage();
  const [provider, setProvider] = useState<SocialProvider>('instagram');
  const [channels, setChannels] = useState<SocialChannel[] | null>(null);
  const [previewOnly, setPreviewOnly] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [project, setProject] = useState<{ name: string; owner_id: string | null } | null>(null);
  const canManage = canManageCampaign(user, project);
  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [data, detail] = await Promise.all([
        api.getSocialChannels(projectId),
        api.getProject(projectId),
      ]);
      setProject(detail);
      setPreviewOnly(data.previewOnly);
      setChannels(data.channels);
    } catch (err) {
      // A failed reload must not leave stale credentials or settings actionable.
      setChannels(null);
      setError(errorMessage(err) || t('social.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [projectId, t]);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <Dialog open onClose={onClose} className="relative z-50">
      <div className="fixed inset-0 bg-black/60 backdrop-blur-sm" aria-hidden="true" />
      <div className="fixed inset-0 flex items-center justify-center p-2 sm:p-5">
        <DialogPanel className="flex max-h-[90dvh] w-full max-w-xl flex-col rounded-xl border border-dark-700 bg-dark-800 text-dark-200 shadow-2xl">
          <header className="flex items-center justify-between gap-3 border-b border-dark-700 px-5 py-3">
            <div className="min-w-0">
              <DialogTitle className="text-base font-semibold text-dark-100">
                {t('social.title')}
              </DialogTitle>
              <p className="truncate text-xs text-dark-400">{project?.name}</p>
            </div>
            <button className={button} onClick={onClose} aria-label={t('social.close')}>
              <X size={16} />
            </button>
          </header>
          <div className="space-y-4 overflow-y-auto px-5 py-4">
            <nav className="flex items-center gap-2" aria-label={t('social.network')}>
              {networks.map(name => (
                <button
                  key={name}
                  aria-pressed={name === provider}
                  className={`${button} aria-pressed:border-indigo-400 aria-pressed:bg-indigo-500/15`}
                  onClick={() => setProvider(name)}
                >
                  {networkNames[name]}
                </button>
              ))}
              <button
                className={`${button} ml-auto`}
                aria-label={t('social.refresh')}
                title={t('social.refresh')}
                onClick={() => void load()}
                disabled={loading}
              >
                <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
              </button>
            </nav>
            {error && (
              <p role="alert" className="text-sm text-red-400">
                {error}
              </p>
            )}
            {!channels && loading && (
              <p role="status" className="text-sm text-dark-400">
                {t('social.loading')}
              </p>
            )}
            {channels && (
              <Channel
                key={provider}
                projectId={projectId}
                provider={provider}
                channel={channels.find(channel => channel.provider === provider)}
                canManage={canManage}
                previewOnly={previewOnly}
                load={load}
                loading={loading}
              />
            )}
          </div>
        </DialogPanel>
      </div>
    </Dialog>
  );
}

function Channel({
  projectId,
  provider,
  channel,
  canManage,
  previewOnly,
  load,
  loading,
}: {
  projectId: string;
  provider: SocialProvider;
  channel?: SocialChannel;
  canManage: boolean;
  previewOnly: boolean;
  load: () => Promise<void>;
  loading: boolean;
}) {
  const { t, lang } = useLanguage();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const statusText = (value: string) => {
    const key = campaignStatuses[value];
    return key ? t(key) : value;
  };
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      setEditing(false);
      setConfirmDisconnect(false);
      await load();
    } catch (err) {
      setError(errorMessage(err) || t('social.saveFailed'));
    } finally {
      setBusy(false);
    }
  };
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = campaignUpdate(
      provider,
      new FormData(event.currentTarget),
      !!channel?.connected,
      previewOnly
    );
    if ('error' in data) {
      setError(t(data.error));
      return;
    }
    void run(() => api.updateSocialChannel(projectId, provider, data.update));
  };
  const next = channel?.nextRunAt && new Date(channel.nextRunAt);
  const disabled = busy || loading;
  return (
    <section className="space-y-3">
      <div className="space-y-1 text-sm">
        <p className="font-medium">
          {previewOnly
            ? t('social.previewMode')
            : channel?.connected
              ? channel.accountLabel || t('social.connected')
              : t('social.disconnected')}
        </p>
        {channel && (previewOnly || channel.lastStatus !== 'disconnected' || channel.connected) && (
          <p role="status" className="text-dark-300">
            {statusText(channel.lastStatus)}
          </p>
        )}
        {channel?.enabled && next && Number.isFinite(next.getTime()) && (
          <p className="text-xs text-dark-400">
            {t('social.next')}{' '}
            <time dateTime={next.toISOString()}>{next.toLocaleString(lang)}</time>
          </p>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-400">
          {error}
        </p>
      )}
      {canManage && !editing && (
        <div className="flex flex-wrap gap-2">
          <button
            className={button}
            disabled={disabled}
            onClick={() => {
              setEditing(true);
              setError('');
              setConfirmDisconnect(false);
            }}
          >
            {t('social.configure')}
          </button>
          {(channel?.connected || previewOnly) && channel?.catalogUrl && (
            <button
              className={button}
              disabled={disabled}
              onClick={() =>
                void run(() =>
                  api.updateSocialChannel(projectId, provider, {
                    catalogUrl: channel.catalogUrl,
                    intervalHours: channel.intervalHours,
                    enabled: !channel.enabled,
                  })
                )
              }
            >
              {t(
                channel.enabled
                  ? 'social.pause'
                  : previewOnly
                    ? 'social.enablePreview'
                    : 'social.resume'
              )}
            </button>
          )}
          {channel?.connected && !confirmDisconnect && (
            <button
              className={button}
              disabled={disabled}
              onClick={() => setConfirmDisconnect(true)}
            >
              {t('social.disconnect')}
            </button>
          )}
        </div>
      )}
      {canManage && confirmDisconnect && (
        <div className="space-y-2 rounded-lg border border-amber-500/35 p-3 text-xs">
          <p>{t('social.disconnectConfirm')}</p>
          <div className="flex flex-wrap gap-2">
            <button
              className={button}
              disabled={disabled}
              onClick={() => void run(() => api.disconnectSocialChannel(projectId, provider))}
            >
              {t('social.disconnect')}
            </button>
            <button
              className={button}
              disabled={disabled}
              onClick={() => setConfirmDisconnect(false)}
            >
              {t('social.cancel')}
            </button>
          </div>
        </div>
      )}
      {canManage && editing && (
        <form onSubmit={save} className="space-y-3 rounded-lg border border-dark-600 p-3 text-xs">
          <fieldset disabled={disabled} className="space-y-3">
            <label className="block">
              {t('social.catalog')}
              <input
                className={field}
                name="catalogUrl"
                type="url"
                required
                placeholder="https://matter-world.com/videos/catalog.json"
                defaultValue={channel?.catalogUrl || ''}
              />
            </label>
            <label className="block">
              {t('social.interval')}
              <input
                className={field}
                name="intervalHours"
                type="number"
                min={1}
                max={8760}
                step={1}
                required
                defaultValue={channel?.intervalHours || 48}
              />
            </label>
            {!previewOnly && (
              <details open={!channel?.connected} className="space-y-2">
                <summary className="cursor-pointer font-medium">
                  {t(channel?.connected ? 'social.replaceCredentials' : 'social.connect')}
                </summary>
                <p className="text-dark-400">
                  {t(provider === 'instagram' ? 'social.instagramHelp' : 'social.youtubeHelp')}
                </p>
                {provider === 'instagram' ? (
                  <label className="block">
                    {t('social.accessToken')}
                    <input
                      className={field}
                      type="password"
                      autoComplete="off"
                      name="accessToken"
                    />
                  </label>
                ) : (
                  <>
                    <label className="block">
                      {t('social.clientId')}
                      <input className={field} autoComplete="off" name="clientId" />
                    </label>
                    <label className="block">
                      {t('social.clientSecret')}
                      <input
                        className={field}
                        autoComplete="off"
                        type="password"
                        name="clientSecret"
                      />
                    </label>
                    <label className="block">
                      {t('social.refreshToken')}
                      <input
                        className={field}
                        autoComplete="off"
                        type="password"
                        name="refreshToken"
                      />
                    </label>
                  </>
                )}
              </details>
            )}
            <label className="block">
              {t('social.previouslyPublished')}
              <textarea name="alreadyPublished" rows={2} className={field} />
            </label>
            <label className="flex items-center gap-2">
              <input name="enabled" type="checkbox" defaultChecked={channel?.enabled || false} />
              {t(previewOnly ? 'social.enablePreview' : 'social.enable')}
            </label>
            <div className="flex flex-wrap gap-2">
              <button className={button} type="submit">
                {t('social.save')}
              </button>
              <button
                className={button}
                type="button"
                onClick={() => {
                  setEditing(false);
                  setError('');
                }}
              >
                {t('social.cancel')}
              </button>
            </div>
          </fieldset>
        </form>
      )}
      <div className="space-y-2 border-t border-dark-700 pt-3">
        <h3 className="text-sm font-medium">{t('social.history')}</h3>
        {!channel?.deliveries.length && (
          <p className="text-xs text-dark-400">{t('social.noHistory')}</p>
        )}
        {channel?.deliveries.map(delivery => (
          <div
            key={delivery.clipId}
            className="space-y-1.5 rounded-lg bg-dark-900/60 px-3 py-2 text-xs"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="break-all font-medium">{delivery.clipId}</span>
              <span>{statusText(delivery.status)}</span>
            </div>
            {delivery.remoteId && (
              <p className="break-all text-dark-400">
                {t('social.remoteId')} {delivery.remoteId}
              </p>
            )}
            {canManage && delivery.status === 'review' && (
              <>
                <p className="text-amber-300">{t('social.verify')}</p>
                <div className="flex flex-wrap gap-2">
                  <button
                    className={button}
                    disabled={disabled}
                    onClick={() =>
                      void run(() =>
                        api.resolveSocialDelivery(projectId, provider, delivery.clipId, 'published')
                      )
                    }
                  >
                    {t('social.markPublished')}
                  </button>
                  <button
                    className={button}
                    disabled={disabled}
                    onClick={() =>
                      void run(() =>
                        api.resolveSocialDelivery(projectId, provider, delivery.clipId, 'retry')
                      )
                    }
                  >
                    {t('social.retryAbsent')}
                  </button>
                </div>
              </>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
