"""Integration boundaries absorb expected failures and never hide a bug."""
import logging
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import code_executor  # noqa: E402
import pty_session  # noqa: E402
import usage_reporter  # noqa: E402
from backends.codex_oauth import _decode_jwt_claims  # noqa: E402


def _session(error):
    session = object.__new__(pty_session.PtySession)
    session.agent_id = "agent"
    session._tmux_session = "tmux"

    def run(*_args, **_kwargs):
        raise error

    session._tmux_run = run
    return session


@pytest.mark.parametrize("error", [
    FileNotFoundError("tmux"),
    subprocess.TimeoutExpired(["tmux"], 5),
    subprocess.SubprocessError("preexec_fn"),
])
def test_tmux_failures_read_as_unknown(error):
    assert _session(error)._probe_tmux_pane_dead() is None


def test_a_bug_in_a_tmux_probe_is_not_swallowed():
    with pytest.raises(AttributeError):
        _session(AttributeError("typo"))._probe_tmux_pane_dead()


@pytest.mark.parametrize("error,level", [
    (RuntimeError("send after close"), logging.DEBUG),
    (TimeoutError(), logging.DEBUG),
    (TypeError("bad frame"), logging.WARNING),
])
def test_only_an_unexpected_send_failure_warns(caplog, error, level):
    with caplog.at_level(logging.DEBUG, logger=pty_session.logger.name):
        pty_session._log_send_failure("send", error)
    record = caplog.records[-1]
    assert record.levelno == level
    assert record.exc_info[1] is error


@pytest.mark.parametrize("error,attempts", [
    (usage_reporter.httpx.ConnectError("offline"), usage_reporter._MAX_ATTEMPTS),
    (TypeError("bug"), 1),
])
@pytest.mark.asyncio
async def test_usage_report_retries_network_errors_only(monkeypatch, caplog, error, attempts):
    calls = []

    class Client:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

        async def post(self, *_args, **_kwargs):
            calls.append(1)
            raise error

    monkeypatch.setattr(usage_reporter.httpx, "AsyncClient", Client)
    monkeypatch.setattr(usage_reporter, "_RETRY_DELAYS", [0])
    delivery = usage_reporter._deliver("agent", "http://api", {}, {}, "key")
    if isinstance(error, TypeError):
        with pytest.raises(TypeError):
            await delivery
    else:
        await delivery
        assert caplog.records[-1].exc_info[1] is error
    assert len(calls) == attempts


@pytest.mark.parametrize("token", [None, 12, "x", "a.!!.c", "a.W10.c", "a.é.c"])
def test_malformed_jwt_has_no_claims(token):
    assert _decode_jwt_claims(token) == {}


def test_code_executor_does_not_report_its_own_bug_as_output(monkeypatch):
    def run(*_args, **_kwargs):
        raise TypeError("bug")

    monkeypatch.setattr(code_executor.subprocess, "run", run)
    with pytest.raises(TypeError):
        code_executor.execute_python("print(1)")
