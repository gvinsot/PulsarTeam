import { useRef, useState, useEffect, useCallback } from 'react';
import type { RefObject } from 'react';
import {
  MessageSquare,
  Send,
  MessageSquarePlus,
  StopCircle,
  ArrowDownToLine,
  ImagePlus,
  X,
  RefreshCw,
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  Loader2,
} from 'lucide-react';
import ChatMessage from './ChatMessage';
import { RichAssistantContent } from './ChatMessage';
import { CHAT_WINDOW_SIZE, chatWindowStart, terminalTail } from './chatWindow';
import { useLanguage } from '../../contexts/LanguageContext';
import { SttSession, TtsPlayer } from '../../lib/externalVoiceClient';
import { useVoiceServices } from '../../hooks/useVoiceServices';
import type { Agent, ChatImage, ConversationMessage } from '../../types';

// Image ingestion policy — accepted formats (also drives the file input's
// accept attr), size cap, and dataURL extraction. Shared by the file picker
// and the textarea clipboard paste.
const IMAGE_FORMATS = ['png', 'jpeg', 'gif', 'webp'];
const IMAGE_ACCEPT_ATTR = IMAGE_FORMATS.map(f => `image/${f}`).join(',');
const IMAGE_MIME_RE = new RegExp(`^image\\/(${IMAGE_FORMATS.join('|')})$`);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB
const DATA_URL_RE = /^data:(image\/[^;]+);base64,(.+)$/;

// Renders the live CLI/PTY output streamed as the agent's "thinking". Keeps
// terminal alignment intact (no wrap), exposes both axes of scroll so long
// lines or tall screens stay reachable, and auto-pins to the bottom so the
// latest output is always in view — unless the user scrolls up to inspect
// earlier rows, in which case we leave their scroll position alone.
function TerminalView({ text, className = '' }: { text: string; className?: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    // 8px tolerance so subpixel rounding doesn't unpin
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
  };

  useEffect(() => {
    if (!stickToBottomRef.current) return;
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text]);

  return (
    <div
      ref={ref}
      onScroll={onScroll}
      className={`text-xs text-dark-400 font-mono whitespace-pre max-h-[40vh] overflow-auto scrollbar-thin-dark ${className}`}
    >
      {terminalTail(text)}
    </div>
  );
}

export default function ChatTab({
  history,
  thinking,
  streamBuffer,
  message,
  setMessage,
  sending,
  isBusy,
  onSend,
  onStop,
  onNewConversation,
  startingConversation,
  onReload,
  onTruncate,
  chatEndRef,
  agentName,
  autoScroll,
  onToggleAutoScroll,
  supportsImages,
  pendingImages,
  onAddImages,
  onRemoveImage,
  agent,
}: {
  history: ConversationMessage[];
  thinking?: string;
  streamBuffer?: string;
  message: string;
  setMessage: (value: string) => void;
  sending: boolean;
  isBusy: boolean;
  /** The STT final-transcript path calls it with the dictated text; the button
   *  and Enter key call it with none. */
  onSend: (text?: string) => void;
  onStop: () => void;
  onNewConversation: () => void;
  /** True while the context reload is in flight. */
  startingConversation: boolean;
  onReload?: () => void | Promise<void>;
  onTruncate?: (index: number) => void;
  chatEndRef: RefObject<HTMLDivElement | null>;
  /** Agent.name is optional on the wire — see types/agent.ts. */
  agentName?: string;
  autoScroll: boolean;
  onToggleAutoScroll: () => void;
  supportsImages: boolean;
  pendingImages?: ChatImage[];
  onAddImages?: (images: ChatImage[]) => void;
  onRemoveImage?: (index: number) => void;
  agent: Agent;
}) {
  const { t } = useLanguage();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [reloading, setReloading] = useState(false);
  const [visibleCount, setVisibleCount] = useState(CHAT_WINDOW_SIZE);
  // ChatMessage is memoized; hand it a stable callback that always forwards to
  // the latest onTruncate so a parent re-render doesn't invalidate every row.
  const onTruncateRef = useRef(onTruncate);
  onTruncateRef.current = onTruncate;
  const stableOnTruncate = useCallback((index: number) => onTruncateRef.current?.(index), []);

  // A different agent starts with the default window again.
  useEffect(() => {
    setVisibleCount(CHAT_WINDOW_SIZE);
  }, [agent?.id]);

  // ── STT / TTS state ──────────────────────────────────────────────────
  // Voice services are global (Admin Settings). The mic/speaker
  // affordances are only rendered while the matching service is reachable.
  const { services: voiceServices, refresh: refreshVoiceServices } = useVoiceServices(agent?.id);
  const [sttState, setSttState] = useState<'idle' | 'listening' | 'finalizing'>('idle');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [partial, setPartial] = useState('');
  const [ttsSpeaking, setTtsSpeaking] = useState(false);
  // Speaker can be muted ad-hoc by the user even when the agent has TTS on.
  const [speakerMuted, setSpeakerMuted] = useState(false);

  const sttRef = useRef<SttSession | null>(null);
  const ttsRef = useRef<TtsPlayer | null>(null);
  // Track which assistant message we've already spoken so a UI re-render
  // doesn't cause us to speak the same reply twice.
  const lastSpokenRef = useRef<string | null>(null);
  // Capture the assistant history length at the moment the user submits, so
  // we only speak replies that arrive AFTER the current turn — not stale
  // ones already in history when the chat tab opens.
  const turnBaselineRef = useRef<number>(-1);
  // Mirror volatile props into refs so STT callbacks (captured at mic-click
  // time) read the latest values instead of stale closures.
  const messageRef = useRef(message);
  messageRef.current = message;
  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;

  const ttsEnabled = !!agent?.ttsEnabled && !!voiceServices?.tts?.available;
  const sttAvailable = !!voiceServices?.stt?.available;
  // A recording in progress keeps its button, or it could not be stopped.
  const showMic = sttAvailable || sttState !== 'idle';

  // Initialize the baseline so we don't speak existing history on mount —
  // only future replies (any assistant message beyond the current count).
  useEffect(() => {
    if (turnBaselineRef.current < 0 && history) {
      turnBaselineRef.current = history.length;
    }
  }, [agent?.id, history?.length]);

  // Reset baseline + speaker state when switching agents.
  useEffect(() => {
    turnBaselineRef.current = history ? history.length : 0;
    lastSpokenRef.current = null;
    stopTts();
    stopStt();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent?.id]);

  // Speak the latest assistant reply when streaming completes — but only if
  // it appeared after the current turn baseline and isn't the one we already
  // spoke. Streaming is detected via `streamBuffer` / agent.status === busy.
  useEffect(() => {
    // Replies that arrive during a TTS outage are not read out once it ends.
    if (voiceServices && !voiceServices.tts.available && history) {
      turnBaselineRef.current = history.length;
    }
    if (!ttsEnabled || speakerMuted) return;
    if (isBusy || streamBuffer) return;
    if (!Array.isArray(history) || history.length === 0) return;
    if (history.length <= turnBaselineRef.current) return;
    const last = history[history.length - 1];
    if (!last || last.role !== 'assistant') return;
    const text = (last.content || '').toString().trim();
    if (!text) return;
    const key = `${history.length}:${text.slice(0, 64)}`;
    if (lastSpokenRef.current === key) return;
    lastSpokenRef.current = key;
    speak(text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [history, streamBuffer, isBusy, ttsEnabled, speakerMuted, voiceServices]);

  const speak = useCallback(
    (text: string) => {
      const cfg = voiceServices?.tts;
      if (!cfg?.available || !cfg.wsUrl) return;
      stopTts();
      const player = new TtsPlayer(
        { wsUrl: cfg.wsUrl, sampleRate: cfg.sampleRate || 22050, voiceId: cfg.voiceId || '' },
        {
          onStart: () => setTtsSpeaking(true),
          onEnd: () => {
            setTtsSpeaking(false);
            ttsRef.current = null;
          },
          onError: msg => {
            setVoiceError(msg);
            setTtsSpeaking(false);
            void refreshVoiceServices();
          },
        }
      );
      ttsRef.current = player;
      player.speak(text);
    },
    [voiceServices, refreshVoiceServices]
  );

  const stopTts = useCallback(() => {
    if (ttsRef.current) {
      try {
        ttsRef.current.stop();
      } catch {
        /* ignore */
      }
      ttsRef.current = null;
    }
    setTtsSpeaking(false);
  }, []);

  const stopStt = useCallback(() => {
    if (sttRef.current) {
      try {
        sttRef.current.stop();
      } catch {
        /* ignore */
      }
      sttRef.current = null;
    }
    setSttState('idle');
    setPartial('');
  }, []);

  const startStt = useCallback(async () => {
    const cfg = voiceServices?.stt;
    if (!cfg?.available || !cfg.wsUrl) {
      setVoiceError('STT service is not configured.');
      return;
    }
    setVoiceError(null);
    setPartial('');
    // Stop any ongoing playback so the mic doesn't capture our own TTS.
    stopTts();
    const session = new SttSession(
      { wsUrl: cfg.wsUrl, sampleRate: cfg.sampleRate || 16000 },
      {
        onStateChange: state => setSttState(state),
        onPartial: text => setPartial(text),
        onError: msg => {
          setVoiceError(msg);
          void refreshVoiceServices();
        },
        onFinal: text => {
          sttRef.current = null;
          setPartial('');
          setSttState('idle');
          const trimmed = (text || '').trim();
          if (!trimmed) return;
          // Mark the baseline so the upcoming assistant reply is spoken.
          turnBaselineRef.current = (history ? history.length : 0) + 1;
          // Append (rather than replace) so the user can chain dictation
          // onto whatever is already in the textarea.
          const base = (messageRef.current || '').trim();
          const full = base ? `${base} ${trimmed}` : trimmed;
          setMessage(full);
          // Auto-send after React commits the textarea update so the fresh
          // handler (with the new message state) is the one invoked; the full
          // text is also passed explicitly for handlers that accept it.
          setTimeout(() => {
            onSendRef.current?.(full);
          }, 0);
        },
      }
    );
    sttRef.current = session;
    try {
      await session.start();
    } catch {
      sttRef.current = null;
    }
  }, [voiceServices, history, setMessage, onSend, stopTts, refreshVoiceServices]);

  // Tear everything down when leaving the tab / unmounting.
  useEffect(() => {
    return () => {
      stopStt();
      stopTts();
    };
  }, [stopStt, stopTts]);

  const handleMicClick = () => {
    if (sttState === 'listening') {
      // Second click → tell STT to finalize the current utterance.
      sttRef.current?.finalize();
    } else if (sttState === 'idle') {
      startStt();
    }
  };

  const handleReload = async () => {
    if (!onReload || reloading) return;
    setReloading(true);
    try {
      await onReload();
    } finally {
      setReloading(false);
    }
  };

  // When streamBuffer is active, the last assistant message in history may be
  // a duplicate (agent:updated can arrive before the buffer is cleared).
  // Hide it to prevent a brief "doubled text" flash.
  const displayHistory =
    streamBuffer && history.length > 0 && history[history.length - 1].role === 'assistant'
      ? history.slice(0, -1)
      : history;
  const windowStart = chatWindowStart(displayHistory.length, visibleCount);
  const visibleHistory = windowStart > 0 ? displayHistory.slice(windowStart) : displayHistory;

  // Shared ingestion for picked and pasted image files. One onAddImages call
  // per file — readers complete asynchronously and out of order.
  const ingestImageFiles = (files: File[]) => {
    for (const file of files) {
      if (!file.type.match(IMAGE_MIME_RE)) continue;
      if (file.size > MAX_IMAGE_BYTES) continue;

      const reader = new FileReader();
      reader.onload = ev => {
        // `ev.target` is typed nullable by the DOM lib but is always the reader
        // inside its own onload; the existing typeof guard below absorbs the
        // undefined this produces, exactly as it already absorbs an ArrayBuffer.
        const dataUrl = ev.target?.result;
        // readAsDataURL always yields a string; guard narrows the type.
        if (typeof dataUrl !== 'string') return;
        // Extract base64 data and media type from data URL
        const match = dataUrl.match(DATA_URL_RE);
        if (match) {
          onAddImages?.([{ mediaType: match[1], data: match[2], preview: dataUrl }]);
        }
      };
      reader.readAsDataURL(file);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from<File>(e.target.files || []);
    if (files.length === 0) return;
    ingestImageFiles(files);
    // Reset input so same file can be selected again
    e.target.value = '';
  };

  return (
    <div className="flex flex-col h-full">
      <div className="flex-1 overflow-auto p-4 space-y-4">
        {displayHistory.length === 0 && !streamBuffer && (
          <div className="text-center py-12 text-dark-500">
            <MessageSquare className="w-10 h-10 mx-auto mb-3 opacity-30" />
            <p className="text-sm">Start a conversation with {agentName}</p>
          </div>
        )}

        {windowStart > 0 && (
          <div className="text-center">
            <button
              type="button"
              onClick={() => setVisibleCount(c => c + CHAT_WINDOW_SIZE)}
              className="px-3 py-1.5 text-xs text-dark-400 hover:text-indigo-300 bg-dark-800 hover:bg-dark-700 border border-dark-700 rounded-lg transition-colors"
            >
              Show {Math.min(windowStart, CHAT_WINDOW_SIZE)} earlier messages ({windowStart} hidden)
            </button>
          </div>
        )}

        {visibleHistory.map((msg, j) => {
          // Keys and indexes stay absolute so truncation targets the right
          // message whatever the window size.
          const i = windowStart + j;
          return (
            <ChatMessage
              key={i}
              message={msg}
              index={i}
              isLast={i === displayHistory.length - 1}
              onTruncate={onTruncate ? stableOnTruncate : undefined}
            />
          );
        })}

        {/* Thinking indicator (shown during reasoning before/alongside text) */}
        {thinking && !streamBuffer && (
          <div className="flex gap-3 animate-fadeIn">
            <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-amber-500 to-orange-600 flex items-center justify-center flex-shrink-0 text-xs text-white font-bold">
              AI
            </div>
            <div className="flex-1 bg-dark-800/50 rounded-xl p-3 border border-amber-500/20">
              <div className="flex items-center gap-2 mb-2">
                <div className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
                <span className="text-xs text-amber-400 font-medium">Thinking...</span>
              </div>
              <TerminalView text={thinking} />
            </div>
          </div>
        )}

        {/* Streaming response */}
        {streamBuffer && (
          <div className="flex gap-3 animate-fadeIn">
            <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center flex-shrink-0 text-xs text-white font-bold">
              AI
            </div>
            <div className="flex-1 bg-dark-800/50 rounded-xl p-3 border border-dark-700/50">
              {thinking && (
                <details className="mb-2">
                  <summary className="text-xs text-amber-400 cursor-pointer hover:text-amber-300 flex items-center gap-1">
                    <div className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                    Thinking...
                  </summary>
                  <TerminalView
                    text={thinking}
                    className="mt-1 border-l-2 border-amber-500/30 pl-2"
                  />
                </details>
              )}
              <div className="markdown-content text-sm text-dark-200">
                <RichAssistantContent text={streamBuffer} />
              </div>
              <div className="flex items-center gap-1 mt-2">
                <div className="w-1 h-1 rounded-full bg-indigo-500 animate-pulse" />
                <div
                  className="w-1 h-1 rounded-full bg-indigo-500 animate-pulse"
                  style={{ animationDelay: '0.2s' }}
                />
                <div
                  className="w-1 h-1 rounded-full bg-indigo-500 animate-pulse"
                  style={{ animationDelay: '0.4s' }}
                />
              </div>
            </div>
          </div>
        )}

        <div ref={chatEndRef} />
      </div>

      {/* Input */}
      <div className="border-t border-dark-700 p-3">
        {/* Voice status row — only visible while STT/TTS is active or errored */}
        {(sttState !== 'idle' || partial || ttsSpeaking || voiceError) && (
          <div className="mb-2 flex items-center gap-2 text-xs">
            {sttState === 'listening' && (
              <span className="flex items-center gap-1.5 text-emerald-400">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                Listening… {partial && <span className="italic text-dark-300">"{partial}"</span>}
              </span>
            )}
            {sttState === 'finalizing' && (
              <span className="flex items-center gap-1.5 text-amber-400">
                <Loader2 className="w-3 h-3 animate-spin" />
                Transcribing…
              </span>
            )}
            {ttsSpeaking && (
              <span className="flex items-center gap-1.5 text-indigo-400">
                <Volume2 className="w-3 h-3" />
                Speaking…
              </span>
            )}
            {voiceError && <span className="text-red-400">{voiceError}</span>}
          </div>
        )}
        {/* Image previews */}
        {pendingImages && pendingImages.length > 0 && (
          <div className="flex gap-2 mb-2 flex-wrap">
            {pendingImages.map((img, i) => (
              <div key={i} className="relative group">
                <img
                  src={img.preview}
                  alt={`Upload ${i + 1}`}
                  className="w-16 h-16 object-cover rounded-lg border border-dark-600"
                />
                <button
                  onClick={() => onRemoveImage?.(i)}
                  className="absolute -top-1.5 -right-1.5 w-5 h-5 bg-dark-700 border border-dark-500 rounded-full flex items-center justify-center text-dark-300 hover:text-red-400 hover:border-red-500/50 transition-colors"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        )}
        {agent.persistenceError && (
          <p role="alert" className="mb-3 text-sm text-red-300">
            {agent.persistenceError}
          </p>
        )}
        {!sending && !isBusy && history.at(-1)?.interruption === 'tool-budget' && (
          <div className="mb-3 flex items-center justify-between gap-3 text-sm text-amber-300">
            <span>Limite atteinte — travail à poursuivre</span>
            <button
              type="button"
              onClick={() =>
                onSend(
                  'Poursuis le travail inachevé à partir des résultats des outils conservés. Ne recommence pas les vérifications déjà effectuées ; termine les étapes restantes et donne ta conclusion.'
                )
              }
              className="rounded-lg bg-amber-500/15 px-3 py-2 hover:bg-amber-500/25"
            >
              Continuer
            </button>
          </div>
        )}
        <div className="flex items-center gap-2">
          <button
            onClick={onNewConversation}
            disabled={sending || isBusy}
            className="p-2 text-dark-500 hover:text-indigo-400 hover:bg-dark-700 rounded-lg transition-colors flex-shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
            title={t(
              isBusy && !startingConversation ? 'chat.newConversationBusy' : 'chat.newConversation'
            )}
            aria-label={t('chat.newConversation')}
          >
            {startingConversation ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <MessageSquarePlus className="w-4 h-4" />
            )}
          </button>
          {onReload && (
            <button
              onClick={handleReload}
              disabled={reloading}
              className="p-2 text-dark-500 hover:text-indigo-400 hover:bg-dark-700 rounded-lg transition-colors flex-shrink-0 disabled:opacity-40"
              title="Reload conversation from database"
            >
              <RefreshCw className={`w-4 h-4 ${reloading ? 'animate-spin' : ''}`} />
            </button>
          )}
          <button
            onClick={onToggleAutoScroll}
            className={`p-2 rounded-lg transition-colors flex-shrink-0 ${autoScroll ? 'text-indigo-400 bg-indigo-500/10 hover:bg-indigo-500/20' : 'text-dark-500 hover:text-dark-300 hover:bg-dark-700'}`}
            title={autoScroll ? 'Auto-scroll on' : 'Auto-scroll off'}
          >
            <ArrowDownToLine className="w-4 h-4" />
          </button>
          {supportsImages && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept={IMAGE_ACCEPT_ATTR}
                multiple
                onChange={handleFileSelect}
                className="hidden"
              />
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={sending}
                className="p-2 text-dark-500 hover:text-emerald-400 hover:bg-dark-700 rounded-lg transition-colors flex-shrink-0 disabled:opacity-40"
                title="Upload image"
              >
                <ImagePlus className="w-4 h-4" />
              </button>
            </>
          )}
          {/* Microphone (STT) — only shown while the global STT service is reachable. */}
          {showMic && (
            <button
              onClick={handleMicClick}
              disabled={sending && sttState === 'idle'}
              className={`p-2 rounded-lg transition-colors flex-shrink-0 disabled:opacity-40 ${
                sttState === 'listening'
                  ? 'text-red-300 bg-red-500/20 hover:bg-red-500/30 animate-pulse'
                  : sttState === 'finalizing'
                    ? 'text-amber-400 bg-amber-500/10'
                    : 'text-dark-500 hover:text-emerald-400 hover:bg-dark-700'
              }`}
              title={
                sttState === 'listening'
                  ? 'Stop recording (auto-stops on silence)'
                  : sttState === 'finalizing'
                    ? 'Transcribing…'
                    : 'Speak to send (Speech-to-Text)'
              }
            >
              {sttState === 'finalizing' ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : sttState === 'listening' ? (
                <MicOff className="w-4 h-4" />
              ) : (
                <Mic className="w-4 h-4" />
              )}
            </button>
          )}
          {/* Speaker mute — only shown when TTS is enabled on this agent. Lets
              the user temporarily silence playback without touching settings. */}
          {ttsEnabled && (
            <button
              onClick={() => {
                if (speakerMuted) {
                  setSpeakerMuted(false);
                } else {
                  setSpeakerMuted(true);
                  stopTts();
                }
              }}
              className={`p-2 rounded-lg transition-colors flex-shrink-0 ${
                speakerMuted
                  ? 'text-red-400 bg-red-500/10 hover:bg-red-500/20'
                  : ttsSpeaking
                    ? 'text-indigo-400 bg-indigo-500/10 hover:bg-indigo-500/20'
                    : 'text-dark-500 hover:text-indigo-400 hover:bg-dark-700'
              }`}
              title={
                speakerMuted
                  ? 'Speaker muted — click to enable'
                  : ttsSpeaking
                    ? 'Stop speaking'
                    : 'TTS on — click to mute'
              }
            >
              {speakerMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            </button>
          )}
          <div className="flex-1 relative">
            <textarea
              value={message}
              onChange={e => setMessage(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !sending) {
                  e.preventDefault();
                  // Track baseline so the upcoming reply is eligible for TTS.
                  if (ttsEnabled) turnBaselineRef.current = (history ? history.length : 0) + 1;
                  onSend();
                }
              }}
              onPaste={e => {
                if (!supportsImages) return;
                const items = Array.from(e.clipboardData?.items || []);
                const imageItems = items.filter(item => item.type.match(IMAGE_MIME_RE));
                if (imageItems.length === 0) return;
                e.preventDefault();
                // Same filter as `.filter(Boolean)` — getAsFile() only ever
                // returns a File or null — but typed so File[] survives.
                ingestImageFiles(
                  imageItems.map(item => item.getAsFile()).filter((f): f is File => f !== null)
                );
              }}
              className="w-full px-4 py-2.5 bg-dark-800 border border-dark-600 rounded-xl text-sm text-dark-100 placeholder-dark-500 focus:outline-none focus:border-indigo-500 resize-none"
              placeholder={
                sttAvailable
                  ? supportsImages
                    ? 'Type, paste an image, or click the mic to speak…'
                    : 'Type a message or click the mic to speak…'
                  : supportsImages
                    ? 'Type a message or paste an image... (Shift+Enter for new line)'
                    : 'Type a message... (Shift+Enter for new line)'
              }
              rows={1}
              disabled={sending}
            />
          </div>
          {isBusy ? (
            <button
              onClick={onStop}
              className="p-2.5 bg-red-500/20 hover:bg-red-500/30 text-red-400 rounded-xl transition-colors flex-shrink-0"
              title="Stop agent"
            >
              <StopCircle className="w-4 h-4" />
            </button>
          ) : (
            <button
              onClick={() => {
                if (ttsEnabled) turnBaselineRef.current = (history ? history.length : 0) + 1;
                onSend();
              }}
              disabled={
                sending || (!message.trim() && (!pendingImages || pendingImages.length === 0))
              }
              className="p-2.5 bg-indigo-500 hover:bg-indigo-600 text-white rounded-xl disabled:opacity-40 disabled:cursor-not-allowed transition-colors flex-shrink-0"
            >
              <Send className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
