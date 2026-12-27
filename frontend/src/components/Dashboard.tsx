import { useState, useCallback, useEffect, useRef, useMemo, lazy, Suspense } from 'react';
import {
  LogOut,
  Plus,
  Globe,
  LayoutGrid,
  List,
  Zap,
  Settings,
  MessageSquare,
  Key,
  Users,
  KanbanSquare,
  Menu,
  BarChart3,
  Eye,
  ChevronDown,
  Sun,
  Moon,
  FolderGit2,
  Search,
  X,
} from 'lucide-react';
import { useTheme } from '../contexts/ThemeContext';
import { api } from '../api';
import { useClickOutside } from '../hooks/useDismiss';
import { usePendingUsersCount } from '../hooks/usePendingUsersCount';
import { safeGet, safeSet, safeRemove } from '../lib/safeStorage';
import { WsEvents } from '../socketEvents';
import AgentCard from './AgentCard';
import { sortAgents, type AgentSortMode } from './agentSort';
import { filterAgents } from './agentSearch';
import { dashboardRoute, openTaskAgent } from './dashboardNavigation';
import BatchAgentCard from './BatchAgentCard';
import AgentDetail, { CLI_RUNNERS } from './AgentDetail';
import SwarmOverview from './SwarmOverview';
import ActiveVoiceIndicator from './ActiveVoiceIndicator';
import ApiKeyModal from './ApiKeyModal';
// Type-only: erased at build time, so AdminPanel stays a lazy chunk.
import type { AdminTabId } from './AdminPanel';
import { Crown, UserCheck } from 'lucide-react';
import type { Socket } from 'socket.io-client';
import type {
  Agent,
  AgentTemplate,
  AppUser,
  BoardListItem,
  ImpersonateResponse,
  McpServer,
  Plugin,
  ProjectListItem,
  RepoPickerOption,
  ShowToastFn,
} from '../types';

const TasksBoard = lazy(() => import('./TasksBoard'));
const AddAgentModal = lazy(() => import('./AddAgentModal'));
const BroadcastPanel = lazy(() => import('./BroadcastPanel'));
const ProjectDrawer = lazy(() => import('./ProjectDrawer'));
const AnalyticsDashboard = lazy(() => import('./AnalyticsDashboard'));
const AdminPanel = lazy(() => import('./AdminPanel'));

const readRoute = () => dashboardRoute(window.location.hash, window.history.state);

// Top-nav items, shared by the mobile dropdown and the desktop view-switcher.
// Only the DATA is shared; the two render maps stay separate (different markup).
const NAV_VIEWS = [
  { key: 'agents', label: 'Agents', icon: Users, title: 'Agents view' },
  { key: 'tasks', label: 'Workflows', icon: KanbanSquare, title: 'Workflows board' },
  {
    key: 'analytics',
    label: 'Analytics',
    icon: BarChart3,
    title: 'Analytics — budget, board usage, project tasks & errors',
  },
];

interface DashboardProps {
  /** App renders Dashboard only past `if (!user) return <LoginPage/>` (App.tsx:394),
   *  so this is never null here despite the defensive `user?.` reads below. */
  user: AppUser;
  agents: Agent[];
  templates: AgentTemplate[];
  /** The client-normalised repo picker options App builds, not AvailableRepo[]. */
  projects: RepoPickerOption[];
  /** The API and DB call these "skills"; the entity is Plugin — App fills the
   *  prop with api.getPlugins(). */
  skills: Plugin[];
  mcpServers: McpServer[];
  /** agentId → the streamed "thinking" text, keyed by agent id. */
  thinkingMap: Record<string, string>;
  streamBuffers: Record<string, string>;
  onLogout: () => void;
  onRefresh: () => void;
  /** getSocket() returns null until the first connect. */
  socket: Socket | null;
  showToast: ShowToastFn;
  onImpersonate: (data: ImpersonateResponse) => void;
  onStopImpersonation: () => void;
  loadTemplates: () => void;
  loadProjects: () => void;
  loadSkills: () => void;
  loadMcpServers: () => void;
  onAgentCreated?: (agent: Agent) => void;
}

export default function Dashboard({
  user,
  agents,
  templates,
  projects,
  skills,
  mcpServers,
  thinkingMap,
  streamBuffers,
  onLogout,
  onRefresh,
  socket,
  showToast,
  onImpersonate,
  onStopImpersonation,
  loadTemplates,
  loadProjects,
  loadSkills,
  loadMcpServers,
  onAgentCreated,
}: DashboardProps) {
  const [{ view: activeView, taskAgentId }, setRoute] = useState(
    () => readRoute() ?? { view: 'tasks', taskAgentId: null }
  );
  const [listAgentId, setListAgentId] = useState<string | null>(null);
  const selectedAgent = taskAgentId ?? listAgentId;
  const [showAddModal, setShowAddModal] = useState(false);
  const [showBroadcast, setShowBroadcast] = useState(false);
  const [viewMode, setViewMode] = useState('grid'); // grid | list
  // Order of the Agents view: 'default' (leaders first, server order),
  // 'activity' (most recently active first) or 'name' (alphabetical).
  const [agentSort, setAgentSortRaw] = useState<AgentSortMode>(() => {
    const saved = safeGet('agentSort');
    return saved === 'activity' || saved === 'name' ? saved : 'default';
  });
  const setAgentSort = useCallback((val: AgentSortMode) => {
    setAgentSortRaw(val);
    safeSet('agentSort', val);
  }, []);
  const setActiveView = useCallback((view: string) => {
    window.history.replaceState(null, '', `#${view}`);
    setRoute({ view, taskAgentId: null });
  }, []);
  const setSelectedAgent = useCallback(
    (id: string | null) => {
      // Selecting another agent directly ends the visit from the board.
      if (taskAgentId) setActiveView('agents');
      setListAgentId(id);
    },
    [taskAgentId, setActiveView]
  );
  const [detailActiveTab, setDetailActiveTab] = useState('chat');
  const [requestedTab, setRequestedTab] = useState<string | null>(null);
  const [showApiKeyModal, setShowApiKeyModal] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [projectDrawerOpen, setProjectDrawerOpen] = useState(false);
  const [boardRevision, setBoardRevision] = useState(0);
  const [showAdminPanel, setShowAdminPanel] = useState(false);
  const [adminPanelTab, setAdminPanelTab] = useState<AdminTabId>('users');
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [boards, setBoards] = useState<BoardListItem[]>([]);
  const [agentSearch, setAgentSearch] = useState('');
  const [boardFilter, setBoardFilterRaw] = useState(() => safeGet('activeBoardId') || '');
  const setBoardFilter = useCallback((val: string) => {
    setBoardFilterRaw(val);
    if (val) safeSet('activeBoardId', val);
    else safeRemove('activeBoardId');
  }, []);
  const [dbProjects, setDbProjects] = useState<ProjectListItem[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectFilter, setProjectFilterRaw] = useState(() => safeGet('activeProjectId') || '');
  const setProjectFilter = useCallback((val: string) => {
    setProjectFilterRaw(val);
    if (val) safeSet('activeProjectId', val);
    else safeRemove('activeProjectId');
  }, []);
  const mobileMenuRef = useRef<HTMLDivElement>(null);
  const userMenuRef = useRef<HTMLDivElement>(null);
  // ThemeContext is untyped (createContext() without a type argument), so type the result locally.
  const { theme, toggleTheme } = useTheme() as { theme: string; toggleTheme: () => void };
  const isAdmin = user?.role === 'admin';
  const isBasic = user?.role === 'basic';
  // New OAuth accounts awaiting approval — the admin alert badge.
  const { count: pendingUsersCount, setCount: setPendingUsersCount } = usePendingUsersCount(
    isAdmin,
    socket
  );

  // Reload the project list that feeds the header scope chip + ProjectDrawer.
  // Also refresh the app-level projects prop so downstream modals stay in sync.
  const reloadDbProjects = useCallback(() => {
    api
      .getProjects()
      .then(setDbProjects)
      .catch(() => setDbProjects([]))
      .finally(() => setProjectsLoaded(true));
    loadProjects();
  }, [loadProjects]);

  useEffect(() => {
    api
      .getBoards()
      .then(setBoards)
      .catch(() => {});
    api
      .getProjects()
      .then(setDbProjects)
      .catch(() => setDbProjects([]))
      .finally(() => setProjectsLoaded(true));
  }, []);

  // Offered in the Analytics budget-limit settings (per-project limits).
  const analyticsProjects = useMemo(
    () => dbProjects.map(p => ({ id: p.id, name: p.name })),
    [dbProjects]
  );

  const activeProject = useMemo(
    () => dbProjects.find(p => p.id === projectFilter) || null,
    [dbProjects, projectFilter]
  );

  // Build lookup: boardId → project_id (from boards loaded above)
  const boardProjectMap = useMemo(() => {
    const m = new Map<string, string | null>();
    (boards || []).forEach(b => {
      if (b?.id) m.set(b.id, b.project_id || null);
    });
    return m;
  }, [boards]);

  // Boards available to the Agents board filter — restricted to the current
  // project when one is selected (a board belongs to at most one project).
  const scopedBoards = useMemo(() => {
    if (!projectFilter) return boards;
    return (boards || []).filter(b => b.project_id === projectFilter);
  }, [boards, projectFilter]);

  // Drop a board filter that no longer belongs to the active project scope,
  // otherwise the agent list filters down to nothing after switching projects.
  // Wait for boards to load first so a restored filter isn't wiped mid-fetch.
  useEffect(() => {
    if (!boardFilter || boards.length === 0) return;
    if (!scopedBoards.some(b => b.id === boardFilter)) setBoardFilter('');
  }, [boards, scopedBoards, boardFilter, setBoardFilter]);

  // Clear stale project filter if the project no longer exists. Wait until
  // projects have actually loaded so we don't drop the filter during the
  // initial fetch — but once loaded, an empty project list (user has no
  // projects) must also clear it, otherwise every agent/board gets filtered
  // out and the UI looks empty.
  useEffect(() => {
    if (!projectFilter || !projectsLoaded) return;
    if (!dbProjects.some(p => p.id === projectFilter)) setProjectFilter('');
  }, [dbProjects, projectsLoaded, projectFilter, setProjectFilter]);

  // Lazy-load data based on active view
  useEffect(() => {
    if (activeView === 'tasks') {
      loadProjects();
    } else if (activeView === 'agents') {
      loadProjects();
      loadSkills();
    }
  }, [activeView, loadProjects, loadSkills]);

  useEffect(() => {
    const syncRoute = () => {
      const route = readRoute();
      if (route) setRoute(route);
    };
    window.addEventListener('popstate', syncRoute);
    window.addEventListener('hashchange', syncRoute);
    return () => {
      window.removeEventListener('popstate', syncRoute);
      window.removeEventListener('hashchange', syncRoute);
    };
  }, []);

  useClickOutside(mobileMenuRef, () => setMobileMenuOpen(false), mobileMenuOpen);
  useClickOutside(userMenuRef, () => setUserMenuOpen(false), userMenuOpen);

  const handleNavigateToVoiceAgent = useCallback(
    (agentId: string) => {
      setSelectedAgent(agentId);
      setRequestedTab('chat');
      // Clear requestedTab after it's consumed
      setTimeout(() => setRequestedTab(null), 100);
    },
    [setSelectedAgent]
  );

  const handleNavigateToAgent = useCallback((agentId: string) => {
    // Keep the board behind the chat for both the panel and browser Back buttons.
    setRoute(openTaskAgent(window.history, agentId));
    setListAgentId(null);
  }, []);

  const handleCloseAgent = () => {
    if (taskAgentId) window.history.back();
    else setListAgentId(null);
  };

  // The open agent belongs to the project being left: close it, which returns
  // to the tab it was opened from (Workflows for a task's assignee, else Agents).
  const handleSelectProject = (projectId: string) => {
    if (projectId !== projectFilter) handleCloseAgent();
    setProjectFilter(projectId);
  };

  // Sort agents with 'Swarm Leaders' role first. Memoized: a fresh array on
  // every render (each streamed chunk re-renders Dashboard) would defeat the
  // memo on TasksBoard and re-render the whole board.
  const sortedAgents = useMemo(
    () =>
      [...agents].sort((a, b) => {
        if (a.role === 'Swarm Leaders' && b.role !== 'Swarm Leaders') return -1;
        if (a.role !== 'Swarm Leaders' && b.role === 'Swarm Leaders') return 1;
        return 0;
      }),
    [agents]
  );

  // Apply the global project filter first (a project groups one or more boards)
  const projectScopedAgents = useMemo(() => {
    if (!projectFilter) return sortedAgents;
    return sortedAgents.filter(a => a.boardId && boardProjectMap.get(a.boardId) === projectFilter);
  }, [sortedAgents, projectFilter, boardProjectMap]);

  const filteredAgents = useMemo(() => {
    const scoped = boardFilter
      ? projectScopedAgents.filter(a => a.boardId === boardFilter)
      : projectScopedAgents;
    return sortAgents(filterAgents(scoped, agentSearch), agentSort, thinkingMap);
  }, [projectScopedAgents, boardFilter, agentSearch, agentSort, thinkingMap]);

  const selectedAgentData = sortedAgents.find(a => a.id === selectedAgent);

  const handleStopAgent = (agentId: string) => {
    if (socket) {
      socket.emit(WsEvents.REQ_STOP, { agentId });
    }
  };

  const stats = {
    total: projectScopedAgents.length,
    busy: projectScopedAgents.filter(a => a.status === 'busy' || thinkingMap[a.id]).length,
    idle: projectScopedAgents.filter(a => a.status === 'idle' && !thinkingMap[a.id]).length,
    errors: projectScopedAgents.filter(a => a.status === 'error').length,
    totalTokensIn: projectScopedAgents.reduce((sum, a) => sum + (a.metrics?.totalTokensIn || 0), 0),
    totalTokensOut: projectScopedAgents.reduce(
      (sum, a) => sum + (a.metrics?.totalTokensOut || 0),
      0
    ),
  };

  return (
    <div className="h-[100dvh] bg-dark-950 flex flex-col overflow-hidden">
      {/* Impersonation banner */}
      {user?.impersonatedBy && (
        <div className="sticky top-0 z-[60] flex items-center justify-center gap-3 px-4 py-2 bg-amber-500/15 border-b border-amber-500/30 text-amber-300 text-sm">
          <Eye className="w-4 h-4 flex-shrink-0" />
          <span>
            Impersonating <strong>{user.displayName || user.username}</strong> (by{' '}
            {user.impersonatedBy})
          </span>
          <button
            onClick={onStopImpersonation}
            className="ml-2 px-3 py-1 text-xs font-medium bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 rounded-lg transition-colors"
          >
            Stop Impersonation
          </button>
        </div>
      )}

      {/* Header */}
      <header className="glass border-b border-dark-700 sticky top-0 z-50">
        <div className="max-w-[1800px] mx-auto px-4 sm:px-6 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="relative sm:static" ref={mobileMenuRef}>
              {/* Mobile: hamburger opens the view-nav dropdown */}
              <button
                onClick={() => setMobileMenuOpen(prev => !prev)}
                className="sm:hidden w-9 h-9 rounded-lg bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center shadow-lg shadow-indigo-500/20"
                title="Menu"
              >
                <Menu className="w-5 h-5 text-white" />
              </button>
              {/* Desktop: the logo opens the Projects drawer */}
              <button
                onClick={() => setProjectDrawerOpen(true)}
                className="hidden sm:flex w-9 h-9 rounded-lg bg-gradient-to-br from-indigo-500 to-purple-600 items-center justify-center shadow-lg shadow-indigo-500/20 hover:brightness-110 transition-all"
                title="Projects"
              >
                <Zap className="w-5 h-5 text-white" />
              </button>
              {mobileMenuOpen && (
                <div className="absolute left-0 top-full mt-2 w-56 bg-dark-800 border border-dark-700 rounded-lg shadow-xl z-50 py-1 sm:hidden">
                  {NAV_VIEWS.map(({ key, label, icon: Icon }) => (
                    <button
                      key={key}
                      onClick={() => {
                        setActiveView(key);
                        setMobileMenuOpen(false);
                      }}
                      className={`flex items-center gap-3 w-full px-4 py-2.5 text-sm font-medium transition-colors ${
                        activeView === key
                          ? 'bg-dark-700 text-indigo-400'
                          : 'text-dark-300 hover:bg-dark-700/50 hover:text-dark-100'
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                      {label}
                    </button>
                  ))}
                  <div className="border-t border-dark-700 mt-1 pt-1">
                    <button
                      onClick={() => {
                        setMobileMenuOpen(false);
                        setProjectDrawerOpen(true);
                      }}
                      className="flex items-center gap-3 w-full px-4 py-2.5 text-sm font-medium text-dark-300 hover:bg-dark-700/50 hover:text-dark-100 transition-colors"
                    >
                      <FolderGit2 className="w-4 h-4 text-purple-400" />
                      <span className="truncate">
                        {activeProject ? activeProject.name : 'All Projects'}
                      </span>
                    </button>
                  </div>
                </div>
              )}
            </div>
            {/* Active project is the header hero — click to switch/manage */}
            <button
              onClick={() => setProjectDrawerOpen(true)}
              className="group min-w-0 max-w-[45vw] sm:max-w-[280px] text-left"
              title="Switch or manage projects"
            >
              <h1 className="text-lg sm:text-xl font-bold text-dark-100 flex items-center gap-1.5 min-w-0">
                <FolderGit2 className="w-4 h-4 text-purple-400 shrink-0 hidden sm:block" />
                <span className="truncate">
                  {activeProject ? activeProject.name : 'All Projects'}
                </span>
                <ChevronDown className="w-4 h-4 text-dark-400 shrink-0 group-hover:text-dark-200 transition-colors" />
              </h1>
              <p
                className="text-xs text-dark-400 -mt-0.5 truncate"
                title={`v${import.meta.env.VITE_APP_VERSION || 'dev'}`}
              >
                Pulsar Team · {projectScopedAgents.length} agents active
              </p>
            </button>
            <div className="hidden sm:flex items-center border border-dark-700 rounded-lg overflow-hidden ml-2">
              {NAV_VIEWS.map(({ key, label, icon: Icon, title }) => (
                <button
                  key={key}
                  onClick={() => setActiveView(key)}
                  className={`flex items-center gap-1.5 px-3 py-2 text-sm font-medium transition-colors ${
                    activeView === key
                      ? 'bg-dark-700 text-indigo-400'
                      : 'text-dark-400 hover:text-dark-200'
                  }`}
                  title={title}
                >
                  <Icon className="w-4 h-4" />
                  <span className="hidden md:inline">{label}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                if (!showBroadcast) {
                  loadProjects();
                  loadSkills();
                  loadMcpServers();
                }
                setShowBroadcast(!showBroadcast);
              }}
              className={`flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium transition-all ${
                showBroadcast
                  ? 'bg-amber-500/20 text-amber-400 border border-amber-500/30'
                  : 'text-dark-300 hover:bg-dark-700 hover:text-dark-100'
              }`}
            >
              <Globe className="w-4 h-4" />
              <span className="hidden sm:inline">Global</span>
            </button>
            <button
              onClick={toggleTheme}
              className="p-2 text-dark-400 hover:text-dark-100 hover:bg-dark-700 rounded-lg transition-colors"
              title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            >
              {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
            <button
              onClick={() => setShowApiKeyModal(true)}
              className="p-2 text-dark-400 hover:text-dark-100 hover:bg-dark-700 rounded-lg transition-colors"
              title="API keys & documentation"
            >
              <Key className="w-4 h-4" />
            </button>
            <div className="ml-2 pl-2 border-l border-dark-700 relative" ref={userMenuRef}>
              <button
                onClick={() => setUserMenuOpen(prev => !prev)}
                className="flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-dark-700 transition-colors"
              >
                <span className="text-sm text-dark-300 hidden sm:inline">
                  {user.displayName || user.username}
                </span>
                {isAdmin && (
                  <span className="relative inline-flex">
                    <Crown className="w-3.5 h-3.5 text-red-400" />
                    {pendingUsersCount > 0 && (
                      <span
                        className="absolute -top-1 -right-1 w-2 h-2 rounded-full bg-red-500 ring-2 ring-dark-900"
                        title={`${pendingUsersCount} user(s) awaiting approval`}
                      />
                    )}
                  </span>
                )}
                {user?.role === 'advanced' && <UserCheck className="w-3.5 h-3.5 text-amber-400" />}
                <ChevronDown
                  className={`w-3.5 h-3.5 text-dark-400 transition-transform ${userMenuOpen ? 'rotate-180' : ''}`}
                />
              </button>
              {userMenuOpen && (
                <div className="absolute right-0 top-full mt-1 w-48 bg-dark-800 border border-dark-700 rounded-lg shadow-xl z-50 py-1">
                  {isAdmin && (
                    <button
                      onClick={() => {
                        setAdminPanelTab('users');
                        setShowAdminPanel(true);
                        setUserMenuOpen(false);
                      }}
                      className="flex items-center gap-3 w-full px-4 py-2.5 text-sm text-dark-300 hover:bg-dark-700 hover:text-dark-100 transition-colors"
                    >
                      <Settings className="w-4 h-4" />
                      Admin Settings
                    </button>
                  )}
                  {isAdmin && (
                    // The approval queue's own entry; its badge is the alert.
                    <button
                      onClick={() => {
                        setAdminPanelTab('pending');
                        setShowAdminPanel(true);
                        setUserMenuOpen(false);
                      }}
                      className="flex items-center gap-3 w-full px-4 py-2.5 text-sm text-dark-300 hover:bg-dark-700 hover:text-dark-100 transition-colors"
                      title={
                        pendingUsersCount > 0
                          ? `${pendingUsersCount} user(s) awaiting approval`
                          : undefined
                      }
                    >
                      <UserCheck className="w-4 h-4" />
                      <span className="flex-1 text-left">Pending users</span>
                      {pendingUsersCount > 0 && (
                        <span className="min-w-[1.25rem] px-1.5 py-0.5 rounded-full bg-red-500 text-white text-[10px] font-bold leading-none text-center">
                          {pendingUsersCount}
                        </span>
                      )}
                    </button>
                  )}
                  <button
                    onClick={() => {
                      onLogout();
                      setUserMenuOpen(false);
                    }}
                    className="flex items-center gap-3 w-full px-4 py-2.5 text-sm text-dark-300 hover:bg-dark-700 hover:text-red-400 transition-colors"
                  >
                    <LogOut className="w-4 h-4" />
                    Logout
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {/* Stats bar — hidden in Workflows view */}
        {activeView !== 'tasks' && <SwarmOverview stats={stats} agents={projectScopedAgents} />}

        {/* Broadcast Panel */}
        {showBroadcast && (
          <Suspense fallback={null}>
            <BroadcastPanel
              agents={sortedAgents}
              skills={skills}
              mcpServers={mcpServers}
              socket={socket}
              onClose={() => setShowBroadcast(false)}
              onRefresh={onRefresh}
              user={user}
            />
          </Suspense>
        )}

        {/* Main content */}
        {/* The tasks board manages its own width: it stays capped/centred like the other
            views while its columns fit, and expands to the full window when they don't. */}
        <div
          className={`flex-1 flex w-full min-h-0 overflow-hidden ${activeView === 'tasks' ? '' : 'max-w-[1800px] mx-auto'}`}
        >
          {activeView === 'tasks' && (
            <Suspense fallback={null}>
              <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                <TasksBoard
                  key={boardRevision}
                  agents={projectScopedAgents}
                  onRefresh={onRefresh}
                  user={user}
                  onNavigateToAgent={handleNavigateToAgent}
                  projects={dbProjects}
                  onBoardChange={setBoardFilter}
                  projectFilter={projectFilter}
                />
              </div>
            </Suspense>
          )}
          {activeView === 'analytics' && (
            <Suspense fallback={null}>
              <div className="flex-1 min-h-0 flex flex-col overflow-auto">
                <AnalyticsDashboard
                  agents={projectScopedAgents}
                  projectId={projectFilter}
                  projectName={activeProject?.name || ''}
                  projects={analyticsProjects}
                />
              </div>
            </Suspense>
          )}
          {/* Agent list */}
          {activeView === 'agents' && (
            <div
              className={`flex-1 p-4 sm:p-6 overflow-auto ${selectedAgentData ? 'hidden lg:block lg:w-1/2 xl:w-3/5' : ''}`}
            >
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-3">
                  <h2 className="text-lg font-semibold text-dark-200">
                    Agents
                    <span className="ml-2 text-sm font-normal text-dark-400">
                      ({filteredAgents.length}
                      {boardFilter || agentSearch.trim() ? `/${sortedAgents.length}` : ''})
                    </span>
                  </h2>
                  {scopedBoards.length > 1 && (
                    <select
                      value={boardFilter}
                      onChange={e => setBoardFilter(e.target.value)}
                      className="h-9 px-2 pr-7 text-sm bg-dark-800 border border-dark-700 rounded-lg text-dark-200 focus:outline-none focus:border-indigo-500 appearance-none"
                      style={{ backgroundImage: 'none' }}
                    >
                      <option value="">All boards</option>
                      {scopedBoards.map(b => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </select>
                  )}
                  <div className="relative">
                    <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-dark-500 pointer-events-none" />
                    <input
                      type="search"
                      value={agentSearch}
                      onChange={e => setAgentSearch(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Escape') setAgentSearch('');
                      }}
                      placeholder="Search agents…"
                      aria-label="Search agents"
                      className="h-9 w-36 sm:w-56 pl-8 pr-7 text-sm bg-dark-800 border border-dark-700 rounded-lg text-dark-200 placeholder-dark-500 focus:outline-none focus:border-indigo-500 [&::-webkit-search-cancel-button]:hidden"
                    />
                    {agentSearch && (
                      <button
                        type="button"
                        onClick={() => setAgentSearch('')}
                        title="Clear search"
                        aria-label="Clear search"
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-dark-500 hover:text-dark-200"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <select
                    value={agentSort}
                    onChange={e => setAgentSort(e.target.value as AgentSortMode)}
                    title="Sort agents"
                    aria-label="Sort agents"
                    className="h-9 px-2 pr-7 text-sm bg-dark-800 border border-dark-700 rounded-lg text-dark-200 focus:outline-none focus:border-indigo-500 appearance-none"
                    style={{ backgroundImage: 'none' }}
                  >
                    <option value="default">Sort: Default</option>
                    <option value="activity">Sort: Last activity</option>
                    <option value="name">Sort: Name</option>
                  </select>
                  <div className="hidden sm:flex items-center border border-dark-700 rounded-lg overflow-hidden">
                    <button
                      onClick={() => setViewMode('grid')}
                      className={`p-2 transition-colors ${viewMode === 'grid' ? 'bg-dark-700 text-indigo-400' : 'text-dark-400 hover:text-dark-200'}`}
                    >
                      <LayoutGrid className="w-4 h-4" />
                    </button>
                    <button
                      onClick={() => setViewMode('list')}
                      className={`p-2 transition-colors ${viewMode === 'list' ? 'bg-dark-700 text-indigo-400' : 'text-dark-400 hover:text-dark-200'}`}
                    >
                      <List className="w-4 h-4" />
                    </button>
                  </div>
                  {!isBasic && (
                    <button
                      onClick={() => {
                        loadTemplates();
                        loadProjects();
                        setShowAddModal(true);
                      }}
                      className="flex items-center gap-2 px-4 py-2 bg-indigo-500 hover:bg-indigo-600 text-white rounded-lg text-sm font-medium transition-colors shadow-lg shadow-indigo-500/20"
                    >
                      <Plus className="w-4 h-4" />
                      Add Agent
                    </button>
                  )}
                </div>
              </div>

              {filteredAgents.length === 0 ? (
                <div className="text-center py-20">
                  <div className="w-16 h-16 mx-auto mb-4 rounded-2xl bg-dark-800 flex items-center justify-center">
                    <MessageSquare className="w-8 h-8 text-dark-500" />
                  </div>
                  <h3 className="text-dark-300 font-medium mb-1">
                    {agentSearch.trim()
                      ? 'No agents match your search'
                      : boardFilter
                        ? 'No agents in this board'
                        : 'No agents yet'}
                  </h3>
                  <p className="text-dark-500 text-sm mb-4">
                    {agentSearch.trim()
                      ? 'Try a different search term'
                      : boardFilter
                        ? 'Try selecting a different board'
                        : isBasic
                          ? 'No agents are available for you'
                          : 'Create your first agent to get started'}
                  </p>
                  {!isBasic && !boardFilter && !agentSearch.trim() && (
                    <button
                      onClick={() => {
                        loadTemplates();
                        loadProjects();
                        setShowAddModal(true);
                      }}
                      className="inline-flex items-center gap-2 px-4 py-2 bg-indigo-500 hover:bg-indigo-600 text-white rounded-lg text-sm font-medium transition-colors"
                    >
                      <Plus className="w-4 h-4" />
                      Add Agent
                    </button>
                  )}
                </div>
              ) : (
                <div
                  className={
                    viewMode === 'grid'
                      ? 'grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4'
                      : 'space-y-3'
                  }
                >
                  {(() => {
                    // Group agents that share a batchId into a single rendered card.
                    // Standalone agents (batchId == null) render normally. Order is
                    // preserved using the first occurrence of each batch in the list.
                    const groups: Array<{ key: string; isBatch: boolean; members: any[] }> = [];
                    const byBatch = new Map<string, number>();
                    for (const a of filteredAgents) {
                      if (a.batchId) {
                        const idx = byBatch.get(a.batchId);
                        if (idx === undefined) {
                          byBatch.set(a.batchId, groups.length);
                          groups.push({ key: a.batchId, isBatch: true, members: [a] });
                        } else {
                          groups[idx].members.push(a);
                        }
                      } else {
                        groups.push({ key: a.id, isBatch: false, members: [a] });
                      }
                    }
                    return groups.map(g => {
                      if (g.isBatch && g.members.length > 1) {
                        return (
                          <BatchAgentCard
                            key={g.key}
                            members={g.members}
                            thinkingMap={thinkingMap}
                            selectedAgentId={selectedAgent}
                            viewMode={viewMode}
                            onSelect={id => setSelectedAgent(id === selectedAgent ? null : id)}
                            onStop={handleStopAgent}
                          />
                        );
                      }
                      const agent = g.members[0];
                      return (
                        <AgentCard
                          key={agent.id}
                          agent={agent}
                          thinking={thinkingMap[agent.id]}
                          isSelected={selectedAgent === agent.id}
                          viewMode={viewMode}
                          onClick={() =>
                            setSelectedAgent(agent.id === selectedAgent ? null : agent.id)
                          }
                          onStop={handleStopAgent}
                        />
                      );
                    });
                  })()}
                </div>
              )}
            </div>
          )}

          {/* Agent detail panel. CLI runners drive a real terminal here (the
              terminal IS their primary interface), so give them a wider panel —
              the Claude Code TUI renders broken and wraps long output lossily
              below ~80 cols. The list column is flex-1, so it auto-fills the
              remainder. */}
          {activeView === 'agents' && selectedAgentData && (
            <div
              className={`w-full min-w-0 ${selectedAgentData.runner !== null && CLI_RUNNERS.has(selectedAgentData.runner) ? 'lg:w-3/5 xl:w-3/5' : 'lg:w-1/2 xl:w-2/5'} border-l border-dark-700 bg-dark-900/50 min-h-0 overflow-hidden`}
            >
              <AgentDetail
                key={selectedAgentData.id}
                agent={selectedAgentData}
                agents={sortedAgents}
                projects={projects}
                skills={skills}
                thinking={thinkingMap[selectedAgentData.id]}
                streamBuffer={streamBuffers[selectedAgentData.id]}
                socket={socket}
                onClose={handleCloseAgent}
                onSelectAgent={setSelectedAgent}
                onRefresh={onRefresh}
                onActiveTabChange={setDetailActiveTab}
                requestedTab={requestedTab}
                userRole={user?.role}
                currentUser={user}
                showToast={showToast}
                activeProjectId={projectFilter}
              />
            </div>
          )}
        </div>
      </div>

      {/* Add Agent Modal */}
      {showAddModal && (
        <Suspense fallback={null}>
          <AddAgentModal
            templates={templates}
            projects={projects}
            initialBoardId={boardFilter}
            projectId={projectFilter}
            onClose={() => setShowAddModal(false)}
            onCreated={agent => {
              setShowAddModal(false);
              if (onAgentCreated) onAgentCreated(agent);
              setSelectedAgent(agent.id);
            }}
          />
        </Suspense>
      )}

      {/* API Key Modal */}
      {showApiKeyModal && (
        <ApiKeyModal onClose={() => setShowApiKeyModal(false)} showToast={showToast} />
      )}

      {/* Voice session floating indicator */}
      <ActiveVoiceIndicator
        agents={sortedAgents}
        selectedAgentId={selectedAgent}
        activeTab={detailActiveTab}
        onNavigateToAgent={handleNavigateToVoiceAgent}
      />

      {/* Projects drawer — the single entry point for project switch + management */}
      {projectDrawerOpen && (
        <Suspense fallback={null}>
          <ProjectDrawer
            open={projectDrawerOpen}
            onClose={() => setProjectDrawerOpen(false)}
            projects={dbProjects}
            projectFilter={projectFilter}
            onSelect={handleSelectProject}
            agents={agents}
            onProjectsChanged={reloadDbProjects}
          />
        </Suspense>
      )}

      {/* Admin Panel */}
      {showAdminPanel && (
        <Suspense fallback={null}>
          <AdminPanel
            boardProps={{
              user,
              projects: dbProjects,
              onOpenProjectBoard: board => {
                safeSet('tasks_projectBoardId', board.id);
                if (board.project_id !== projectFilter) setListAgentId(null);
                setProjectFilter(board.project_id);
                setBoardRevision(n => n + 1);
                setShowAdminPanel(false);
                setActiveView('tasks');
              },
            }}
            onClose={() => setShowAdminPanel(false)}
            onImpersonate={onImpersonate}
            showToast={showToast}
            initialTab={adminPanelTab}
            pendingCount={pendingUsersCount}
            onPendingCountChange={setPendingUsersCount}
          />
        </Suspense>
      )}
    </div>
  );
}
