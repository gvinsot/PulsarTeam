"""
OpenCode backend — wraps the opencode CLI (https://opencode.ai).

Real CLI surface:
  opencode run [message...]
    --model, -m <provider/model>
    --agent <name>
    --continue, -c          # resume last session
    --session, -s <id>      # continue a specific session id
    --fork                  # branch off when continuing
    --format default|json   # output format
    --file, -f              # attach file
    --share                 # share resulting session
Note: opencode passes the message as a positional argument, not via stdin.

Per-agent LLM selection:
  When the API forwards an X-LLM-Config header (cached via
  set_agent_llm_config), this backend formats the model as
  "<provider>/<model>" so opencode picks the right vendor. The provider
  config (apiKey, baseURL) is written to the agent's opencode config
  file (~/.config/opencode/config.json) — no env vars are used for LLM
  auth so there is no risk of env-var / SDK conflicts. When no per-agent
  LLM config is set, no model override is passed so OpenCode can use its
  own default model selection.
"""

from typing import Any, Optional
import json
import logging
import os

from agent_user import resolve_agent_home
from .cli_backend import CliBackend, resolve_model_spec
from .runner_mcp_config import configure_opencode_mcp
from .runner_instructions_config import configure_opencode_instructions
from .runner_local_models import fetch_local_models

logger = logging.getLogger("runner_service")

_PULSAR_PERMISSION_SIDECAR = ".pulsar-managed-permission.json"

_OPENCODE_XDG_DIRS = (
    ".config",
    os.path.join(".config", "opencode"),
    ".local",
    os.path.join(".local", "share"),
    os.path.join(".local", "share", "opencode"),
    os.path.join(".local", "state"),
    os.path.join(".local", "state", "opencode"),
    ".cache",
    os.path.join(".cache", "opencode"),
)

# Full "yolo" permission ruleset for OpenCode (≥ 1.x) when the agent has
# `dangerousSkipPermissions` on. Written as an object, never as the bare string
# "allow": older opencode releases iterate that string's characters and die with
# `Expected PermissionActionConfig, got "a" at ["permission"]["0"]`.
#
# The old {edit, bash, webfetch} allow-list still let OpenCode prompt for
# everything else it gates by default, so headless agents hung on approvals:
# `external_directory` (any path outside the cwd, e.g. /tmp or ~/.cache),
# `doom_loop` (same tool call repeated 3×), `read` of `*.env` files, plus
# `task`, `skill`, `websearch`, `codesearch`, `lsp`, and MCP tools.
#
# OpenCode resolves permissions with the LAST matching rule, and the user
# config is applied after the built-in agent defaults. So the "*" wildcard comes
# first (it covers MCP tools and future permissions), and every permission that
# ships with a non-"allow" default is then pinned to "allow" with its own
# "*" pattern, so a built-in pattern rule such as `read: {"*.env": "ask"}` can't win.
# `--auto` on the CLI (see _build_command / _interactive_cmd) is the second
# layer: it auto-approves anything that still asks.
_OPENCODE_ALLOW_ALL_PERMISSION = {
    "*": "allow",
    "read": {"*": "allow"},
    "edit": {"*": "allow"},
    "glob": {"*": "allow"},
    "grep": {"*": "allow"},
    "list": {"*": "allow"},
    "bash": {"*": "allow"},
    "task": {"*": "allow"},
    "skill": {"*": "allow"},
    "lsp": {"*": "allow"},
    "todowrite": "allow",
    "webfetch": "allow",
    "websearch": "allow",
    "codesearch": "allow",
    "external_directory": {"*": "allow"},
    "doom_loop": "allow",
}

# CLI flag (opencode ≥ 1.17) that auto-approves every permission request that
# is not explicitly denied, for both `opencode run` and the TUI.
_OPENCODE_AUTO_APPROVE_FLAG = "--auto"


# Map our internal provider names to the namespace opencode uses in its
# `provider/model` model spec. Anything not in this map is forwarded as-is.
_PROVIDER_TO_OPENCODE_NAMESPACE = {
    "anthropic": "anthropic",
    "claude": "anthropic",
    "claude-paid": "anthropic",
    "openai": "openai",
    "openrouter": "openrouter",
    "mistral": "mistral",
    "google": "google",
    "gemini": "google",
    "groq": "groq",
    "ollama": "ollama",
    "deepseek": "deepseek",
    "xai": "xai",
    "grok": "xai",
    "nvidia": "nvidia",
    "huggingface": "huggingface",
    "vllm": "vllm",  # configured as an OpenAI-compatible custom provider
}


def _resolve_opencode_model(llm_config: Optional[dict]) -> str:
    """Compute the `--model` value opencode should use (thin wrapper over
    the shared resolver; an empty value deliberately leaves model selection
    to OpenCode)."""
    return resolve_model_spec(llm_config, _PROVIDER_TO_OPENCODE_NAMESPACE)


def _split_model_spec(model_spec: str) -> tuple[Optional[str], Optional[str]]:
    if not model_spec or "/" not in model_spec:
        return None, None
    provider_id, model_id = model_spec.split("/", 1)
    provider_id = provider_id.strip()
    model_id = model_id.strip()
    if not provider_id or not model_id:
        return None, None
    return provider_id, model_id


def _opencode_provider_config(llm_config: Optional[dict], model_spec: str) -> Optional[dict]:
    """Declare the selected model so OpenCode accepts custom/uncached IDs.

    OpenCode validates `--model` against configured providers/models. The API
    can point an agent at arbitrary OpenAI-compatible endpoints (vLLM, local
    gateways, proxies), so we feed an ephemeral config through
    OPENCODE_CONFIG_CONTENT instead of relying on the global models cache.
    """
    provider_id, model_id = _split_model_spec(model_spec)
    if not provider_id or not model_id:
        return None

    cfg = llm_config or {}
    raw_provider = (cfg.get("provider") or "").lower().strip()
    endpoint = (cfg.get("endpoint") or "").strip()
    api_key = (cfg.get("apiKey") or "").strip()

    block: dict = {
        "models": {
            model_id: {
                "name": model_id,
            },
        },
    }
    options: dict = {}
    if endpoint:
        # Normalise the endpoint the same way VLLMProvider (TypeScript) does:
        # strip trailing slashes, then ensure the path ends with /v1 so that
        # @ai-sdk/openai-compatible resolves /chat/completions correctly.
        base = endpoint.rstrip("/")
        if not base.endswith("/v1"):
            base = f"{base}/v1"
        options["baseURL"] = base
    if api_key:
        options["apiKey"] = api_key
    if options:
        block["options"] = options

    if raw_provider in ("vllm", "openai-compatible", "lmstudio") or (
        endpoint and provider_id not in _PROVIDER_TO_OPENCODE_NAMESPACE.values()
    ):
        block["npm"] = "@ai-sdk/openai-compatible"
        block["name"] = raw_provider or provider_id

    return {
        "$schema": "https://opencode.ai/config.json",
        "model": model_spec,
        "provider": {
            provider_id: block,
        },
    }


def _inject_local_models(managed: Optional[dict], selected_spec: str) -> Optional[dict]:
    """Add the operator's local vLLM/Ollama models to the opencode provider
    config so they're selectable in the TUI alongside the agent's default.

    `managed` is the provider block built for the agent's Settings-selected
    model (or None for "Default LLM"). We extend its `provider` map with one
    entry per local model. The selected model stays the default
    (`managed["model"]`); when nothing is selected we still inject the locals
    but pin no default. Best-effort: a fetch failure returns `managed` untouched.
    """
    local = fetch_local_models()
    if not local:
        return managed
    base = managed if isinstance(managed, dict) else {
        "$schema": "https://opencode.ai/config.json",
        "provider": {},
    }
    providers = base.setdefault("provider", {})
    for m in local:
        spec = _resolve_opencode_model(m)
        block = _opencode_provider_config(m, spec)
        if not block:
            continue
        for pid, pblock in (block.get("provider") or {}).items():
            prev = providers.get(pid) if isinstance(providers.get(pid), dict) else {}
            prev_models = prev.get("models") if isinstance(prev.get("models"), dict) else {}
            new_models = pblock.get("models") if isinstance(pblock.get("models"), dict) else {}
            merged_block = {**prev, **pblock}
            merged_block["models"] = {**prev_models, **new_models}
            providers[pid] = merged_block
    return base


def _merge_opencode_config(
    existing_raw: Optional[str],
    managed: Optional[dict],
    clear_model: bool = False,
    permission_override: Optional[Any] = None,
    clear_permission: bool = False,
    disable_autoupdate: bool = False,
) -> Optional[str]:
    if (
        not managed
        and not clear_model
        and permission_override is None
        and not clear_permission
        and not disable_autoupdate
    ):
        return existing_raw
    try:
        existing = json.loads(existing_raw) if existing_raw else {}
        if not isinstance(existing, dict):
            existing = {}
    except (TypeError, json.JSONDecodeError):
        existing = {}

    if (
        clear_model
        and not managed
        and permission_override is None
        and not clear_permission
        and not disable_autoupdate
        and "model" not in existing
    ):
        return existing_raw

    merged = {**existing}
    if disable_autoupdate:
        merged["autoupdate"] = False
    if managed:
        merged["$schema"] = managed.get("$schema", existing.get("$schema"))
    if clear_model:
        merged.pop("model", None)
    elif managed and managed.get("model"):
        merged["model"] = managed["model"]
    if permission_override is not None:
        merged["permission"] = permission_override
    elif clear_permission:
        merged.pop("permission", None)
    providers = existing.get("provider") if isinstance(existing.get("provider"), dict) else {}
    merged_providers = {**providers}
    for provider_id, block in ((managed or {}).get("provider") or {}).items():
        previous = merged_providers.get(provider_id) if isinstance(merged_providers.get(provider_id), dict) else {}
        previous_models = previous.get("models") if isinstance(previous.get("models"), dict) else {}
        block_models = block.get("models") if isinstance(block.get("models"), dict) else {}
        merged_block = {**previous, **block}
        merged_block["models"] = {**previous_models, **block_models}
        merged_providers[provider_id] = merged_block
    if managed:
        merged["provider"] = merged_providers
    return json.dumps(merged, separators=(",", ":"))


def _read_opencode_permission_sidecar(config_dir: str) -> bool:
    try:
        with open(os.path.join(config_dir, _PULSAR_PERMISSION_SIDECAR)) as f:
            data = json.load(f)
    except (OSError, json.JSONDecodeError):
        return False
    return bool(isinstance(data, dict) and data.get("managed") is True)


def _write_opencode_permission_sidecar(config_dir: str, enabled: bool) -> None:
    path = os.path.join(config_dir, _PULSAR_PERMISSION_SIDECAR)
    if not enabled:
        try:
            os.remove(path)
        except FileNotFoundError:
            pass
        except OSError as exc:
            logger.warning(f"[OpenCode] Could not remove permission sidecar {path}: {exc}")
        return
    try:
        os.makedirs(config_dir, exist_ok=True)
        with open(path, "w") as f:
            f.write(json.dumps({"managed": True}) + "\n")
    except OSError as exc:
        logger.warning(f"[OpenCode] Could not write permission sidecar {path}: {exc}")


def _write_opencode_config_file(
    home_dir: str,
    config_json: str,
    uid: Optional[int],
    gid: Optional[int],
) -> None:
    """Write the provider config to ~/.config/opencode/config.json.

    Opencode reads its configuration exclusively from this file (XDG path).
    We merge the managed provider block on top of any existing content so
    that user-level settings (MCP servers, keybindings, …) are preserved.
    File and parent directories are chowned to the agent's UID/GID so the
    opencode process (running as that user) can read it.
    """
    config_dir = os.path.join(home_dir, ".config", "opencode")
    config_path = os.path.join(config_dir, "config.json")
    try:
        os.makedirs(config_dir, exist_ok=True)
        with open(config_path, "w") as f:
            f.write(config_json)
        if uid is not None and gid is not None:
            # Ensure the agent process (non-root UID) can read the file.
            for path in (os.path.join(home_dir, ".config"), config_dir, config_path):
                try:
                    os.chown(path, uid, gid)
                except OSError:
                    pass
    except OSError as exc:
        logger.warning(f"[OpenCode] Could not write config to {config_path}: {exc}", exc_info=True)


class OpenCodeBackend(CliBackend):
    name = "opencode"
    cli_command = "opencode"
    pass_prompt_via_stdin = False  # opencode takes the message as positional arg
    supports_interactive_terminal = True

    # The model a user picks in the TUI (`/models`) is NOT written to
    # config.json — opencode records it in its own state dir as
    # {"recent":[{"providerID":…,"modelID":…}], "favorite":…, "variant":…}
    # (verified on 1.17.12 / 1.18.25). config.json is ours to regenerate, this
    # file is the user's, so this is the one to carry across restarts.
    persisted_config_files = (".local/state/opencode/model.json",)

    def _configure_mcp(self, agent_user: Optional[dict], agent_id: Optional[str]) -> None:
        # Writes the `mcp` block into ~/.config/opencode/config.json. Runs
        # before _agent_env (which rewrites the same file) — _merge_opencode_config
        # preserves the `mcp` / managed keys, so model+MCP coexist.
        configure_opencode_mcp(agent_user, agent_id)

    def _configure_instructions(self, agent_user: Optional[dict], agent_id: Optional[str]) -> None:
        # Writes the agent's base instructions into ~/.config/opencode/AGENTS.md.
        configure_opencode_instructions(agent_user, agent_id)

    def _ensure_runtime_dirs(self, agent_user: Optional[dict], agent_id: Optional[str]) -> None:
        """Guarantee opencode's per-agent XDG dirs are owned by the agent UID
        before spawning opencode.

        opencode/Bun creates `.config/opencode`, `.local/share/opencode` and
        `.local/state/opencode` on startup. If an earlier root-side restore
        created any intermediate parent (notably `.local`) without handing it
        back, the dropped agent UID dies with `mkdir ... EACCES`. Pre-creating
        and chowning the whole chain makes both interactive and headless spawns
        robust regardless of which config writers ran this round."""
        home_dir, uid, gid = resolve_agent_home(agent_user, agent_id)
        if not home_dir:
            return
        dirs = [os.path.join(home_dir, rel) for rel in _OPENCODE_XDG_DIRS]
        try:
            for path in dirs:
                os.makedirs(path, mode=0o700, exist_ok=True)
        except OSError as exc:
            logger.warning(
                "[OpenCode] could not create runtime directories under %s: %s",
                home_dir,
                exc,
            )
            return
        if uid is not None:
            eff_gid = gid if gid is not None else uid
            for path in dirs:
                try:
                    os.chown(path, uid, eff_gid)
                except OSError:
                    pass
                try:
                    os.chmod(path, 0o700)
                except OSError:
                    pass

    def _agent_env(self, agent_user: Optional[dict], agent_id: Optional[str] = None) -> dict:
        # Skip LLM env-var injection (agent_id=None) — all provider config is
        # delivered via the config file written below, not via env vars.
        env = super()._agent_env(agent_user, None)
        # The runner image pins whatever opencode-ai npm resolved at build time,
        # so any image older than the latest release makes the TUI open on a
        # focus-stealing "A new release vX is available. Would you like to
        # update now?" modal that swallows the first injected prompt (and a
        # self-update inside a read-only-ish container is not what we want
        # anyway). Belt and braces: the env var covers the spawns where the
        # config file could not be written (no HOME / unwritable dir).
        env["OPENCODE_DISABLE_AUTOUPDATE"] = "1"
        llm_config = self._get_llm_config(agent_id)
        effort = (llm_config or {}).get("reasoningEffort")
        if effort:
            # The TUI has no --variant flag. An inline, per-process overlay
            # selects the built-in agent variant without persisting a task's
            # override in the user's model.json or config.json.
            env["OPENCODE_CONFIG_CONTENT"] = json.dumps({
                "agent": {name: {"variant": effort} for name in ("build", "plan")}
            })
        model = _resolve_opencode_model(llm_config)
        managed = _opencode_provider_config(llm_config, model)
        # Inject the operator's local vLLM/Ollama models as extra providers so
        # they're switchable in the opencode TUI; the Settings-selected model
        # (if any) stays the default.
        managed = _inject_local_models(managed, model)
        # Resolve the agent's HOME from the cache when not passed explicitly.
        # Without this the
        # provider config file is never written and opencode receives only
        # `--model vllm/...` with no endpoint/apiKey, so the connection fails.
        home_dir, _, _ = resolve_agent_home(agent_user, agent_id)
        if not home_dir:
            logger.warning(
                "[OpenCode] No HOME available for agent %s — skipping provider config write",
                (agent_id or "unknown")[:12],
            )
            if self._dangerous_skip_permissions(agent_id):
                env["OPENCODE_PERMISSION"] = json.dumps(_OPENCODE_ALLOW_ALL_PERMISSION)
            return env
        self._ensure_runtime_dirs(agent_user, agent_id)
        env["XDG_CONFIG_HOME"] = os.path.join(home_dir, ".config")
        env["XDG_DATA_HOME"] = os.path.join(home_dir, ".local", "share")
        env["XDG_STATE_HOME"] = os.path.join(home_dir, ".local", "state")
        env["XDG_CACHE_HOME"] = os.path.join(home_dir, ".cache")
        config_dir = os.path.join(home_dir, ".config", "opencode")
        cfg_path = os.path.join(config_dir, "config.json")
        # Merge on top of any existing config file content so we don't clobber
        # MCP server definitions or other user-level opencode settings.
        existing_json: Optional[str] = None
        try:
            with open(cfg_path) as _f:
                existing_json = _f.read()
        except OSError:
            pass
        # Returning to "Default LLM" must also remove any model pin written by
        # an earlier explicit selection. Otherwise OpenCode reads the stale
        # config-level model even though the command no longer passes --model.
        skip_permissions = self._dangerous_skip_permissions(agent_id)
        had_managed_permission = _read_opencode_permission_sidecar(config_dir)
        permission_override = _OPENCODE_ALLOW_ALL_PERMISSION if skip_permissions else None
        clear_permission = (not skip_permissions) and had_managed_permission
        if skip_permissions:
            env["OPENCODE_PERMISSION"] = json.dumps(_OPENCODE_ALLOW_ALL_PERMISSION)

        merged = _merge_opencode_config(
            existing_json,
            managed,
            clear_model=not model,
            permission_override=permission_override,
            clear_permission=clear_permission,
            disable_autoupdate=True,
        )
        if merged and merged != existing_json:
            # When the spawn keeps its parent UID (global administrative calls), don't
            # chown the file to the agent UID — root needs to read it back,
            # and chown after creation could lock it away from the real spawn.
            uid = agent_user.get("uid") if agent_user else None
            gid = agent_user.get("gid") if agent_user else None
            _write_opencode_config_file(home_dir, merged, uid, gid)
            logger.info(
                "[OpenCode] Wrote config for agent %s at %s (model=%s permission=%s)",
                (agent_id or "unknown")[:12], cfg_path, model or "<default>",
                "allow-all" if permission_override else ("cleared" if clear_permission else "<unchanged>"),
            )
        if skip_permissions or clear_permission:
            _write_opencode_permission_sidecar(config_dir, skip_permissions)
        # opencode reads its config from $HOME/.config/opencode/config.json.
        # Force HOME to the agent's home so root-spawns find the file we just
        # wrote (sanitize_env only sets HOME when agent_user is provided).
        env["HOME"] = home_dir
        return env

    def _dangerous_skip_permissions(self, agent_id: Optional[str]) -> bool:
        permissions = self._get_permissions(agent_id) if agent_id else None
        exec_perms = (permissions or {}).get("execution", {}) if permissions else {}
        return bool(exec_perms.get("dangerousSkipPermissions", True))

    # ── Interactive terminal hooks (see CliBackend.prepare_interactive) ──

    def _pre_interactive(self, agent_user, effective_user, agent_id) -> None:
        self._ensure_runtime_dirs(agent_user, agent_id)

    def _interactive_cmd(self, agent_id, permissions):
        llm_config = self._get_llm_config(agent_id)
        model = _resolve_opencode_model(llm_config)

        cmd = [self.cli_command]
        if model:
            cmd += ["--model", model]
        if self._dangerous_skip_permissions(agent_id):
            cmd.append(_OPENCODE_AUTO_APPROVE_FLAG)

        endpoint = (llm_config or {}).get("endpoint") if llm_config else None
        logger.info(
            "[OpenCode] prepare_interactive agent=%s model=%s endpoint=%s",
            (agent_id or "unknown")[:12], model or "<none>", endpoint or "<none>",
        )
        return cmd

    def _cli_model(self, agent_id):
        return _resolve_opencode_model(self._get_llm_config(agent_id))

    def _build_command(self, prompt, stream, system_prompt, agent_id, task_id, permissions):
        llm_config = self._get_llm_config(agent_id)
        model = _resolve_opencode_model(llm_config)

        cmd = [self.cli_command, "run"]
        if model:
            cmd += ["--model", model]
        effort = (llm_config or {}).get("reasoningEffort")
        if effort:
            cmd += ["--variant", effort]
        # No-approval mode has two layers: the allow-all ruleset
        # (_OPENCODE_ALLOW_ALL_PERMISSION) written to config.json and
        # OPENCODE_PERMISSION in _agent_env, plus `--auto` here, which
        # auto-approves anything a built-in rule would still ask for.
        if self._dangerous_skip_permissions(agent_id):
            cmd.append(_OPENCODE_AUTO_APPROVE_FLAG)
        cmd += ["--format", "json"]  # opencode has no separate stream-json — JSON events on stdout
        # Runner is stateless — conversation history is replayed inside `prompt`
        # by the caller. The opencode CLI's --session is not used.
        cmd.append(prompt)
        return cmd
