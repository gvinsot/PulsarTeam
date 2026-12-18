"""Agent launches never honor legacy root grants or degrade to the server UID."""
import asyncio
import os
import runpy
import stat
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
import uvicorn

os.environ.setdefault("RUNNER_TYPE", "hermes")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import agent_user
from backends.claude_code import ClaudeCodeBackend
from agent_user import TOOLCHAIN_GID, _ensure_passwd_entry
from backends.claude_token_store import get_subprocess_kwargs
from backends.codex import CodexBackend
from backends.hermes import HermesBackend
from command_security import sanitize_env


@pytest.mark.parametrize("backend_class", [ClaudeCodeBackend, CodexBackend, HermesBackend])
@pytest.mark.parametrize("legacy_grant", [True, False])
def test_legacy_permission_cannot_disable_isolation(backend_class, legacy_grant):
    backend = backend_class()
    backend.set_agent_permissions("agent", {"linuxUser": {"runAsRoot": legacy_grant}})
    user = {"uid": 20001, "gid": 20001, "home": "/tmp/agent"}
    assert backend._resolve_effective_user("agent", user) is user
    assert callable(get_subprocess_kwargs(user)["preexec_fn"])


@pytest.mark.parametrize("backend_class", [ClaudeCodeBackend, CodexBackend, HermesBackend])
def test_agent_cannot_inherit_server_identity(backend_class):
    with pytest.raises(RuntimeError, match="non-root UID and GID"):
        backend_class()._resolve_effective_user("agent", None)


@pytest.mark.parametrize("user", [{}, {"uid": 0}, {"uid": 20001, "gid": 0}, {"uid": None}, {"uid": -1}])
def test_subprocess_rejects_invalid_agent_identity(user):
    with pytest.raises(RuntimeError, match="non-root UID and GID"):
        get_subprocess_kwargs(user)


def test_home_preparation_failure_does_not_fall_back_to_root(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_user, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(agent_user, "_agent_users", {})
    monkeypatch.setattr(agent_user, "_agent_user_lock", None)
    monkeypatch.setattr(agent_user.os.path, "expanduser", lambda _: str(tmp_path / "server"))

    def denied(*args):
        raise PermissionError("chown denied")

    monkeypatch.setattr(agent_user.os, "lchown", denied)
    with pytest.raises(RuntimeError, match="Failed to initialize isolated user"):
        asyncio.run(agent_user.ensure_agent_user("agent-failed"))
    assert "agent-failed" not in agent_user._agent_users


def test_runner_uses_asyncio_for_agent_subprocesses(monkeypatch):
    # Uvicorn's default "auto" selects uvloop in the runner image. An
    # asyncio.run() test alone would never exercise that startup decision.
    options = {}
    monkeypatch.setattr(uvicorn, "run", lambda app, **kwargs: options.update(kwargs))
    runpy.run_path(str(Path(agent_user.__file__).with_name("server.py")), run_name="__main__")
    assert options.get("loop", "auto") == "asyncio"


def test_child_process_runs_with_non_root_uid_and_gid():
    uid = 20001 if os.getuid() == 0 else os.getuid()
    gid = 20001 if os.getuid() == 0 else os.getgid()
    result = subprocess.run(
        ["/usr/bin/id"], capture_output=True, text=True, check=True,
        **get_subprocess_kwargs({"uid": uid, "gid": gid}),
    )
    assert f"uid={uid}" in result.stdout
    assert f"gid={gid}" in result.stdout
    assert "root" not in result.stdout


def test_privilege_drop_sets_groups_before_uid(monkeypatch):
    calls = []
    monkeypatch.setattr(os, "getuid", lambda: 0)
    for name in ("setgroups", "setgid", "setuid"):
        monkeypatch.setattr(os, name, lambda value, name=name: calls.append((name, value)))
    get_subprocess_kwargs({"uid": 20001, "gid": 20001})["preexec_fn"]()
    assert calls == [("setgroups", [20001, TOOLCHAIN_GID]), ("setgid", 20001), ("setuid", 20001)]


def test_amd_pool_keeps_device_groups_and_selectors_for_the_agent(tmp_path, monkeypatch):
    dri = tmp_path / "dri"
    dri.mkdir()
    devices = {
        "kfd": (stat.S_IFCHR, 0, 992),
        "renderD128": (stat.S_IFCHR, 0, 992),
        "renderD129": (stat.S_IFCHR, 0, 44),
        "renderD130": (stat.S_IFCHR, 0, 0),
        "renderD131": (stat.S_IFLNK, 0, 10),
        "renderD132": (stat.S_IFCHR, 20001, 20),
        "renderD133": (stat.S_IFCHR, 0, 20002),
    }
    for name in devices:
        ((tmp_path if name == "kfd" else dri) / name).touch()

    def device_stat(path):
        mode, uid, gid = devices[path.name]
        return SimpleNamespace(st_mode=mode, st_uid=uid, st_gid=gid)

    monkeypatch.setattr(Path, "lstat", device_stat)
    monkeypatch.delenv("NVIDIA_VISIBLE_DEVICES", raising=False)
    monkeypatch.delenv("AMD_VISIBLE_DEVICES", raising=False)
    assert agent_user.gpu_device_groups(tmp_path) == []
    monkeypatch.setenv("AMD_VISIBLE_DEVICES", "all")
    assert agent_user.gpu_device_groups(tmp_path) == [44, 992]
    monkeypatch.setenv("GGML_VK_VISIBLE_DEVICES", "0")
    env = sanitize_env(os.environ)
    assert (env["AMD_VISIBLE_DEVICES"], env["GGML_VK_VISIBLE_DEVICES"]) == ("all", "0")

    monkeypatch.setattr(agent_user, "gpu_device_groups", lambda: [44, 992])
    monkeypatch.setattr(os, "getuid", lambda: 0)
    calls = []
    for name in ("setgroups", "setgid", "setuid"):
        monkeypatch.setattr(os, name, lambda value, name=name: calls.append((name, value)))
    get_subprocess_kwargs({"uid": 20001, "gid": 20001})["preexec_fn"]()
    assert calls == [("setgroups", [20001, TOOLCHAIN_GID, 44, 992]), ("setgid", 20001), ("setuid", 20001)]


def test_nvidia_pool_passes_device_ownership_and_visibility(tmp_path, monkeypatch):
    monkeypatch.delenv("AMD_VISIBLE_DEVICES", raising=False)
    monkeypatch.setenv("NVIDIA_VISIBLE_DEVICES", "all")
    (tmp_path / "nvidia0").touch()
    def device_stat(path):
        if path.name != "nvidia0":
            raise FileNotFoundError
        return SimpleNamespace(st_mode=stat.S_IFCHR, st_uid=0, st_gid=44)
    monkeypatch.setattr(Path, "lstat", device_stat)
    assert agent_user.gpu_device_groups(tmp_path) == [44]
    assert sanitize_env(os.environ)["NVIDIA_VISIBLE_DEVICES"] == "all"


def test_passwd_entry_added_once(tmp_path):
    passwd = tmp_path / "passwd"
    passwd.write_text("root:x:0:0:root:/root:/bin/bash")
    for _ in range(2):
        _ensure_passwd_entry("agent_x", 20001, 20001, "/app/data/agents/agent_x", str(passwd))
    assert passwd.read_text().splitlines() == [
        "root:x:0:0:root:/root:/bin/bash",
        "agent_x:x:20001:20001::/app/data/agents/agent_x:/bin/bash",
    ]
