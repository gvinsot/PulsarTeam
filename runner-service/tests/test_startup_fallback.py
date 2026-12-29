"""Shared CLI startup assistance, including a real tmux pane and a fake provider."""
import asyncio
import os
import sys
import time
from unittest.mock import AsyncMock

import httpx
import pytest

from _cli_matrix import CLIS
import fallback_llm_resolver as fallback
import pty_session
from startup_prompts import startup_dialog

QUESTION = "Use existing settings? [Y/n]"


@pytest.mark.parametrize("screen, reply, keys", [
    (QUESTION, "y", (b"y", b"\r")),
    ("Enable telemetry? (yes/no):", "n", (b"n", b"\r")),
    ("Choose layout\n1. Simple\n2. Full", "2", (b"2", b"\r")),
    ("Select layout\n› 1. Simple\n  2. Full", "2", (b"\x1b[B", b"\r")),
    ("Select layout\n  Simple\n❯ Full\nEnter to confirm", "1", (b"\x1b[A", b"\r")),
    ("Welcome! Press Enter to continue", "", (b"\r",)),
])
def test_dialog_keystrokes(screen, reply, keys):
    dialog = startup_dialog(screen)
    assert dialog.keys(reply) == keys
    for invalid in (None, "9", "y\n", "yes", "1 more", "anything"):
        assert dialog.keys(invalid) == ()


@pytest.mark.parametrize("screen", [
    "Do you trust this folder? [Y/n]",
    "Bypass permissions mode\nPress Enter to confirm",
    "New release v1.2.3 is available. Would you like to update now? [y/n]",
    "Update now (runs npm)\nSkip until next version\nPress Enter to continue",
    "Connecting to server…",
    "1. A list\n2. Of tasks",
    "Choose mode\n1. Incomplete",
    "Enter your verification code\nPress Enter to continue",
])
def test_known_incomplete_and_sensitive_screens_are_not_delegated(screen):
    assert startup_dialog(screen) is None


def session_for(monkeypatch, cmd, screen=QUESTION):
    session = pty_session.PtySession(agent_id="startup", cmd=cmd, cwd="/tmp", env={})
    session._startup_until = time.monotonic() + 40
    session._screen_text = screen
    session._last_screen_change_at = time.monotonic() - 3
    monkeypatch.setattr(session, "is_alive", lambda: True)
    monkeypatch.setattr(session, "_capture_screen_text", lambda: screen)
    written = []
    monkeypatch.setattr(session, "_write_keystroke", written.append)
    return session, written


@pytest.mark.asyncio
@pytest.mark.parametrize("spec", CLIS, ids=lambda s: s["name"])
async def test_every_cli_consults_once_per_stable_screen(monkeypatch, spec):
    session, written = session_for(monkeypatch, spec["cmd_prefix"])
    ask = AsyncMock(return_value="y")
    monkeypatch.setattr(pty_session, "ask_fallback_llm", ask)
    session._check_startup_dialog()
    session._check_startup_dialog()
    await session._startup_task
    session._last_auto_answer_at = 0
    session._check_startup_dialog()
    ask.assert_awaited_once_with(QUESTION, "yn")
    assert written == [b"y", b"\r"]


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["write", "stop", "workflow", "changed", "disabled", "timeout"])
async def test_no_late_or_blind_answers(monkeypatch, action):
    session, written = session_for(monkeypatch, ["vibe"])
    started = asyncio.Event()
    release = asyncio.Event()

    async def ask(*args):
        started.set()
        await release.wait()
        if action == "timeout":
            raise TimeoutError
        return None if action == "disabled" else "y"

    monkeypatch.setattr(pty_session, "ask_fallback_llm", ask)
    monkeypatch.setattr(session, "_write_input", AsyncMock(return_value=True))
    session._check_startup_dialog()
    await asyncio.wait_for(started.wait(), 1)
    if action == "write":
        await session.write(b"x")
    elif action == "stop":
        await session.interrupt()
    elif action == "workflow":
        monkeypatch.setattr(session, "wait_until_input_ready", AsyncMock(return_value=True))
        await session.send_input("task", submit=False)
    elif action == "changed":
        monkeypatch.setattr(session, "_capture_screen_text", lambda: "different question [y/n]")
    release.set()
    try:
        await session._startup_task
    except asyncio.CancelledError:
        assert action in ("write", "stop", "workflow")
    assert not written


@pytest.mark.asyncio
@pytest.mark.parametrize("repaint, confirm", [
    ("Select layout\n  Simple\n❯ Full", True),
    ("Select layout\n❯ Simple\n  Full", False),
    ("Select layout\n  Simple\n❯ Exit", False),
    ("Type your message", False),
])
async def test_arrow_confirmation_requires_expected_repaint(monkeypatch, repaint, confirm):
    screen = "Select layout\n❯ Simple\n  Full"
    session, written = session_for(monkeypatch, ["vibe"], screen)
    monkeypatch.setattr(pty_session, "ask_fallback_llm", AsyncMock(return_value="2"))
    monkeypatch.setattr(session, "_capture_screen_text", lambda: repaint if written else screen)
    session._check_startup_dialog()
    await session._startup_task
    assert written == [b"\x1b[B"] + ([b"\r"] if confirm else [])


def test_ready_terminal_never_consults_the_model(monkeypatch):
    session, _ = session_for(monkeypatch, ["gemini"], "Type your message")
    session._check_startup_dialog()
    session._screen_text = QUESTION
    session._check_startup_dialog()
    assert session._startup_task is None
    assert session._startup_until == 0


@pytest.mark.asyncio
async def test_no_model_or_env_override(monkeypatch):
    fetch = AsyncMock(return_value=None)
    monkeypatch.setattr(fallback, "_fetch_from_api", fetch)
    monkeypatch.setattr(fallback, "_CACHE", {"fetched_at": 0.0, "value": None})
    monkeypatch.setattr(fallback, "CLAUDE_FALLBACK_LLM_URL", "")
    assert await fallback.ask_fallback_llm(QUESTION, "yn") is None
    assert await fallback.ask_fallback_llm(QUESTION, "yn", unconfigured="y") == "y"
    monkeypatch.setattr(fallback, "CLAUDE_FALLBACK_LLM_URL", "https://provider.test/v1")
    monkeypatch.setattr(fallback, "CLAUDE_FALLBACK_LLM_KEY", "test-provider")
    assert (await fallback.resolve_fallback_llm())["source"] == "env"
    fetch.assert_awaited_once()


@pytest.mark.asyncio
async def test_model_selection_cache_redaction_and_exact_reply(monkeypatch):
    calls = []
    replies = iter(["n", "yes, please", "enter", "n", "skip"])

    def handler(request):
        calls.append(request.method)
        if request.method == "GET":
            assert request.url.path == "/api/internal/runner-llm/claude-fallback"
            return httpx.Response(200, json={
                "configured": True, "model": "chosen", "apiKey": "test-provider",
                "endpoint": "https://provider.test/v1",
            })
        assert request.url.path == "/v1/chat/completions"
        assert b"chosen" in request.content
        assert b"private-value" not in request.content
        assert b"[redacted]" in request.content
        return httpx.Response(200, json={"choices": [{"message": {"content": next(replies)}}]})

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(handler)))
    monkeypatch.setattr(fallback, "_CACHE", {"fetched_at": 0.0, "value": None})
    monkeypatch.setattr(fallback, "_API_KEY", "test-runner")
    monkeypatch.setattr(fallback, "CLAUDE_FALLBACK_LLM_URL", "")
    question = "TOKEN=private-value\n" + QUESTION
    assert await fallback.ask_fallback_llm(question, "yn") == "n"
    assert await fallback.ask_fallback_llm(question, "yn") is None
    assert await fallback.ask_fallback_llm(question, "any") == ""
    assert await fallback.ask_fallback_llm(question, "choice") is None
    assert await fallback.ask_fallback_llm(question, "yn", unconfigured="y") is None
    assert calls == ["GET"] + ["POST"] * 5


@pytest.mark.asyncio
async def test_tmux_startup_continues_then_leaves_chat_alone(monkeypatch, tmp_path):
    monkeypatch.setattr(pty_session, "_TMUX_SOCKET", f"startup-test-{os.getpid()}")
    monkeypatch.setattr(pty_session, "SCREEN_SAMPLE_INTERVAL_SEC", 0.1)
    ask = AsyncMock(return_value="n")
    monkeypatch.setattr(pty_session, "ask_fallback_llm", ask)
    script = (
        "import time; choice = input('Enable telemetry? [y/N] '); "
        "print('chosen', choice, flush=True); print('Type / for commands', flush=True); "
        "time.sleep(10)"
    )
    session = pty_session.PtySession(
        agent_id="startup", cmd=[sys.executable, "-uc", script],
        cwd=str(tmp_path), env={"PATH": os.environ["PATH"], "HOME": str(tmp_path)},
    )
    try:
        await session.start()
        assert await session.wait_until_input_ready(timeout=6)
        assert "chosen n" in session.tail_text()
        assert session._startup_until == 0
        ask.assert_awaited_once()
    finally:
        await session.close()
