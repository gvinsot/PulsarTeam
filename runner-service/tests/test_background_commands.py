"""Background commands for run_command(background: true), read_output and kill.

Runs real processes as the current user (no UID drop outside the runner image).
"""

import asyncio
import os
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

import background_commands as bg  # noqa: E402
import routes_api  # noqa: E402


def run(coro):
    return asyncio.run(coro)


async def _start(agent, command, cwd):
    return await bg.start(agent, command, str(cwd), dict(os.environ), {}, os.getuid())


async def _wait_until(pred, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return True
        await asyncio.sleep(0.05)
    return False


@pytest.fixture(autouse=True)
def _clean():
    bg._commands.clear()
    bg._reaper = None
    yield
    bg._commands.clear()
    bg._reaper = None


def test_detached_sleep_is_tracked_and_killed(tmp_path):
    async def scenario():
        cmd = await _start("agent-a", "sleep 600 & echo started", tmp_path)
        assert await _wait_until(lambda: not cmd.leader_running())
        # bash exited, but `sleep` still runs in the command's process group.
        st = bg.status(cmd)
        assert st["state"] == "running" and st["detached_children"] is True
        result = await bg.kill(cmd)
        assert result["state"] == "exited" and result["killed"] == "user"
        assert not bg.group_alive(cmd.pgid, os.getuid())
        assert "started" in bg.read(cmd)["output"]
        await bg.shutdown()
    run(scenario())


def test_read_output_is_incremental_and_reports_exit_code(tmp_path):
    async def scenario():
        cmd = await _start("agent-a", "echo one; echo two; exit 3", tmp_path)
        assert await _wait_until(lambda: cmd.exit_code is not None and not cmd.alive())
        first = bg.read(cmd, 0, 4)
        assert first["output"] == "one\n" and first["more"] is True
        rest = bg.read(cmd, first["next_offset"])
        assert rest["output"] == "two\n" and rest["more"] is False
        assert rest["state"] == "exited" and rest["exit_code"] == 3
        await bg.shutdown()
    run(scenario())


def test_rolling_buffer_reports_dropped_bytes(tmp_path, monkeypatch):
    monkeypatch.setattr(bg, "MAX_BUFFER_BYTES", 10)
    async def scenario():
        cmd = await _start("agent-a", "printf 'abcdefghijklmnopqrst'", tmp_path)
        assert await _wait_until(lambda: cmd.exit_code is not None)
        out = bg.read(cmd, 0)
        assert out["output"] == "klmnopqrst" and out["dropped_bytes"] == 10
        await bg.shutdown()
    run(scenario())


def test_per_agent_limit_and_ownership(tmp_path, monkeypatch):
    monkeypatch.setattr(bg, "MAX_PER_AGENT", 1)
    async def scenario():
        cmd = await _start("agent-a", "sleep 30", tmp_path)
        with pytest.raises(bg.BackgroundCommandError):
            await _start("agent-a", "sleep 30", tmp_path)
        # Another agent has its own quota and cannot see agent-a's command.
        other = await _start("agent-b", "sleep 30", tmp_path)
        assert bg.get("agent-b", cmd.id) is None
        assert bg.get("agent-a", cmd.id) is cmd
        assert await bg.kill_agent("agent-a") == 1
        assert not cmd.alive() and other.alive()
        assert cmd.killed == "task_end"
        await bg.shutdown()
        assert not other.alive()
    run(scenario())


def test_reaper_kills_past_max_lifetime_and_forgets_old_records(tmp_path, monkeypatch):
    async def scenario():
        cmd = await _start("agent-a", "sleep 30", tmp_path)
        monkeypatch.setattr(bg, "MAX_LIFETIME_S", 0)
        await bg.reap_once(time.time() + 1)
        assert not cmd.alive() and cmd.killed == "max_lifetime"
        await bg.reap_once(time.time() + bg.RETENTION_S + 10)
        assert bg.get("agent-a", cmd.id) is None
        await bg.shutdown()
    run(scenario())


def test_relative_cwd_is_confined_to_the_project(tmp_path):
    (tmp_path / "proj" / "web").mkdir(parents=True)
    (tmp_path / "outside").mkdir()
    (tmp_path / "proj" / "link").symlink_to(tmp_path / "outside")
    base = str(tmp_path / "proj")
    assert routes_api.resolve_exec_cwd(base, None) == base
    assert routes_api.resolve_exec_cwd(base, "web") == os.path.realpath(base + "/web")
    assert routes_api.resolve_exec_cwd(base, "web/..") == os.path.realpath(base)
    for bad in ("..", "../outside", "web/../../outside", "link"):
        with pytest.raises(ValueError):
            routes_api.resolve_exec_cwd(base, bad)


def test_exec_shell_timeout_kills_the_whole_group(tmp_path, monkeypatch):
    monkeypatch.setattr(routes_api, "verify_api_key", lambda _k: None)
    monkeypatch.setattr(routes_api, "PROJECTS_DIR", str(tmp_path))
    marker = tmp_path / "child.pid"
    req = routes_api.ShellExecRequest(command=f"sleep 600 & echo $! > {marker}; wait", timeout=1)

    async def scenario():
        res = await routes_api.exec_shell(
            req, x_api_key="k", authorization=None, x_agent_id=None,
            x_owner_id=None, x_agent_permissions=None,
        )
        assert res.status == "error" and "timed out after 1s" in res.error
        pid = int(marker.read_text())
        await asyncio.sleep(0.1)
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)
    run(scenario())
