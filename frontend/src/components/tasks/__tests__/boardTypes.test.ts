import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardTab, Project } from '../../../types';
import { t } from '../../../i18n/translations.ts';
import { boardTypes, campaignProjects, visibleBoardTabs } from '../boardTypes.ts';

const studio: Project = {
  id: 'studio',
  name: 'Studio',
  owner_id: 'owner',
  description: '',
  rules: '',
  created_at: '',
  updated_at: '',
};
const other = { ...studio, id: 'other', owner_id: 'another' };
const campaign: BoardTab = {
  type: 'video_campaign',
  id: 'campaign',
  name: studio.name,
  project_id: studio.id,
};
const kanban: BoardTab = {
  type: 'kanban',
  id: 'tasks',
  name: 'Tasks',
  project_id: studio.id,
  user_id: 'owner',
  workflow: {},
  filters: {},
  position: 0,
  is_default: false,
  plugins: [],
  mcp_auth: {},
  created_at: '',
  updated_at: '',
};

test('both board types have creation labels in English and French', () => {
  for (const lang of ['en', 'fr'] as const) {
    assert.equal(t(boardTypes.kanban.label, lang), 'Kanban');
    assert.equal(
      t(boardTypes.video_campaign.label, lang),
      lang === 'en' ? 'Video campaign' : 'Campagne vidéo'
    );
  }
});

test('project filtering and saved order treat a campaign as a peer, including without Kanbans', () => {
  const standalone = { ...campaign, project_id: other.id, id: 'standalone' };
  const tabs = [kanban, campaign, standalone];
  assert.deepEqual(visibleBoardTabs(tabs, '', []), tabs);
  assert.deepEqual(visibleBoardTabs(tabs, studio.id, [campaign.id]), [campaign, kanban]);
  assert.deepEqual(visibleBoardTabs(tabs, other.id, []), [standalone]);
  assert.deepEqual(visibleBoardTabs(tabs, 'empty', []), []);
  assert.equal(tabs[0], kanban);
});

test('campaign creation offers only managed projects within the active filter', () => {
  const owner = { userId: 'owner', role: 'basic' };
  const admin = { userId: 'admin', role: 'admin' };
  assert.deepEqual(campaignProjects([studio, other], '', owner), [studio]);
  assert.deepEqual(campaignProjects([studio, other], other.id, owner), []);
  assert.deepEqual(campaignProjects([studio, other], other.id, admin), [other]);
  assert.deepEqual(campaignProjects([studio, other], '', admin), [studio, other]);
});
