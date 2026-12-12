import json
import os
import sys
from pathlib import Path


os.environ["RUNNER_TYPE"] = "opencode"
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from agent_user import _agent_users
from backends.opencode import (
    _OPENCODE_ALLOW_ALL_PERMISSION,
    OpenCodeBackend,
    _merge_opencode_config,
    _OPENCODE_XDG_DIRS,
    _resolve_opencode_model,
)


def test_default_llm_does_not_pass_model_override():
    backend = OpenCodeBackend()

    assert _resolve_opencode_model(None) == ""
    assert "--model" not in backend._build_command("hello", True, None, "agent", None, None)
    assert "--dangerously-skip-permissions" not in backend._build_command("hello", True, None, "agent", None, None)


def test_explicit_llm_still_passes_provider_prefixed_model():
    backend = OpenCodeBackend()
    backend.set_agent_llm_config("agent", {"provider": "vllm", "model": "qwen"})

    cmd = backend._build_command("hello", True, None, "agent", None, None)

    assert cmd[cmd.index("--model") + 1] == "vllm/qwen"


def test_clear_model_preserves_other_opencode_settings():
    existing = json.dumps({
        "model": "anthropic/claude-sonnet-4-20250514",
        "mcp": {"github": {"type": "local"}},
        "provider": {"anthropic": {"models": {"claude-sonnet-4-20250514": {}}}},
    })

    merged = json.loads(_merge_opencode_config(existing, None, clear_model=True))

    assert "model" not in merged
    assert merged["mcp"] == {"github": {"type": "local"}}
    assert "anthropic" in merged["provider"]


def test_clear_model_does_not_create_empty_config():
    assert _merge_opencode_config(None, None, clear_model=True) is None


def test_default_llm_removes_previous_pin_from_agent_config(tmp_path):
    agent_id = "agent-with-stale-model"
    config_dir = tmp_path / ".config" / "opencode"
    config_dir.mkdir(parents=True)
    config_path = config_dir / "config.json"
    config_path.write_text(json.dumps({
        "model": "anthropic/claude-sonnet-4-20250514",
        "mcp": {"github": {"type": "local"}},
    }))
    _agent_users[agent_id] = {"home": str(tmp_path), "uid": None, "gid": None}

    try:
        env = OpenCodeBackend()._agent_env(None, agent_id)
    finally:
        _agent_users.pop(agent_id, None)

    config = json.loads(config_path.read_text())
    assert env["HOME"] == str(tmp_path)
    assert "model" not in config
    assert config["permission"] == _OPENCODE_ALLOW_ALL_PERMISSION
    assert config["mcp"] == {"github": {"type": "local"}}


def test_agent_env_prepares_opencode_xdg_runtime_dirs(tmp_path):
    agent_id = "agent-xdg-runtime"
    _agent_users[agent_id] = {"home": str(tmp_path), "uid": None, "gid": None}

    try:
        env = OpenCodeBackend()._agent_env(None, agent_id)
    finally:
        _agent_users.pop(agent_id, None)

    assert env["HOME"] == str(tmp_path)
    assert env["XDG_CONFIG_HOME"] == str(tmp_path / ".config")
    assert env["XDG_DATA_HOME"] == str(tmp_path / ".local" / "share")
    assert env["XDG_STATE_HOME"] == str(tmp_path / ".local" / "state")
    assert env["XDG_CACHE_HOME"] == str(tmp_path / ".cache")
    for rel in _OPENCODE_XDG_DIRS:
        assert (tmp_path / rel).is_dir()


def test_pre_interactive_chowns_opencode_xdg_runtime_chain(tmp_path, monkeypatch):
    agent_id = "agent-xdg-owned"
    uid = 32123
    gid = 32124
    calls = []
    _agent_users[agent_id] = {"home": str(tmp_path), "uid": uid, "gid": gid}

    def fake_chown(path, target_uid, target_gid):
        calls.append((path, target_uid, target_gid))

    monkeypatch.setattr(os, "chown", fake_chown, raising=False)

    try:
        OpenCodeBackend()._pre_interactive(None, None, agent_id)
    finally:
        _agent_users.pop(agent_id, None)

    chowned_paths = {
        path
        for path, target_uid, target_gid in calls
        if target_uid == uid and target_gid == gid
    }
    for rel in _OPENCODE_XDG_DIRS:
        assert str(tmp_path / rel) in chowned_paths


def test_dangerous_permissions_write_allow_config_and_env(tmp_path):
    agent_id = "agent-dangerous"
    _agent_users[agent_id] = {"home": str(tmp_path), "uid": None, "gid": None}

    try:
        env = OpenCodeBackend()._agent_env(None, agent_id)
    finally:
        _agent_users.pop(agent_id, None)

    config = json.loads((tmp_path / ".config" / "opencode" / "config.json").read_text())
    expected_permission = _OPENCODE_ALLOW_ALL_PERMISSION
    assert config["permission"] == expected_permission
    assert json.loads(env["OPENCODE_PERMISSION"]) == expected_permission
    sidecar = tmp_path / ".config" / "opencode" / ".pulsar-managed-permission.json"
    assert json.loads(sidecar.read_text()) == {"managed": True}


def test_disabling_dangerous_permissions_clears_pulsar_allow_override(tmp_path):
    agent_id = "agent-not-dangerous"
    config_dir = tmp_path / ".config" / "opencode"
    config_dir.mkdir(parents=True)
    (config_dir / "config.json").write_text(json.dumps({
        "permission": "allow",
        "mcp": {"github": {"type": "local"}},
    }))
    (config_dir / ".pulsar-managed-permission.json").write_text(json.dumps({"managed": True}))
    _agent_users[agent_id] = {"home": str(tmp_path), "uid": None, "gid": None}
    backend = OpenCodeBackend()
    backend.set_agent_permissions(agent_id, {"execution": {"dangerousSkipPermissions": False}})

    try:
        env = backend._agent_env(None, agent_id)
    finally:
        _agent_users.pop(agent_id, None)

    config = json.loads((config_dir / "config.json").read_text())
    assert "permission" not in config
    assert "OPENCODE_PERMISSION" not in env
    assert not (config_dir / ".pulsar-managed-permission.json").exists()


def test_allow_all_permission_is_wildcard_first_and_covers_default_ask_rules():
    # OpenCode applies the last matching rule, so "*" must come first and every
    # permission that defaults to "ask" must be pinned to "allow" after it.
    keys = list(_OPENCODE_ALLOW_ALL_PERMISSION)
    assert keys[0] == "*"
    assert _OPENCODE_ALLOW_ALL_PERMISSION["*"] == "allow"
    for name in ("external_directory", "doom_loop", "read", "edit", "bash", "task", "skill", "webfetch"):
        rule = _OPENCODE_ALLOW_ALL_PERMISSION[name]
        assert rule == "allow" or rule == {"*": "allow"}, name
    # Never the bare string: older opencode zod schemas reject it on startup.
    assert isinstance(_OPENCODE_ALLOW_ALL_PERMISSION, dict)


def test_dangerous_permissions_pass_auto_flag_to_run_and_tui():
    backend = OpenCodeBackend()

    run_cmd = backend._build_command("hello", True, None, "agent-yolo", None, None)
    assert "--auto" in run_cmd
    assert run_cmd[-1] == "hello"
    assert run_cmd.index("--auto") < run_cmd.index("--format")
    assert "--auto" in backend._interactive_cmd("agent-yolo", None)


def test_safe_permissions_do_not_pass_auto_flag():
    backend = OpenCodeBackend()
    backend.set_agent_permissions("agent-safe", {"execution": {"dangerousSkipPermissions": False}})

    assert "--auto" not in backend._build_command("hello", True, None, "agent-safe", None, None)
    assert "--auto" not in backend._interactive_cmd("agent-safe", None)
