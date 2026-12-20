import { PULSAR_TEAM_MCP_SERVERS } from './pulsarTeamMcp.js';

/**
 * Internal MCP server definitions, keyed by the `__internal__*` URL sentinel
 * used in BUILTIN_MCP_SERVERS. Kept as a sibling map (NOT extra fields on the
 * builtin entries) because builtin defs are spread into runtime server objects
 * that are persisted to the DB and returned over REST.
 *
 * - `path`: Express mount path of the MCP endpoint (see api/src/index.ts) —
 *   explicit per entry, not derivable from the url slug (e.g. aws_s3 → /api/s3).
 * - `agentContext`: true for servers whose tools resolve per-agent credentials
 *   (OAuth tokens / API keys); mcpManager must call them through a per-agent
 *   connection carrying X-Agent-Id. The others use the global connection.
 *
 * Adding a new internal MCP = one entry here (plus the route mount in index.ts).
 */
export const INTERNAL_MCP_SERVERS = new Map<string, { path: string; agentContext: boolean }>([
  ['__internal__onedrive', { path: '/api/onedrive/mcp', agentContext: true }],
  // Local Folder bridge — agentContext:true so X-Agent-Id flows; the connector
  // resolves it to agent.ownerId and proxies to that user's desktop app.
  ['__internal__local_folder', { path: '/api/local-folder/mcp', agentContext: true }],
  // Code Index — agentContext:true so X-Agent-Id flows: ensure_indexed mirrors
  // the calling agent's project (runner workspaces are not on the API host,
  // see services/codeIndexMirror.ts). Without it every "/projects/…" call fails
  // with "outside allowed roots".
  ['__internal__code_index', { path: '/api/code-index/mcp', agentContext: true }],
  // Legacy alias kept for configs that still reference the dashed form.
  ['__internal__code-index', { path: '/api/code-index/mcp', agentContext: true }],
  ['__internal__gandi_dns', { path: '/api/gandi-dns/mcp', agentContext: false }],
  ['__internal__swarm_api', { path: '/api/swarm-api/mcp', agentContext: false }],
  // The Pulsar Gateway is agentContext:true so X-Agent-Id / X-Board-Id always
  // flow — its task tools and dynamic MCP proxy resolve the calling agent/board.
  ['__internal__pulsar_gateway', { path: '/api/pulsar-gateway/mcp', agentContext: true }],
  ['__internal__gmail', { path: '/api/gmail/mcp', agentContext: true }],
  ['__internal__outlook', { path: '/api/outlook/mcp', agentContext: true }],
  ['__internal__gdrive', { path: '/api/gdrive/mcp', agentContext: true }],
  ['__internal__slack', { path: '/api/slack/mcp', agentContext: true }],
  ['__internal__jira', { path: '/api/jira/mcp', agentContext: true }],
  ['__internal__wordpress', { path: '/api/wordpress/mcp', agentContext: true }],
  ['__internal__github', { path: '/api/github/mcp', agentContext: true }],
  ['__internal__aws_s3', { path: '/api/s3/mcp', agentContext: false }],
  ['__internal__auto_learn', { path: '/api/auto-learn/mcp', agentContext: false }],
  ['__internal__browser', { path: '/api/browser/mcp', agentContext: false }],
  ['__internal__auth_browser', { path: '/api/auth-browser/mcp', agentContext: true }],
  // agentContext:true — the tool reports on the calling agent's own prompt.
  ['__internal__prompt_inspector', { path: '/api/prompt-inspector/mcp', agentContext: true }],
]);

export const BUILTIN_MCP_SERVERS = [
  ...PULSAR_TEAM_MCP_SERVERS,
  {
    id: 'mcp-auth-browser',
    name: 'Authenticated Browser',
    url: '__internal__auth_browser',
    description:
      'Read and interact with websites using isolated cluster browser sessions explicitly shared by the user: click, fill forms and upload task files or HTTPS files. Login stays with the user.',
    icon: '🔐',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-pulsarcd-read',
    name: 'PulsarCD Read',
    url: process.env.MCP_ENDPOINT || 'http://swarm-manager:8000/ai/mcp',
    description: 'PulsarCD Read — logs, containers, hosts, stacks, action status (lecture seule)',
    icon: '📊',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-pulsarcd-actions',
    name: 'PulsarCD Actions',
    url: process.env.MCP_ACTIONS_ENDPOINT || 'http://swarm-manager:8000/ai/actions/mcp',
    description: 'PulsarCD Actions — build, test et deploy de stacks Docker Swarm',
    icon: '🚀',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-office',
    name: 'Office Documents',
    // External-URL server (like PulsarCD) — the office-engine sidecar/service.
    // Speaks Streamable HTTP MCP at /mcp; mcpClient.connect reaches it directly.
    url: (process.env.OFFICE_SERVICE_URL || 'http://office-service:8000') + '/mcp',
    description:
      'Office Documents — read, edit, generate and convert Word/Excel/PowerPoint/PDF (markitdown + python-docx/openpyxl/python-pptx/PyMuPDF + LibreOffice). Works for any configured LLM.',
    icon: '📄',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-local-folder',
    name: 'Local Folder',
    url: '__internal__local_folder',
    description:
      "Local Folder — read, edit and generate files in a folder on the user's own machine via the PulsarTeam desktop app. Files never leave the machine. Same office tools as Office Documents, plus list/read/write/search. Requires the desktop app to be open with a folder shared.",
    icon: '📁',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-onedrive',
    name: 'OneDrive',
    url: '__internal__onedrive',
    description:
      'Microsoft OneDrive — browse, search, read, upload, and manage files via Microsoft Graph',
    icon: '☁️',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-code-index',
    name: 'Code Index',
    url: '__internal__code_index',
    description: 'Local code indexing, symbol lookup, file outlines, and semantic code search',
    icon: '🧠',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-gandi-dns',
    name: 'Gandi DNS',
    url: '__internal__gandi_dns',
    description:
      'Gandi LiveDNS — create, update, delete DNS records (A, AAAA, CNAME, MX, TXT…) on your domains',
    icon: '🌐',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-prompt-inspector',
    name: 'Prompt Inspector',
    url: '__internal__prompt_inspector',
    description:
      'Size of your own system prompt — characters and estimated tokens per section, per plugin and per MCP server, plus what costs context outside it (native tool schemas, list_mcps)',
    icon: '📏',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-swarm-api',
    name: 'Swarm API',
    url: '__internal__swarm_api',
    description:
      'Swarm management — list agents, check agent status, list boards (with repos in use), add and update tasks (move between columns and/or mark finished with a summary via update_task, with optional repo or storage targeting)',
    icon: '👥',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-pulsar-gateway',
    name: 'Pulsar Gateway',
    url: '__internal__pulsar_gateway',
    description:
      'The single always-on MCP for CLI runner agents — move and/or finish your current task with one tool (update_task) and dynamically discover + invoke every other MCP available to you or your board (list_mcps, call_mcp_tool)',
    icon: '🛠️',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-gdrive',
    name: 'Google Drive',
    url: '__internal__gdrive',
    description:
      'Google Drive — browse, search, read, upload, share, and manage files (per-agent OAuth)',
    icon: '🗂️',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-gmail',
    name: 'Gmail',
    url: '__internal__gmail',
    description:
      'Gmail — read, search, send, reply, draft emails and manage labels via Gmail API (per-agent OAuth)',
    icon: '📧',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-outlook',
    name: 'Outlook',
    url: '__internal__outlook',
    description:
      'Microsoft Outlook — read, search, send, reply, draft emails, manage folders/flags and attachments via Microsoft Graph (per-agent OAuth, shared Microsoft credentials)',
    icon: '📨',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-slack',
    name: 'Slack',
    url: '__internal__slack',
    description:
      'Slack — list channels, read/send messages, reply in threads, list users, add reactions (per-agent OAuth)',
    icon: '💬',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-jira',
    name: 'Jira',
    url: '__internal__jira',
    description:
      'Jira — search issues, create/update issues, manage sprints, boards, comments, and transitions (per-agent API key)',
    icon: '🎫',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-wordpress',
    name: 'WordPress',
    url: '__internal__wordpress',
    description:
      'WordPress — list/create/update/publish/delete posts and pages, upload media from disk, manage categories and tags (per-agent or per-board Application Password)',
    icon: '📝',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-github',
    name: 'GitHub',
    url: '__internal__github',
    description:
      'GitHub — repos, issues, PRs, branches, commits, workflows, code search (per-agent OAuth)',
    icon: '🐙',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-aws-s3',
    name: 'AWS S3',
    url: '__internal__aws_s3',
    description:
      'Amazon S3 — list buckets, browse/read/upload/delete objects, presigned URLs, copy objects',
    icon: '🪣',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-auto-learn',
    name: 'Auto Learn',
    url: '__internal__auto_learn',
    description:
      'Auto Learn — shared skill library where agents can create, search, update and reuse learned knowledge',
    icon: '🎓',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
  {
    id: 'mcp-browser',
    name: 'Web Browser',
    url: '__internal__browser',
    description: 'Web Browser — search, crawl and extract web content',
    icon: '🌍',
    apiKey: '',
    builtin: true,
    enabled: true,
  },
];
