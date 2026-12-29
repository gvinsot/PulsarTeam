"""
Runner Service — Backend abstraction.

A `RunnerBackend` encapsulates everything that differs between agent
runtimes (claude-code, openclaw, hermes, opencode, sandbox). The rest of
the service (HTTP routes, agent isolation, project management) is shared.

Backends should be lightweight singletons — instantiated once at startup
based on the RUNNER_TYPE env var.
"""

from typing import Any, AsyncIterator, Optional


class RunnerBackend:
    """Abstract base. Subclasses override the methods they support.

    Methods left unimplemented raise NotImplementedError; the matching HTTP
    routes will return 501 instead of crashing.
    """

    name: str = "base"

    # ── Capabilities ──────────────────────────────────────────────────────
    # Drive which HTTP routes the service exposes for this backend.

    supports_agent: bool = True       # /execute, /stream, /v1/chat/completions
    supports_oauth_login: bool = False  # /auth/login, /auth/agent/.../login, /auth/owner/.../login
    supports_token_set: bool = False    # /auth/token, /auth/agent/.../token, /auth/owner/.../token
    supports_interactive_terminal: bool = False  # /ws/terminal/{agent_id}

    # ── Lifecycle ─────────────────────────────────────────────────────────

    async def startup(self) -> None:
        """Called once after FastAPI starts. Use to validate CLI presence,
        load saved tokens, etc."""

    async def shutdown(self) -> None:
        """Called once when FastAPI shuts down."""

    # ── Health ────────────────────────────────────────────────────────────

    def health(self) -> dict:
        """Return a dict with at least {"status": "healthy"|"degraded"}.

        Backends typically include CLI version, model, etc.
        """
        return {"status": "healthy", "backend": self.name}

    # ── Permissions ───────────────────────────────────────────────────────

    def set_agent_permissions(self, agent_id: str, permissions: dict) -> None:
        """Store permissions for an agent (sent via X-Agent-Permissions header)."""

    # ── LLM configuration (forwarded by the API) ──────────────────────────
    #
    # The API may forward the agent's resolved LLM config via the
    # X-LLM-Config header (JSON: {provider, model, apiKey, endpoint}). CLI
    # backends that wrap multi-provider tools (opencode, openclaw, ...) can
    # then configure the underlying CLI to use the selected LLM instead of
    # the static RUNNER_MODEL env.
    def set_agent_llm_config(self, agent_id: str, llm_config: Optional[dict]) -> None:
        """Store LLM config for an agent (sent via X-LLM-Config header)."""

    # ── Agent execution ───────────────────────────────────────────────────
    #
    # Conversation state lives in the caller's DB. Each call passes:
    #   - `prompt`:     last user message (used as-is when --resume succeeds)
    #   - `messages`:   full conversation history (replayed when no session
    #                   exists locally — runner is otherwise stateless)
    #   - `session_id`: the CLI session UUID the caller wants us to resume.
    #                   When None, or when --resume fails, the backend mints
    #                   a fresh session and replays `messages`.
    #
    # Backends return the session UUID actually used so the caller can
    # persist it for the next turn (via the `session_id` key on the result
    # dict for run_sync, or a {"type": "session_id_used", ...} event for
    # stream_events).

    async def run_sync(
        self,
        prompt: str,
        system_prompt: Optional[str] = None,
        agent_id: Optional[str] = None,
        owner_id: Optional[str] = None,
        task_id: Optional[str] = None,
        session_id: Optional[str] = None,
        messages: Optional[list] = None,
    ) -> dict:
        """Run an agent turn synchronously and return a result dict.

        Result dict keys:
          status: "success" | "error" | "auth_required" | "timeout"
          output: str (the assistant's final reply)
          error: str | None
          login_url: str | None
          session_id: str | None (the session UUID actually used)
          cost_usd / duration_ms / total_tokens / input_tokens / output_tokens
        """
        raise NotImplementedError(f"{self.name} backend does not support run_sync")

    async def stream_events(
        self,
        prompt: str,
        system_prompt: Optional[str] = None,
        agent_id: Optional[str] = None,
        owner_id: Optional[str] = None,
        task_id: Optional[str] = None,
        session_id: Optional[str] = None,
        messages: Optional[list] = None,
    ) -> AsyncIterator[dict]:
        """Async generator yielding event dicts.

        Event types: "text", "thinking", "status", "result", "error",
        "session_id_used". The "session_id_used" event carries the UUID
        the backend ran with so the route handler can return it to the
        caller for persistence.
        """
        raise NotImplementedError(f"{self.name} backend does not support stream_events")
        yield  # pragma: no cover — make this an async generator

    # ── Token accounting ──────────────────────────────────────────────────

    async def report_usage_for_result(
        self,
        agent_id: Optional[str],
        result: Optional[dict],
    ) -> None:
        """Push the token usage carried by a run_sync result / `result` stream
        event to team-api's internal token-usage endpoint.

        ONLY routes whose HTTP response team-api does not already account for
        may call this. `/v1/chat/completions` is the route team-api actually
        talks to, and it returns a `usage` block that the API records through
        its own provider pipeline (with the agent's per-token pricing applied):
        reporting there as well double-counts every turn and is what made the
        budget screen over-report CLI-runner agents. The remaining routes
        (`/execute`, `/stream`, `/v1/completions`) have no such accounting on
        the caller side, so the runner reports for them.
        """
        if not agent_id or not isinstance(result, dict):
            return
        try:
            in_toks = int(result.get("input_tokens") or 0)
            out_toks = int(result.get("output_tokens") or 0)
            cost = float(result.get("cost_usd") or 0.0)
        except (TypeError, ValueError):
            return
        if not in_toks and not out_toks and not cost:
            return

        from config import RUNNER_MODEL, logger
        from usage_reporter import report_usage

        llm = {}
        get_llm_config = getattr(self, "_get_llm_config", None)
        if callable(get_llm_config):
            llm = get_llm_config(agent_id) or {}
        provider = (llm.get("provider") or self.name or "cli").strip()
        model = (llm.get("model") or RUNNER_MODEL or "unknown").strip()
        try:
            await report_usage(
                agent_id,
                input_tokens=in_toks,
                output_tokens=out_toks,
                cost_usd=cost,
                provider=provider,
                model=model,
            )
        except Exception as e:
            logger.warning(f"[Usage] reporter raised for agent {agent_id[:8]}: {e}", exc_info=True)

    # ── Interactive terminal (TUI runners only) ───────────────────────────

    async def prepare_interactive(
        self,
        agent_id: Optional[str],
        owner_id: Optional[str] = None,
    ) -> dict:
        """Return everything needed to spawn the backend's CLI in a real
        PTY for a shared interactive terminal session.

        Returned dict keys:
            cmd        — list[str], full argv (CLI binary + flags, no prompt)
            cwd        — str, working directory the CLI should start in
            env        — dict, full environment for the subprocess
            preexec_fn — callable or None, applied in the child before exec
                          (used to drop privileges to the per-agent UID)

        Subclasses provision the agent's HOME, hydrate auth credentials,
        and resolve the project working directory here — same setup as for
        a one-shot `run_sync`/`stream_events`, but the caller (the terminal
        PTY broker) will manage lifecycle, I/O, and multi-client fan-out
        instead of treating the subprocess as a one-shot request.
        """
        raise NotImplementedError(f"{self.name} backend does not support interactive terminals")

    async def interactive_preflight_auth(
        self,
        agent_id: Optional[str],
        owner_id: Optional[str] = None,
    ) -> Optional[str]:
        """Verify the backend can actually run a workflow-injected task for
        this agent/owner, BEFORE the prompt is pasted into the shared PTY.

        Returns a human-readable auth-failure message when the runtime has no
        usable credentials (e.g. claude-code with no/expired-unrefreshable
        token, which would sit at a `/login` screen and silently swallow the
        pasted prompt), else None. The terminal route latches the returned
        message onto the session so the API's status probe fails the task
        deterministically instead of waiting for the CLI to re-emit a sentinel
        that a login screen never prints.

        Default: None — the backend has no auth gate (the user logs in via the
        terminal themselves) so injection always proceeds.
        """
        return None

    # ── Auth (only for backends with supports_oauth_login or supports_token_set) ──

    async def auth_status(self) -> dict:
        """Global auth status. Return at least {"authenticated": bool, "method": str}."""
        return {"authenticated": False, "method": "none"}

    async def auth_login_url(self) -> Optional[str]:
        """Generate or return a pending login URL. None if no flow active."""
        return None

    async def auth_set_token(self, token: str) -> None:
        """Persist a manually-supplied token (e.g. from `claude setup-token`)."""
        raise NotImplementedError(f"{self.name} backend does not support setting tokens")

    # ── Agent / Owner OAuth (Claude-specific, optional) ───────────────────

    async def agent_auth_status(self, agent_id: str) -> dict:
        return {"authenticated": False, "agent_id": agent_id}

    async def agent_auth_login_url(self, agent_id: str) -> Optional[str]:
        return None

    async def agent_auth_callback(self, agent_id: str, code: str) -> dict:
        raise NotImplementedError

    async def agent_set_token(self, agent_id: str, token: str) -> None:
        raise NotImplementedError

    async def owner_auth_status(self, owner_id: str) -> dict:
        return {"authenticated": False, "owner_id": owner_id}

    async def owner_auth_login_url(self, owner_id: str) -> Optional[str]:
        return None

    async def owner_auth_callback(self, owner_id: str, code: str) -> dict:
        raise NotImplementedError

    async def owner_set_token(self, owner_id: str, token: str) -> None:
        raise NotImplementedError
