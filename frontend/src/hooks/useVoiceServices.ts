import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';

// The /external-voice/services body, straight from the api wrapper so the two
// `{ available: true } | { available: false }` arms stay in sync with it.
export type VoiceServices = Awaited<ReturnType<typeof api.getExternalVoiceServices>>;

const UNAVAILABLE: VoiceServices = { stt: { available: false }, tts: { available: false } };

// Services come and go while a chat stays open. The api caches its probe, so
// this poll does not translate into one provider connection per open tab.
const REFRESH_MS = 60_000;

/**
 * STT/TTS services the api can currently reach. `services` is null until the
 * first answer; `refresh` re-checks at once, e.g. after a connection failure.
 */
export function useVoiceServices(agentId: string | undefined) {
  const [services, setServices] = useState<VoiceServices | null>(null);
  // Only the latest request may write: an answer for the previous agent, or a
  // slow poll overtaken by a refresh, is dropped.
  const requestRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!agentId) return;
    const request = ++requestRef.current;
    const next = await api.getExternalVoiceServices(agentId).catch(() => UNAVAILABLE);
    if (request === requestRef.current) setServices(next);
  }, [agentId]);

  useEffect(() => {
    setServices(null);
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => {
      clearInterval(timer);
      requestRef.current += 1;
    };
  }, [refresh]);

  return { services, refresh };
}
