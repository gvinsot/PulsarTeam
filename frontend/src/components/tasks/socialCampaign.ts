import type { SocialChannelUpdate, SocialProvider } from '../../types';
import type { TranslationKey } from '../../i18n/translations';

export const campaignStatuses: Partial<Record<string, TranslationKey>> = {
  ready: 'social.ready',
  published: 'social.published',
  empty: 'social.empty',
  processing: 'social.processing',
  retry: 'social.retry',
  review: 'social.review',
  credentials: 'social.credentialsRequired',
  paused: 'social.paused',
  disconnected: 'social.disconnected',
  preview: 'social.preview',
  pending: 'social.pending',
  submitting: 'social.submitting',
  skipped: 'social.skipped',
};

export function campaignUpdate(
  provider: SocialProvider,
  form: FormData,
  connected: boolean,
  previewOnly = false
): { update: SocialChannelUpdate } | { error: TranslationKey } {
  const field = (name: string) => String(form.get(name) ?? '').trim();
  let url: URL;
  try {
    url = new URL(field('catalogUrl'));
  } catch {
    return { error: 'social.invalidCatalog' };
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash)
    return { error: 'social.invalidCatalog' };
  const intervalHours = Number(field('intervalHours'));
  if (!Number.isInteger(intervalHours) || intervalHours < 1 || intervalHours > 8760)
    return { error: 'social.invalidInterval' };
  const update: SocialChannelUpdate = {
    catalogUrl: url.href,
    intervalHours,
    enabled: form.has('enabled'),
  };
  const alreadyPublished = [
    ...new Set(
      field('alreadyPublished')
        .split(/[\s,]+/)
        .filter(Boolean)
    ),
  ];
  if (alreadyPublished.length) update.alreadyPublished = alreadyPublished;
  if (previewOnly) return { update };
  if (provider === 'instagram') {
    const accessToken = field('accessToken');
    if (accessToken) update.credentials = { accessToken };
  } else {
    const clientId = field('clientId');
    const clientSecret = field('clientSecret');
    const refreshToken = field('refreshToken');
    if (clientId || clientSecret || refreshToken) {
      if (!clientId || !clientSecret || !refreshToken)
        return { error: 'social.completeCredentials' };
      update.credentials = { clientId, clientSecret, refreshToken };
    }
  }
  if (update.enabled && !connected && !update.credentials)
    return { error: 'social.completeCredentials' };
  return { update };
}

/**
 * Mirrors the API's project admin rule (checkProjectAccess): only an
 * instance admin or the project owner may configure its video campaign.
 */
export function canManageCampaign(
  user: { userId: string; role: string } | null | undefined,
  project: { owner_id: string | null } | null
): boolean {
  if (!user || !project) return false;
  return user.role === 'admin' || (!!project.owner_id && project.owner_id === user.userId);
}
