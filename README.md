# PulsarTeam

A professional, real-time web interface for managing a swarm of AI agents. Built with the **Swarm pattern** (lightweight multi-agent orchestration with handoffs), supporting multiple LLM providers including vLLM, Ollama, GPT, Mistral and Claude (Anthropic).

## Features

### Agent Management

![Vue des Agents](docs/Screenshot2.png)

- **10 pre-built agent templates**: Swarm Leader, Developer, Architect, QA Engineer, Marketing, DevOps, Data Analyst, Product Manager, Voice Leader, Security Analyst
- **Custom agent creation** with full LLM configuration (model, provider, temperature, system prompt)
- **Color-coded** agent cards with real-time status indicators (idle / busy / error)
- **Per-agent metrics**: messages, tokens in/out, errors, last active time

### Scrum Board (Kanban)

- Schedule video campaigns per board for YouTube and Instagram, with resumable delivery and account status. [Campaign setup and catalog format](docs/campagnes-video.md)

![Vue Scrum](docs/Screenshot3.png)

- **4-column task board**: Backlog → To Do → In Progress → Done
- **Drag-and-drop** between columns
- Per-agent and per-project task lists
- Real-time status updates via WebSocket
- Task creation with agent assignment, project context, due date, and status tracking
- Source tracking (user, agent, API, or MCP-created tasks)

### Projects & Context

![Vue Projet](docs/Screenshot1.png)

- **Project-scoped workspaces**: objective, rules/constraints, assigned agents
- Agents auto-switch context when assigned to a project
- Task statistics and progress tracking per project
- Project context injected into agent prompts

### Chat & Interaction

![Vue Tâches & Détail Agent](docs/Screenshot4.png)

- **Per-agent chat** with full markdown rendering and syntax highlighting
- **Live streaming** of responses via WebSocket with thinking indicators
- **Conversation history** with timestamps
- **Global broadcast** (tmux-style): send a message to ALL agents simultaneously, view responses side-by-side

### Agent Handoffs (Swarm Pattern)

- **Delegate tasks** between agents with `@delegate(AgentName, "task")`
- Swarm Leader orchestrates multi-agent workflows: specs → delegation → result synthesis
- File and context transfer between agent workspaces

### Plugins & MCP (Model Context Protocol)

- **Plugin system** to extend agent capabilities with custom instructions and MCP tools
- **Create custom plugins** with icon, description, instructions, user config, and MCP server bindings
- **Plugin categories**: coding, devops, writing, security, analysis, general
- Assign multiple plugins per agent — tools are automatically injected into prompts
- **Built-in plugins**:
  - **Basic Tools** — file/command execution
  - **Delegation & Management** — agent coordination
  - **Agents Direct Access** — quick Q&A with other agents
  - **Swarm DevOps** — deploy projects to Docker Swarm
  - **OneDrive** — cloud file management (Microsoft Graph)
  - **Code Index** — codebase exploration and semantic search

### MCP Servers

- Agents interact with external tools via the **Model Context Protocol**
- Each plugin can bind one or more MCP servers (URL + optional bearer token auth)
- **Built-in MCP servers**:
  - **Swarm Manager** — Docker Swarm build/deploy pipelines, container management, log search
  - **OneDrive** — browse, search, read, upload files via Microsoft Graph
  - **Code Index** — index source folders, symbol extraction, semantic search (ZVEC-backed), find references / callers
- **Custom MCP servers**: register any HTTP MCP endpoint with optional authentication

### Code Indexing (ZVEC)

- Index local source folders and extract symbols (classes, functions, methods)
- **Semantic search** via vector embeddings (ZVEC engine with in-memory fallback)
- **Reference graph** built at indexing (imports, re-exports, calls): `find_references` / `find_callers` answer "who calls this?" and "what breaks if I change it?"
- Supports JavaScript/TypeScript and Python (imports resolved), plus name-based references for Go, Rust, Java, C/C++, Ruby
- REST API: index, search symbols, semantic search, file tree, file outline, references, callers
- MCP tool reference: [`api/src/services/codeSearch/README.md`](api/src/services/codeSearch/README.md)

### RAG (Retrieval-Augmented Generation)

- Attach reference documents to any agent (.txt, .md, .json, .csv, .yaml)
- Documents injected into agent context for grounded responses

### Voice Chat

- **Speech-to-speech** via OpenAI Realtime API (Voice Leader agent)
- Live transcription, mute toggle, connection status
- Voice-controlled task delegation to other agents

### Sandbox Execution

- Isolated Docker container for agent code execution
- One Linux user per agent with project-scoped workspaces
- Git operations (clone, pull, push), file management, command execution
- Pre-installed dev tools: Node.js, Python, Go, C/C++, Docker CLI, kubectl, Chromium

### Coder Service (Claude Code)

- **FastAPI proxy** to Claude Code CLI running in headless mode
- Autonomous code execution agent with access to project files
- Full dev environment: Python 3.12, Node.js 22, Go, Docker CLI, PostgreSQL, Chromium
- OAuth PKCE authentication with token persistence
- Configurable model, max turns, and timeout

### External Integration (personal API keys)

- Every key is minted by a user and names its owner; there is no instance-wide key
- `insert` keys: `POST /api/insert/tasks` and `/api/mcp/insert` — task creation on one board
- `management` / `admin` keys: `/api/mcp/management` and `/api/mcp/admin` MCP surfaces

### Security

- **Session-cookie authentication** (`HttpOnly` JWT + `X-CSRF-Token`) with login page
- Per-user, scoped API keys for the external REST and MCP surfaces
- OAuth PKCE for Claude Code CLI
- Bearer token support for MCP servers
- No default credentials: `JWT_SECRET`, `ADMIN_PASSWORD`, `POSTGRES_PASSWORD` and `CODER_API_KEY` are mandatory — `docker compose` refuses to start without them

## Architecture

```
┌──────────────────────────────────────────────────┐
│          Frontend (React 18 + Vite 6)            │
│  Dashboard · Agent Detail · Scrum Board          │
│  Broadcast · Voice Chat · Projects               │
└──────────────────┬───────────────────────────────┘
                   │ WebSocket + REST
┌──────────────────▼───────────────────────────────┐
│          API Server (Node.js + Express)           │
│  AgentManager · SkillManager · MCPManager         │
│  SandboxManager · CodeIndexService                │
└───┬──────────────┬──────────────┬────────────────┘
    │              │              │
    ▼              ▼              ▼
┌────────┐  ┌───────────┐  ┌───────────────┐
│Sandbox │  │  Coder    │  │  MCP Servers   │
│(Docker)│  │  Service  │  │  (HTTP)        │
│        │  │ (FastAPI) │  │                │
└────────┘  └───────────┘  └───────────────┘
                                    │
                   ┌────────────────┼────────────┐
                   ▼                ▼             ▼
             Swarm Manager    OneDrive      Code Index
```

## Tech Stack

- **Backend**: Node.js, Express, Socket.IO, JWT, PostgreSQL
- **Frontend**: React 19, Vite 6, Tailwind CSS, Lucide Icons
- **Coder Service**: Python, FastAPI, Claude Code CLI
- **LLM Providers**: Anthropic (Claude), OpenAI (GPT), Ollama, Mistral, vLLM
- **Infrastructure**: Docker Swarm, Traefik (reverse proxy + TLS), Nginx
- **Tooling**: MCP (Model Context Protocol), ZVEC (vector search)

## Getting Started

See the full installation guide: **[docs/GETTING_STARTED.md](docs/GETTING_STARTED.md)**

Quick deploy:

```bash
cp .env.example .env       # Configure environment variables
# Generate the mandatory secrets (compose refuses to start without them)
for v in JWT_SECRET POSTGRES_PASSWORD CODER_API_KEY ENCRYPTION_KEY ADMIN_PASSWORD; do
  sed -i "s|^$v=.*|$v=$(openssl rand -hex 32)|" .env; done
docker compose up -d --build   # Build & start all services
```

Open **http://localhost** — login: `admin` / the `ADMIN_PASSWORD` from your `.env`

## Contributing

- **[CONTRIBUTING.md](CONTRIBUTING.md)** — dev setup, the type-check/lint/test
  gates, the TypeScript strictness ratchet, and what to know before touching a
  Dockerfile
- **[SECURITY.md](SECURITY.md)** — how to report a vulnerability privately, the
  security model in place, and the known limitations
- **[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)** — Contributor Covenant 2.1
- **[CHANGELOG.md](CHANGELOG.md)** — notable changes, including the
  deploy-affecting ones

## License

This project is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)**.

- You are free to use, modify, and distribute this software
- If you modify PulsarTeam, you must release your changes under the same AGPL-3.0 license
- **Network use counts as distribution**: if you run a modified version of PulsarTeam on a server and let users interact with it over a network (SaaS, hosted service, etc.), you must make the complete source code available to those users
- This ensures that all improvements to PulsarTeam remain open, even when deployed as a service

See [LICENSE](LICENSE) for the full license text.


### Choose a Swarm node for a task

Set `RUNNER_NODE_POOLS=codex@server-a,codex@server-b` in the deployment
environment to offer Codex on both hosts. Use the exact Swarm hostname. Add
other runner types and hosts as comma-separated pairs. Redeploy with a
PulsarCD version supporting `DEPLOY_COMPOSE_INPUT`. Each pair starts one
additional runner when the named node is eligible, including after a new node
joins the Swarm. It runs with the base runner image, permissions, networks and
resource reservations. The named hostname supplies its placement constraint.
Configure QA separately in `.env.qa` when it needs different allocations.

To share an AMD GPU, list the selected pairs in both `RUNNER_NODE_POOLS` and
`RUNNER_AMD_GPU_POOLS` (for example, `codex@server-y,claudecode@server-y`).
The host needs the Swarm label `gpu=amd` and the AMD container runtime as its
Docker default. Each selected runner requests the GPU and selects Vulkan
device 0 for GGML. Agents can use FFmpeg and ffprobe on every runner. On an
AMD pool, FFmpeg can also use VA-API with the host's `/dev/dri/renderD*` device.

Select **Swarm node** on a task when creating it or in its details.
**Automatic** uses the existing runner. Two tasks using the same CLI can run
at once on different nodes when two agents are available. Repeated starts
reuse the existing service. Each node has its own workspace and terminal.
