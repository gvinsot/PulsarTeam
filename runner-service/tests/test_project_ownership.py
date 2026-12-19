"""Integration checks for reuse of agent-owned Git checkouts."""
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import agent_user as projects

pytestmark = pytest.mark.asyncio


def git(repo, *args):
    return subprocess.check_output(["git", "-C", repo, *args], text=True).strip()


@pytest.fixture
def checkout(tmp_path, monkeypatch):
    remote = tmp_path / "remote"
    remote.mkdir()
    git(remote, "init", "-q")
    script = remote / "src" / "run"
    script.parent.mkdir()
    script.write_text("#!/bin/sh\n")
    script.chmod(0o755)
    git(remote, "add", ".")
    git(remote, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base")

    monkeypatch.setattr(projects, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(projects, "_agent_projects", {})
    monkeypatch.setattr(projects, "_agent_project_locks", {})
    monkeypatch.setattr(projects, "_agent_users", {})
    monkeypatch.setattr(projects, "_close_project_terminal", AsyncMock())
    walks = Mock(wraps=projects._chown_recursive)
    monkeypatch.setattr(projects, "_chown_recursive", walks)

    async def ensure(agent="one", secondary=False):
        home = tmp_path / "agents" / projects._sanitize_agent_id(agent)
        home.mkdir(parents=True, mode=0o700, exist_ok=True)
        projects._agent_users.setdefault(agent, {
            "uid": os.getuid(), "gid": os.getgid(), "home": str(home),
        })
        extra = [{"full_name": "org/a", "git_url": remote.as_uri()}] if secondary else []
        return Path(await projects.ensure_agent_project(
            agent, "org/z", remote.as_uri(), secondary_repos=extra,
        ))

    return ensure, walks


def expire():
    projects._agent_projects["one"]["updated_at"] -= projects._PROJECT_REFRESH_TTL_SECONDS


async def test_refresh_restart_and_missing_secondary(checkout):
    ensure, walks = checkout
    repo = await ensure(secondary=True)
    other = repo.parent / "a"
    assert [call.args[0] for call in walks.call_args_list] == [str(repo), str(other)]
    walks.reset_mock()
    for _ in range(2):
        assert git(repo, "status", "--porcelain") == ""
        expire()
        assert await ensure(secondary=True) == repo
    projects._agent_projects.clear()
    projects._agent_users.clear()
    projects._agent_project_locks.clear()
    assert await ensure(secondary=True) == repo
    walks.assert_not_called()

    # Missing even within the TTL. Only the missing checkout should be walked.
    shutil.rmtree(other)
    assert await ensure(secondary=True) == repo
    assert (other / "src/run").is_file()
    walks.assert_called_once_with(str(other), os.getuid(), os.getgid())
    projects._agent_projects.clear()
    assert projects.get_agent_project_dir("one") == str(repo)
    projects._close_project_terminal.assert_awaited_once_with("one")


async def test_restore_and_permission_repairs_preserve_work(checkout):
    ensure, walks = checkout
    repo = await ensure()
    git(repo, "checkout", "-qb", "local")
    script = repo / "src/run"
    script.write_text("committed")
    git(repo, "commit", "-qam", "unpushed")
    head = git(repo, "rev-parse", "HEAD")
    script.write_text("staged")
    git(repo, "add", ".")
    script.write_text("unstaged")
    original = repo.with_name("backup")
    repo.rename(original)
    shutil.copytree(original, repo)
    (repo / "src").chmod(0o755)
    walks.reset_mock()
    expire()
    await ensure()
    walks.assert_called_once()
    assert stat.S_IMODE((repo / "src").stat().st_mode) == 0o700

    for directory in (repo, repo / ".git", repo / ".git/objects"):
        walks.reset_mock()
        directory.chmod(0o755)
        expire()
        await ensure()
        walks.assert_called_once()
        assert stat.S_IMODE(directory.stat().st_mode) == 0o700
    assert git(repo, "branch", "--show-current") == "local"
    assert git(repo, "rev-parse", "HEAD") == head
    assert git(repo, "show", ":src/run") == "staged"
    assert script.read_text() == "unstaged"
    assert script.stat().st_mode & stat.S_IXUSR


@pytest.mark.parametrize("field", ["uid", "gid"])
async def test_owner_change_even_inside_ttl(checkout, monkeypatch, field):
    ensure, walks = checkout
    repo = await ensure()
    user = projects._agent_users["one"]
    user[field] += 1
    # Exercise a different requested owner without requiring CAP_CHOWN.
    walks.reset_mock()
    walks.side_effect = lambda *args: False
    monkeypatch.setattr(os, "chown", lambda *args: None)
    await ensure()
    walks.assert_called_once_with(str(repo), user["uid"], user["gid"])


async def test_on_disk_group_drift_with_unchanged_directories(checkout):
    ensure, walks = checkout
    group = next((gid for gid in os.getgroups() if gid != os.getgid()), None)
    if group is None:
        if os.getuid() != 0:
            pytest.skip("Changing file group requires another group or CAP_CHOWN")
        group = os.getgid() + 1
    repo = await ensure()
    config = repo / ".git/config"
    script = repo / "src/run"
    os.chown(config, -1, group)
    os.chown(script, -1, group)
    walks.reset_mock()
    expire()
    await ensure()
    walks.assert_called_once()
    assert config.stat().st_gid == script.stat().st_gid == os.getgid()


async def test_partial_walk_retried_and_agents_independent(checkout, monkeypatch):
    ensure, walks = checkout
    real_chown = os.chown

    def fail_one(path, *args, **kwargs):
        if path == "run":
            raise PermissionError("denied")
        real_chown(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(os, "chown", fail_one)
        repo = await ensure()
    second = await ensure("two")
    assert repo != second
    walks.reset_mock()
    expire()
    await ensure()
    expire()
    await ensure()
    walks.assert_called_once_with(str(repo), os.getuid(), os.getgid())

    link = repo / "link"
    link.symlink_to(second / "src/run")
    before = link.stat().st_ctime_ns
    repo.chmod(0o755)
    expire()
    await ensure()
    assert link.stat().st_ctime_ns == before
    repo.rename(repo.with_name("saved"))
    repo.symlink_to(second, target_is_directory=True)
    expire()
    with pytest.raises(RuntimeError, match="Unsafe project path"):
        await ensure()
