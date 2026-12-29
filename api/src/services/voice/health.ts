/**
 * Reachability of the operator's external STT / TTS services.
 *
 * "Configured" is not "working": a saved URL whose server is down used to show
 * a microphone that could only fail. GET /api/external-voice/services asks this
 * module, so the UI offers voice only when a connection can really be opened.
 *
 * URLs passed here CARRY THE API KEY (see buildWsUrl). They must not be logged,
 * and probe error messages can quote them.
 */
import { WebSocket } from 'ws';
import { errorMessage } from '../../lib/errors.js';

export interface VoiceProbeResult {
  ok: boolean;
  error?: string;
  latencyMs?: number;
}

/** How long a probe result is reused: every open chat asks, one probe answers. */
const HEALTH_TTL_MS = 30_000;
/** Shorter than the admin test's timeout: the chat UI is waiting for this one. */
const HEALTH_TIMEOUT_MS = 3_000;
/** A service that refuses the key often accepts the socket, then closes it. */
const REFUSAL_GRACE_MS = 250;

/** Open a WebSocket, check it is not refused straight away, then close it. */
export function probeWebSocket(wsUrl: string, timeoutMs = 5000): Promise<VoiceProbeResult> {
  return new Promise(resolve => {
    const start = Date.now();
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      resolve({ ok: false, error: errorMessage(err) || 'Invalid URL' });
      return;
    }

    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const settle = (result: VoiceProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      // close() during the handshake aborts it and emits 'error', which the
      // listener below absorbs.
      ws.close();
      // A peer that never answers the close frame must not hold the socket.
      setTimeout(() => ws.terminate(), 1000).unref();
      resolve(result);
    };
    const timer = setTimeout(
      () => settle({ ok: false, error: `Timeout after ${timeoutMs}ms` }),
      timeoutMs
    );

    ws.on('open', () => {
      const latencyMs = Date.now() - start;
      clearTimeout(timer);
      grace = setTimeout(() => settle({ ok: true, latencyMs }), REFUSAL_GRACE_MS);
    });
    ws.on('error', err => settle({ ok: false, error: errorMessage(err) || 'WebSocket error' }));
    ws.on('close', (code, reason) => {
      if (code === 1000) {
        settle({ ok: true, latencyMs: Date.now() - start });
        return;
      }
      const detail = reason.toString();
      settle({ ok: false, error: `Closed with code ${code}${detail ? `: ${detail}` : ''}` });
    });
  });
}

interface HealthEntry {
  url: string;
  expiresAt: number;
  result: Promise<boolean>;
}

// One entry per service. The URL is compared on read, so new admin settings
// take effect at once instead of after the TTL.
const entries = new Map<'stt' | 'tts', HealthEntry>();

/** Whether the service accepts connections. Cached; concurrent callers share a probe. */
export function isVoiceServiceReachable(
  service: 'stt' | 'tts',
  url: string | null
): Promise<boolean> {
  if (!url) return Promise.resolve(false);
  const cached = entries.get(service);
  if (cached && cached.url === url && cached.expiresAt > Date.now()) return cached.result;

  const result = probeWebSocket(url, HEALTH_TIMEOUT_MS).then(probe => {
    if (!probe.ok) {
      // No error text: it can quote the key-bearing URL.
      console.warn(
        `[Voice] ${service.toUpperCase()} service unreachable, voice controls hidden ` +
          '(details: Admin Settings > Test connection)'
      );
    }
    return probe.ok;
  });
  entries.set(service, { url, expiresAt: Date.now() + HEALTH_TTL_MS, result });
  return result;
}

/** Drop the cached result after a live connection failed, so the next read re-probes. */
export function forgetVoiceHealth(service: 'stt' | 'tts'): void {
  entries.delete(service);
}
