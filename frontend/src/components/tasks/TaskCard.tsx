import { useRef, useEffect, memo } from 'react';
import {
  Trash2,
  Clock,
  AlertTriangle,
  User,
  GitCommit,
  MessageSquare,
  Repeat,
  Loader2,
  Square,
  Flag,
  Sun,
  Play,
  Hand,
  Pause,
  ShieldAlert,
  ShieldCheck,
  Eye,
  RotateCcw,
  Link2,
} from 'lucide-react';
import { SOURCE_META, TASK_TYPE_MAP, PRIORITY_MAP, isToday, timeAgo } from './taskConstants';
import type { TaskSocketPayload } from '../../types';
import { useUserDisplayName } from '../../hooks/useUserDisplayName';

interface TaskCardProps {
  /** A card is rendered out of the board's task state, which holds
   *  `task:updated` frames as well as GET /tasks rows — so it is a frame, not a
   *  `Task`. See the head of types/task.ts. */
  task: TaskSocketPayload;
  /** What blocks the task (already translated), when a dependency holds it. A
   *  string, so the memoized card only renders when it changes. */
  blockedBy?: string;
  onDelete: (task: TaskSocketPayload) => void;
  onStop: (task: TaskSocketPayload) => void;
  onResume?: (task: TaskSocketPayload) => void;
  onClearStopped?: (task: TaskSocketPayload) => void;
  /** Re-enter the column an errored task failed in (POST /tasks/:id/retry). */
  onRetry?: (task: TaskSocketPayload) => void;
  onOpen: (task: TaskSocketPayload) => void;
  showAgent?: boolean;
  showCreator?: boolean;
  showProject?: boolean;
  showTaskType?: boolean;
  /** `agentId` is declared non-null because that is what the board's handler
   *  takes (TasksBoard.tsx:725) — a card's own `task.agentId` is nullable, see
   *  finalizeTouchDrop below. */
  /** `agentId` is null for a board-level task (MCP add_task), matching
   *  `Task.agentId`. See TasksBoard's handleTouchDrop. */
  onTouchDrop: (agentId: string | null, taskId: string, columnId: string) => void;
  onNavigateToAgent?: (agentId: string) => void;
  onOpenCommits?: (task: TaskSocketPayload) => void;
}

// Live state of a touch drag, held in a ref so the native listeners below never
// read a stale closure. `scrollContainer` is only resolved once the drag has
// actually started, hence the optional key.
interface TouchDragState {
  startX: number;
  startY: number;
  started: boolean;
  ghost: HTMLElement | null;
  lastColumnId: string | null;
  lastTouchX: number;
  lastTouchY: number;
  originEl: HTMLElement;
  scrollContainer?: Element | null;
}

function TaskCard({
  task,
  blockedBy,
  onDelete,
  onStop,
  onResume,
  onClearStopped,
  onRetry,
  onOpen,
  showAgent,
  showCreator,
  showProject,
  showTaskType,
  onTouchDrop,
  onNavigateToAgent,
  onOpenCommits,
}: TaskCardProps) {
  const isError = task.status === 'error';
  const isStopped = task.executionStatus === 'stopped';
  const isBlocked = !!blockedBy && !isError;
  // Same eligibility as the board counter (database/taskViews.ts).
  const needsReview =
    (task.source?.type === 'mcp' || task.source?.type === 'api') &&
    !task.humanViewedAt &&
    !task.deletedAt &&
    !task.isTemplate;
  const today = isToday(task.createdAt);
  const isDraggingRef = useRef(false);
  const touchDragRef = useRef<TouchDragState | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressArmedRef = useRef(false);
  // requestAnimationFrame handle for the edge auto-scroll loop.
  const autoScrollRef = useRef<number | null>(null);
  // Refs for native touch listeners (avoid stale closures)
  const onTouchDropRef = useRef(onTouchDrop);
  const taskRef = useRef(task);
  useEffect(() => {
    onTouchDropRef.current = onTouchDrop;
  }, [onTouchDrop]);
  useEffect(() => {
    taskRef.current = task;
  }, [task]);

  const sourceMeta = task.source ? SOURCE_META[task.source.type] || SOURCE_META.api : null;
  const displayName = useUserDisplayName();
  // People are stored by username; show their display name instead.
  const displaySource =
    task.source?.type === 'user' && task.source.name
      ? { ...task.source, name: displayName(task.source.name) }
      : task.source;
  // Same value as task.assignee, read once so the navigate handler below keeps the
  // non-null narrowing its surrounding guard establishes (a property narrowing is
  // lost inside a nested closure, a const local's is not).
  const assigneeId = task.assignee;

  // Find which column contains a given viewport coordinate using bounding rects.
  // More reliable on mobile than elementFromPoint (no z-index / pointer-events issues).
  function getColumnAtPoint(x: number, y: number) {
    const cols = document.querySelectorAll('[data-column-id]');
    for (const col of cols) {
      const r = col.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        return col;
      }
    }
    return null;
  }

  function highlightColumn(colEl: Element | null) {
    document
      .querySelectorAll('[data-column-id]')
      .forEach(c => c.classList.remove('touch-drag-over'));
    if (colEl) colEl.classList.add('touch-drag-over');
  }

  // Shared drop cleanup + execution (used by both touchend and touchcancel)
  function finalizeTouchDrop(touchX: number | null, touchY: number | null) {
    const t = taskRef.current;
    if (!touchDragRef.current) return;
    if (!touchDragRef.current.started) {
      isDraggingRef.current = false;
      touchDragRef.current = null;
      return;
    }

    // Determine target column BEFORE removing the ghost (ghost has pointerEvents:none
    // so it doesn't interfere, but we want all DOM state stable during lookup).
    //
    // Priority: lastColumnId (updated reliably on every touchmove) > changedTouches
    // coordinates (which can be stale/wrong on mobile — some browsers report the
    // touchstart position instead of the final finger position).
    let dropColId = touchDragRef.current.lastColumnId || null;
    if (!dropColId) {
      const fx = touchX ?? touchDragRef.current.lastTouchX ?? null;
      const fy = touchY ?? touchDragRef.current.lastTouchY ?? null;
      if (fx != null && fy != null) {
        const col = getColumnAtPoint(fx, fy);
        if (col) dropColId = col.getAttribute('data-column-id');
      }
    }

    // Now clean up visuals
    if (touchDragRef.current.ghost) touchDragRef.current.ghost.remove();
    highlightColumn(null);

    if (dropColId) {
      // The board's handler now declares `agentId` nullable, so the real value
      // is forwarded instead of the `''` that used to stand in for null on a
      // board-level task. Both resolve the same task there (the id-only
      // fallback), so this drops the substitution without changing the move.
      onTouchDropRef.current(t.agentId ?? null, t.id, dropColId);
    }
    setTimeout(() => {
      isDraggingRef.current = false;
    }, 50);
    touchDragRef.current = null;
  }

  // Document-level touchmove blocker — active only while drag is armed.
  const docTouchBlocker = useRef<((e: TouchEvent) => void) | null>(null);
  function installDocTouchBlocker() {
    if (docTouchBlocker.current) return;
    const handler = (e: TouchEvent) => {
      if (longPressArmedRef.current || touchDragRef.current) {
        e.preventDefault();
      }
    };
    document.addEventListener('touchmove', handler, { passive: false });
    docTouchBlocker.current = handler;
  }
  function removeDocTouchBlocker() {
    if (!docTouchBlocker.current) return;
    document.removeEventListener('touchmove', docTouchBlocker.current);
    docTouchBlocker.current = null;
  }

  // Document-level touchend/touchcancel — registered when the long-press arms.
  // This guarantees drop detection even if the finger is released far from the card.
  const docTouchEndRef = useRef<{
    handleEnd: (e: TouchEvent) => void;
    handleCancel: () => void;
  } | null>(null);
  function installDocTouchEnd() {
    if (docTouchEndRef.current) return;
    const handleEnd = (e: TouchEvent) => {
      if (!touchDragRef.current) return;
      const wasDragging = touchDragRef.current.started;
      const originEl = touchDragRef.current.originEl;
      cleanupTouchState();
      if (wasDragging) e.preventDefault();
      const touch = e.changedTouches?.[0];
      finalizeTouchDrop(touch?.clientX ?? null, touch?.clientY ?? null);
      if (originEl) originEl.style.opacity = '';
    };
    const handleCancel = () => {
      if (!touchDragRef.current) return;
      const originEl = touchDragRef.current.originEl;
      cleanupTouchState();
      finalizeTouchDrop(null, null);
      if (originEl) originEl.style.opacity = '';
    };
    document.addEventListener('touchend', handleEnd, { passive: false });
    document.addEventListener('touchcancel', handleCancel);
    docTouchEndRef.current = { handleEnd, handleCancel };
  }
  function removeDocTouchEnd() {
    if (!docTouchEndRef.current) return;
    document.removeEventListener('touchend', docTouchEndRef.current.handleEnd);
    document.removeEventListener('touchcancel', docTouchEndRef.current.handleCancel);
    docTouchEndRef.current = null;
  }

  function cleanupTouchState() {
    if (autoScrollRef.current) {
      cancelAnimationFrame(autoScrollRef.current);
      autoScrollRef.current = null;
    }
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    removeDocTouchBlocker();
    removeDocTouchEnd();
    if (cardRef.current) {
      cardRef.current.style.transform = '';
      cardRef.current.style.transition = '';
      cardRef.current.style.opacity = '';
    }
    longPressArmedRef.current = false;
  }

  // Attach native touch listeners for drag-and-drop.
  // touchstart/touchmove on the card element; touchend/touchcancel on DOCUMENT
  // to guarantee they fire even when the finger is released far from the card
  // (mobile browsers sometimes don't deliver touchend to the original element).
  useEffect(() => {
    const el = cardRef.current;
    if (!el) return undefined;

    const handleTouchStart = (e: TouchEvent) => {
      if (taskRef.current?.actionRunning) return;
      const touch = e.touches[0];
      const startX = touch.clientX;
      const startY = touch.clientY;
      longPressArmedRef.current = false;
      longPressTimerRef.current = setTimeout(() => {
        longPressArmedRef.current = true;
        touchDragRef.current = {
          startX,
          startY,
          started: false,
          ghost: null,
          lastColumnId: null,
          lastTouchX: startX,
          lastTouchY: startY,
          originEl: el,
        };
        installDocTouchBlocker();
        installDocTouchEnd();
        if (navigator.vibrate) navigator.vibrate(30);
        if (cardRef.current) {
          cardRef.current.style.transform = 'scale(0.97)';
          cardRef.current.style.transition = 'transform 0.15s ease';
        }
      }, 500);
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (longPressTimerRef.current && !longPressArmedRef.current) {
        clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
        return;
      }
      if (!touchDragRef.current) return;
      const touch = e.touches[0];
      const dx = touch.clientX - touchDragRef.current.startX;
      const dy = touch.clientY - touchDragRef.current.startY;

      touchDragRef.current.lastTouchX = touch.clientX;
      touchDragRef.current.lastTouchY = touch.clientY;

      e.preventDefault();

      if (!touchDragRef.current.started) {
        if (Math.abs(dx) < 20 && Math.abs(dy) < 20) return;
        touchDragRef.current.started = true;
        isDraggingRef.current = true;

        // cloneNode is typed as Node; el is the card <div>, so the clone is an
        // HTMLElement and the style writes below are real.
        const ghost = el.cloneNode(true) as HTMLElement;
        ghost.style.position = 'fixed';
        ghost.style.zIndex = '9999';
        ghost.style.pointerEvents = 'none';
        ghost.style.opacity = '0.85';
        ghost.style.width = el.offsetWidth + 'px';
        ghost.style.transform = 'rotate(2deg) scale(1.02)';
        ghost.style.boxShadow = '0 8px 32px rgba(0,0,0,0.4)';
        document.body.appendChild(ghost);
        touchDragRef.current.ghost = ghost;

        touchDragRef.current.scrollContainer = el.closest('.overflow-auto');
        el.style.opacity = '0.4';
      }

      if (touchDragRef.current.ghost) {
        touchDragRef.current.ghost.style.left = touch.clientX - el.offsetWidth / 2 + 'px';
        touchDragRef.current.ghost.style.top = touch.clientY - 30 + 'px';
      }

      const scrollEl = touchDragRef.current.scrollContainer;
      if (scrollEl) {
        const rect = scrollEl.getBoundingClientRect();
        const edgeZone = 60;
        const scrollSpeed = 12;

        if (autoScrollRef.current) {
          cancelAnimationFrame(autoScrollRef.current);
          autoScrollRef.current = null;
        }

        const touchX = touch.clientX;
        const touchY = touch.clientY;
        const startAutoScroll = (direction: number) => {
          const tick = () => {
            scrollEl.scrollLeft += direction * scrollSpeed;
            const col2 = getColumnAtPoint(touchX, touchY);
            if (col2 && touchDragRef.current) {
              highlightColumn(col2);
              touchDragRef.current.lastColumnId = col2.getAttribute('data-column-id');
            }
            autoScrollRef.current = requestAnimationFrame(tick);
          };
          autoScrollRef.current = requestAnimationFrame(tick);
        };

        if (touch.clientX > rect.right - edgeZone) {
          startAutoScroll(1);
        } else if (touch.clientX < rect.left + edgeZone) {
          startAutoScroll(-1);
        }
      }

      const colUnder = getColumnAtPoint(touch.clientX, touch.clientY);
      highlightColumn(colUnder);
      if (colUnder) {
        touchDragRef.current.lastColumnId = colUnder.getAttribute('data-column-id');
      }
    };

    el.addEventListener('touchstart', handleTouchStart, { passive: true });
    el.addEventListener('touchmove', handleTouchMove, { passive: false });
    return () => {
      el.removeEventListener('touchstart', handleTouchStart);
      el.removeEventListener('touchmove', handleTouchMove);
      cleanupTouchState();
      // Unmounting mid-drag (e.g. a task:updated event removed the card):
      // finalizeTouchDrop will never run, so remove the ghost clone and the
      // column highlight here and reset the drag refs.
      if (touchDragRef.current?.ghost) touchDragRef.current.ghost.remove();
      highlightColumn(null);
      touchDragRef.current = null;
      isDraggingRef.current = false;
    };
  }, []);

  return (
    <div
      ref={cardRef}
      draggable={!task.actionRunning}
      onDragStart={e => {
        if (task.actionRunning) {
          e.preventDefault();
          return;
        }
        isDraggingRef.current = true;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData(
          'application/json',
          JSON.stringify({ agentId: task.agentId, taskId: task.id })
        );
        setTimeout(() => (e.target as HTMLElement).classList.add('opacity-40'), 0);
      }}
      onDragEnd={e => {
        (e.target as HTMLElement).classList.remove('opacity-40');
        // Reset after a tick so click doesn't fire after drop
        setTimeout(() => {
          isDraggingRef.current = false;
        }, 50);
      }}
      onClick={() => {
        if (!isDraggingRef.current) onOpen(task);
      }}
      className={`group/card ${isBlocked ? 'light bg-pink-100' : 'bg-dark-800'} rounded-lg border p-3 cursor-pointer
        transition-all hover:shadow-lg hover:shadow-black/20
        ${
          isError
            ? 'border-red-500/40 bg-red-500/5 hover:border-red-500/60'
            : isBlocked
              ? // `light` scopes the light palette to the card, so its text stays
                // readable on the pink whatever the app theme.
                'border-pink-300 hover:border-pink-400 ring-1 ring-pink-300/60'
              : isStopped
                ? 'border-yellow-500/40 bg-yellow-500/5 hover:border-yellow-500/60 ring-1 ring-yellow-500/20'
                : task.isManual
                  ? 'border-orange-500/40 bg-orange-500/5 hover:border-orange-500/60 ring-1 ring-orange-500/20'
                  : today
                    ? 'border-amber-500/40 bg-amber-500/5 hover:border-amber-500/60 ring-1 ring-amber-500/20'
                    : 'border-dark-700 hover:border-dark-500'
        }`}
    >
      {/* Task text */}
      <p
        className={`text-sm leading-snug mb-2.5 ${isError ? 'text-red-300' : 'text-dark-200'}`}
        style={{
          display: '-webkit-box',
          WebkitLineClamp: 3,
          WebkitBoxOrient: 'vertical',
          overflow: 'hidden',
        }}
      >
        {task.title || task.text}
      </p>

      {isError && task.error && (
        <div className="flex items-start gap-1.5 mb-2 p-1.5 rounded bg-red-500/10 border border-red-500/20">
          <AlertTriangle className="w-3 h-3 text-red-400 flex-shrink-0 mt-0.5" />
          <p
            className="text-xs text-red-400/80 leading-tight"
            style={{
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
            }}
          >
            {task.error}
          </p>
        </div>
      )}

      {isBlocked && (
        <div
          className="flex items-center gap-1.5 mb-2 p-1.5 rounded bg-pink-200 border border-pink-300 text-pink-800"
          title={blockedBy}
        >
          <Link2 className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
          <p className="text-xs leading-tight truncate">{blockedBy}</p>
        </div>
      )}

      {isStopped && !isError && (
        <div className="flex items-center gap-1.5 mb-2 p-1.5 rounded bg-yellow-500/10 border border-yellow-500/20">
          <Pause className="w-3 h-3 text-yellow-400 flex-shrink-0" />
          <p className="text-xs text-yellow-400/80">Stopped</p>
        </div>
      )}

      {/* Badges */}
      <div className="flex flex-wrap gap-1 mb-2.5">
        {needsReview && (
          <span
            className="flex items-center gap-1 text-xs px-1.5 py-0.5 rounded font-medium bg-indigo-500/15 text-indigo-300 ring-1 ring-indigo-500/30"
            title="Created via MCP or API and not yet opened by a human"
          >
            <Eye className="w-3 h-3" aria-hidden="true" />
            To review
          </span>
        )}
        {task.priority && PRIORITY_MAP[task.priority] && (
          <span
            className={`flex items-center gap-1 text-xs px-1.5 py-0.5 rounded font-medium ring-1 ${PRIORITY_MAP[task.priority].cls}`}
          >
            <Flag className="w-2.5 h-2.5" />
            {PRIORITY_MAP[task.priority].label}
          </span>
        )}
        {showProject && task.project && (
          <span className="text-xs px-1.5 py-0.5 rounded font-medium bg-violet-500/10 text-violet-400 ring-1 ring-violet-500/20">
            {task.project}
          </span>
        )}
        {task.repoFullName && (
          <span
            className="text-xs px-1.5 py-0.5 rounded font-medium bg-emerald-500/10 text-emerald-400 ring-1 ring-emerald-500/20"
            title={`Repo: ${task.repoFullName}`}
          >
            {task.repoFullName.split('/').pop()}
          </span>
        )}
        {Array.isArray(task.secondaryRepos) && task.secondaryRepos.length > 0 && (
          <span
            className="text-xs px-1.5 py-0.5 rounded font-medium bg-emerald-500/10 text-emerald-400 ring-1 ring-emerald-500/20"
            title={`Secondary repos:\n${task.secondaryRepos.map(r => r.fullName).join('\n')}`}
          >
            +{task.secondaryRepos.length}
          </span>
        )}
        {task.environment && task.environment !== 'prod' && (
          <span
            className="text-xs px-1.5 py-0.5 rounded font-medium bg-orange-500/10 text-orange-400 ring-1 ring-orange-500/20 uppercase tracking-wide"
            title={`Created on ${task.environment} environment`}
          >
            {task.environment}
          </span>
        )}
        {task.storagePath && (
          <span
            className="text-xs px-1.5 py-0.5 rounded font-medium bg-amber-500/10 text-amber-400 ring-1 ring-amber-500/20"
            title={`Storage: ${task.storagePath}`}
          >
            {task.storagePath.split('/').filter(Boolean).pop() || task.storagePath}
          </span>
        )}
        {showTaskType &&
          task.taskType &&
          TASK_TYPE_MAP[task.taskType] &&
          (() => {
            const tt = TASK_TYPE_MAP[task.taskType];
            const Icon = tt.icon;
            return (
              <span
                className={`flex items-center gap-1 text-xs px-1.5 py-0.5 rounded font-medium ring-1 ${tt.cls}`}
              >
                <Icon className="w-2.5 h-2.5" />
                {tt.label}
              </span>
            );
          })()}
        {showCreator && sourceMeta && (
          <span className={`text-xs px-1.5 py-0.5 rounded font-medium ring-1 ${sourceMeta.cls}`}>
            {/* `?? null`: SourceMeta.label takes `TaskSource | null`, and on a
                socket frame the key can also be absent. Every labeller treats
                the two the same (`s?.name || …`). */}
            {sourceMeta.label(displaySource ?? null)}
          </span>
        )}
        {showAgent && task.assigneeName && (
          <span
            className={`flex items-center gap-1 text-xs px-1.5 py-0.5 rounded font-medium bg-cyan-500/10 text-cyan-400 ring-1 ring-cyan-500/20${assigneeId && onNavigateToAgent ? ' cursor-pointer hover:bg-cyan-500/20 transition-colors' : ''}`}
            onClick={
              assigneeId && onNavigateToAgent
                ? e => {
                    e.stopPropagation();
                    onNavigateToAgent(assigneeId);
                  }
                : undefined
            }
            title={assigneeId && onNavigateToAgent ? `Open ${task.assigneeName}'s chat` : undefined}
          >
            <User className="w-2.5 h-2.5" />
            {`${task.assigneeIcon || ''} ${task.assigneeName}`.trim()}
          </span>
        )}
        {task.commits && task.commits.length > 0 && (
          <span
            className="flex items-center gap-1 text-xs px-1.5 py-0.5 rounded font-medium bg-amber-500/10 text-amber-400 ring-1 ring-amber-500/20 cursor-pointer hover:bg-amber-500/20 transition-colors"
            onClick={e => {
              e.stopPropagation();
              onOpenCommits?.(task);
            }}
          >
            <GitCommit className="w-2.5 h-2.5" />
            {task.commits.length}
          </span>
        )}
        {task.comments && task.comments.length > 0 && (
          <span
            className="flex items-center gap-1 text-xs px-1.5 py-0.5 rounded font-medium bg-emerald-500/10 text-emerald-400 ring-1 ring-emerald-500/20"
            title={`${task.comments.length} comment${task.comments.length > 1 ? 's' : ''}`}
          >
            <MessageSquare className="w-2.5 h-2.5" />
            {task.comments.length}
          </span>
        )}
        {/* One run of a recurring rule. The rule itself never reaches a board,
            so what a card can show is which run it is. */}
        {task.templateId && (
          <span
            className="flex items-center gap-1 text-xs px-1.5 py-0.5 rounded font-medium bg-teal-500/10 text-teal-400 ring-1 ring-teal-500/20"
            title="Run of a recurring task"
          >
            <Repeat className="w-2.5 h-2.5" />
            {task.occurrenceSeq ? `#${task.occurrenceSeq}` : 'recurring'}
          </span>
        )}
        {/* Written outside the organisation (insert key): inert until approved. */}
        {task.trustLevel === 'untrusted' && (
          <span
            className="flex items-center gap-1 text-xs px-1.5 py-0.5 rounded font-medium bg-amber-500/10 text-amber-400 ring-1 ring-amber-500/30"
            title="External task — no agent works on it until someone approves it"
          >
            <ShieldAlert className="w-2.5 h-2.5" />
            To approve
            {(task.securityFlags || []).some(f => f.severity === 'high') && (
              <span className="ml-0.5 w-1.5 h-1.5 rounded-full bg-red-400" />
            )}
          </span>
        )}
        {task.trustLevel === 'approved' && (
          <span
            className="flex items-center gap-1 text-xs px-1.5 py-0.5 rounded font-medium bg-sky-500/10 text-sky-400 ring-1 ring-sky-500/20"
            title="External task, approved — agents run it in a restricted profile"
          >
            <ShieldCheck className="w-2.5 h-2.5" />
            External
          </span>
        )}
        {task.isManual && (
          <span className="flex items-center gap-1 text-xs px-1.5 py-0.5 rounded font-medium bg-orange-500/10 text-orange-400 ring-1 ring-orange-500/20">
            <Hand className="w-2.5 h-2.5" />
            Manual
          </span>
        )}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1 text-xs text-dark-500">
          <Clock className="w-3 h-3" />
          {timeAgo(task.createdAt)}
          {today && (
            <span className="flex items-center gap-0.5 ml-1 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-400 ring-1 ring-amber-500/25">
              <Sun className="w-2.5 h-2.5" />
              Today
            </span>
          )}
        </span>
        <div className="flex items-center gap-1">
          {task.actionRunning && <Loader2 className="w-3.5 h-3.5 text-cyan-400 animate-spin" />}
          <div className="flex items-center gap-0.5 opacity-0 group-hover/card:opacity-100 transition-opacity">
            {task.actionRunning ? (
              <button
                onClick={e => {
                  e.stopPropagation();
                  onStop(task);
                }}
                className="p-1.5 rounded text-red-400 hover:text-red-300 hover:bg-red-500/10 transition-colors"
                title="Stop action"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
              </button>
            ) : (
              <>
                {isError && onRetry && (
                  <button
                    onClick={e => {
                      e.stopPropagation();
                      onRetry(task);
                    }}
                    className="p-1.5 rounded text-red-400 hover:text-red-300 hover:bg-red-500/10 transition-colors"
                    title="Retry: re-enter the column and replay its workflow"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                  </button>
                )}
                {isStopped && !task.assignee && onClearStopped && (
                  <button
                    onClick={e => {
                      e.stopPropagation();
                      onClearStopped(task);
                    }}
                    className="p-1.5 rounded text-yellow-500 hover:text-yellow-400 hover:bg-yellow-500/10 transition-colors"
                    title="Clear stopped status"
                  >
                    <Play className="w-3.5 h-3.5" />
                  </button>
                )}
                {task.assignee && onResume && !(isError && onRetry) && (
                  <button
                    onClick={e => {
                      e.stopPropagation();
                      onResume(task);
                    }}
                    className="p-1.5 rounded text-emerald-500 hover:text-emerald-400 hover:bg-emerald-500/10 transition-colors"
                    title="Resume task"
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                  </button>
                )}
                <button
                  onClick={e => {
                    e.stopPropagation();
                    onDelete(task);
                  }}
                  className="p-1.5 rounded text-dark-500 hover:text-red-400 hover:bg-dark-700 transition-colors"
                  title="Delete task"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// Memoized: agent streams and thinking updates re-render the parents many times
// per second; the card only needs to render when its own props change.
export default memo(TaskCard);
