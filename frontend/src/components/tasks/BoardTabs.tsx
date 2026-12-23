import { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  Trash2,
  Edit3,
  ChevronDown,
  Plus,
  Users,
  Share2,
  ArrowLeft,
  ArrowRight,
} from 'lucide-react';
import type { BoardTab, KanbanTab } from '../../types';
import { useLanguage } from '../../contexts/LanguageContext';
import { boardTypes } from './boardTypes';
import { useUserDisplayName } from '../../hooks/useUserDisplayName';

interface BoardTabsProps {
  boards: BoardTab[];
  unseenTaskCounts?: Record<string, number>;
  /** null until a board is selected (and while the project filter hides them all). */
  activeBoardId: string | null;
  onSelect: (boardId: string) => void;
  onCreate: () => void;
  onRename: (boardId: string, name: string) => void;
  onDelete: (boardId: string) => void;
  onShare: (board: KanbanTab) => void;
  /** Move a board one position left (-1) or right (1) in the tab list. */
  onMove?: (boardId: string, dir: -1 | 1) => void;
}

export default function BoardTabs({
  boards,
  unseenTaskCounts = {},
  activeBoardId,
  onSelect,
  onCreate,
  onRename,
  onDelete,
  onShare,
  onMove,
}: BoardTabsProps) {
  const { t } = useLanguage();
  const canDeleteKanban = boards.filter(board => board.type === 'kanban').length > 1;
  const displayName = useUserDisplayName();
  // Both hold the id of the board being renamed / showing its context menu.
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [contextMenu, setContextMenu] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState({ top: 0, left: 0 });
  const renameRef = useRef<HTMLInputElement | null>(null);
  const contextRef = useRef<HTMLDivElement | null>(null);
  const triggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  useEffect(() => {
    if (activeBoardId) {
      triggerRefs.current[activeBoardId]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [activeBoardId]);

  useEffect(() => {
    if (renaming && renameRef.current) {
      renameRef.current.focus();
      renameRef.current.select();
    }
  }, [renaming]);

  useEffect(() => {
    if (!contextMenu) return undefined;
    const handler = (e: MouseEvent) => {
      // `EventTarget` is not a `Node`, and Node.contains() only takes one. A
      // mousedown on the document always targets a node, so the added test is
      // unreachable rather than a new branch.
      const target = e.target;
      if (contextRef.current && target instanceof Node && !contextRef.current.contains(target))
        setContextMenu(null);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [contextMenu]);

  const handleRenameSubmit = (boardId: string) => {
    const trimmed = renameValue.trim();
    if (trimmed && trimmed !== (boards || []).find(b => b.id === boardId)?.name) {
      onRename(boardId, trimmed);
    }
    setRenaming(null);
  };

  /** `triggerEl` is null when the ref for that board has not been attached yet;
   *  the menu then opens at the last position. */
  const openContextMenu = (boardId: string, triggerEl: HTMLElement | null) => {
    if (contextMenu === boardId) {
      setContextMenu(null);
      return;
    }
    if (triggerEl) {
      const rect = triggerEl.getBoundingClientRect();
      setMenuPos({
        top: rect.bottom + 4,
        left: Math.max(4, Math.min(rect.left, window.innerWidth - 156)),
      });
    }
    setContextMenu(boardId);
  };

  return (
    <div className="flex items-center gap-2 px-2 sm:px-6 py-3 border-b border-dark-700/50 bg-dark-900/50 relative z-20">
      <div className="flex min-w-0 items-center gap-2 overflow-x-auto scrollbar-hide">
        {boards.map((board, index) => {
          const { icon: Icon, label } = boardTypes[board.type];
          const hasMenu = board.type === 'kanban' || boards.length > 1;
          return (
            <div key={board.id} className="relative flex-shrink-0">
              {renaming === board.id ? (
                <input
                  ref={renameRef}
                  value={renameValue}
                  onChange={e => setRenameValue(e.target.value)}
                  onBlur={() => handleRenameSubmit(board.id)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') handleRenameSubmit(board.id);
                    if (e.key === 'Escape') setRenaming(null);
                  }}
                  className="px-3 py-1.5 bg-dark-800 border border-indigo-500/50 rounded-lg text-sm text-dark-200
                focus:outline-none focus:border-indigo-500 w-36"
                />
              ) : (
                <button
                  ref={el => {
                    triggerRefs.current[board.id] = el;
                  }}
                  aria-pressed={activeBoardId === board.id}
                  onClick={() => onSelect(board.id)}
                  onContextMenu={e => {
                    if (!hasMenu) return;
                    e.preventDefault();
                    openContextMenu(board.id, e.currentTarget);
                  }}
                  className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-sm font-medium transition-all
                ${
                  activeBoardId === board.id
                    ? 'bg-indigo-500/15 text-indigo-400 border border-indigo-500/30'
                    : 'text-dark-400 hover:text-dark-200 hover:bg-dark-800 border border-transparent'
                }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span className="max-w-[55vw] sm:max-w-xs truncate">
                    {board.type === 'kanban' ? board.name : t(label) + ' · ' + board.name}
                  </span>
                  {board.type === 'kanban' && (unseenTaskCounts[board.id] || 0) > 0 && (
                    <span
                      className="min-w-5 rounded-full bg-indigo-500 px-1.5 py-0.5 text-[11px] font-semibold leading-4 text-white tabular-nums"
                      title="Tasks created via MCP or API that no human has opened yet"
                      aria-label={`${unseenTaskCounts[board.id]} unseen tasks`}
                    >
                      {unseenTaskCounts[board.id]}
                    </span>
                  )}
                  {board.type === 'kanban' && board.share_permission && (
                    <span
                      className="text-[10px] text-dark-500 bg-dark-700/50 px-1 py-0.5 rounded"
                      title={`Shared by ${displayName(board.owner_username) || 'owner'} (${board.share_permission})`}
                    >
                      <Users className="w-3 h-3 inline" />
                    </span>
                  )}
                  {hasMenu && (
                    <ChevronDown
                      className="w-3.5 h-3.5 opacity-50 hover:opacity-100"
                      onClick={e => {
                        e.stopPropagation();
                        openContextMenu(board.id, triggerRefs.current[board.id]);
                      }}
                    />
                  )}
                </button>
              )}
              {contextMenu === board.id &&
                createPortal(
                  <div
                    ref={contextRef}
                    style={{ position: 'fixed', top: menuPos.top, left: menuPos.left }}
                    className="z-[200] bg-dark-800 border border-dark-600 rounded-lg shadow-xl py-1 min-w-[140px]"
                  >
                    {board.type === 'kanban' && (
                      <>
                        <button
                          onClick={() => {
                            setRenameValue(board.name);
                            setRenaming(board.id);
                            setContextMenu(null);
                          }}
                          className="w-full text-left px-3 py-1.5 text-xs text-dark-200 hover:bg-dark-700 flex items-center gap-2"
                        >
                          <Edit3 className="w-3 h-3" /> Rename
                        </button>
                        <button
                          onClick={() => {
                            onShare(board);
                            setContextMenu(null);
                          }}
                          className="w-full text-left px-3 py-1.5 text-xs text-dark-200 hover:bg-dark-700 flex items-center gap-2"
                        >
                          <Share2 className="w-3 h-3" />{' '}
                          {board.share_permission ? 'Members' : 'Share'}
                        </button>
                      </>
                    )}
                    {onMove && index > 0 && (
                      <button
                        onClick={() => onMove(board.id, -1)}
                        className="w-full text-left px-3 py-1.5 text-xs text-dark-200 hover:bg-dark-700 flex items-center gap-2"
                      >
                        <ArrowLeft className="w-3 h-3" /> Move left
                      </button>
                    )}
                    {onMove && index < boards.length - 1 && (
                      <button
                        onClick={() => onMove(board.id, 1)}
                        className="w-full text-left px-3 py-1.5 text-xs text-dark-200 hover:bg-dark-700 flex items-center gap-2"
                      >
                        <ArrowRight className="w-3 h-3" /> Move right
                      </button>
                    )}
                    {board.type === 'kanban' && canDeleteKanban && !board.share_permission && (
                      <button
                        onClick={() => {
                          onDelete(board.id);
                          setContextMenu(null);
                        }}
                        className="w-full text-left px-3 py-1.5 text-xs text-red-400 hover:bg-dark-700 flex items-center gap-2"
                      >
                        <Trash2 className="w-3 h-3" /> Delete
                      </button>
                    )}
                  </div>,
                  document.body
                )}
            </div>
          );
        })}
      </div>
      <button
        onClick={onCreate}
        className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm text-dark-500
          hover:text-indigo-400 hover:bg-dark-800 transition-colors flex-shrink-0"
        aria-label={t('boards.new')}
        title={t('boards.new')}
      >
        <Plus className="w-3.5 h-3.5" />
        <span className={boards.length ? 'hidden sm:inline' : ''}>{t('boards.new')}</span>
      </button>
    </div>
  );
}
