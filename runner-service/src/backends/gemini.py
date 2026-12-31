"""Google Gemini CLI: interactive PTY and headless JSON/stream-json execution.

Settings-selected Google credentials/model override the CLI defaults. Without
them the user's native login and model selection remain in effect. Managed
settings merge into settings.json; expiring gateway tokens are stripped before
persisting the user's preferences.

CLI/config contracts: https://geminicli.com/docs/reference/configuration/
Output contracts: https://geminicli.com/docs/cli/headless/
"""

import json
import os

from dotenv import dotenv_values

from agent_user import resolve_agent_home
from .cli_backend import CliBackend, resolve_model_spec
from .runner_instructions_config import configure_gemini_instructions
from .runner_mcp_config import _atomic_write, _fetch_servers_or_none

_MANAGED_MCP = "__pulsarManagedMcpServers"
_MANAGED_AUTH = "__pulsarManagedAuthType"


def _restore_auth(settings):
    """Restore the native auth choice after a Settings-provided key is removed."""
    if _MANAGED_AUTH not in settings:
        return
    original = settings.pop(_MANAGED_AUTH)
    auth = settings.setdefault("security", {}).setdefault("auth", {})
    if original is None:
        auth.pop("selectedType", None)
    else:
        auth["selectedType"] = original


def to_gemini_mcp(servers: dict) -> dict:
    """Translate canonical HTTP/SSE/stdio definitions to Gemini's schema."""
    result = {}
    for name, cfg in servers.items():
        if not isinstance(cfg, dict):
            continue
        if cfg.get("command"):
            result[name] = {
                k: cfg[k] for k in ("command", "args", "env", "cwd") if k in cfg
            }
        elif cfg.get("url"):
            url_key = "url" if cfg.get("type") == "sse" else "httpUrl"
            result[name] = {url_key: cfg["url"]}
            if cfg.get("headers"):
                result[name]["headers"] = cfg["headers"]
    return result


class GeminiBackend(CliBackend):
    name = "gemini"
    cli_command = "gemini"
    provider_keys = frozenset({"GEMINI_API_KEY", "GOOGLE_API_KEY"})
    supports_interactive_terminal = True
    # Non-TTY stdin selects headless mode; prompts never enter argv.
    pass_prompt_via_stdin = True
    persisted_config_files = tuple(
        os.path.join(".gemini", name)
        for name in (
            "settings.json",
            "oauth_creds.json",
            "google_accounts.json",
            ".env",
        )
    )

    def __init__(self):
        super().__init__()
        self._gemini_mcp: dict[str, dict] = {}

    def _configure_mcp(self, agent_user, agent_id):
        if agent_id:
            servers = _fetch_servers_or_none(agent_id)
            if servers is not None:
                self._gemini_mcp[agent_id] = to_gemini_mcp(servers)

    def _configure_instructions(self, agent_user, agent_id):
        configure_gemini_instructions(agent_user, agent_id)

    def _agent_env(self, agent_user, agent_id=None):
        env = super()._agent_env(agent_user, agent_id)
        home, uid, gid = resolve_agent_home(agent_user, agent_id)
        if not env.get("GEMINI_API_KEY") and os.environ.get("GEMINI_API_KEY"):
            # Like Vibe, use the service key only in the absence of a native login.
            if not home or not (
                os.path.isfile(os.path.join(home, ".gemini", "oauth_creds.json"))
                or dotenv_values(os.path.join(home, ".gemini", ".env"), interpolate=False).get("GEMINI_API_KEY")
            ):
                env["GEMINI_API_KEY"] = os.environ["GEMINI_API_KEY"]
        if not home or not agent_id:
            return env
        cfg_dir = os.path.join(home, ".gemini")
        path = os.path.join(cfg_dir, "settings.json")
        try:
            with open(path, encoding="utf-8") as f:
                settings = json.load(f)
        except FileNotFoundError:
            settings = {}
        # Fail on a malformed user file rather than overwriting preferences.
        if not isinstance(settings, dict):
            raise ValueError("Gemini settings.json must be an object")
        # A failed fetch leaves existing wiring intact. Empty means revoke only
        # managed entries, preserving any MCP servers configured by the user.
        if agent_id in self._gemini_mcp:
            servers = settings.setdefault("mcpServers", {})
            for name in settings.get(_MANAGED_MCP, []):
                servers.pop(name, None)
            incoming = self._gemini_mcp[agent_id]
            servers.update(incoming)
            settings[_MANAGED_MCP] = list(incoming)
        general = settings.setdefault("general", {})
        general.update(enableAutoUpdate=False, enableAutoUpdateNotification=False)
        settings.setdefault("privacy", {})["usageStatisticsEnabled"] = False
        context = settings.setdefault("context", {})
        filenames = context.get("fileName", [])
        if isinstance(filenames, str):
            filenames = [filenames]
        context["fileName"] = list(
            dict.fromkeys([*filenames, "GEMINI.md", "AGENTS.md"])
        )
        auth = settings.setdefault("security", {}).setdefault("auth", {})
        if env.get("GEMINI_API_KEY"):
            if _MANAGED_AUTH not in settings:
                settings[_MANAGED_AUTH] = auth.get("selectedType")
            auth["selectedType"] = "gemini-api-key"
        else:
            _restore_auth(settings)
        _atomic_write(path, cfg_dir, json.dumps(settings, indent=2) + "\n", uid, gid)
        return env

    def _sanitize_persisted_config(self, name, raw):
        if name != "settings.json":
            return raw
        try:
            settings = json.loads(raw)
        except ValueError:
            return None
        if not isinstance(settings, dict):
            return None
        servers = settings.get("mcpServers", {})
        for server in settings.pop(_MANAGED_MCP, []):
            servers.pop(server, None)
        _restore_auth(settings)
        return json.dumps(settings, indent=2) + "\n"

    def _cli_model(self, agent_id):
        return resolve_model_spec(self._get_llm_config(agent_id))

    def _interactive_cmd(self, agent_id, permissions):
        cmd = [self.cli_command, "--skip-trust"]
        model = self._cli_model(agent_id)
        if model:
            cmd += ["--model", model]
        skip = (
            (permissions or {})
            .get("execution", {})
            .get("dangerousSkipPermissions", True)
        )
        # Explicit default also overrides a user-saved auto_edit setting.
        cmd += ["--approval-mode", "yolo" if skip else "default"]
        return cmd

    def _build_command(
        self, prompt, stream, system_prompt, agent_id, task_id, permissions
    ):
        return self._interactive_cmd(agent_id, permissions) + [
            "--output-format",
            "stream-json" if stream else "json",
        ]

    def _parse_sync_result(self, stdout):
        try:
            data = json.loads(stdout)
        except ValueError:
            return {
                "status": "error",
                "output": "",
                "error": "Invalid Gemini JSON output",
            }
        if not isinstance(data, dict):
            return {
                "status": "error",
                "output": "",
                "error": "Invalid Gemini JSON output",
            }
        if data.get("error"):
            error = data["error"]
            return {
                "status": "error",
                "output": data.get("response", ""),
                "error": (
                    error.get("message", "Gemini failed")
                    if isinstance(error, dict)
                    else str(error)
                ),
            }
        models = (data.get("stats") or {}).get("models", {})
        tokens = [m.get("tokens", {}) for m in models.values() if isinstance(m, dict)]
        return {
            "status": "success",
            "output": data.get("response", ""),
            "input_tokens": sum(t.get("prompt", 0) for t in tokens),
            "output_tokens": sum(
                t.get("candidates", 0) + t.get("thoughts", 0) for t in tokens
            ),
            "total_tokens": sum(t.get("total", 0) for t in tokens),
        }

    def _parse_stream_event(self, line, state=None):
        try:
            event = json.loads(line)
        except ValueError:
            return None  # CLI diagnostics are not assistant text
        if not isinstance(event, dict):
            return None
        kind = event.get("type")
        if kind == "message" and event.get("role") == "assistant":
            return {"type": "text", "content": event.get("content", "")}
        if kind == "tool_use":
            return {
                "type": "status",
                "content": f"Using tool: {event.get('tool_name', 'unknown')}",
            }
        if kind == "error":
            return {
                "type": "status" if event.get("severity") == "warning" else "error",
                "content": event.get("message", "Gemini failed"),
            }
        if kind == "result":
            if event.get("status") == "error":
                return {
                    "type": "error",
                    "content": (event.get("error") or {}).get(
                        "message", "Gemini failed"
                    ),
                }
            stats = event.get("stats") or {}
            return {
                "type": "result",
                "content": "",
                **{
                    key: stats.get(key, 0)
                    for key in (
                        "input_tokens",
                        "output_tokens",
                        "total_tokens",
                        "duration_ms",
                    )
                },
            }
        return None
