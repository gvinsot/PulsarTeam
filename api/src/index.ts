import express from 'express';
import { startSocialWorker } from './services/social/worker.js';
import { authBrowserSessionRoutes } from './routes/authBrowserSessions.js';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { setCurrentEnvironmentFromHost } from './lib/environment.js';
import { ZodError } from 'zod';
import { formatZodError } from './lib/validate.js';
import { createServer } from 'http';
import { randomUUID } from 'crypto';
import { Server } from 'socket.io';
import { authenticateToken, requireRole } from './middleware/auth.js';
import { readSessionCookie, verifySessionToken } from './middleware/session.js';
import { csrfProtection } from './middleware/csrf.js';
import { authRouter, ensureAdminSeeded } from './routes/authLogin.js';
import { agentRoutes } from './routes/agents.js';
import { templateRoutes } from './routes/templates.js';
import { projectRoutes } from './routes/projects.js';
import { codeIndexRoutes } from './routes/codeIndex.js';
import { setupSocketHandlers } from './ws/socketHandler.js';
import { AgentManager } from './services/agentManager.js';
import { SkillManager } from './services/skillManager.js';
import { ExecutionManager } from './services/execution/index.js';
import { MCPManager } from './services/mcpManager.js';
import { CodeIndexService } from './services/codeIndexService.js';
import { createCodeIndexMcpHandler } from './services/codeIndexMcp.js';
import { createGandiDnsMcpHandler } from './services/gandiDnsMcp.js';
import {
  BROWSER_KEY_RATE_LIMIT_PER_MINUTE,
  createBrowserMcpHandler,
} from './services/browserMcp.js';
import { createAuthBrowserMcpHandler } from './services/authBrowserMcp.js';
import { authBrowserRoutes } from './routes/authBrowser.js';
import { pluginRoutes } from './routes/plugins.js';
import { agentSkillRoutes } from './routes/agentSkills.js';
import { mcpServerRoutes } from './routes/mcpServers.js';
import { remoteMcpPublicRoutes, remoteMcpRoutes } from './routes/remoteMcp.js';
import { realtimeRoutes } from './routes/realtime.js';
import { externalVoiceRoutes } from './routes/externalVoice.js';
import { leaderToolsRoutes } from './routes/leaderTools.js';
import { BUILTIN_SKILLS } from './data/skills.js';
import { readSecret, validateProductionSecrets } from './secrets.js';
import { assertPatchedRuntime, rejectBrotliRequestBodies } from './lib/runtimeSecurity.js';
import {
  buildCorsOptions,
  getCorsOrigins,
  isOriginAllowed,
  logRejectedOrigin,
  validateCorsConfig,
} from './middleware/corsConfig.js';
import { cookieSecurity } from './middleware/cookieSecurity.js';
import { BUILTIN_MCP_SERVERS } from './data/mcpServers.js';
import { initDatabase, getPool } from './services/database.js';
import { onedriveRoutes } from './routes/onedrive.js';
import { microsoftOAuthRedirectRouter } from './routes/microsoftOAuth.js';
import { createOneDriveMcpHandler } from './services/onedriveMcp.js';
import { outlookRoutes } from './routes/outlook.js';
import { createOutlookMcpHandler } from './services/outlookMcp.js';
import { gmailRoutes } from './routes/gmail.js';
import { createGmailMcpHandler } from './services/gmailMcp.js';
import type { RunnerExecBridge } from './services/mcpAttachments.js';
import { gdriveRoutes } from './routes/gdrive.js';
import { googleOAuthRedirectRouter } from './routes/googleOAuth.js';
import { createGdriveMcpHandler } from './services/gdriveMcp.js';
import { slackRoutes, slackOAuthRedirectRouter } from './routes/slack.js';
import { createSlackMcpHandler } from './services/slackMcp.js';
import { createAutoLearnMcpHandler } from './services/autoLearnMcp.js';
import { apiKeyRoutes } from './routes/apiKeys.js';
import { apiDocsRoutes } from './routes/apiDocs.js';
import { insertApiRoutes } from './routes/insertApi.js';
import { llmApiRoutes } from './routes/llmApi.js';
import { settingsRoutes } from './routes/settings.js';
import { createSwarmApiMcpHandler } from './services/swarmApiMcp.js';
import { createPulsarGatewayMcpHandler } from './services/pulsarGatewayMcp.js';
import { ensureApiKeysTable } from './services/apiKeyManager.js';
import { requireApiKeyScope } from './middleware/apiKeyAuth.js';
import { createAdminMcpHandler } from './services/mcp/adminMcp.js';
import { createManagementMcpHandler } from './services/mcp/managementMcp.js';
import { createInsertMcpHandler } from './services/mcp/insertMcp.js';
import { authenticateCoderApiKey } from './middleware/coderApiKeyAuth.js';
import { authenticateDeployControl } from './middleware/deployControlAuth.js';
import { internalClaudeTokenRoutes } from './routes/internalClaudeTokens.js';
import { internalCodexTokenRoutes } from './routes/internalCodexTokens.js';
import { internalRunnerConfigsRoutes } from './routes/internalRunnerConfigs.js';
import { internalRunnerLlmRoutes } from './routes/internalRunnerLlm.js';
import { internalRunnerMcpRoutes } from './routes/internalRunnerMcp.js';
import { internalRunnerInstructionsRoutes } from './routes/internalRunnerInstructions.js';
import { internalRunnerGithubRoutes } from './routes/internalRunnerGithub.js';
import { internalRunnerAzureRoutes } from './routes/internalRunnerAzure.js';
import { internalTokenUsageRoutes } from './routes/internalTokenUsage.js';
import { internalDeployPauseRoutes } from './routes/internalDeployPause.js';
import { codexAuthRoutes } from './routes/codexAuth.js';
import { jiraRoutes } from './routes/jira.js';
import { createJiraMcpHandler } from './services/jiraMcp.js';
import { wordpressRoutes } from './routes/wordpress.js';
import { createWordPressMcpHandler } from './services/wordpressMcp.js';
import { githubRoutes, githubOAuthRedirectRouter } from './routes/github.js';
import { createGitHubMcpHandler } from './services/githubMcp.js';
import { s3Routes } from './routes/s3.js';
import { azureRoutes } from './routes/azure.js';
import { localFolderRoutes } from './routes/localFolder.js';
import { createS3McpHandler } from './services/s3Mcp.js';
import { createLocalFolderMcpHandler } from './services/localFolderMcp.js';
import { createPromptInspectorMcpHandler } from './services/promptInspectorMcp.js';
import budgetRoutes from './routes/budget.js';
import analyticsRoutes from './routes/analytics.js';
import { userRoutes } from './routes/users.js';
import { llmConfigRoutes } from './routes/llmConfigs.js';
import { boardRoutes } from './routes/boards.js';
import { contactRoutes } from './routes/contact.js';
import taskRoutes from './routes/tasks.js';
import { setAgentManager } from './services/userProvisioning.js';
import { setStorageChangeNotifier } from './services/taskStorageChanges.js';
import { emitTaskUpdated } from './services/taskMutations.js';
import { installTerminalProxy } from './routes/terminal.js';
import { installVoiceProxy } from './routes/voiceProxy.js';

const app = express();
const httpServer = createServer(app);

// Trust the first proxy hop (Traefik in swarm, nginx in dev) so req.protocol
// and req.get('host') reflect the public URL the user sees rather than the
// internal container hostname. Required for OAuth: we derive the popup
// redirect_uri from the request, which must match the URI Google/Microsoft
// see in the auth URL — both come from the same browser through the proxy.
app.set('trust proxy', 1);

const corsOrigins = getCorsOrigins();

const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "style-src-elem 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data:",
  "connect-src 'self' wss: ws: https://api.openai.com https://accounts.google.com https://oauth2.googleapis.com https://github.com https://api.github.com https://fonts.googleapis.com https://fonts.gstatic.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join('; ');

const io = new Server(httpServer, {
  cors: buildCorsOptions(corsOrigins),
});

const skillManager = new SkillManager();
// The runner of an agent not bound yet (after a restart, before its first run):
// the same choice bindAgentRunner makes. Defaulting to the sandbox sent the
// CLI-quiet checks and the commit recovery of a CLI agent to a runner that has
// neither its terminal nor its clone. Late-bound: the AgentManager is built
// below, from this ExecutionManager.
let nodeOfAgent: (agentId: string) => string | null | undefined = () => null;
let runnerOfAgent: (agentId: string) => string = () => 'sandbox';
const executionManager = new ExecutionManager({
  claudecodeOptions: {
    baseUrl: process.env.CLAUDECODE_SERVICE_URL || 'http://claudecode-service:8000',
    apiKey: readSecret('CODER_API_KEY'),
  },
  resolveProvider: agentId => runnerOfAgent(agentId),
  resolveNode: agentId => nodeOfAgent(agentId),
});
const mcpManager = new MCPManager();
const codeIndexService = new CodeIndexService();
const agentManager = new AgentManager(
  io,
  skillManager,
  executionManager,
  mcpManager,
  codeIndexService
);
nodeOfAgent = agentId => agentManager.agents.get(agentId)?.runnerNode;
runnerOfAgent = agentId => {
  const agent = agentManager.agents.get(agentId);
  if (!agent) return 'sandbox';
  if (agent.runner) return agent.runner;
  return agentManager.resolveLlmConfig?.(agent)?.managesContext ? 'claudecode' : 'sandbox';
};
setAgentManager(agentManager);
// Drive/OneDrive writes recorded on a task refresh its card and open modal live.
setStorageChangeNotifier(task => emitTaskUpdated(agentManager, task, { emitAgent: false }));
app.set('io', io);
app.set('agentManager', agentManager);

// Mount the terminal WebSocket proxy on the same http.Server. Lives at
// /ws/agents/:id/terminal — separate path from socket.io's /socket.io/*,
// so the two upgrade handlers don't collide. Only intercepts paths that
// match the terminal route; everything else flows on to socket.io.
installTerminalProxy(httpServer, executionManager, agentManager);

// Mount the external-voice WebSocket proxy on the same http.Server. Lives at
// /ws/voice/{stt,tts}/:agentId — a third upgrade listener beside the terminal's
// and socket.io's. Each one returns immediately for a path it does not own, so
// they cohabit; this is what keeps the operator's STT/TTS key on the server
// instead of in every browser (see routes/voiceProxy.ts).
installVoiceProxy(httpServer);

app.use(cors(buildCorsOptions(corsOrigins)));

// Rewrites every outgoing Set-Cookie to carry HttpOnly + SameSite + (in prod)
// Secure. The session cookie already sets those itself (middleware/session.ts);
// this is the guard rail for every other cookie, so neither a future endpoint
// nor a third-party dependency can ship an unprotected one. Mounted before the
// routes so it wraps res.setHeader for every request.
app.use(cookieSecurity());

// Security headers — defense-in-depth when accessed without a reverse proxy.
// Named (rather than an arrow) so it is identifiable in Express's routing
// stack; see services/__tests__/routeInventory.test.ts.
app.use(function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  // OAuth callback pages set their own CSP with a nonce for inline scripts
  const isOAuthCallback = req.path.endsWith('/oauth-redirect');
  if (!isOAuthCallback) {
    res.setHeader('Content-Security-Policy', contentSecurityPolicy);
  }
  next();
});

// Lock this replica's environment on the first public hostname we observe,
// so the workflow engine only picks up tasks tagged for our deployment when
// several replicas share the same database. Internal/healthcheck hosts are
// ignored by setCurrentEnvironmentFromHost.
app.use(function lockEnvironmentFromHost(req, _res, next) {
  setCurrentEnvironmentFromHost(req.hostname);
  next();
});

app.use(rejectBrotliRequestBodies);
// Service-authenticated snapshots have their own bounded parser, before the
// general 1 MB parser. No cookie or user credential grants access here.
app.use('/api/internal/auth-browser-sessions', authBrowserSessionRoutes());
app.use(express.json({ limit: '1mb' }));

// Global API rate limiter — 300 requests per minute per IP
// Authenticated users need headroom for rapid UI actions (bulk task deletion, etc.)
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
});
app.use('/api/', apiLimiter);

// The session lives in an HttpOnly cookie, which the browser attaches to every
// same-site request — including one a third-party page triggered. So every
// state-changing request authenticated that way must echo the session's CSRF
// token in X-CSRF-Token. Bearer-authenticated and unauthenticated requests are
// waved through; see middleware/csrf.ts for why that is safe.
app.use('/api', csrfProtection());

app.use('/api/auth', authRouter);

// User management (admin only)
app.use('/api/users', authenticateToken, requireRole('admin'), userRoutes());

// Public contact form — rate-limited, no auth required
app.use('/api/contact', contactRoutes(agentManager));

// Public OAuth redirect handlers — providers redirect here after consent (no auth needed)
// Gmail and Drive share one OAuth client + one redirect URI; the service is
// encoded in `state` so one dispatcher routes the tokens to the right provider.
app.use('/api/google', googleOAuthRedirectRouter());
app.use('/api/github', githubOAuthRedirectRouter());
app.use('/api/slack', slackOAuthRedirectRouter());
// Microsoft Graph OAuth shares one client across all Microsoft plugins
// (OneDrive, Outlook; Teams/SharePoint in the future). The originating plugin
// is encoded in `state` so a single redirect URI handles all of them.
app.use('/api/microsoft', microsoftOAuthRedirectRouter());

app.use('/api/agents', authenticateToken, agentRoutes(agentManager));
app.use('/api/templates', authenticateToken, templateRoutes());
app.use('/api/projects', authenticateToken, projectRoutes(agentManager, skillManager, mcpManager));
app.use('/api/code-index', authenticateToken, codeIndexRoutes(codeIndexService));
app.use('/api/plugins', authenticateToken, pluginRoutes(skillManager, mcpManager));
app.use('/api/agent-skills', authenticateToken, agentSkillRoutes());
app.use('/api/mcp-servers', authenticateToken, mcpServerRoutes(mcpManager));
app.use('/api/remote-mcp', remoteMcpPublicRoutes(mcpManager));
app.use('/api/remote-mcp', authenticateToken, remoteMcpRoutes(mcpManager, skillManager));
app.use('/api/onedrive', authenticateToken, onedriveRoutes());
app.use('/api/outlook', authenticateToken, outlookRoutes());
app.use('/api/gmail', authenticateToken, gmailRoutes());
app.use('/api/gdrive', authenticateToken, gdriveRoutes());
app.use('/api/slack', authenticateToken, slackRoutes());
app.use('/api/realtime', authenticateToken, realtimeRoutes(agentManager));
app.use('/api/external-voice', authenticateToken, externalVoiceRoutes(agentManager));
app.use('/api/leader-tools', authenticateToken, leaderToolsRoutes(agentManager));
app.use('/api/budget', authenticateToken, budgetRoutes);
app.use('/api/analytics', authenticateToken, analyticsRoutes);
app.use('/api/settings/api-key', authenticateToken, apiKeyRoutes);
app.use(
  '/api/settings/api-docs',
  authenticateToken,
  apiDocsRoutes({ agentManager, mcpManager, skillManager })
);
app.use('/api/llm-configs', authenticateToken, llmConfigRoutes(agentManager));
app.use('/api/settings/general', authenticateToken, settingsRoutes());
app.use('/api/jira', authenticateToken, jiraRoutes());
app.use('/api/wordpress', authenticateToken, wordpressRoutes());
app.use('/api/s3', authenticateToken, s3Routes());
app.use('/api/azure', authenticateToken, azureRoutes());
app.use('/api/local-folder', authenticateToken, localFolderRoutes());
app.use('/api/auth-browser', authenticateToken, authBrowserRoutes());
app.use('/api/github', authenticateToken, githubRoutes());
app.use('/api/boards', authenticateToken, boardRoutes(agentManager));
app.use('/api/tasks', authenticateToken, taskRoutes);

// Internal: runners read/write Claude OAuth tokens via shared CODER_API_KEY.
app.use('/api/internal/claude-tokens', authenticateCoderApiKey, internalClaudeTokenRoutes());
app.use('/api/internal/codex-tokens', authenticateCoderApiKey, internalCodexTokenRoutes());
app.use('/api/internal/runner-llm', authenticateCoderApiKey, internalRunnerLlmRoutes(agentManager));
app.use('/api/internal/runner-config', authenticateCoderApiKey, internalRunnerConfigsRoutes());
app.use(
  '/api/internal/runner-mcp',
  authenticateCoderApiKey,
  internalRunnerMcpRoutes(agentManager, skillManager, mcpManager)
);
app.use(
  '/api/internal/runner-instructions',
  authenticateCoderApiKey,
  internalRunnerInstructionsRoutes(agentManager)
);
app.use(
  '/api/internal/runner-azure',
  authenticateCoderApiKey,
  internalRunnerAzureRoutes(agentManager)
);
app.use(
  '/api/internal/token-usage',
  authenticateCoderApiKey,
  internalTokenUsageRoutes(agentManager)
);
app.use('/api/internal/runner-github', authenticateCoderApiKey, internalRunnerGithubRoutes());
// Internal: PulsarCD deploy hooks pause/resume task execution around a deploy
// (devops/deploy-pause.sh). Own token, NOT the runners' CODER_API_KEY.
app.use(
  '/api/internal/deploy-pause',
  authenticateDeployControl,
  internalDeployPauseRoutes(agentManager)
);
app.use('/api/codex-auth', authenticateToken, codexAuthRoutes());

// Internal MCP endpoints (used by the MCP client for tool discovery and calls)
// Pass the executionManager as the runner bridge so the Gmail and Outlook
// MCPs can read agent-side attachment paths (which live in the runner
// container, not in the API container's filesystem).
const execBridge: RunnerExecBridge = {
  exec: (agentId, command, options) => executionManager.exec(agentId, command, options),
};

const mcpMounts: Array<[string, (req: any, res: any) => any]> = [
  ['/api/onedrive/mcp', createOneDriveMcpHandler()],
  ['/api/gmail/mcp', createGmailMcpHandler(execBridge)],
  ['/api/outlook/mcp', createOutlookMcpHandler(execBridge)],
  ['/api/gdrive/mcp', createGdriveMcpHandler()],
  ['/api/slack/mcp', createSlackMcpHandler()],
  ['/api/jira/mcp', createJiraMcpHandler()],
  ['/api/wordpress/mcp', createWordPressMcpHandler()],
  ['/api/github/mcp', createGitHubMcpHandler()],
  ['/api/s3/mcp', createS3McpHandler()],
  // Local Folder bridge — proxies file/office tool calls to the user's desktop app.
  ['/api/local-folder/mcp', createLocalFolderMcpHandler(agentManager)],
  ['/api/code-index/mcp', createCodeIndexMcpHandler(codeIndexService)],
  ['/api/gandi-dns/mcp', createGandiDnsMcpHandler(mcpManager)],
  ['/api/auto-learn/mcp', createAutoLearnMcpHandler()],
  ['/api/browser/mcp', createBrowserMcpHandler()],
  ['/api/auth-browser/mcp', createAuthBrowserMcpHandler(agentManager)],
  // Size of the calling agent's own system prompt, per section/plugin/MCP server.
  [
    '/api/prompt-inspector/mcp',
    createPromptInspectorMcpHandler({ agentManager, mcpManager, skillManager }),
  ],
  // Internal Swarm API MCP endpoint (JWT auth — used by agents via mcpManager)
  ['/api/swarm-api/mcp', createSwarmApiMcpHandler(agentManager)],
  // Pulsar Gateway MCP — the single always-on MCP injected into CLI runners
  // (task control + dynamic discovery/proxy of every other available MCP).
  [
    '/api/pulsar-gateway/mcp',
    createPulsarGatewayMcpHandler(agentManager, mcpManager, skillManager),
  ],
];
for (const [path, handler] of mcpMounts) {
  app.all(path, authenticateToken, handler);
}

// ── Scoped MCP surfaces — per-user, per-scope API keys ─────────────────────
//
// These resolve the key to its OWNER and re-read that
// user from the database on every request, so every tool runs inside a real
// tenant and a demotion or deletion restricts the key immediately. The ladder
// is one-way: an `admin` key opens both mounts, a `management` key only the
// second. See services/apiKeyManager.ts and specs/api/mcp-surfaces.md.
const adminMcpHandler = createAdminMcpHandler(agentManager, mcpManager, skillManager);
const managementMcpHandler = createManagementMcpHandler(agentManager);
app.all('/api/mcp/admin', requireApiKeyScope('admin'), (req, res) => adminMcpHandler(req, res));
app.all('/api/mcp/management', requireApiKeyScope('management'), (req, res) =>
  managementMcpHandler(req, res)
);

// ── Insert surfaces — board-bound `insert` keys ────────────────────────────
//
// Off the ladder: only an insert key opens these, and it opens nothing else.
// The guard re-proves on every request that the key owner can still edit the
// board the key was minted for; the board is never read from the request.
const insertMcpHandler = createInsertMcpHandler(agentManager);
app.all('/api/mcp/insert', requireApiKeyScope('insert'), (req, res) => insertMcpHandler(req, res));
app.use('/api/insert', requireApiKeyScope('insert'), insertApiRoutes(agentManager));

// ── Browser surface — `browser` keys ───────────────────────────────────────
//
// The web browser MCP agents use (search, crawl, extract, FlareSolverr
// fallback), opened to another service. Off the ladder like insert: only a
// browser key opens it, and it opens nothing else. The tools read no tenant
// data; the SSRF guard in services/browserMcp.ts applies exactly as for agents.
const browserKeyMcpHandler = createBrowserMcpHandler();
// Per key, applied inside the handler so the mount's middleware chain stays
// exactly the guard the route inventory pins.
const browserKeyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: BROWSER_KEY_RATE_LIMIT_PER_MINUTE,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: req => `browser-key:${req.apiKey?.id ?? 'unknown'}`,
  message: { error: 'Too many requests for this API key, please slow down.' },
});
app.all('/api/mcp/browser', requireApiKeyScope('browser'), (req, res) =>
  browserKeyLimiter(req, res, () => browserKeyMcpHandler(req, res))
);

// ── LLM surface — `llm` keys ───────────────────────────────────────────────
//
// An OpenAI-compatible chat-completions endpoint answered by one of the key
// owner's agents (`model` = agent name or id, which the owner must be able to
// edit — re-checked per request in routes/llmApi.ts). Off the ladder: only an
// llm key opens it, and it opens nothing else.
app.use('/api/llm', requireApiKeyScope('llm'), llmApiRoutes(agentManager));

// Public liveness/readiness probe — unauthenticated, because it is what Docker,
// Swarm and Traefik poll.
//
// It used to report `database` from a boolean that initDatabase() set once at
// boot, so a pool that had died under a running process still answered
// "connected" with 200 and the probe could never take a bad replica out of
// rotation. It now runs a real `SELECT 1` against the live pool.
//
// Two guard rails keep that honest without making it twitchy:
//   - One failed probe answers 200 with status "degraded". Only the SECOND
//     consecutive failure answers 503, so a single dropped packet or one slow
//     query does not evict a replica that is otherwise serving fine.
//   - The verdict is cached for HEALTH_CACHE_MS. This endpoint is reachable
//     from the public internet, so without the cache every anonymous request
//     would buy a database round-trip. The orchestrator polls every 30s, far
//     longer than the cache, so it always observes a fresh probe.
const HEALTH_DB_TIMEOUT_MS = 2_000;
const HEALTH_CACHE_MS = 5_000;
const HEALTH_FAILURE_THRESHOLD = 2;

// Build identity, when the deployment supplies one. Nothing in this repo sets
// either variable today (no build ARG in api/Dockerfile, no environment entry
// in the compose files), so the field is omitted rather than reported as
// "unknown" — a missing SHA should read as missing, not as a bad build stamp.
const BUILD_SHA = process.env.BUILD_SHA || process.env.GIT_SHA || '';

let dbProbeHealthy = false;
let dbProbeFailures = 0;
let dbProbeCheckedAt = 0;

/**
 * Run `SELECT 1` against the live pool.
 *
 * Never rejects: the caller wants a verdict, not an exception, and it runs
 * inside an async Express handler that has no error plumbing of its own.
 */
async function probeDatabase(): Promise<boolean> {
  const pool = getPool();
  if (!pool) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A pool that is up but wedged would hang the probe past the orchestrator's
    // own healthcheck timeout, so the query races a short timer. Promise.race
    // subscribes to the query either way, so a late rejection cannot resurface
    // as an unhandledRejection.
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('health probe timed out')), HEALTH_DB_TIMEOUT_MS);
    });
    await Promise.race([pool.query('SELECT 1'), timeout]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

app.get('/api/health', async (_req, res) => {
  const now = Date.now();
  if (now - dbProbeCheckedAt >= HEALTH_CACHE_MS) {
    // Stamped before the await so concurrent requests read the cached verdict
    // instead of each opening a probe of their own.
    dbProbeCheckedAt = now;
    dbProbeHealthy = await probeDatabase();
    dbProbeFailures = dbProbeHealthy ? 0 : Math.min(dbProbeFailures + 1, HEALTH_FAILURE_THRESHOLD);
  }
  const unhealthy = dbProbeFailures >= HEALTH_FAILURE_THRESHOLD;
  res.status(unhealthy ? 503 : 200).json({
    status: unhealthy ? 'error' : dbProbeHealthy ? 'ok' : 'degraded',
    database: dbProbeHealthy ? 'connected' : 'unavailable',
    ...(BUILD_SHA ? { build: BUILD_SHA } : {}),
  });
});

// Detailed status — requires authentication
app.get('/api/health/details', authenticateToken, (_req, res) => {
  const allAgents = Array.from(agentManager.agents.values());
  const enabled = allAgents.filter(a => a.enabled !== false);
  const projectCounts: Record<string, number> = {};
  let unassigned = 0;
  for (const a of enabled) {
    if (a.project) {
      projectCounts[a.project] = (projectCounts[a.project] || 0) + 1;
    } else {
      unassigned++;
    }
  }
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    agents: {
      total: allAgents.length,
      enabled: enabled.length,
      busy: enabled.filter(a => a.status === 'busy').length,
      idle: enabled.filter(a => a.status === 'idle').length,
      error: enabled.filter(a => a.status === 'error').length,
    },
    projects: {
      active: Object.keys(projectCounts).length,
      distribution: projectCounts,
      unassigned,
    },
  });
});

// Central error handler — must be registered after every route/middleware
// above. Catches errors forwarded by asyncHandler() (see lib/asyncHandler.ts)
// so individual routes no longer need their own try/catch just to shape a
// response. ZodError (thrown by inline schema.parse() calls, as opposed to
// the validateBody()/validateQuery() middleware which handles its own 400s)
// maps to 400 with the same {error, details} shape as the validate middleware;
// everything else maps to 500. Routes that need a different status (403, 409,
// 502, ...) still catch and respond for themselves before it gets here.
//
// Two things it must not do, both of which it used to:
//
//   - Swallow the stack. `err?.message || err` never reached its fallback for a
//     real Error, so `err.stack` never made it to the log and every 500 across
//     ~99 routes had to be reproduced blind. The stack is now always logged,
//     together with the caller identity authenticateToken already put on the
//     request (anonymous when the failure happened before or outside auth).
//   - Hand the raw message to the client. On a publicly routed multi-tenant
//     deployment that message maps the internal network (hostnames such as
//     `http://mcp-browser:8000`) and the database schema for free. In
//     production the client gets a fixed string; in development the message is
//     preserved, because that is what contributors and the frontend's error
//     toasts read. frontend/src/api.ts errorFromBody() surfaces `error`
//     verbatim and branches on the HTTP status, never on the message text, so
//     masking changes what is displayed, not what any client decides.
//
// Both bodies carry an `errorId` that appears verbatim in the log line, so a
// user-reported 500 can be traced without exposing anything.
const isProduction = (): boolean => process.env.NODE_ENV === 'production';

/** Full server-side detail: the stack when there is one, else the best string. */
function describeError(err: unknown): string {
  if (err instanceof Error) return err.stack || `${err.name}: ${err.message}`;
  if (typeof err === 'string') return err;
  try {
    const json = JSON.stringify(err);
    if (typeof json === 'string') return json;
  } catch {
    // Circular or otherwise non-serializable — fall through to String().
  }
  return String(err);
}

/** What a non-production client is allowed to see. */
function clientErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return 'Internal server error';
}

app.use(function errorHandler(
  err: unknown,
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  if (res.headersSent) return next(err);
  // A JSON-parser failure can include the credential payload in its message.
  // Never log or return that payload for browser session imports, even in dev.
  if (req.path === '/api/auth-browser/control') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(400).json({ error: 'Commande ou session à transférer invalide.' });
  }
  if (err instanceof ZodError) {
    return res.status(400).json(formatZodError(err));
  }
  const errorId = randomUUID();
  const actor = req.user ? `user=${req.user.userId} (${req.user.username})` : 'user=anonymous';
  console.error(
    `[Error] ${errorId} ${req.method} ${req.originalUrl} ${actor}\n${describeError(err)}`
  );
  res.status(500).json({
    error: isProduction() ? 'Internal server error' : clientErrorMessage(err),
    errorId,
  });
});

io.use((socket, next) => {
  // Validate Origin header to prevent cross-site WebSocket hijacking. This is
  // the socket's CSRF defence: a WebSocket handshake cannot carry a custom
  // header, so the X-CSRF-Token check that guards the HTTP API is unavailable
  // here. SameSite=Lax on the session cookie is the second layer.
  const origin = socket.handshake.headers.origin;
  if (origin && !isOriginAllowed(origin, corsOrigins)) {
    logRejectedOrigin(origin, 'ws');
    return next(new Error('Origin not allowed'));
  }

  // Browsers authenticate with the HttpOnly session cookie, which rides along
  // on the same-origin handshake — the SPA has no token to hand over any more.
  // `auth.token` stays supported for non-browser clients, notably the desktop
  // bridge, which connects straight to the platform with the JWT it reads off
  // the Cookie header of the requests it proxies.
  const token = socket.handshake.auth?.token || readSessionCookie(socket.handshake.headers.cookie);
  if (!token) return next(new Error('Authentication required'));

  const claims = verifySessionToken(token);
  if (!claims) return next(new Error('Invalid token'));

  socket.user = claims;
  next();
});

setupSocketHandlers(io, agentManager);

const PORT = process.env.PORT || 3001;

let stopSocialWorker: (() => void) | undefined;

async function start() {
  assertPatchedRuntime();
  validateProductionSecrets();
  validateCorsConfig();
  await initDatabase();
  await ensureAdminSeeded();
  await ensureApiKeysTable();
  await mcpManager.loadFromDatabase();
  await mcpManager.seedDefaults(BUILTIN_MCP_SERVERS);
  skillManager.setMcpResolver(id => mcpManager.getById(id));
  await skillManager.loadFromDatabase();
  await skillManager.seedDefaults(BUILTIN_SKILLS);
  await agentManager.loadFromDatabase();
  agentManager.startTaskLoop();
  stopSocialWorker = startSocialWorker();

  await new Promise<void>(resolve => {
    httpServer.listen(PORT, () => {
      console.log(`\\n🐝 Agent Swarm Server running on http://localhost:${PORT}`);
      console.log('   WebSocket ready for connections');
      resolve();
    });
  });

  // Connect MCP servers after HTTP is listening, so internal MCPs
  // (code-index, onedrive) can reach their localhost endpoints.
  await mcpManager.connectAll();
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) {
    // Second signal (e.g. Ctrl+C twice): give up on graceful cleanup.
    process.exit(1);
  }
  shuttingDown = true;
  console.log('\\n🛑 Shutting down — disconnecting MCP servers, destroying sandbox containers...');
  // Failsafe: exit before Docker's 10s stop-grace SIGKILL even if cleanup hangs.
  setTimeout(() => process.exit(1), 8_000).unref();
  agentManager.stopTaskLoop();
  stopSocialWorker?.();
  // io.close() also closes the attached httpServer — stop accepting new work.
  io.close();
  try {
    await mcpManager.disconnectAll();
  } catch (err) {
    console.error('⚠️ MCP disconnect failed during shutdown:', err);
  }
  try {
    await executionManager.destroyAll();
  } catch (err) {
    console.error('⚠️ Execution cleanup failed during shutdown:', err);
  }
  // End the pg pool last so in-flight handlers aren't cut off mid-query.
  try {
    await getPool()?.end();
  } catch (err) {
    console.error('⚠️ DB pool close failed during shutdown:', err);
  }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Prevent uncaught errors from MCP transports or other async sources from crashing the service
process.on('unhandledRejection', reason => {
  console.error('⚠️ [Process] Unhandled promise rejection (service continues):', reason);
});
process.on('uncaughtException', err => {
  console.error('💥 [Process] Uncaught exception (service continues):', err);
});

start().catch(err => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
