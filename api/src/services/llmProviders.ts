import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { claudeRateLimiter } from './rateLimiter.js';
import { readSecret } from '../secrets.js';
import { runnerServiceUrl, resolveRunnerService } from './execution/runnerRegistry.js';
import { isCliRunner } from './runners.js';
import { toAnthropicTools, type NativeToolCall } from './nativeTools.js';
import {
  anthropicSystemBlocks,
  anthropicUsage,
  openAICachedTokens,
  withHistoryBreakpoint,
} from './promptCache.js';

// Helper: returns { temperature } object if temperature is set, or empty object to omit it
function tempParam(options: { temperature?: number | null }): { temperature?: number } {
  return options.temperature != null ? { temperature: options.temperature } : {};
}

// ─── Image / multimodal helpers ─────────────────────────────────────────────
// Messages may carry an optional `images` array (base64 data-URLs).
// These helpers convert plain messages into the provider-specific multimodal
// content format when images are present.

interface ChatImage {
  data: string; // base64 encoded image data (no data-URL prefix)
  mediaType: string; // e.g. "image/png", "image/jpeg"
}

/** Build Claude content array: [{type:'text',...}, {type:'image',...}] */
function buildClaudeContent(text: string, images?: ChatImage[]): any {
  if (!images || images.length === 0) return text;
  const parts: any[] = [];
  for (const img of images) {
    parts.push({
      type: 'image',
      source: { type: 'base64', media_type: img.mediaType, data: img.data },
    });
  }
  if (text) parts.push({ type: 'text', text });
  return parts;
}

/** Build OpenAI content array: [{type:'text',...}, {type:'image_url',...}] */
function buildOpenAIContent(text: string, images?: ChatImage[]): any {
  if (!images || images.length === 0) return text;
  const parts: any[] = [];
  for (const img of images) {
    parts.push({
      type: 'image_url',
      image_url: { url: `data:${img.mediaType};base64,${img.data}` },
    });
  }
  if (text) parts.push({ type: 'text', text });
  return parts;
}

/**
 * Map plain chat messages to the OpenAI chat-completions shape, preserving the
 * role and converting multimodal `images` into OpenAI content parts. Shared by
 * every OpenAI-compatible provider (Ollama, vLLM, Mistral) and the Responses
 * API input builders. Callers that need role remapping (e.g. OpenAI reasoning
 * models' system→developer) map roles themselves and don't use this helper.
 */
function mapOpenAIMessages(messages: any[]): any[] {
  return messages.map(m => {
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.toolCallId,
        content: m.content,
      };
    }

    const message: any = {
      role: m.role,
      content: buildOpenAIContent(m.content || '', m.images),
    };
    if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      message.tool_calls = m.toolCalls.map((call: NativeToolCall) => ({
        id: call.id,
        type: 'function',
        function: {
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        },
      }));
      if (!m.content) message.content = null;
    }
    return message;
  });
}

function mapResponsesInput(messages: any[]): any[] {
  return messages
    .filter(m => m.role !== 'system')
    .flatMap(m => {
      if (m.role === 'tool') {
        return [{ type: 'function_call_output', call_id: m.toolCallId, output: m.content }];
      }
      if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
        const text = m.content ? [{ role: 'assistant', content: m.content }] : [];
        return [
          ...text,
          ...m.toolCalls.map((call: NativeToolCall) => ({
            type: 'function_call',
            call_id: call.id,
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          })),
        ];
      }
      return [{ role: m.role, content: buildOpenAIContent(m.content || '', m.images) }];
    });
}

function responseToolCalls(response: any): NativeToolCall[] {
  if (!Array.isArray(response?.output)) return [];
  return response.output
    .filter((item: any) => item?.type === 'function_call')
    .map((item: any, index: number) => {
      const parsed = parseNativeArguments(item.arguments || '{}');
      return {
        id: item.call_id || item.id || `call_${index}`,
        name: item.name,
        ...parsed,
      };
    });
}

function toResponsesTools(tools: any[]): any[] {
  return tools.map(({ function: fn }) => ({
    type: 'function',
    name: fn.name,
    description: fn.description,
    parameters: fn.parameters,
  }));
}

interface ContentEvent {
  type: 'text' | 'thinking';
  text: string;
}

/**
 * Mistral can switch from strings to text/thinking blocks within one response.
 * Normalize at the provider boundary so chat accumulation never coerces objects
 * to "[object Object]". Non-text blocks (references, images, etc.) are ignored.
 */
function* contentEvents(
  content: unknown,
  type: ContentEvent['type'] = 'text'
): Generator<ContentEvent> {
  if (typeof content === 'string') {
    if (content) yield { type, text: content };
  } else if (Array.isArray(content)) {
    for (const part of content) yield* contentEvents(part, type);
  } else if (content && typeof content === 'object') {
    const part = content as Record<string, unknown>;
    if (part.type === 'text' && typeof part.text === 'string') {
      if (part.text) yield { type, text: part.text };
    } else if (part.type === 'thinking') {
      yield* contentEvents(part.thinking, 'thinking');
    }
  }
}

function contentText(content: unknown): string {
  return Array.from(contentEvents(content))
    .filter(event => event.type === 'text')
    .map(event => event.text)
    .join('');
}

// ─── OpenAI-compatible stream consumption ───────────────────────────────────
// Shared chunk-consumption loop for any OpenAI-compatible streaming response
// (OpenAI chat completions, vLLM, Mistral). Yields {type:'text'} from
// delta.content, {type:'thinking'} from delta.reasoning_content, captures
// finish_reason, and emits a single {type:'done'} when the usage-only chunk
// arrives. `mapDone` lets a provider customize the done event (vLLM forwards
// costUsd inside usage and runnerSessionId at the top level).

interface StreamDone {
  usage: { inputTokens: number; outputTokens: number; [k: string]: any };
  runnerSessionId?: string;
}

interface NativeToolCallBuffer {
  id?: string;
  type?: string;
  function: {
    name?: string;
    arguments: string;
  };
}

/** `{ cacheReadTokens }` when the provider reported cached prompt tokens. */
function cachedTokensField(usage: unknown): { cacheReadTokens?: number } {
  const cached = openAICachedTokens(usage);
  return cached > 0 ? { cacheReadTokens: cached } : {};
}

function defaultMapDone(usage: any): StreamDone {
  return {
    usage: {
      inputTokens: usage?.prompt_tokens || 0,
      outputTokens: usage?.completion_tokens || 0,
      ...cachedTokensField(usage),
    },
  };
}

function applyNativeToolCallDelta(buffers: NativeToolCallBuffer[], deltas: any[]): void {
  for (const delta of deltas) {
    const index = typeof delta?.index === 'number' ? delta.index : buffers.length;
    const current =
      buffers[index] ||
      (buffers[index] = {
        function: { arguments: '' },
      });
    if (typeof delta.id === 'string') current.id = delta.id;
    if (typeof delta.type === 'string') current.type = delta.type;
    if (delta.function && typeof delta.function === 'object') {
      if (typeof delta.function.name === 'string') current.function.name = delta.function.name;
      if (typeof delta.function.arguments === 'string') {
        current.function.arguments += delta.function.arguments;
      }
    }
  }
}

function parseNativeArguments(raw: string): { arguments: Record<string, unknown>; error?: string } {
  try {
    const parsed = JSON.parse(raw || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { arguments: parsed };
    }
    return { arguments: {}, error: 'Tool arguments must be a JSON object.' };
  } catch {
    return { arguments: {}, error: `Invalid JSON tool arguments: ${raw.slice(0, 300)}` };
  }
}

function nativeToolCallsFromBuffers(toolCalls: NativeToolCallBuffer[]): NativeToolCall[] {
  return toolCalls
    .filter(call => call.function.name)
    .map((call, index) => {
      const parsed = parseNativeArguments(call.function.arguments || '{}');
      return {
        id: call.id || `call_${index}`,
        name: call.function.name!,
        ...parsed,
      };
    });
}

function messageNativeToolCalls(toolCalls: any): NativeToolCall[] {
  if (!Array.isArray(toolCalls)) return [];
  return nativeToolCallsFromBuffers(
    toolCalls.map(call => ({
      id: typeof call?.id === 'string' ? call.id : undefined,
      type: typeof call?.type === 'string' ? call.type : undefined,
      function: {
        name: typeof call?.function?.name === 'string' ? call.function.name : undefined,
        arguments: typeof call?.function?.arguments === 'string' ? call.function.arguments : '{}',
      },
    }))
  );
}

async function* consumeOpenAIStream(
  stream: AsyncIterable<any>,
  signal: AbortSignal | undefined,
  mapDone: (usage: any) => StreamDone = defaultMapDone
): AsyncGenerator<any> {
  let finishReason: string | null = null;
  const nativeToolCalls: NativeToolCallBuffer[] = [];
  let nativeToolCallsFlushed = false;
  const flushNativeToolCalls = function* (): Generator<any> {
    if (nativeToolCallsFlushed || nativeToolCalls.length === 0) return;
    const toolCalls = nativeToolCallsFromBuffers(nativeToolCalls);
    if (toolCalls.length > 0) {
      yield { type: 'tool_calls', toolCalls };
    }
    nativeToolCallsFlushed = true;
  };
  for await (const chunk of stream) {
    if (signal?.aborted) throw new Error('Agent stopped by user');
    const choice = chunk.choices?.[0];
    yield* contentEvents(choice?.delta?.content);
    // Reasoning models: emit thinking tokens separately
    const reasoningText = choice?.delta?.reasoning_content || choice?.delta?.reasoning;
    yield* contentEvents(reasoningText, 'thinking');
    if (Array.isArray(choice?.delta?.tool_calls)) {
      applyNativeToolCallDelta(nativeToolCalls, choice.delta.tool_calls);
    }
    if (choice?.finish_reason) {
      finishReason = choice.finish_reason;
      if (finishReason === 'tool_calls') {
        yield* flushNativeToolCalls();
      }
    }
    if (chunk.usage) {
      yield* flushNativeToolCalls();
      const { usage, runnerSessionId } = mapDone(chunk.usage);
      const doneEvent: any = { type: 'done', finishReason: finishReason || 'stop', usage };
      if (typeof runnerSessionId === 'string' && runnerSessionId) {
        doneEvent.runnerSessionId = runnerSessionId;
      }
      yield doneEvent;
    }
  }
  yield* flushNativeToolCalls();
}

// ─── Ollama Provider ────────────────────────────────────────────────────────
// Retry helper for Ollama fetch calls — handles transient 'fetch failed'
// or HTTP 503 when Ollama is busy with another request.
const OLLAMA_MAX_RETRIES = 4;
const OLLAMA_BASE_DELAY_MS = 2000;
// Timeout for the initial Ollama fetch (connect + first byte).  Prompt eval
// on large contexts can take a while, so be generous here.
const OLLAMA_CONNECT_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
// Idle timeout between SSE chunks during streaming.  If no data arrives for
// this long, the stream is considered dead (GPU hang, OOM, etc.).
const OLLAMA_STREAM_IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

/**
 * @param {string} url
 * @param {RequestInit} options
 * @param {number} maxRetries
 * @param {AbortSignal|null} externalSignal — caller-provided signal (e.g. user stop)
 */
async function ollamaFetchWithRetry(
  url: string,
  options: RequestInit,
  maxRetries: number = OLLAMA_MAX_RETRIES,
  externalSignal: AbortSignal | null = null
): Promise<Response> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // Use a connect timeout for the initial fetch (generous for large prompt eval).
    // This only covers getting the response headers — streaming body is handled
    // separately with an idle-per-chunk timeout in chatStream.
    const timeoutSignal = AbortSignal.timeout(OLLAMA_CONNECT_TIMEOUT_MS);
    const combinedSignal = externalSignal
      ? AbortSignal.any([externalSignal, timeoutSignal])
      : timeoutSignal;

    try {
      const res = await fetch(url, { ...options, signal: combinedSignal });
      // Ollama returns 503 when busy — retry
      if (res.status === 503 && attempt < maxRetries) {
        const delay = OLLAMA_BASE_DELAY_MS * Math.pow(2, attempt);
        console.log(`⚠️  [Ollama] 503 busy — retry ${attempt + 1}/${maxRetries} in ${delay}ms`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      return res;
    } catch (err: any) {
      // If the caller explicitly aborted, propagate immediately (no retry)
      if (externalSignal?.aborted) throw err;
      // Transient network / timeout errors — retry
      if (attempt < maxRetries) {
        const delay = OLLAMA_BASE_DELAY_MS * Math.pow(2, attempt);
        console.log(
          `⚠️  [Ollama] ${err.message} — retry ${attempt + 1}/${maxRetries} in ${delay}ms`
        );
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      throw err;
    }
  }
  // Should never be reached, but TypeScript requires a return
  throw new Error('ollamaFetchWithRetry: exhausted retries');
}
export class OllamaProvider {
  baseUrl: string;
  model: string;
  _pulling: Promise<void> | null;

  constructor(baseUrl: string, model: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.model = model;
    this._pulling = null;
  }

  /**
   * Pull the model from Ollama if it's not already available locally.
   * Called automatically on 404 errors.
   */
  async _pullModel(): Promise<void> {
    if (this._pulling) return this._pulling;
    console.log(`📥 [Ollama] Model "${this.model}" not found locally — pulling...`);
    this._pulling = (async () => {
      try {
        const res = await fetch(`${this.baseUrl}/api/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: this.model, stream: false }),
        });
        if (!res.ok) {
          const text = await res.text();
          throw new Error(`Pull failed (${res.status}): ${text}`);
        }
        await res.json();
        console.log(`✅ [Ollama] Model "${this.model}" pulled successfully`);
      } catch (err: any) {
        console.error(`❌ [Ollama] Failed to pull model "${this.model}": ${err.message}`);
        throw err;
      } finally {
        this._pulling = null;
      }
    })();
    return this._pulling;
  }

  // Build the OpenAI-compatible request body. `stream` toggles SSE vs single
  // response. num_ctx uses a truthiness check (NOT ??) because contextLength===0
  // is a real "use the default" value elsewhere in the codebase.
  private _buildBody(messages: any[], options: any, stream: boolean): any {
    return {
      model: this.model,
      messages: mapOpenAIMessages(messages),
      ...tempParam(options),
      max_tokens: options.maxTokens ?? 4096,
      stream,
      ...(Array.isArray(options.tools) && options.tools.length > 0
        ? { tools: options.tools, tool_choice: 'auto' }
        : {}),
      // Pass num_ctx via Ollama-specific extension
      options: { num_ctx: options.contextLength || 8192 },
    };
  }

  // POST to /v1/chat/completions with the 404 → auto-pull → retry recovery.
  private async _completionsRequest(body: any, signal: AbortSignal | null): Promise<Response> {
    const doFetch = () =>
      ollamaFetchWithRetry(
        `${this.baseUrl}/v1/chat/completions`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        OLLAMA_MAX_RETRIES,
        signal
      );

    let res = await doFetch();
    // Auto-pull model on 404 and retry
    if (res.status === 404) {
      await this._pullModel();
      res = await doFetch();
    }
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Ollama error ${res.status}: ${text}`);
    }
    return res;
  }

  async chat(messages: any[], options: any = {}): Promise<any> {
    const body = this._buildBody(messages, options, false);
    const res = await this._completionsRequest(body, options.signal || null);

    const data = await res.json();
    const choice = data.choices?.[0];
    return {
      content: contentText(choice?.message?.content),
      toolCalls: messageNativeToolCalls(choice?.message?.tool_calls),
      model: this.model,
      provider: 'ollama',
      usage: {
        inputTokens: data.usage?.prompt_tokens || 0,
        outputTokens: data.usage?.completion_tokens || 0,
      },
    };
  }

  async *chatStream(messages: any[], options: any = {}): AsyncGenerator<any> {
    const body = this._buildBody(messages, options, true);
    const res = await this._completionsRequest(body, options.signal || null);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let finishReason: string | null = null;
    const nativeToolCalls: NativeToolCallBuffer[] = [];
    let nativeToolCallsFlushed = false;
    const flushNativeToolCalls = function* (): Generator<any> {
      if (nativeToolCallsFlushed || nativeToolCalls.length === 0) return;
      const toolCalls = nativeToolCallsFromBuffers(nativeToolCalls);
      if (toolCalls.length > 0) yield { type: 'tool_calls', toolCalls };
      nativeToolCallsFlushed = true;
    };

    // Per-chunk idle timeout: if no data arrives for OLLAMA_STREAM_IDLE_TIMEOUT_MS,
    // we consider the stream dead.  The timer resets on every chunk received.
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let idleReject: ((err: Error) => void) | null = null;
    const resetIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (idleReject)
          idleReject(new Error('Ollama stream idle timeout — no data received for 5 minutes'));
      }, OLLAMA_STREAM_IDLE_TIMEOUT_MS);
    };
    const clearIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
    };

    try {
      while (true) {
        // Race reader.read() against the idle timeout
        resetIdleTimer();
        const readPromise = reader.read();
        const idlePromise = new Promise<never>((_, reject) => {
          idleReject = reject;
        });
        const { done, value } = await Promise.race([readPromise, idlePromise]);
        if (done) break;

        // Also check user abort
        if (options.signal?.aborted) {
          throw new Error('Agent stopped by user');
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data: ')) continue;
          const payload = trimmed.slice(6);
          if (payload === '[DONE]') {
            yield* flushNativeToolCalls();
            yield {
              type: 'done',
              finishReason: finishReason || 'stop',
              usage: {
                inputTokens: totalInputTokens,
                outputTokens: totalOutputTokens,
              },
            };
            continue;
          }
          try {
            const data = JSON.parse(payload);
            const choice = data.choices?.[0];
            yield* contentEvents(choice?.delta?.content);
            // Reasoning models: emit thinking tokens separately
            yield* contentEvents(
              choice?.delta?.reasoning_content || choice?.delta?.reasoning,
              'thinking'
            );
            if (Array.isArray(choice?.delta?.tool_calls)) {
              applyNativeToolCallDelta(nativeToolCalls, choice.delta.tool_calls);
            }
            // Capture finish_reason (last chunk usually has it)
            if (choice?.finish_reason) {
              finishReason = choice.finish_reason;
              if (finishReason === 'tool_calls') yield* flushNativeToolCalls();
            }
            // Ollama may include usage in the last chunk
            if (data.usage) {
              totalInputTokens = data.usage.prompt_tokens || 0;
              totalOutputTokens = data.usage.completion_tokens || 0;
            }
          } catch (e) {
            // skip malformed SSE lines
          }
        }
      }
      yield* flushNativeToolCalls();
    } finally {
      clearIdleTimer();
    }
  }

  async ping(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) });
      return res.ok;
    } catch {
      return false;
    }
  }
}

// ─── Claude Provider ────────────────────────────────────────────────────────
export class ClaudeProvider {
  client: Anthropic;
  model: string;
  rateLimiter: any;

  constructor(apiKey: string, model?: string) {
    this.client = new Anthropic({ apiKey });
    this.model = model || 'claude-sonnet-4-20250514';
    this.rateLimiter = claudeRateLimiter;
  }

  _mapMessages(messages: any[]): any[] {
    return (
      messages
        .filter(m => m.role !== 'system')
        // Anthropic rejects a message whose content is empty ("all messages must
        // have non-empty content"), which a tool-only assistant turn produces.
        // One such row in the replayed history 400s every subsequent turn, so
        // drop it here — _sanitizeMessages below re-establishes alternation.
        .filter(m => m.content || m.images?.length > 0 || m.toolCalls?.length > 0)
        .map(m => {
          if (m.role === 'tool') {
            return {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: m.toolCallId,
                  content: m.content,
                  ...(m.toolError ? { is_error: true } : {}),
                },
              ],
            };
          }

          if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
            const content = buildClaudeContent(m.content || '', m.images);
            const blocks = Array.isArray(content)
              ? content
              : content
                ? [{ type: 'text', text: content }]
                : [];
            for (const call of m.toolCalls as NativeToolCall[]) {
              blocks.push({
                type: 'tool_use',
                id: call.id,
                name: call.name,
                input: call.arguments,
              });
            }
            return { role: 'assistant', content: blocks };
          }

          return {
            role: m.role === 'user' ? 'user' : 'assistant',
            content: buildClaudeContent(m.content || '', m.images),
          };
        })
    );
  }

  /**
   * Request parameters shared by chat() and chatStream(). The system prompt is
   * sent as blocks with a cache breakpoint after its stable prefix (the system
   * message's `cachePrefixLength`, set by sendMessage), and a second breakpoint
   * closes the conversation so the next turn of the loop reads it from cache.
   * See promptCache.ts.
   */
  _buildParams(messages: any[], options: any = {}): Anthropic.MessageCreateParamsNonStreaming {
    const systemMsg = messages.find(m => m.role === 'system');
    // Ensure messages alternate correctly
    const sanitized = this._sanitizeMessages(this._mapMessages(messages));
    // A one-shot call (a single user message, no marked system prefix) would
    // pay the cache-write premium for a prefix nobody reads again.
    const cacheHistory =
      options.promptCache !== false &&
      (sanitized.length > 1 || typeof systemMsg?.cachePrefixLength === 'number');
    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model: this.model,
      max_tokens: options.maxTokens || 4096,
      ...tempParam(options),
      messages: cacheHistory ? withHistoryBreakpoint(sanitized) : sanitized,
      ...(options.reasoningEffort ? { output_config: { effort: options.reasoningEffort } } : {}),
    };
    if (systemMsg?.content) {
      params.system =
        options.promptCache === false
          ? systemMsg.content
          : anthropicSystemBlocks(systemMsg.content, systemMsg.cachePrefixLength);
    }
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      params.tools = toAnthropicTools(options.tools);
    }
    return params;
  }

  async chat(messages: any[], options: any = {}): Promise<any> {
    const params = this._buildParams(messages, options);

    const response = await this.rateLimiter.schedule(() => this.client.messages.create(params));

    return {
      content: response.content
        .filter((c: any) => c.type === 'text')
        .map((c: any) => c.text)
        .join(''),
      toolCalls: response.content
        .filter((c: any) => c.type === 'tool_use')
        .map((c: any) => ({ id: c.id, name: c.name, arguments: c.input || {} })),
      model: this.model,
      provider: 'claude',
      usage: anthropicUsage(response.usage),
    };
  }

  async *chatStream(messages: any[], options: any = {}): AsyncGenerator<any> {
    // messages.stream() sets `stream: true` itself.
    const params = this._buildParams(messages, options);

    const streamOpts: any = {};
    if (options.signal) streamOpts.signal = options.signal;

    const stream = this.client.messages.stream(params, streamOpts);

    for await (const event of stream) {
      if (options.signal?.aborted) {
        stream.abort();
        throw new Error('Agent stopped by user');
      }
      if (event.type === 'content_block_delta') {
        if ((event.delta as any)?.type === 'thinking_delta' && (event.delta as any)?.thinking) {
          yield { type: 'thinking', text: (event.delta as any).thinking };
        } else if ((event.delta as any)?.text) {
          yield { type: 'text', text: (event.delta as any).text };
        }
      }
    }

    const finalMessage = await stream.finalMessage();
    const toolCalls = finalMessage.content
      .filter((c: any) => c.type === 'tool_use')
      .map((c: any) => ({ id: c.id, name: c.name, arguments: c.input || {} }));
    if (toolCalls.length > 0) yield { type: 'tool_calls', toolCalls };
    yield {
      type: 'done',
      finishReason: finalMessage.stop_reason === 'max_tokens' ? 'length' : 'stop',
      usage: anthropicUsage(finalMessage.usage),
    };
  }

  async ping(): Promise<boolean> {
    try {
      // Simple validation - try a minimal request
      const response = await this.rateLimiter.schedule(() =>
        this.client.messages.create({
          model: this.model,
          max_tokens: 10,
          messages: [{ role: 'user', content: 'ping' }],
        })
      );
      return !!response;
    } catch {
      return false;
    }
  }

  _sanitizeMessages(messages: any[]): any[] {
    if (messages.length === 0) return [{ role: 'user', content: 'Hello' }];

    const result: any[] = [];
    let lastRole: string | null = null;

    for (const msg of messages) {
      if (msg.role === lastRole) {
        const prev = result[result.length - 1];
        if (msg.images?.length > 0) {
          prev.images = [...(prev.images || []), ...msg.images];
        }
        if (Array.isArray(prev.content) || Array.isArray(msg.content)) {
          const previousBlocks = Array.isArray(prev.content)
            ? prev.content
            : prev.content
              ? [{ type: 'text', text: prev.content }]
              : [];
          const nextBlocks = Array.isArray(msg.content)
            ? msg.content
            : msg.content
              ? [{ type: 'text', text: msg.content }]
              : [];
          prev.content = [...previousBlocks, ...nextBlocks];
        } else {
          prev.content += '\\n' + msg.content;
        }
      } else {
        result.push({ ...msg });
        lastRole = msg.role;
      }
    }

    // Ensure first message is from user
    if (result[0]?.role !== 'user') {
      result.unshift({ role: 'user', content: '(continue)' });
    }

    return result;
  }
}

// ─── OpenAI Provider ────────────────────────────────────────────────────────
// Completion-only models (legacy, use /v1/completions endpoint)
const OPENAI_COMPLETION_MODELS = [
  'gpt-3.5-turbo-instruct',
  'davinci-002',
  'babbage-002',
  'text-davinci-003',
  'text-davinci-002',
  'text-curie-001',
  'text-babbage-001',
  'text-ada-001',
];

// Reasoning models: no temperature support, use 'developer' role instead of 'system'
const OPENAI_REASONING_PREFIXES = ['o1', 'o3', 'o4'];

function isOpenAIReasoningModel(model: string): boolean {
  return OPENAI_REASONING_PREFIXES.some(p => model.startsWith(p));
}

export class OpenAIProvider {
  client: OpenAI;
  model: string;
  isCompletionModel: boolean;
  isReasoningModel: boolean;
  useResponsesAPI: boolean;

  constructor(apiKey: string, model?: string) {
    this.client = new OpenAI({ apiKey });
    this.model = model || 'gpt-4o';
    this.isCompletionModel = OPENAI_COMPLETION_MODELS.some(m => this.model.startsWith(m));
    this.isReasoningModel = isOpenAIReasoningModel(this.model);
    // Set to true on 404 to permanently switch to the Responses API for this instance
    this.useResponsesAPI = false;
  }

  _isReasoning(options: any = {}): boolean {
    return this.isReasoningModel || options.isReasoning || false;
  }

  _mapMessages(messages: any[], options: any = {}): any[] {
    const reasoning = this._isReasoning(options);
    return mapOpenAIMessages(messages).map(m => ({
      ...m,
      role: reasoning && m.role === 'system' ? 'developer' : m.role,
    }));
  }

  async chat(messages: any[], options: any = {}): Promise<any> {
    if (this.isCompletionModel) {
      return this._completionChat(messages, options);
    }
    if (this.useResponsesAPI) {
      return this._responsesChat(messages, options);
    }
    try {
      return await this._chatCompletion(messages, options);
    } catch (err: any) {
      if (err.status === 404) {
        this.useResponsesAPI = true;
        return this._responsesChat(messages, options);
      }
      throw err;
    }
  }

  async _chatCompletion(messages: any[], options: any = {}): Promise<any> {
    const reasoning = this._isReasoning(options);
    const params: any = {
      model: this.model,
      messages: this._mapMessages(messages, options),
      max_completion_tokens: options.maxTokens || 4096,
      ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
    };
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      params.tools = options.tools;
      params.tool_choice = 'auto';
    }
    if (!reasoning && options.temperature != null) {
      params.temperature = options.temperature;
    }

    const response = await this.client.chat.completions.create(params);

    return {
      content: contentText(response.choices[0]?.message?.content),
      toolCalls: messageNativeToolCalls(response.choices[0]?.message?.tool_calls),
      model: this.model,
      provider: 'openai',
      usage: {
        inputTokens: response.usage?.prompt_tokens || 0,
        outputTokens: response.usage?.completion_tokens || 0,
        ...cachedTokensField(response.usage),
      },
    };
  }

  async _responsesChat(messages: any[], options: any = {}): Promise<any> {
    const systemMsg = messages.find((m: any) => m.role === 'system');
    const input = mapResponsesInput(messages);

    const params: any = {
      model: this.model,
      input,
      max_output_tokens: options.maxTokens || 4096,
      ...(options.reasoningEffort ? { reasoning: { effort: options.reasoningEffort } } : {}),
    };
    if (systemMsg) {
      params.instructions = systemMsg.content;
    }
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      params.tools = toResponsesTools(options.tools);
    }
    if (!this._isReasoning(options)) {
      if (options.temperature != null) params.temperature = options.temperature;
    }

    const response = await (this.client as any).responses.create(params);

    return {
      content: response.output_text || '',
      toolCalls: responseToolCalls(response),
      model: this.model,
      provider: 'openai',
      usage: {
        inputTokens: response.usage?.input_tokens || 0,
        outputTokens: response.usage?.output_tokens || 0,
        ...cachedTokensField(response.usage),
      },
    };
  }

  async _completionChat(messages: any[], options: any = {}): Promise<any> {
    // Convert messages to a single prompt for completion models
    const prompt =
      messages
        .map(m => {
          if (m.role === 'system') return `System: ${m.content}`;
          if (m.role === 'user') return `Human: ${m.content}`;
          return `Assistant: ${m.content}`;
        })
        .join('\\n\\n') + '\\n\\nAssistant:';

    const response = await this.client.completions.create({
      model: this.model,
      prompt,
      ...tempParam(options),
      max_tokens: options.maxTokens || 4096,
    });

    return {
      content: response.choices[0]?.text?.trim() || '',
      model: this.model,
      provider: 'openai',
      usage: {
        inputTokens: response.usage?.prompt_tokens || 0,
        outputTokens: response.usage?.completion_tokens || 0,
      },
    };
  }

  async *chatStream(messages: any[], options: any = {}): AsyncGenerator<any> {
    const systemMsg = messages.find(m => m.role === 'system');
    console.log(
      `🔌 [OpenAI] chatStream model=${this.model} | messages=${messages.length} | systemPrompt=${systemMsg ? systemMsg.content.length + ' chars' : 'NONE'} | useResponsesAPI=${this.useResponsesAPI} | isReasoning=${this._isReasoning(options)}`
    );
    if (this.isCompletionModel) {
      yield* this._completionStream(messages, options);
      return;
    }
    if (this.useResponsesAPI) {
      yield* this._responsesChatStream(messages, options);
      return;
    }
    try {
      yield* this._chatCompletionStream(messages, options);
    } catch (err: any) {
      if (err.status === 404) {
        console.log(
          `🔌 [OpenAI] Chat Completions 404 for ${this.model} — switching to Responses API`
        );
        this.useResponsesAPI = true;
        yield* this._responsesChatStream(messages, options);
      } else {
        throw err;
      }
    }
  }

  async *_chatCompletionStream(messages: any[], options: any = {}): AsyncGenerator<any> {
    const reasoning = this._isReasoning(options);
    const params: any = {
      model: this.model,
      messages: this._mapMessages(messages, options),
      max_completion_tokens: options.maxTokens || 4096,
      ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      params.tools = options.tools;
      params.tool_choice = 'auto';
    }
    if (!reasoning) {
      if (options.temperature != null) params.temperature = options.temperature;
    }

    const requestOpts: any = {};
    if (options.signal) requestOpts.signal = options.signal;

    const stream = await this.client.chat.completions.create(params, requestOpts);

    yield* consumeOpenAIStream(stream as any, options.signal);
  }

  async *_responsesChatStream(messages: any[], options: any = {}): AsyncGenerator<any> {
    const systemMsg = messages.find((m: any) => m.role === 'system');
    const input = mapResponsesInput(messages);

    const params: any = {
      model: this.model,
      input,
      max_output_tokens: options.maxTokens || 4096,
      ...(options.reasoningEffort ? { reasoning: { effort: options.reasoningEffort } } : {}),
      stream: true,
    };
    if (systemMsg) {
      params.instructions = systemMsg.content;
    }
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      params.tools = toResponsesTools(options.tools);
    }
    if (!this._isReasoning(options)) {
      if (options.temperature != null) params.temperature = options.temperature;
    }

    const requestOpts: any = {};
    if (options.signal) requestOpts.signal = options.signal;

    const stream = await (this.client as any).responses.create(params, requestOpts);

    for await (const event of stream) {
      if (options.signal?.aborted) throw new Error('Agent stopped by user');
      if ((event as any).type === 'response.output_text.delta') {
        yield { type: 'text', text: (event as any).delta };
      }
      // Reasoning models: emit thinking tokens from reasoning summary
      if ((event as any).type === 'response.reasoning_summary_text.delta') {
        yield { type: 'thinking', text: (event as any).delta };
      }
      if ((event as any).type === 'response.completed') {
        const response = (event as any).response;
        const toolCalls = responseToolCalls(response);
        if (toolCalls.length > 0) yield { type: 'tool_calls', toolCalls };
        const status = response?.status;
        yield {
          type: 'done',
          finishReason: status === 'incomplete' ? 'length' : 'stop',
          usage: {
            inputTokens: response?.usage?.input_tokens || 0,
            outputTokens: response?.usage?.output_tokens || 0,
            ...cachedTokensField(response?.usage),
          },
        };
      }
    }
  }

  async *_completionStream(messages: any[], options: any = {}): AsyncGenerator<any> {
    // Convert messages to a single prompt for completion models
    const prompt =
      messages
        .map(m => {
          if (m.role === 'system') return `System: ${m.content}`;
          if (m.role === 'user') return `Human: ${m.content}`;
          return `Assistant: ${m.content}`;
        })
        .join('\\n\\n') + '\\n\\nAssistant:';

    const stream = await this.client.completions.create({
      model: this.model,
      prompt,
      ...tempParam(options),
      max_tokens: options.maxTokens || 4096,
      stream: true,
    });

    let totalTokens = 0;
    for await (const chunk of stream as any) {
      const text = chunk.choices[0]?.text;
      if (text) {
        yield { type: 'text', text };
        totalTokens++;
      }
    }

    yield {
      type: 'done',
      finishReason: 'stop',
      usage: { inputTokens: 0, outputTokens: totalTokens },
    };
  }

  async ping(): Promise<boolean> {
    try {
      if (this.isCompletionModel) {
        const response = await this.client.completions.create({
          model: this.model,
          prompt: 'ping',
          max_tokens: 5,
        });
        return !!response;
      }
      if (this.useResponsesAPI) {
        const response = await (this.client as any).responses.create({
          model: this.model,
          input: 'ping',
          max_output_tokens: 5,
        });
        return !!response;
      }
      const params: any = {
        model: this.model,
        max_completion_tokens: 5,
        messages: [{ role: 'user', content: 'ping' }],
      };
      if (!this.isReasoningModel) {
        params.temperature = 0;
      }
      const response = await this.client.chat.completions.create(params);
      return !!response;
    } catch (err: any) {
      if (err.status === 404 && !this.useResponsesAPI) {
        this.useResponsesAPI = true;
        try {
          const response = await (this.client as any).responses.create({
            model: this.model,
            input: 'ping',
            max_output_tokens: 5,
          });
          return !!response;
        } catch {
          return false;
        }
      }
      return false;
    }
  }
}

// ─── vLLM Provider (OpenAI-compatible) ──────────────────────────────────────
export class VLLMProvider {
  baseUrl: string;
  model: string;
  agentId: string | null;
  ownerId: string | null;
  client: OpenAI;
  // Reported as `provider` in chat() responses; subclasses (e.g. Mistral)
  // override it while reusing the identical OpenAI-compatible request wiring.
  providerName = 'vllm';

  constructor(
    baseUrl: string,
    model: string,
    apiKey: string,
    agentId: string | null = null,
    ownerId: string | null = null,
    permissions: any = null,
    llmConfig: any = null
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.model = model;
    this.agentId = agentId;
    this.ownerId = ownerId;
    const clientOpts: any = {
      apiKey: apiKey || 'dummy',
      baseURL: `${this.baseUrl}/v1`,
    };
    const headers: Record<string, string> = {};
    if (agentId) headers['X-Agent-Id'] = agentId;
    if (ownerId) headers['X-Owner-Id'] = ownerId;
    if (permissions) headers['X-Agent-Permissions'] = JSON.stringify(permissions);
    // Forward the per-agent LLM config so CLI-backed runner-services
    // (opencode, openclaw, ...) can configure the wrapped CLI with the
    // user-selected provider/model/apiKey instead of the static RUNNER_MODEL.
    if (llmConfig && typeof llmConfig === 'object') {
      const minimal: Record<string, any> = {};
      if (llmConfig.provider) minimal.provider = llmConfig.provider;
      if (llmConfig.model) minimal.model = llmConfig.model;
      if (llmConfig.apiKey) minimal.apiKey = llmConfig.apiKey;
      if (llmConfig.endpoint) minimal.endpoint = llmConfig.endpoint;
      if (llmConfig.reasoningEffort) minimal.reasoningEffort = llmConfig.reasoningEffort;
      if (Object.keys(minimal).length) headers['X-LLM-Config'] = JSON.stringify(minimal);
    } else if (agentId && llmConfig === null) {
      headers['X-LLM-Config'] = 'null';
    }
    if (Object.keys(headers).length) clientOpts.defaultHeaders = headers;
    this.client = new OpenAI(clientOpts);
  }

  async chat(messages: any[], options: any = {}): Promise<any> {
    const params: any = {
      model: this.model,
      messages: mapOpenAIMessages(messages),
      ...tempParam(options),
      ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
      max_tokens: options.maxTokens || 4096,
    };
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      params.tools = options.tools;
      params.tool_choice = 'auto';
    }

    const requestOpts: any = {};
    if (options.taskId) requestOpts.headers = { 'X-Task-Id': options.taskId };

    const response = await this.client.chat.completions.create(params, requestOpts);

    const promptTokens = response.usage?.prompt_tokens || 0;
    const completionTokens = response.usage?.completion_tokens || 0;
    const totalTokens = response.usage?.total_tokens || 0;
    const usage: any = {
      inputTokens: promptTokens || totalTokens,
      outputTokens: completionTokens,
    };
    // Forward cost_usd extension (e.g. from coder-service / Claude Paid Plan)
    if ((response.usage as any)?.cost_usd != null) {
      usage.costUsd = (response.usage as any).cost_usd;
    }

    return {
      content: contentText(response.choices[0]?.message?.content),
      toolCalls: messageNativeToolCalls(response.choices[0]?.message?.tool_calls),
      model: this.model,
      provider: this.providerName,
      usage,
    };
  }

  async *chatStream(messages: any[], options: any = {}): AsyncGenerator<any> {
    const params: any = {
      model: this.model,
      messages: mapOpenAIMessages(messages),
      ...tempParam(options),
      ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
      max_tokens: options.maxTokens || 4096,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      params.tools = options.tools;
      params.tool_choice = 'auto';
    }

    const requestOpts: any = {};
    if (options.signal) requestOpts.signal = options.signal;
    const perRequestHeaders: Record<string, string> = {};
    if (options.taskId) perRequestHeaders['X-Task-Id'] = options.taskId;
    if (options.runnerSessionId) perRequestHeaders['X-Runner-Session-Id'] = options.runnerSessionId;
    if (Object.keys(perRequestHeaders).length) {
      requestOpts.headers = { ...requestOpts.headers, ...perRequestHeaders };
    }

    const stream = await this.client.chat.completions.create(params, requestOpts);

    yield* consumeOpenAIStream(stream as any, options.signal, (u: any) => {
      const promptTokens = u.prompt_tokens || 0;
      const completionTokens = u.completion_tokens || 0;
      const totalTokens = u.total_tokens || 0;
      // coder-service now sends proper prompt_tokens (input) and completion_tokens (output).
      // Fallback to total_tokens if prompt_tokens is missing (legacy compatibility).
      const usage: any = {
        inputTokens: promptTokens || totalTokens,
        outputTokens: completionTokens,
      };
      // Forward cost_usd extension (e.g. from coder-service / Claude Paid Plan)
      if (u.cost_usd != null) {
        usage.costUsd = u.cost_usd;
      }
      // Runner-service returns the CLI session UUID it ended up using
      // (may differ from the hint we sent if --resume failed and the
      // runner had to mint a fresh session).
      const runnerSessionId = u.runner_session_id;
      return { usage, runnerSessionId };
    });
  }

  async ping(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/v1/models`, { signal: AbortSignal.timeout(5000) });
      return res.ok;
    } catch {
      return false;
    }
  }
}

// ─── Mistral AI Provider ────────────────────────────────────────────────────
// Mistral speaks the same OpenAI-compatible protocol as vLLM, so it reuses
// VLLMProvider's chat/chatStream wiring wholesale — differing only in the
// fixed baseURL, default model, provider name, and an authenticated ping
// (Mistral's /v1/models requires the API key, unlike an unauthenticated vLLM).
// Mistral takes no agent/owner headers, which VLLMProvider treats as optional.
export class MistralProvider extends VLLMProvider {
  constructor(apiKey: string, model?: string) {
    super('https://api.mistral.ai', model || 'mistral-large-latest', apiKey);
    this.providerName = 'mistral';
  }

  async ping(): Promise<boolean> {
    try {
      const response = await this.client.models.list();
      return !!response;
    } catch {
      return false;
    }
  }
}

// ─── Provider Factory ───────────────────────────────────────────────────────
// CLI-runner providers — when agent.runner is set to a CLI runner (opencode,
// openclaw, hermes, codex, claudecode), the LLM chat is routed through that
// runner-service instead of the provider's API directly. The runner CLI
// receives the user-selected LLM config via X-LLM-Config and uses it to call
// the appropriate vendor (Anthropic / OpenAI / Mistral / ...). They share the
// exact same VLLMProvider wiring, differing only in the service URL — resolved
// from the runner registry. ('sandbox' and 'claude-paid' are excluded: sandbox
// is execution-only and claude-paid has bespoke model/llmConfig handling.)
//
// The CLI-runner identity is the single source of truth in runners.ts
// (isCliRunner — includes the deprecated 'coder' alias and lowercases), and the
// service URL is resolved via the registry (resolveRunnerService maps
// 'coder' → 'claudecode').

export function createProvider(config: any): any {
  if (config.provider === 'decision' || config.llmConfig?.provider === 'decision') {
    throw new Error('Decision models are only available in board decision actions, not agent chat');
  }
  const cliServiceType = resolveRunnerService(config.provider);
  if (isCliRunner({ runner: config.provider }) && cliServiceType) {
    return new VLLMProvider(
      runnerServiceUrl(cliServiceType, config.runnerNode),
      config.model,
      readSecret('CODER_API_KEY'),
      config.agentId || null,
      config.ownerId || null,
      config.permissions || null,
      config.llmConfig || null
    );
  }
  switch (config.provider) {
    case 'ollama':
      return new OllamaProvider(config.endpoint || 'http://localhost:11434', config.model);
    // 'anthropic' is the id the LLM-config UI stores; 'claude' is the legacy id.
    case 'anthropic':
    case 'claude':
      return new ClaudeProvider(config.apiKey, config.model);
    case 'openai':
      return new OpenAIProvider(config.apiKey, config.model);
    case 'vllm':
      return new VLLMProvider(
        config.endpoint || 'http://localhost:8000',
        config.model,
        config.apiKey || ''
      );
    case 'claude-paid':
      // Shares the claudecode runner URL but defaults the model and never
      // forwards llmConfig (the paid plan is pinned to its own model).
      return new VLLMProvider(
        runnerServiceUrl('claudecode', config.runnerNode),
        config.model || 'claude-sonnet-4-20250514',
        readSecret('CODER_API_KEY'),
        config.agentId || null,
        config.ownerId || null,
        config.permissions || null,
        config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : null
      );
    case 'mistral':
      return new MistralProvider(config.apiKey, config.model);
    default:
      throw new Error(`Unknown provider: ${config.provider}`);
  }
}
