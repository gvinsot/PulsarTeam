"""GitHub access must not survive plugin removal, stale HOME or API failure."""
import asyncio
import os
import sys
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
import agent_user
import backends.runner_github_config as github


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setattr(github, '_API_KEY', 'internal-key')
    monkeypatch.setattr(os, 'chown', lambda *args: None)
    user = {'home': str(tmp_path), 'uid': os.getuid(), 'gid': os.getgid()}
    (tmp_path / '.git-credentials').write_text(
        'https://alice:old-token@github.com\nhttps://bob:other-token@gitlab.com\n')
    return tmp_path, user


@pytest.mark.parametrize('reply', [
    httpx.Response(200, json={'configured': False}),
    httpx.Response(404), httpx.Response(500),
    httpx.Response(200, json=[]), httpx.Response(200, text='not json'),
    httpx.Response(200, json={'configured': True}),
])
def test_denied_or_unverifiable_access_clears_legacy_credentials(home, monkeypatch, reply):
    path, user = home
    monkeypatch.setattr(httpx, 'get', lambda *a, **k: reply)
    github.configure_github_credentials(user, 'agent')
    assert (path / '.git-credentials').read_text() == 'https://bob:other-token@gitlab.com\n'
    env = {'GITHUB_TOKEN': 'server-token', 'GH_TOKEN': 'old-token', 'GH_ENTERPRISE_TOKEN': 'global'}
    agent_user.apply_github_token_env(env, str(path))
    assert env == {}


def test_api_failure_cannot_reuse_old_token(home, monkeypatch):
    path, user = home
    def fail(*args, **kwargs):
        raise httpx.ConnectError('unreachable')
    monkeypatch.setattr(httpx, 'get', fail)
    github.configure_github_credentials(user, 'agent')
    assert agent_user.read_github_token_from_credentials(str(path)) is None


def test_authorized_token_replaces_old_token_and_environment(home, monkeypatch):
    path, user = home
    monkeypatch.setattr(httpx, 'get', lambda *a, **k: httpx.Response(200, json={
        'configured': True, 'token': 'new-token', 'login': 'alice',
    }))
    github.configure_github_credentials(user, 'agent')
    env = {'GITHUB_TOKEN': 'global', 'GH_TOKEN': 'global'}
    agent_user.apply_github_token_env(env, str(path))
    assert env['GITHUB_TOKEN'] == env['GH_TOKEN'] == 'new-token'
    assert 'old-token' not in (path / '.git-credentials').read_text()
    assert (path / '.git-credentials').stat().st_mode & 0o777 == 0o600


def test_null_install_clears_credentials_and_closes_terminal(home, monkeypatch):
    path, user = home
    monkeypatch.setattr(agent_user, '_agent_users', {'agent': user})
    close = AsyncMock()
    monkeypatch.setattr(agent_user, '_close_project_terminal', close)
    assert asyncio.run(agent_user.install_agent_git_credentials('agent', None))
    close.assert_awaited_once_with('agent')
    assert agent_user.read_github_token_from_credentials(str(path)) is None


def test_missing_home_never_inherits_global_token():
    env = {'GITHUB_TOKEN': 'global', 'GH_TOKEN': 'global'}
    agent_user.apply_github_token_env(env, None)
    assert env == {}
