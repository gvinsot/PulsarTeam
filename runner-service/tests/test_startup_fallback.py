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
from backends import claude_interactive
from startup_prompts import is_sensitive, startup_dialog

QUESTION = "Use existing settings? [Y/n]"

# The label is wrapped, compacted or boxed by the terminal.
SENSITIVE = [
    "Enter your verification\ncode: 123456\nPress Enter to continue",
    "Enter your verifi\n  cation code: 123456\nPress Enter to continue",
    "Enter your verificationcode: 123456\nPress Enter to continue",
    "│ Enter your verification │\n│ code: 123456            │\nPress Enter to continue",
    "Your one-time\ncode: 123456\nPress Enter to continue",
    "Detected a custom API\nkey: 123456. Use it? [y/n]",
    "Paste the\ncode 123456\nPress Enter to continue",
    "Your code is\n123-456\nPress Enter to continue",
    "Open https://login.test/device?user_\ncode=123456\nPress Enter to continue",
    # Generic labels, and values that are not plain digits.
    "Your code (valid 10 minutes): 123456\nPress Enter to continue",
    "123456 is your code\nPress Enter to continue",
    "Co\nde: ABCD-\nEFGH\nPress Enter to continue",
    "O\nTP: 123456\nPress Enter to continue",
    "To\nken: private-value\nPress Enter to continue",
    "P\nIN: 1234\nPress Enter to continue",
    # The product name is not a free pass for a code.
    "Your Claude code: 123456\nPress Enter to continue",
    "Your Claude code is ABCDEFGH\nPress Enter to continue",
    "Your Claude Code is ABCDEFGH\nPress Enter to continue",
    "Your new key private-value\nPress Enter to continue",
    "Your code review-value\nPress Enter to continue",
    "Run code ABCDEFGH\nPress Enter to continue",
]
# Generic labels are sensitive whatever the value looks like and however it is introduced.
SENSITIVE += [
    f"{intro}\nPress Enter to continue"
    for label in ("token", "secret", "code", "PIN", "key")
    for intro in (
        f"Your {label} is private-value", f"Your {label} is ABCDEFGH", f"Your {label} is abcdefgh",
        f"Your {label}\nprivate-value", f"Your {label} → private-value",
        f"Your new {label} is: private-value", f"Here is your {label} private-value",
    )
]
# No wording, compaction or case may turn a label into an ordinary word.
SENSITIVE += [
    f"{text}\nPress Enter to continue"
    for label in ("key", "PIN", "OTP", "code", "token", "secret")
    for value in ("private-value", "ABCDEFGH", "abcdefgh")
    for text in (
        *(f"{verb} {label}\n{value}" for verb in
          ("Enter the", "Type the", "Enter", "Use this", "Copy the following", "Confirm")),
        f"Your{label}is{value}", f"your{label.lower()}is{value}", f"Enterthe{label}{value}",
        f"{label} {value}", f"The {label} → {value}",
    )
]
# Nor may an exception absorb a label or its value.
SENSITIVE += [
    f"{text}\nPress Enter to continue"
    for value in ("abcdefgh", "ABCDEFGH", "private-value", "ready-value", "123456")
    for text in (
        *(f"{intro} {name} {link}{value}"
          for intro in ("Your", "Enter the", "Here is")
          for name in ("Claude Code", "claude code", "ClaudeCode", "OpenCode", "VS Code")
          for link in ("", "is ", ": ")),
        f"YourClaudeCodeis{value}", f"Your code editor {value}", f"Your key board{value}",
        f"Press any key: {value}", f"Your 2 tokens {value}",
    )
]
SENSITIVE += ["O.T.P. 123456\nPress Enter to continue", "YourP\nINisABCDEFGH\nPress Enter to continue"]
# A narrow terminal can cut the label or the value at any character.
SENSITIVE += [
    f"{text[:i]}{cut}{text[i:]}\nPress Enter to continue"
    for text in ("Code: 123456", "Your code is 123456", "Your token is private-value",
                 "Your secret is private-value", "Your code is ABCDEFGH",
                 "Enter the key private-value", "YourPINisABCDEFGH", "YourOTPisABCDEFGH",
                 "Your Claude Code is abcdefgh")
    for cut in ("\n", " │\n│ ")
    for i in range(1, len(text))
]
# Cursor-positioned layouts also cut inside a line.
SENSITIVE += [
    f"{text[:i]}{cut}{text[i:]}\nPress Enter to continue"
    for text in ("Enter your verification: abcdefgh", "YourPINis123456", "YourOTPis123456", "EnterthePIN123456", "Your TOTP is 123456",
                 "Go toPIN 123456", "Enter aPIN 123456", "Your code is 123456",
                 "Enter the key private-value", "Your Claude Code is abcdefgh")
    for cut in (" ", "    ", "\t", ".", "-", "_", "│", " │ ", "\u200b")
    for i in range(1, len(text))
]
SENSITIVE += [
    f"Your{a.join(label)}is123456\nPress Enter to continue"
    for label in ("PIN", "OTP") for a in (" ", "\t", ".", "_", "│", " │\n│ ")
]
SENSITIVE += ["Skip insertPIN123456\nPress Enter to continue",
              "Do not pasteP INis123456\nPress Enter to continue"]
# Other labels, requests for typed input, and numbers with no label at all.
SENSITIVE += [
    f"{text}\nPress Enter to continue"
    for text in (
        *(f"{intro} {value}" for value in ("123456", "abcdefgh", "private-value") for intro in (
            "Enter your verification:", "Your verification is", "Verify:", "Authenticator:",
            "Authorization:", "Enter the value:", "Type your answer:", "Paste it here:",
            "Enterthevalue", "Enter the name")),
        "123456", "123 456", "123-456", "12\n3456", "│ 123 │\n│ 456 │", "Received 12345678",
    )
]
# Any request for typed input, whatever the field, and any layout of an unlabelled number.
SENSITIVE += [
    f"{text}{end}"
    for end in ("\nPress Enter to continue", "? [y/n]")
    for text in (
        *(f"{verb} {field}: private-value"
          for verb in ("Enter", "Type", "Input", "Provide", "Insert", "Submit", "Supply",
                       "Specify", "Fill in", "Please enter", "Press Enter, type", "En\nter")
          for field in ("value", "name", "a value", "an email", "account", "it below")),
        "Entervalue private-value", "Press Enter value private-value",
        "Enter your choice: private-value", "Enter your choice private-value",
        "Enter continue-value", "Enter to continue: private-value", "Press Enter to continue private-value",
        "Press Enter to continue\nprivate-value", "ＥＮＴＥＲ value: abcdefgh",
        *(f"{'123456'[:i]}{cut}{'123456'[i:]}" for i in range(1, 6)
          for cut in (".", "_", "-", ",", "/", "·", " . ", "\u200b", "\u00ad", "\t", "\n", " │\n│ ")),
        "1.2.3.4.5.6", "1 2 3 4 5 6", "12.34.56", "1.2.3456", "12-34-56", "１２３４５６", "١٢٣٤٥٦",
        "1. 23456", "12345\n6.", "2026-12-291", "127.0.0.1.123456", "v1.2.3-456789",
    )
]
# An exception only holds before something known to be harmless.
SENSITIVE += [
    text
    for use in ("Press any key", "Hit any key", "Use the arrow keys", "The key bindings",
                "Select a code theme", "Open code review", "Up to 200k tokens", "Welcome to Claude Code")
    for sep in (" ", "\n", " │\n│ ", ": ", " is ", " = ", " - ")
    for value in ("private-value", "abcdefgh", "ABCDEFGH")
    for text in (f"{use}{sep}{value}", f"{use}{sep}{value}\nPress Enter to continue",
                 f"{use}{sep}{value}? [y/n]")
]
# Leetspeak digit-substitution must not evade label detection (Security Analyst 3,
# verify round 8): a malicious CLI could display "Your t0k3n is: …" to bypass the
# filter and exfiltrate the value to the fallback LLM provider.
SENSITIVE += [
    f"{intro}\nPress Enter to continue"
    for label in (
        "t0k3n", "s3cr3t", "p4ssw0rd", "p4sswd", "pwd", "k3y", "p4ssphr4s3",
        "cr3d3nt14l", "mn3m0nic", "p1n", "0tp", "v3r1f1c4t10n", "4uth3ntic4t10n",
        "4uth0r1z4t10n", "b34r3r", "4ct1v4t10n", "c0nf1rm4t10nnumb3r",
        "s33dphr4s3", "r3c0v3ryphr4s3", "b4ckupphr4s3", "2f4", "mf4",
    )
    for intro in (
        f"Your {label} is: private-value", f"Your {label} is ABCDEFGH",
        f"Enter your {label}: private-value", f"Enter the {label}\nprivate-value",
        f"{label}: private-value", f"Your new {label} is: private-value",
    )
]
# Leetspeak input verbs must also be caught.
SENSITIVE += [
    f"{verb} value: private-value\nPress Enter to continue"
    for verb in ("3nt3r", "typ3", "1nput", "pr0vid3", "p4st3", "1ns3rt", "subm1t")
]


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
    *SENSITIVE,
])
def test_known_incomplete_and_sensitive_screens_are_not_delegated(screen):
    assert startup_dialog(screen) is None


@pytest.mark.parametrize("screen", [
    "Welcome to Claude Code 2.1.145\nPress Enter to continue",
    "Welcome to ClaudeCode!\nPress Enter to continue",
    "Select a login\n› Codex\n  Gemini\nPress Enter to continue",
    "Codex works in your codebase. Press Enter to continue",
    "Select a code theme\n› 1. Dark\n  2. Light",
    "Claude Code v2.1.145\nReady in 2026. Press Enter to continue",
    "OpenCode 1.0.2000\nPress Enter to continue",
    "VS Code detected on port 3000. Press Enter to continue",
    "Your codebase has 12345 files. Press Enter to continue",
    "Claude Code is ready\nPress Enter to continue",
    "Claude can make mistakes, especially when running code.\n"
    "Only use it with code you trust\nhttps://code.claude.com/docs/en/security\n"
    "Press Enter to continue",
    "Select a model\n› 1. Large (1M tokens)\n  2. Small (200k tokens)",
    "Typing shortcuts and key bindings are ready. Press Enter to continue",
    "Your keyboard is supported. Press Enter to continue",
    "Select a tool\n› 1. Claude Code\n  2. OpenCode\n  3. Codex",
    "Use the arrow keys to choose\n› Simple\n  Full",
    "Skip in 5 seconds, do not panic. Press Enter to continue",
    "Press any key to continue, or press Enter to continue",
    "Use the arrow keys to navigate, then press Enter to select\n› Simple\n  Full",
    "Enter your choice\n1. Simple\n2. Full",
    "Released 2026-12-29 on port 3000, then press Enter to continue",
    "Enter your choice [1-2]:\n1. Simple\n2. Full",
    "Select a provider\n› 1. Local\n  2. Enterprise\nEnter to confirm · Esc to cancel",
    "Select a project type\n› 1. TypeScript\n  2. Python\n↑/↓ to move, Enter to select",
    "Listening on http://127.0.0.1:3000 with Codex 0.157.1000. Press Enter to continue",
    "Server on port 12345\nSelect layout\n1. Simple\n2. Full",
    "Setup: installing the app in /workspace. Press Enter to continue",
    "Root privileges are not provided.\nNeed help?\nInstall the docs. Press Enter to continue",
])
def test_ordinary_screens_mentioning_code_are_still_delegated(screen):
    assert startup_dialog(screen) is not None


def test_padded_screens_are_checked_quickly():
    """The check runs on the event loop: no pattern may backtrack over the layout."""
    started = time.monotonic()
    for text in ("enter your choice", "press enter to", "1m tokens", "claude", "arrow keys to", "1."):
        assert startup_dialog((text + " " * 500) * 7) is None
        is_sensitive((text + " " * 500) * 7)
    assert time.monotonic() - started < 1


@pytest.fixture
def provider(monkeypatch):
    """A configured provider that approves everything; returns what it was sent."""
    sent = []

    def handler(request):
        sent.append(request.content.decode())
        return httpx.Response(200, json={"choices": [{"message": {"content": "enter"}}]})

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(handler)))
    monkeypatch.setattr(fallback, "CLAUDE_FALLBACK_LLM_URL", "https://provider.test/v1")
    monkeypatch.setattr(fallback, "CLAUDE_FALLBACK_LLM_KEY", "test-provider")
    return sent


@pytest.mark.asyncio
@pytest.mark.parametrize("screen", ["Welcome!\nPress Enter to continue", *SENSITIVE])
async def test_sensitive_screen_reaches_neither_provider_nor_keyboard(monkeypatch, provider, screen):
    session, written = session_for(monkeypatch, ["vibe"], screen)
    session._check_startup_dialog()
    if session._startup_task:
        await session._startup_task
    if screen in SENSITIVE:
        assert (provider, written) == ([], [])
    else:
        assert len(provider) == 1 and written == [b"\r"]


@pytest.mark.asyncio
@pytest.mark.parametrize("screen", [
    *SENSITIVE,
    "TOKEN=private-value\n" + QUESTION,
    "TOKEN=private-\nvalue\n" + QUESTION,
])
async def test_no_caller_can_send_a_credential(provider, screen):
    """The one-shot Claude driver has its own parser and calls the resolver directly."""
    for kind in ("any", "enter", "yn", "choice", "arrow"):
        assert await fallback.ask_fallback_llm(screen, kind, unconfigured="y") is None
    assert provider == []


@pytest.mark.asyncio
@pytest.mark.parametrize("screen", ["Use verification code: 123456? [y/n]", *SENSITIVE])
async def test_sensitive_screen_gets_no_default_without_a_model(monkeypatch, screen):
    resolve = AsyncMock(return_value=None)
    monkeypatch.setattr(fallback, "resolve_fallback_llm", resolve)
    for kind, default in (("yn", "y"), ("choice", "1"), ("arrow", "1")):
        assert await fallback.ask_fallback_llm(screen, kind, unconfigured=default) is None
    resolve.assert_not_awaited()


@pytest.mark.parametrize("screen, typed", [
    ("Use existing settings? [y/n]", b"y"),
    ("Use verification code: 123456? [y/n]", b""),
    ("Use co\nde: 123456? [y/n]", b""),
    ("Select a code: 123456\n1. Use it\n2. Skip", b""),
    # The label is further back than the window of the stream sent as question.
    ("Your verification code\n" + " .\n" * 30 + "." * 1100 + "\n123456? [y/n]", b""),
])
@pytest.mark.parametrize("resolver", ["bridge", None])
def test_claude_driver_types_nothing_on_a_sensitive_screen(
    monkeypatch, tmp_path, screen, typed, resolver,
):
    """Real PTY, no model configured: the driver's own defaults must be held back."""
    monkeypatch.setattr(fallback, "resolve_fallback_llm", AsyncMock(return_value=None))
    received = tmp_path / "typed"
    script = (
        "import os, select, sys\n"
        f"print({screen!r}, end='', flush=True)\n"
        "ready = select.select([0], [], [], 1.5)[0]\n"
        f"open({str(received)!r}, 'wb').write(os.read(0, 10).strip() if ready else b'')\n"
    )

    def bridge(question, kind):
        default = {"yn": "y", "choice": "1", "arrow": "1"}.get(kind)
        return asyncio.run(fallback.ask_fallback_llm(question, kind, unconfigured=default))

    claude_interactive._drive_pty_blocking(
        [sys.executable, "-c", script], str(tmp_path), {"PATH": os.environ["PATH"]}, "",
        total_timeout=5, fallback_resolver=bridge if resolver else None,
    )
    assert received.read_bytes() == typed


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
async def test_model_selection_cache_and_exact_reply(monkeypatch):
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
        return httpx.Response(200, json={"choices": [{"message": {"content": next(replies)}}]})

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(handler)))
    monkeypatch.setattr(fallback, "_CACHE", {"fetched_at": 0.0, "value": None})
    monkeypatch.setattr(fallback, "_API_KEY", "test-runner")
    monkeypatch.setattr(fallback, "CLAUDE_FALLBACK_LLM_URL", "")
    question = QUESTION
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
