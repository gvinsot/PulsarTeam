import { KanbanSquare, Video, type LucideIcon } from 'lucide-react';
import type { TranslationKey } from '../../i18n/translations';
import type { BoardTab, Project } from '../../types';
import { canManageCampaign } from './socialCampaign';

export const boardTypes = {
  kanban: { type: 'kanban', label: 'boards.kanban', icon: KanbanSquare },
  video_campaign: { type: 'video_campaign', label: 'social.title', icon: Video },
} as const satisfies {
  [K in BoardTab['type']]: { type: K; label: TranslationKey; icon: LucideIcon };
};

export function campaignProjects(
  projects: Project[],
  projectFilter: string,
  user: Parameters<typeof canManageCampaign>[0]
) {
  return projects.filter(
    p => (!projectFilter || p.id === projectFilter) && canManageCampaign(user, p)
  );
}

export function visibleBoardTabs(tabs: BoardTab[], projectFilter: string, order: string[]) {
  const ranks = new Map(order.map((id, i) => [id, i]));
  const rank = (tab: BoardTab) => ranks.get(tab.id) ?? Number.MAX_SAFE_INTEGER;
  return tabs
    .filter(tab => !projectFilter || tab.project_id === projectFilter)
    .sort((a, b) => rank(a) - rank(b));
}
