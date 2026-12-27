// ── The API documentation, generated from what the server actually runs ─────
//
// Served as an OpenAPI 3.1 document (routes/apiDocs.ts) that the UI renders in
// the API keys modal and offers for download.
//
// Nothing that can drift is written by hand here:
//
//   • request bodies are `z.toJSONSchema` of the zod schemas the routes
//     validate with (`createTaskFieldsSchema`);
//   • the tool catalogue of each MCP surface is the `tools/list` answer of a
//     REAL server instance, obtained over an in-memory MCP transport — exactly
//     what a client holding a key would receive;
//   • the task response lists `TASK_VIEW_KEYS`, the keys `taskView` returns.
//
// What IS prose — which key opens which surface, the error vocabulary, the
// transport notes — sits next to the mounts it describes and is pinned by
// services/__tests__/apiDocs.test.ts against the route inventory.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AgentManager } from './agentManager/index.js';
import type { MCPManager } from './mcpManager.js';
import type { SkillManager } from './skillManager.js';
import { createAdminMcpServer } from './mcp/adminMcp.js';
import { createManagementMcpServer } from './mcp/managementMcp.js';
import { createInsertMcpServer } from './mcp/insertMcp.js';
import { BROWSER_KEY_RATE_LIMIT_PER_MINUTE, createBrowserMcpServer } from './browserMcp.js';
import { createTaskFieldsSchema } from './mcp/taskInsertion.js';
import { TASK_VIEW_KEYS } from './mcp/taskOperations.js';
import { INSERT_RATE_LIMIT_PER_MINUTE } from '../routes/insertApi.js';
import { LLM_KEY_RATE_LIMIT_PER_MINUTE, chatCompletionRequestSchema } from './llmCompletion.js';
import { CONVERSATION_RETRY_AFTER_S, conversationRequestSchema } from './llmConversation.js';

/** One tool as `tools/list` publishes it. */
export interface DocumentedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

type JsonObject = Record<string, unknown>;

/**
 * JSON Schema for a zod schema, as an OpenAPI 3.1 component. `io: 'input'`
 * documents what a caller SENDS (defaults optional), and the `$schema` marker
 * is dropped because OpenAPI 3.1 already fixes the dialect.
 */
function bodySchema(schema: z.ZodType): JsonObject {
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as JsonObject;
  delete json.$schema;
  return json;
}

/** Ask a real MCP server for its catalogue, the way a remote client would. */
export async function listServerTools(server: McpServer): Promise<DocumentedTool[]> {
  const client = new Client({ name: 'pulsarteam-api-docs', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const { tools } = await client.listTools();
    return tools
      .map(t => ({
        name: t.name,
        description: t.description ?? '',
        inputSchema: t.inputSchema as JsonObject,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

/**
 * Stand-in identity used ONLY to instantiate the servers for `tools/list`.
 * Listing tools runs no handler, so it never reads or writes anything as this
 * actor; it exists because the factories bind every tool to an actor.
 */
const DOCS_ACTOR = { userId: '', username: 'api-docs', role: 'basic', csrf: '' };
const DOCS_BOARD_ID = '00000000-0000-4000-8000-000000000000';

// ── Schemas shared by several operations ────────────────────────────────────

const nullable = (type: string, description: string) => ({
  type: [type, 'null'],
  description,
});

/** Types for `TASK_VIEW_KEYS`. A key missing here is a test failure. */
export const TASK_VIEW_PROPERTIES: Record<(typeof TASK_VIEW_KEYS)[number], JsonObject> = {
  id: { type: 'string', format: 'uuid', description: 'Task id.' },
  title: nullable('string', 'Short title, when set.'),
  text: { type: 'string', description: 'Task description.' },
  status: { type: 'string', description: 'Workflow column id.' },
  boardId: nullable('string', 'Board the task lives on.'),
  agentId: nullable('string', 'Owning agent — null for board-level tasks.'),
  assignee: nullable('string', 'Agent the task is delegated to.'),
  project: nullable('string', "Board project's name, inherited from the board."),
  taskType: nullable('string', 'Free-form task type (bug, feature…).'),
  priority: {
    type: ['string', 'null'],
    enum: ['low', 'medium', 'high', 'urgent', null],
    description: 'Priority.',
  },
  dueDate: nullable('string', 'Deadline, ISO date or timestamp.'),
  isManual: nullable('boolean', 'True when the workflow must not run agents on it.'),
  repoFullName: nullable('string', 'Target repository, "owner/repo".'),
  repoProvider: nullable('string', 'Repository provider (github…).'),
  secondaryRepos: { type: ['array', 'null'], description: 'Extra repositories cloned alongside.' },
  runnerHardware: {
    type: ['object', 'null'],
    description:
      'Requested CPU and GPU for the next run. Apple Silicon CPUs require Apple Silicon GPUs.',
  },
  runnerNode: nullable(
    'string',
    'Swarm hostname selected for the next task run. Null uses the default runner.'
  ),
  storagePath: nullable('string', 'Target storage location.'),
  storageProvider: nullable('string', 'Storage provider (onedrive…).'),
  createdAt: nullable('string', 'Creation timestamp.'),
  updatedAt: nullable('string', 'Last update timestamp.'),
  startedAt: nullable('string', 'When execution started.'),
  completedAt: nullable('string', 'When the task was completed.'),
  executionStatus: nullable('string', 'Execution state (running, stopped, error…).'),
  actionRunning: nullable('boolean', 'True while a workflow action runs on it.'),
  actionRunningAgentId: nullable('string', 'Agent running that action.'),
  actionRunningMode: nullable('string', 'Mode of that action (decide, refine…).'),
  error: nullable('string', 'Last execution error.'),
  errorFromStatus: nullable('string', 'Column the task was in when it failed.'),
  isTemplate: nullable('boolean', 'True for a recurring rule (never on a created task).'),
  templateId: nullable('string', 'Recurring rule this task is a run of.'),
  occurrenceSeq: nullable('integer', 'Run number within its rule.'),
  recurrence: { type: ['object', 'null'], description: 'Recurrence configuration (rules only).' },
  dependencies: {
    type: ['array', 'null'],
    description:
      'Tasks this one waits for: `{ taskId, requiredStatus, appliesTo }`. `appliesTo` null blocks in every column.',
  },
  commits: { type: ['array', 'null'], description: 'Linked commits.' },
  storageChanges: {
    type: ['array', 'null'],
    description: 'Google Drive / OneDrive items written by agents while running the task.',
  },
  comments: {
    type: ['array', 'null'],
    description:
      'Comment thread, separate from the `text` description: `{ id, author, authorType (agent|user|system), authorId, text, at }`, oldest first.',
  },
  trustLevel: {
    type: ['string', 'null'],
    enum: ['untrusted', 'approved', null],
    description:
      'null: written inside the tenant. `untrusted`: created through an insert key — no agent works on it until a human approves it. `approved`: external and approved; it still runs under a restricted security profile.',
  },
  securityFlags: {
    type: ['array', 'null'],
    description:
      'Prompt-injection signals detected when the external text arrived: `{ code, severity, label, excerpt }`. Signals, not verdicts.',
  },
};

const errorSchema = {
  type: 'object',
  required: ['error'],
  properties: { error: { type: 'string' } },
};

/**
 * `response_format` of a chat completion. Its zod field is `unknown` — read
 * leniently by parseResponseFormat, an unknown type being ignored — so what
 * it takes is spelled out here.
 */
const responseFormatSchema = {
  description:
    'Opt-in JSON answer. `json_object`: the answer is a JSON object. `json_schema`: a JSON document conforming to `json_schema.schema` (JSON Schema up to 64 KB, validated server-side under a time limit). The agent is told so; its answer is returned without a surrounding code fence. An answer that is not valid JSON — or, with `strict: true`, not of the schema — is handed back to the agent once with the error, then refused with `502 invalid_json_output`. `text`, no field, or another type: free-form answer.',
  oneOf: [
    {
      type: 'object',
      title: 'Text',
      required: ['type'],
      properties: { type: { const: 'text' } },
    },
    {
      type: 'object',
      title: 'JSON object',
      required: ['type'],
      properties: { type: { const: 'json_object' } },
    },
    {
      type: 'object',
      title: 'JSON schema',
      required: ['type', 'json_schema'],
      properties: {
        type: { const: 'json_schema' },
        json_schema: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            description: { type: 'string' },
            schema: {
              type: 'object',
              description:
                'The JSON Schema the answer conforms to. One that does not compile answers `400`.',
            },
            strict: {
              type: 'boolean',
              description:
                '`true`: an answer off the schema is refused. Otherwise it is returned as long as it is JSON.',
            },
          },
        },
      },
    },
  ],
};

/** The chat completion body, `response_format` documented in full. */
function chatCompletionRequestDoc(): JsonObject {
  const json = bodySchema(chatCompletionRequestSchema);
  const properties = json.properties as JsonObject;
  properties.response_format = responseFormatSchema;
  return json;
}

/** OpenAI's error envelope, used by the /api/llm surface. */
const openAiErrorSchema = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        type: { type: 'string', examples: ['invalid_request_error', 'rate_limit_error'] },
        param: { type: ['string', 'null'] },
        code: { type: ['string', 'null'], examples: ['model_not_found', 'agent_busy'] },
      },
    },
  },
};

/** OpenAI's `chat.completion` object. */
const chatCompletionSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    object: { const: 'chat.completion' },
    created: { type: 'integer' },
    model: { type: 'string' },
    choices: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer' },
          message: {
            type: 'object',
            properties: {
              role: { const: 'assistant' },
              content: { type: 'string', description: 'Content of the answer file.' },
            },
          },
          finish_reason: { const: 'stop' },
        },
      },
    },
    usage: {
      type: 'object',
      description: 'Estimated (≈4 characters per token).',
      properties: {
        prompt_tokens: { type: 'integer' },
        completion_tokens: { type: 'integer' },
        total_tokens: { type: 'integer' },
      },
    },
  },
};

/** One page a web_search conversation reports. */
const consultedPageSchema = {
  type: 'object',
  required: ['url', 'title'],
  properties: {
    url: { type: 'string', description: 'http(s) URL of the page.' },
    title: { type: 'string', description: 'Title from the same tool result, else "".' },
  },
};

/** Mistral's `conversation.response` object. */
const conversationResponseSchema = {
  type: 'object',
  required: ['object', 'conversation_id', 'outputs', 'usage'],
  properties: {
    object: { const: 'conversation.response' },
    conversation_id: {
      type: 'string',
      description: '`conv_` + 32 hex characters, new for every request (nothing is stored).',
    },
    outputs: {
      type: 'array',
      description:
        'The `tool.execution` entries (with `web_search` only), one per Web Browser tool call in call order, then the `message.output` entry.',
      items: {
        oneOf: [
          {
            type: 'object',
            required: ['object', 'type', 'name', 'arguments', 'info'],
            properties: {
              object: { const: 'entry' },
              type: { const: 'tool.execution' },
              name: { const: 'web_search' },
              arguments: {
                type: 'string',
                description: 'The search query, as JSON: `{"query": …}`.',
              },
              info: {
                type: 'object',
                properties: {
                  result: {
                    type: 'array',
                    description:
                      'Pages this call consulted. Each URL is reported once per response, 100 pages at most in all.',
                    items: { $ref: '#/components/schemas/ConsultedPage' },
                  },
                },
              },
            },
          },
          {
            type: 'object',
            required: ['object', 'type', 'role', 'content'],
            properties: {
              object: { const: 'entry' },
              type: { const: 'message.output' },
              role: { const: 'assistant' },
              content: { type: 'string', description: 'Content of the answer file.' },
            },
          },
        ],
      },
    },
    usage: {
      type: 'object',
      description: 'Estimated (≈4 characters per token).',
      properties: {
        prompt_tokens: { type: 'integer' },
        completion_tokens: { type: 'integer' },
        total_tokens: { type: 'integer' },
      },
    },
  },
};

const validationErrorSchema = {
  type: 'object',
  required: ['error', 'details'],
  properties: {
    error: { const: 'Validation failed' },
    details: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Offending field, dot-separated.' },
          message: { type: 'string' },
          code: { type: 'string' },
        },
      },
    },
  },
};

const jsonRpcRequestSchema = {
  type: 'object',
  required: ['jsonrpc', 'id', 'method'],
  properties: {
    jsonrpc: { const: '2.0' },
    id: { type: ['string', 'integer'] },
    method: {
      type: 'string',
      examples: ['initialize', 'tools/list', 'tools/call'],
    },
    params: { type: 'object' },
  },
};

const errorResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
});

/** The authentication failures every key-guarded operation shares. */
const keyErrors = {
  '401': { $ref: '#/components/responses/MissingKey' },
  '403': { $ref: '#/components/responses/KeyRefused' },
  '503': { $ref: '#/components/responses/AuthUnavailable' },
};

// ── The surfaces ────────────────────────────────────────────────────────────

/** Which key opens which MCP mount. Pinned against src/index.ts by the tests. */
export const MCP_SURFACES = [
  {
    path: '/api/mcp/insert',
    scope: 'insert',
    security: 'insertKey',
    title: 'Insert MCP',
    summary: "Create tasks on the key's board",
    description:
      'Two tools: `get_board` (name and columns the key may write to) and `create_task`. The board comes from the key and is never an argument; no task can be read, moved or deleted. Tasks are created `untrusted`: no agent works on them until a human approves them.',
  },
  {
    path: '/api/mcp/browser',
    scope: 'browser',
    security: 'browserKey',
    title: 'Browser MCP',
    summary: 'Search and read the web',
    description:
      'The web browser tools agents use: search, crawl one or several pages, list links, extract structured data with the configured LLM. Pages behind an anti-bot challenge (Cloudflare…) are retried through FlareSolverr. Only public URLs are fetched — private, loopback and internal addresses are refused. No tenant data is read or written. ' +
      `Rate limit: ${BROWSER_KEY_RATE_LIMIT_PER_MINUTE} requests/minute per key.`,
  },
  {
    path: '/api/mcp/management',
    scope: 'management',
    security: 'managementKey',
    title: 'Management MCP',
    summary: 'File, move, delegate, run and close tasks',
    description:
      'Every tool is bounded by the boards the key owner can reach (own + shared). No agent, board, project or workflow mutation. Also opened by an `admin` key.',
  },
  {
    path: '/api/mcp/admin',
    scope: 'admin',
    security: 'adminKey',
    title: 'Admin MCP',
    summary:
      'Create tasks and configure agents, boards, projects, workflows, shares and social previews',
    description:
      'Use `create_task` with `board_id` and `task` to file unassigned work on a board the key owner can edit. Use Management for delegation and execution. ' +
      '`admin` is a tool set, not a role: every tool stays bounded by what the key owner can already administer in the UI, and instance-wide tools (`list_users`) re-check the owner role. Board workflows support `decision_model` actions: an admin-configured System One / Jev model chooses among explicit destination columns using criteria and a confidence threshold, with optional low-confidence fallback. It never runs agent tools; invalid responses stop the workflow.',
  },
] as const;

export interface ApiDocsManagers {
  agentManager: AgentManager;
  mcpManager: MCPManager;
  skillManager: SkillManager;
}

/** Build the whole OpenAPI document. Pure apart from the in-memory tools/list. */
export async function buildOpenApiDocument(managers: ApiDocsManagers): Promise<JsonObject> {
  const { agentManager, mcpManager, skillManager } = managers;
  const [insertTools, browserTools, managementTools, adminTools] = await Promise.all([
    listServerTools(
      createInsertMcpServer(agentManager, DOCS_ACTOR, {
        apiKeyId: 'api-docs',
        boardId: DOCS_BOARD_ID,
      })
    ),
    listServerTools(createBrowserMcpServer()),
    listServerTools(createManagementMcpServer(agentManager, DOCS_ACTOR)),
    listServerTools(createAdminMcpServer(agentManager, mcpManager, skillManager, DOCS_ACTOR)),
  ]);
  const toolsBySurface: Record<string, DocumentedTool[]> = {
    '/api/mcp/insert': insertTools,
    '/api/mcp/browser': browserTools,
    '/api/mcp/management': managementTools,
    '/api/mcp/admin': adminTools,
  };

  const bearer = (scope: string, text: string) => ({
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'swarm_sk_<64 hex>',
    description: `${scope} key. ${text}`,
  });

  const mcpPaths = Object.fromEntries(
    MCP_SURFACES.map(surface => [
      surface.path,
      {
        post: {
          tags: ['MCP'],
          operationId: `mcp_${surface.scope}`,
          summary: surface.summary,
          description:
            `${surface.description}\n\n` +
            'Streamable HTTP MCP, stateless: every POST carries one JSON-RPC 2.0 message and no session id is issued. ' +
            'Send `Accept: application/json, text/event-stream`; the answer is streamed as a `text/event-stream` whose `data:` line holds the JSON-RPC response. ' +
            'Tool failures are not HTTP errors: they come back as a 200 whose result has `isError: true` and a JSON `{ "error": "…" }` text content. ' +
            'Out-of-scope ids answer "<Resource> not found", exactly like ids that do not exist.',
          security: [{ [surface.security]: [] }],
          'x-api-key-scope': surface.scope,
          'x-mcp-tools': toolsBySurface[surface.path],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/JsonRpcRequest' },
                examples: {
                  list: {
                    summary: 'List the tools',
                    value: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
                  },
                  call: {
                    summary: 'Call a tool',
                    value: {
                      jsonrpc: '2.0',
                      id: 2,
                      method: 'tools/call',
                      params: {
                        name:
                          surface.scope === 'admin'
                            ? 'list_boards'
                            : surface.scope === 'browser'
                              ? 'search_web'
                              : 'create_task',
                        arguments:
                          surface.scope === 'insert'
                            ? { task: 'Customer reports a broken export', priority: 'high' }
                            : surface.scope === 'management'
                              ? { board_id: '<board uuid>', task: 'Prepare the release notes' }
                              : surface.scope === 'browser'
                                ? { query: 'PulsarTeam release notes' }
                                : {},
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'JSON-RPC response, as an event stream.',
              content: { 'text/event-stream': { schema: { type: 'string' } } },
            },
            '405': errorResponse('Anything but POST.'),
            '406': errorResponse(
              'The `Accept` header does not list both application/json and text/event-stream.'
            ),
            ...keyErrors,
          },
        },
      },
    ])
  );

  const openAiError = (description: string) => ({
    description,
    content: { 'application/json': { schema: { $ref: '#/components/schemas/OpenAiError' } } },
  });
  const llmPaths = {
    '/api/llm/v1/models': {
      get: {
        tags: ['LLM'],
        operationId: 'llm_list_models',
        summary: 'List the agents the key can address',
        description:
          'OpenAI `GET /v1/models`: one entry per agent the key owner can edit. `id` is the agent name, to pass as `model`; `agent_id` is its id, accepted as `model` too. The entries are OpenAI-shaped: the Mistral SDK `models.list()` cannot read them — a Mistral client passes the agent name as `model` directly.',
        security: [{ llmKey: [] }],
        'x-api-key-scope': 'llm',
        responses: {
          '200': {
            description: 'The agents, as models.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    object: { const: 'list' },
                    data: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: { type: 'string', description: 'Agent name.' },
                          object: { const: 'model' },
                          created: { type: 'integer' },
                          owned_by: { type: 'string' },
                          agent_id: { type: 'string', description: 'Agent id.' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '429': openAiError(
            `More than ${LLM_KEY_RATE_LIMIT_PER_MINUTE} requests in a minute on this key.`
          ),
          ...keyErrors,
        },
      },
    },
    '/api/llm/v1/chat/completions': {
      post: {
        tags: ['LLM'],
        operationId: 'llm_chat_completion',
        summary: 'Ask an agent, get an OpenAI chat completion',
        description:
          "OpenAI `POST /v1/chat/completions`, answered by the agent named in `model`. The conversation is handed to the agent, which writes its final answer to a file in its workspace; the content of that file is returned as the assistant message (the agent's chat reply is used if no file was written).\n\n" +
          'The agent works with its own LLM, tools, skills and MCP servers, so a request may take minutes. Sampling parameters (`temperature`, `max_tokens`…) are accepted and ignored. Inline `data:` images are passed to the agent; image URLs are not fetched. `usage` is an estimate.\n\n' +
          'With `stream: true` the answer arrives as server-sent `chat.completion.chunk` events — a role chunk, keep-alive comments while the agent works, the whole answer in one chunk, then `[DONE]`.\n\n' +
          '`response_format` (`json_object`, or `json_schema` with a JSON Schema) asks for a JSON answer: it is checked after the turn, handed back to the agent once if it is not valid, then refused with `502 invalid_json_output`.\n\n' +
          `One request at a time per agent: a busy agent answers \`409\`. Rate limit: ${LLM_KEY_RATE_LIMIT_PER_MINUTE} requests/minute per key.`,
        security: [{ llmKey: [] }],
        'x-api-key-scope': 'llm',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ChatCompletionRequest' },
              examples: {
                minimal: {
                  summary: 'One question',
                  value: {
                    model: 'Developer',
                    messages: [{ role: 'user', content: 'Summarize the README of the project.' }],
                  },
                },
                conversation: {
                  summary: 'System prompt and history',
                  value: {
                    model: 'Developer',
                    messages: [
                      { role: 'system', content: 'Answer in French, in three bullet points.' },
                      { role: 'user', content: 'What changed in the last release?' },
                    ],
                  },
                },
                jsonSchema: {
                  summary: 'A JSON answer of a given schema',
                  value: {
                    model: 'Developer',
                    messages: [{ role: 'user', content: 'List the open bugs of the project.' }],
                    response_format: {
                      type: 'json_schema',
                      json_schema: {
                        name: 'bugs',
                        strict: true,
                        schema: {
                          type: 'object',
                          required: ['bugs'],
                          properties: {
                            bugs: { type: 'array', items: { type: 'string' } },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description:
              'The completion (`application/json`), or server-sent events with `stream: true`.',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/ChatCompletion' } },
              'text/event-stream': { schema: { type: 'string' } },
            },
          },
          '400': openAiError(
            'Malformed body, ambiguous agent name, conversation too long, or a `response_format` JSON schema that does not compile.'
          ),
          '404': openAiError('No agent of that name or id that the key owner can edit.'),
          '409': openAiError('The agent is busy or disabled. Retry later.'),
          '429': openAiError(
            `More than ${LLM_KEY_RATE_LIMIT_PER_MINUTE} requests in a minute on this key.`
          ),
          '502': openAiError(
            'The agent failed or returned no answer; or, with `response_format`, no valid JSON even after one correction (`invalid_json_output`).'
          ),
          ...keyErrors,
        },
      },
    },
    '/api/llm/v1/conversations': {
      post: {
        tags: ['LLM'],
        operationId: 'llm_conversation',
        summary: 'Ask an agent, get a Mistral conversation response',
        description:
          'The subset of Mistral `POST /v1/conversations` a Mistral client sends, answered by the agent named in `model` — the same turn as `/v1/chat/completions`: `instructions` is passed like a system message, a string `inputs` as one user message, a list as the conversation (role-less entries such as the `tool.execution` of a previous response are skipped). `completion_args` and `store` are accepted and ignored; nothing is stored, every request is a new conversation. Only `stream: false`. A Mistral SDK is pointed at `server_url = <origin>/api/llm` (it adds `/v1/…` itself).\n\n' +
          '`tools: [{ "type": "web_search" }]` asks the agent to search the web with its Web Browser MCP server, and lists the pages it consulted as `tool.execution` entries before the answer, one per Web Browser tool call (a `search_web` with its query as `arguments`, a page tool with `{}`). Those pages are captured server-side from the agent\'s Web Browser tool calls during the turn — never taken from its answer: every `search_web` result, plus a page crawled (`crawl`, `crawl_many`, `extract`, `get_links`) successfully **only if** its URL came out of an earlier `search_web` of the same turn, so a URL picked up from injected text does not count. A CLI agent (its own web tools escape the capture) or an agent without the Web Browser MCP (agent plugins, board plugins, agent MCP servers) answers `400 web_search_unsupported_for_agent`.\n\n' +
          `One request at a time per agent: a busy or disabled agent answers \`409\` with \`Retry-After: ${CONVERSATION_RETRY_AFTER_S}\`. A turn may take minutes; a CLI agent's turn is cut at 30 minutes (\`LLM_API_TERMINAL_TIMEOUT_MS\`, \`504 timeout\`). Rate limit: ${LLM_KEY_RATE_LIMIT_PER_MINUTE} requests/minute per key.`,
        security: [{ llmKey: [] }],
        'x-api-key-scope': 'llm',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ConversationRequest' },
              examples: {
                minimal: {
                  summary: 'One question',
                  value: {
                    model: 'Developer',
                    inputs: 'Summarize the README of the project.',
                    store: false,
                  },
                },
                webSearch: {
                  summary: 'Answer from the web, with the pages consulted',
                  value: {
                    model: 'Researcher',
                    instructions: 'Answer in French, citing your sources.',
                    inputs: [{ role: 'user', content: 'What is new in Node.js 24?' }],
                    tools: [{ type: 'web_search' }],
                    completion_args: { temperature: 0.3 },
                    store: false,
                    stream: false,
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'The conversation response.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ConversationResponse' },
              },
            },
          },
          '400': openAiError(
            'Malformed body (`invalid_request`), ambiguous agent name, conversation too long, `stream: true` (`stream_not_supported`), a tool other than `web_search` (`tool_not_supported`), or `web_search` for an agent that cannot serve it (`web_search_unsupported_for_agent`).'
          ),
          '404': openAiError('No agent of that name or id that the key owner can edit.'),
          '409': {
            ...openAiError('The agent is busy or disabled. Retry after `Retry-After` seconds.'),
            headers: {
              'Retry-After': {
                description: 'Seconds to wait before retrying (`agent_busy`, `agent_disabled`).',
                schema: { type: 'integer', examples: [CONVERSATION_RETRY_AFTER_S] },
              },
            },
          },
          '429': openAiError(
            `More than ${LLM_KEY_RATE_LIMIT_PER_MINUTE} requests in a minute on this key.`
          ),
          '502': openAiError('The agent failed or returned no answer (`empty_answer`).'),
          '504': openAiError('The agent gave no answer in time (`timeout`).'),
          ...keyErrors,
        },
      },
    },
  };

  return {
    openapi: '3.1.0',
    info: {
      title: 'PulsarTeam API',
      version: '1.0.0',
      description:
        'Key-authenticated API of a PulsarTeam instance.\n\n' +
        'Every request authenticates with `Authorization: Bearer <key>`. Keys are minted, rotated and revoked by each user from the **API keys** dialog, stored as an HMAC and shown in clear exactly once. ' +
        'A key names its owner, never their permissions: the owner is re-read on every request, so a demotion, an unshared board or a deleted account restricts the key on its very next call.\n\n' +
        '| Key | Opens |\n|---|---|\n' +
        '| `insert` | `/api/insert/*`, `/api/mcp/insert` — task creation on the one board it is bound to |\n' +
        '| `browser` | `/api/mcp/browser` — web search and crawling, no tenant data |\n' +
        '| `llm` | `/api/llm/v1/*` — OpenAI-compatible chat completions (and Mistral-compatible conversations) answered by your agents |\n' +
        '| `management` | `/api/mcp/management` |\n' +
        '| `admin` | `/api/mcp/admin` and `/api/mcp/management` |\n\n' +
        'Keys never cross these lines: an `admin` key does not open the insert surface (it has no board) nor the browser or llm ones, and a `browser` or `llm` key opens nothing else.',
    },
    servers: [{ url: '/' }],
    tags: [
      { name: 'Insert', description: 'REST task creation with a board-bound `insert` key.' },
      { name: 'MCP', description: 'Model Context Protocol surfaces for AI clients.' },
      {
        name: 'LLM',
        description:
          'OpenAI-compatible endpoint answered by an agent. Point any OpenAI SDK at `base_url = <origin>/api/llm/v1` with an `llm` key as the API key, and use an agent name as `model`. A Mistral SDK takes `server_url = <origin>/api/llm` — it adds `/v1/…` itself — for `/v1/conversations` and `/v1/chat/completions`; its `models.list()` cannot read `/v1/models`.',
      },
    ],
    paths: {
      '/api/insert/board': {
        get: {
          tags: ['Insert'],
          operationId: 'insert_get_board',
          summary: "Describe the key's board",
          description:
            'Name of the board the key is bound to and the columns the key may write to (all of them unless the key was narrowed) — use a column label or id as `status`. Board metadata only; no task is readable with this key.',
          security: [{ insertKey: [] }],
          'x-api-key-scope': 'insert',
          responses: {
            '200': {
              description: 'The board.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { board: { $ref: '#/components/schemas/InsertBoard' } },
                  },
                },
              },
            },
            '429': { $ref: '#/components/responses/RateLimited' },
            ...keyErrors,
          },
        },
      },
      '/api/insert/tasks': {
        post: {
          tags: ['Insert'],
          operationId: 'insert_create_task',
          summary: "Create a task on the key's board",
          description:
            'Creates one unassigned task. `status` accepts a column label or id among the columns the key may write to, and defaults to the first of them.\n\n' +
            '**The task is created `untrusted`.** Its text was written outside the organisation, so no workflow action and no agent touches it until a person approves it in the UI; invisible characters are removed on arrival and prompt-injection signals are recorded in `securityFlags` for that person. Once approved it still runs under a restricted profile (fresh context, no credentials, no MCP servers, no other agent).\n\n' +
            "Fields not listed are ignored. The board is always the key's own: a `board_id` in the body has no effect.",
          security: [{ insertKey: [] }],
          'x-api-key-scope': 'insert',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CreateTaskInput' },
                examples: {
                  minimal: {
                    summary: 'Minimal',
                    value: { task: 'Call back ACME about invoice 42' },
                  },
                  full: {
                    summary: 'Every field',
                    value: {
                      task: 'The CSV export times out for accounts with more than 10k rows.',
                      title: 'CSV export timeout',
                      priority: 'high',
                      due_date: '2026-10-01',
                      task_type: 'bug',
                      status: 'Backlog',
                      repo_full_name: 'acme/webapp',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description: 'Task created.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['success', 'task'],
                    properties: {
                      success: { const: true },
                      task: { $ref: '#/components/schemas/Task' },
                    },
                  },
                },
              },
            },
            '400': {
              description:
                'Body failed validation (`Validation failed` + `details`), or a value does not fit the board (unknown column, malformed repository).',
              content: {
                'application/json': {
                  schema: {
                    oneOf: [
                      { $ref: '#/components/schemas/ValidationError' },
                      { $ref: '#/components/schemas/Error' },
                    ],
                  },
                },
              },
            },
            '429': { $ref: '#/components/responses/RateLimited' },
            '500': {
              description:
                'Server failure — safe to retry. If the task row was already written, `task_id` names it: check before retrying to avoid a duplicate.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['error'],
                    properties: { error: { type: 'string' }, task_id: { type: 'string' } },
                  },
                },
              },
            },
            ...keyErrors,
          },
        },
      },
      ...mcpPaths,
      ...llmPaths,
    },
    components: {
      securitySchemes: {
        insertKey: bearer(
          'Insert',
          'Bound to one board at mint time, optionally narrowed to some of its columns; creates tasks there and nothing else. Several may exist per board. The owner must still be able to edit the board on every request. Tasks it creates wait for human approval before any agent sees them.'
        ),
        browserKey: bearer(
          'Browser',
          'Opens the web browser tools and nothing of the tenant. Several may exist per user, one per calling service, each revoked on its own.'
        ),
        llmKey: bearer(
          'LLM',
          'Opens the OpenAI-compatible endpoint and nothing else. Addresses any agent its owner can edit, re-checked on every request. Several may exist per user, one per calling service, each revoked on its own.'
        ),
        managementKey: bearer('Management', 'One per user; minting again rotates it.'),
        adminKey: bearer('Admin', 'One per user; also opens the management surface.'),
      },
      schemas: {
        CreateTaskInput: bodySchema(createTaskFieldsSchema),
        Task: {
          type: 'object',
          description: 'Every key is always present; absent values are null.',
          properties: TASK_VIEW_PROPERTIES,
        },
        InsertBoard: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            columns: {
              type: 'array',
              items: {
                type: 'object',
                properties: { id: { type: 'string' }, label: { type: 'string' } },
              },
            },
          },
        },
        Error: errorSchema,
        ValidationError: validationErrorSchema,
        JsonRpcRequest: jsonRpcRequestSchema,
        ChatCompletionRequest: chatCompletionRequestDoc(),
        ChatCompletion: chatCompletionSchema,
        ConversationRequest: bodySchema(conversationRequestSchema),
        ConversationResponse: conversationResponseSchema,
        ConsultedPage: consultedPageSchema,
        OpenAiError: openAiErrorSchema,
      },
      responses: {
        MissingKey: errorResponse('No `Authorization: Bearer <key>` header.'),
        KeyRefused: errorResponse(
          'Unknown or revoked key; a key used outside its surface; owner deleted; or, for an insert key, owner no longer able to edit its board.'
        ),
        AuthUnavailable: errorResponse('Key store unreachable. Retry later — never fails open.'),
        RateLimited: errorResponse(
          `More than ${INSERT_RATE_LIMIT_PER_MINUTE} requests in a minute on this key (or the per-IP ceiling). See the RateLimit-* headers.`
        ),
      },
    },
  };
}

let cached: Promise<JsonObject> | null = null;

/**
 * The document, built once per process — its inputs are code, not data. A
 * failed build is not cached, so a transient error does not stick.
 */
export function getOpenApiDocument(managers: ApiDocsManagers): Promise<JsonObject> {
  if (!cached) {
    cached = buildOpenApiDocument(managers).catch(err => {
      cached = null;
      throw err;
    });
  }
  return cached;
}
