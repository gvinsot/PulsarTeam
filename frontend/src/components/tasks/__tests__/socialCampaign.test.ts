import assert from 'node:assert/strict';
import { test } from 'node:test';
import { campaignStatuses, campaignUpdate, canManageCampaign } from '../socialCampaign.ts';
import { t } from '../../../i18n/translations.ts';

const catalogUrl = 'https://studio.example/videos/catalog.json';
function form(fields: Record<string, string> = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries({ catalogUrl, intervalHours: '48', ...fields })) {
    data.set(key, value);
  }
  return data;
}

test('saving a connected Instagram schedule preserves its stored token and previous deliveries', () => {
  assert.deepEqual(campaignUpdate('instagram', form({ enabled: 'on' }), true), {
    update: { catalogUrl, intervalHours: 48, enabled: true },
  });
});

test('initial configuration deduplicates published clip IDs and only submits the selected provider', () => {
  assert.deepEqual(
    campaignUpdate(
      'instagram',
      form({
        alreadyPublished: 'tower-1\nwall-2\ntower-1',
        accessToken: 'example',
        clientSecret: 'unused',
      }),
      false
    ),
    {
      update: {
        catalogUrl,
        intervalHours: 48,
        enabled: false,
        alreadyPublished: ['tower-1', 'wall-2'],
        credentials: { accessToken: 'example' },
      },
    }
  );
});

test('checks Google credentials as a complete set before updating an account', () => {
  const credentials = { clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh' };
  assert.deepEqual(campaignUpdate('youtube', form({ enabled: 'on', ...credentials }), false), {
    update: { catalogUrl, intervalHours: 48, enabled: true, credentials },
  });
  assert.deepEqual(campaignUpdate('youtube', form({ clientSecret: 'secret' }), true), {
    error: 'social.completeCredentials',
  });
  assert.deepEqual(campaignUpdate('youtube', form({ enabled: 'on' }), false), {
    error: 'social.completeCredentials',
  });
});

test('accepts paused setup before consent and rejects invalid cadence or catalog URLs', () => {
  assert.deepEqual(campaignUpdate('instagram', form(), false), {
    update: { catalogUrl, intervalHours: 48, enabled: false },
  });
  for (const intervalHours of ['0', '8761', '1.5', '']) {
    assert.deepEqual(campaignUpdate('instagram', form({ intervalHours }), false), {
      error: 'social.invalidInterval',
    });
  }
  for (const invalid of [
    'file:///directory',
    'http://public.example',
    'https://name:secret@public.example',
    'https://public.example/#hidden',
  ]) {
    assert.deepEqual(campaignUpdate('youtube', form({ catalogUrl: invalid }), false), {
      error: 'social.invalidCatalog',
    });
  }
});

test('reports exhausted catalogs, preview-only deployments, and ambiguous publications in both languages', () => {
  for (const status of ['empty', 'preview', 'review', 'credentials']) {
    const key = campaignStatuses[status];
    assert.ok(key);
    assert.notEqual(t(key, 'en'), t(key, 'fr'));
  }
});

test('preview runs without consent and never submits provider secrets', () => {
  assert.deepEqual(
    campaignUpdate('youtube', form({ enabled: 'on', clientSecret: 'unused' }), false, true),
    {
      update: { catalogUrl, intervalHours: 48, enabled: true },
    }
  );
});

test('only an admin or the project owner can manage a project video campaign', () => {
  const project = { owner_id: 'owner' };
  assert.equal(canManageCampaign({ userId: 'owner', role: 'basic' }, project), true);
  assert.equal(canManageCampaign({ userId: 'someone', role: 'admin' }, project), true);
  // A board share, even with admin permission, does not grant project administration.
  assert.equal(canManageCampaign({ userId: 'someone', role: 'advanced' }, project), false);
  assert.equal(canManageCampaign({ userId: 'owner', role: 'basic' }, { owner_id: null }), false);
  assert.equal(canManageCampaign(null, project), false);
  assert.equal(canManageCampaign({ userId: 'owner', role: 'basic' }, null), false);
});
