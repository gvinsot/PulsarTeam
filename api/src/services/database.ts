// Barrel re-export — all imports from './database.js' continue to work unchanged.
// The actual implementations live in ./database/*.js for better modularity.

export { getPool, isDatabaseConnected } from './database/connection.js';
export { initDatabase } from './database/schema.js';
export {
  getAllAgents,
  getAgentById,
  saveAgent,
  deleteAgentFromDb,
  getAgentsByBoard,
} from './database/agents.js';
export { getAllSkills, saveSkill, deleteSkillFromDb } from './database/skills.js';
export {
  getAllAgentSkills,
  searchAgentSkills,
  getAgentSkillById,
  saveAgentSkill,
  deleteAgentSkillFromDb,
} from './database/agentSkills.js';
export { getAllMcpServers, saveMcpServer, deleteMcpServerFromDb } from './database/mcpServers.js';
export {
  getAllProjects,
  getProjectsForUser,
  getProjectById,
  getProjectByName,
  createProject,
  updateProject,
  deleteProject,
  hasProjectBoardAccess,
  getBoardsForProject,
  setBoardProject,
} from './database/projects.js';
export type { Project } from './database/projects.js';
export {
  getReposForBoard,
  getReposForBoards,
  getReposForProject,
  getAccessibleBoardRepos,
} from './database/boardRepos.js';
export type { DerivedRepo } from './database/boardRepos.js';
export { getStoragesForBoard, getStoragesForProject } from './database/boardStorages.js';
export type { DerivedStorage } from './database/boardStorages.js';
export { getSetting, getSettingAsync, setSetting, loadSettingsCache } from './database/settings.js';
export {
  recordTokenUsage,
  getTokenUsageSummary,
  getTokenUsageSummaryAsync,
  getTokenUsageByAgent,
  getTokenUsageTimeline,
  getDailyTokenUsage,
  getTotalTokensByAgentId,
  getTotalTokensForAgent,
  getTaskTokenUsage,
  refreshTokenSummaryCache,
} from './database/tokenUsage.js';
export type { TaskUsageWindow, TaskUsageByAgentRow } from './database/tokenUsage.js';
export {
  getAllUsers,
  getUserById,
  getUserByUsername,
  createUser,
  updateUser,
  deleteUser,
  getUserByGoogleId,
  createGoogleUser,
  linkGoogleId,
  getUserByMicrosoftId,
  createMicrosoftUser,
  linkMicrosoftId,
  getUserByGitHubId,
  createGitHubUser,
  linkGitHubId,
  countUsers,
  updateLastSeen,
  acceptTerms,
  completeTutorial,
  getPendingApprovalUsers,
  countPendingApprovalUsers,
  setUserApprovalStatus,
} from './database/users.js';
export {
  getAllLlmConfigs,
  getLlmConfig,
  saveLlmConfig,
  deleteLlmConfig,
} from './database/llmConfigs.js';
export { getRunnerConfig, saveRunnerConfig, deleteRunnerConfig } from './database/runnerConfigs.js';
export {
  getAllBoards,
  getBoardsByUser,
  getBoardById,
  createBoard,
  updateBoard,
  deleteBoard,
  removeLegacyDefaultBoards,
} from './database/boards.js';
export {
  getBoardShares,
  getBoardShare,
  createBoardShare,
  updateBoardShare,
  deleteBoardShare,
  getSharedBoardsForUser,
  logBoardAudit,
  getBoardAuditLogs,
} from './database/boardSharing.js';
export {
  storeOAuthToken,
  getOAuthToken,
  hasOAuthToken,
  deleteOAuthToken,
  deleteOAuthTokensByScope,
  getOAuthTokensByScope,
  listOAuthTokensByProvider,
  resolveAccessToken,
  resolveOAuthTokenRecord,
  loadOAuthTokens,
  getOAuthTokenCache,
} from './database/oauthTokens.js';
export type { OAuthProvider, ScopeType, OAuthTokenRecord } from './database/oauthTokens.js';
export {
  rowToTask,
  getTasksByAgent,
  getAllTasks,
  getAllTaskIds,
  getTaskById,
  getTasksByIds,
  getTaskByIdPrefix,
  saveTaskToDb,
  deleteTaskFromDb,
  hardDeleteTaskFromDb,
  restoreTaskFromDb,
  getDeletedTasks,
  getDeletedTaskById,
  deleteTasksByAgent,
  getTasksForResume,
  getActiveWorkflowTasks,
  getInterruptedChainTasks,
  clearTaskExecutionFlags,
  updateTaskExecutionStatus,
  clearActionRunningForAgent,
  clearAllStaleActionRunning,
  getActiveTasksByAgent,
  getTasksByBoard,
  getBoardWithMostTasksForProject,
  getTasksByAssignee,
  getTaskByActionRunningAgent,
  getActiveTaskForExecutor,
  hasActiveTask,
  countActiveTasksForAgent,
  getRecurringTasks,
  getTaskTemplates,
  getTaskTemplateById,
  getOccurrencesForTemplate,
  countUnfinishedOccurrences,
  claimRecurrenceCycle,
  purgeTemplateOccurrences,
  updateTaskFields,
  claimTaskRun,
  heartbeatTaskRun,
  releaseTaskRun,
  getRunningAgentIds,
  getRunningTasksForEnvironment,
  getStaleRunClaims,
  healStaleRunClaim,
  getActiveAssigneeIds,
  mutateTaskCommits,
  appendTaskStorageChange,
  transferTaskOwner,
  markTaskCommitRunEnded,
  clearTaskCommitRun,
  getOrphanCommitRuns,
  RUN_CLAIM_STALE_SECONDS,
  LEGACY_CLAIM_STALE_MINUTES,
  appendTaskComment,
  deleteTaskComment,
  getTasksByStatusAndBoard,
  getTasksByStatusAndBoards,
  searchTasks,
} from './database/tasks.js';
export { tryAcquireTaskLock, releaseTaskLock, heldTaskLockCount } from './database/locks.js';
