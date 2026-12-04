"""Effort survives transport, is applied to CLI argv, and never leaks across tasks."""
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from backends.codex import CodexBackend
from backends.claude_code import ClaudeCodeBackend
from backends.opencode import OpenCodeBackend
import backends.runner_llm_config as llm_config


def command(backend):
    if isinstance(backend, ClaudeCodeBackend):
        return backend._build_cmd(agent_id='a', permissions={'execution': {'dangerousSkipPermissions': False}})[0]
    return backend._build_command('hello', stream=True, system_prompt=None, agent_id='a', task_id='task', permissions=None)


@pytest.mark.parametrize('backend_type,flag,value', [
    (CodexBackend, '-c', 'model_reasoning_effort="high"'),
    (ClaudeCodeBackend, '--effort', 'high'),
    (OpenCodeBackend, '--variant', 'high'),
])
def test_effort_override_and_clear(backend_type, flag, value, monkeypatch):
    backend = backend_type()
    backend.set_agent_llm_config('a', {'reasoningEffort': 'high'})
    cmd = command(backend)
    assert value in cmd
    assert cmd[cmd.index(value) - 1] == flag
    # An explicit null from the next task must beat a stale hydration cache.
    monkeypatch.setattr(llm_config, 'fetch_agent_llm_config', lambda _: {'reasoningEffort': 'high'})
    backend.set_agent_llm_config('a', None)
    cmd = command(backend)
    assert value not in cmd
    assert '--effort' not in cmd
    assert '--variant' not in cmd
    assert '--model' not in cmd


def test_restore_effort_only_config_after_runner_restart(monkeypatch):
    monkeypatch.setattr(llm_config.httpx, 'get', lambda *args, **kwargs: httpx.Response(200, json={
        'configured': True, 'model': '', 'reasoningEffort': 'xhigh',
    }))
    restored = llm_config._fetch('a')
    assert restored['reasoningEffort'] == 'xhigh'
    assert restored['model'] == ''


@pytest.mark.asyncio
@pytest.mark.parametrize('previous,current,changed', [
    ({'model': 'old'}, {'model': 'new'}, False),
    ({'reasoningEffort': 'high'}, {'reasoningEffort': 'high'}, False),
    (None, {'reasoningEffort': 'high'}, True),
    ({'reasoningEffort': 'high'}, None, True),
    ({'reasoningEffort': 'high'}, {'reasoningEffort': 'low'}, True),
])
async def test_terminal_relaunches_only_on_effort_change(monkeypatch, previous, current, changed):
    import routes_terminal
    previous_header = json.dumps(previous)
    current_header = json.dumps(current)
    session = SimpleNamespace(
        config_fingerprint=previous_header, is_alive=lambda: True,
        begin_history_capture=Mock(), send_input=AsyncMock(),
    )
    backend = SimpleNamespace(
        name='codex', supports_interactive_terminal=True,
        set_agent_llm_config=Mock(), prepare_interactive=AsyncMock(),
    )
    get_session = AsyncMock(return_value=session)
    monkeypatch.setattr(routes_terminal, 'API_KEY', 'test')
    monkeypatch.setattr(routes_terminal, 'BACKEND', backend)
    monkeypatch.setattr(routes_terminal.pty_session, 'get_session', lambda _: session)
    monkeypatch.setattr(routes_terminal.pty_session, 'get_or_create_session', get_session)
    await routes_terminal.send_terminal_input(
        'a', routes_terminal.TerminalInputRequest(input='task'),
        authorization='Bearer test', x_owner_id=None,
        x_agent_permissions=None, x_llm_config=current_header,
    )
    fingerprint = get_session.call_args.kwargs['config_fingerprint']
    assert (fingerprint != previous_header) == changed
    if changed:
        backend.set_agent_llm_config.assert_called_once_with('a', current)
    else:
        backend.set_agent_llm_config.assert_not_called()
    session.send_input.assert_awaited_once()


def test_opencode_tui_uses_ephemeral_variant_config_not_unsupported_flag(monkeypatch):
    import backends.opencode as opencode
    from backends.cli_backend import CliBackend
    monkeypatch.setattr(CliBackend, '_agent_env', lambda *args: {})
    monkeypatch.setattr(opencode, 'resolve_agent_home', lambda *args: (None, None, None))
    monkeypatch.setattr(opencode, '_inject_local_models', lambda config, _: config)
    backend = OpenCodeBackend()
    backend.set_agent_llm_config('a', {'reasoningEffort': 'high'})
    assert '--variant' not in backend._interactive_cmd('a', None)
    env = backend._agent_env(None, 'a')
    assert json.loads(env['OPENCODE_CONFIG_CONTENT'])['agent']['build']['variant'] == 'high'
    backend.set_agent_llm_config('a', None)
    assert 'OPENCODE_CONFIG_CONTENT' not in backend._agent_env(None, 'a')
