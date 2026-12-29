"""
Claude Code backend — interactive (PTY) driver.

Anthropic has signalled that Claude Code's headless mode (`-p` / `--print`)
will soon be priced at API rates while the interactive TUI keeps the cheap
subscription pricing. This module drives the CLI in TUI mode through a PTY
so we can stay on the subscription plan.

The TUI is meant for humans, so we have to deal with:
  - ANSI escape codes / cursor moves / colors → strip with a regex
  - A startup banner before it accepts input
  - Single-keystroke confirmation prompts ("Y/n", arrow-key lists)
  - No explicit "response complete" sentinel → use an idle-silence window

For prompts we can't auto-answer with a static rule (e.g. "Should I delete
this file?"), we optionally consult an external OpenAI-compatible LLM
configured via env vars. When no fallback LLM is configured we fall back to
the safest default: "y" for Y/N and "1" (first option) for arrow-key lists.

Public API:
    run_interactive(cmd, cwd, env, prompt, preexec_fn=None) -> dict

Result shape mirrors RunnerBackend.run_sync's:
    {
      "status":     "success" | "error" | "timeout",
      "output":     str,
      "stderr":     str,
      "returncode": int | None,
    }
"""

from __future__ import annotations

import os
import re
import pty
import errno
import fcntl
import random
import struct
import select
import signal
import asyncio
import termios
import subprocess
from typing import Optional, Callable

import httpx
import pyte

from config import (
    CLAUDE_INTERACTIVE_IDLE_SECS,
    CLAUDE_INTERACTIVE_TIMEOUT,
    logger,
)
from backends.fallback_llm_resolver import resolve_fallback_llm
from backends.claude_token_store import run_blocking
from startup_prompts import BYPASS_PERMS_RE, PAUSE, build_trust_re, trust_answer_keys


# Fixed PTY size for the Claude Code TUI. Wider than typical terminals so
# the assistant's lines aren't pre-wrapped too aggressively, and tall enough
# that a normal answer fits on-screen (anything that scrolls off is captured
# in pyte's HistoryScreen scrollback). Operator-tunable via env vars.
_TERM_COLS = max(80, int(os.getenv("CLAUDE_PTY_COLS", "200")))
_TERM_ROWS = max(24, int(os.getenv("CLAUDE_PTY_ROWS", "60")))


# ─── ANSI stripping ────────────────────────────────────────────────────────
#
# Claude Code's TUI is heavily styled. We need a clean text view to detect
# prompts and to return readable output. This pattern catches:
#   - CSI sequences:   ESC [ ... letter
#   - OSC sequences:   ESC ] ... BEL  (window title, cwd, links)
#   - Other one-char escapes
#   - Carriage-return-only redraws (we keep \n but drop bare \r)

_ANSI_RE = re.compile(
    r"""
    \x1B \[ [0-?]* [ -/]* [@-~]      # CSI ... final
  | \x1B \] [^\x07]* (?: \x07 | \x1B \\ )   # OSC ... BEL or ST
  | \x1B [^\x1B\[\]]                # ESC + any single char (DECSC `7`,
                                    # DECRC `8`, charset selects `(B`, etc.)
                                    # — excludes [ and ] which open CSI/OSC.
    """,
    re.VERBOSE,
)
_CR_RE = re.compile(r"\r(?!\n)")


def _human_pause(base: float, jitter: float = 0.5) -> None:
    """Sleep `base * U(1-jitter, 1+jitter)` seconds.

    Used between simulated keystrokes (arrow + Enter) so we look less like a
    bot to the TUI's input event loop AND to give Ink time to render the new
    selection between two writes. Calls `time.sleep` (called from a thread
    executor, so the asyncio loop isn't blocked)."""
    import time as _time
    factor = 1.0 + random.uniform(-jitter, jitter)
    _time.sleep(max(0.0, base * factor))


def _terminate_proc(master_fd: int, proc: "subprocess.Popen") -> None:
    """Best-effort shutdown of the Claude CLI subprocess.

    The runner container drops most capabilities (cap_drop=ALL with a minimal
    cap_add list — see docker-compose) and the CLI subprocess runs under a
    per-agent UID, so the parent (root inside the container) has NO right to
    send signals to it. `proc.send_signal()` / `proc.terminate()` / `proc.kill()`
    therefore raise `PermissionError`, which previously bubbled out of
    `_drive_pty_blocking` and aborted the whole turn.

    Strategy now:
      1. Write Ctrl-C (`\\x03`) to the master end of the PTY. The kernel
         delivers SIGINT to the foreground process group of the slave side —
         this works without CAP_KILL because it's an I/O operation, not a
         signal call.
      2. Wait briefly. If still alive, try the regular signal API in case
         CAP_KILL is in fact available; swallow PermissionError silently.
      3. Last resort: SIGKILL via the signal API; if that also EPERM's,
         we've done what we can — `proc.wait` will finish whenever the CLI
         exits on its own from the SIGINT in step 1.
    """
    def _signal_safe(fn):
        try:
            fn()
        except (PermissionError, ProcessLookupError, OSError):
            pass

    try:
        os.write(master_fd, b"\x03")
    except OSError:
        pass
    try:
        proc.wait(timeout=2)
        return
    except subprocess.TimeoutExpired:
        pass

    _signal_safe(proc.terminate)
    try:
        proc.wait(timeout=2)
        return
    except subprocess.TimeoutExpired:
        pass

    _signal_safe(proc.kill)
    try:
        proc.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass


def _drain_stderr(proc: "subprocess.Popen", deadline_s: float = 2.0) -> str:
    """Drain whatever the child wrote to stderr without ever blocking the
    executor thread indefinitely.

    A plain `proc.stderr.read()` blocks until EOF, which may never come: the
    CLI can survive termination (signalling it can EPERM — see
    _terminate_proc) and its descendants (MCP servers, shell tools) inherit
    fd 2 and can keep the pipe open even after the CLI itself exits. Switch
    the fd non-blocking and pull already-buffered data within a short bounded
    window instead — the buffered content (e.g. the resume-miss sentinel) is
    still captured for the callers that inspect it.
    """
    if proc.stderr is None:
        return ""
    try:
        fd = proc.stderr.fileno()
        os.set_blocking(fd, False)
    except (OSError, ValueError):
        return ""
    import time as _time
    end = _time.monotonic() + deadline_s
    chunks: list[bytes] = []
    try:
        while True:
            try:
                data = os.read(fd, 65536)
            except (BlockingIOError, InterruptedError):
                data = None
            except OSError:
                break
            if data:
                chunks.append(data)
                continue
            if data == b"":
                break  # EOF — every writer closed its end
            remaining = end - _time.monotonic()
            if remaining <= 0 or proc.poll() is not None:
                break
            select.select([fd], [], [], min(0.2, remaining))
    except (OSError, ValueError):
        pass
    return b"".join(chunks).decode("utf-8", "replace")


def _strip_ansi(text: str) -> str:
    text = _ANSI_RE.sub("", text)
    text = _CR_RE.sub("", text)
    return text


# ─── Prompt detection ──────────────────────────────────────────────────────
#
# Patterns shaped on the Claude Code TUI output. They are best-effort: false
# negatives just mean the prompt isn't auto-answered (the model waits until
# idle-timeout, then we ship whatever was buffered). False positives are the
# real risk — keep these tight.

_YN_RE = re.compile(r"\[\s*y\s*/\s*n\s*\]\s*$", re.IGNORECASE | re.MULTILINE)
# `\s*` (not `\s+`) after the punctuation: Claude Code's TUI uses ANSI absolute
# cursor positioning (e.g. `\x1B[12G`) instead of literal spaces to lay out the
# option labels, so after _strip_ansi the buffer is compacted to `1.Auto`,
# `❯2.Darkmode`, etc. with no space between `.` and the label. Requiring a
# space here was making the theme-picker / onboarding screens invisible to
# `_looks_like_numbered_choice`, which left the driver waiting until hard
# timeout. The matched text is only counted, not extracted, so over-matching
# (e.g. ` 1.5`) is harmless.
_NUMBERED_RE = re.compile(r"^\s*[❯>]?\s*\d+[\.\)]\s*\S", re.MULTILINE)
# Trust-folder prompt: alternations shared with pty_session via
# startup_prompts (see its module docstring for the wording/layout caveats).
# Built WITHOUT pty_session's extra "contents of this directory" alternative
# on purpose: this trust branch preempts the numbered-choice / arrow-selector
# / fallback-LLM branches below, so widening it would change behavior here.
_TRUST_RE = build_trust_re()
# How many times we re-send the trust keystrokes before giving up. Each try
# re-reads the screen, so a handful rides out the CLI not yet on stdin.
_TRUST_MAX_ATTEMPTS = 12
# Bypass-permissions warning: shown when the CLI is started with
# `--dangerously-skip-permissions`. Two numbered options where the DEFAULT
# (option 1) is "No, exit" — picking the default would terminate the CLI.
# Match this explicitly so we can ship "2" (Yes, I accept) instead of the
# generic numbered-choice path that would send "1".
_BYPASS_PERMS_RE = BYPASS_PERMS_RE
# Arrow-key selector: a caret + a selector-y keyword nearby. Catches non-
# numbered onboarding menus like the post-theme-picker "Select login method"
# screen where each option is just preceded by `❯` (highlighted) or space
# (not highlighted). `\s*` between words because the TUI lays out text with
# absolute cursor moves, which `_strip_ansi` removes (so the buffer ends up
# as "Selectloginmethod" / "Entertoconfirm" etc. with no spaces).
_ARROW_HINT_RE = re.compile(
    r"(select\s*login\s*method"
    r"|select\s*an\s*option"
    r"|use\s*arrow"
    r"|press\s*enter\s*to\s*(confirm|continue|select))",
    re.IGNORECASE,
)


def _looks_like_yn_prompt(tail: str) -> bool:
    return bool(_YN_RE.search(tail))


def _looks_like_numbered_choice(tail: str) -> bool:
    # At least two numbered lines + an instruction keyword. Tightening the
    # heuristic so chat content that happens to include "1. foo\n2. bar"
    # doesn't trigger. `\s*` allows the strip-ANSI-compacted form too.
    matches = _NUMBERED_RE.findall(tail)
    if len(matches) < 2:
        return False
    return bool(re.search(
        r"(select|choose|press\s*\d|enter\s*your\s*choice|use\s*arrow)",
        tail, re.IGNORECASE,
    ))


def _looks_like_arrow_selector(tail: str) -> bool:
    # Caret present and the screen text mentions a selector. The caret alone
    # is too weak (it shows up in normal chat output too); pairing it with a
    # phrase like "select login method" keeps false positives down.
    if "❯" not in tail:
        return False
    return bool(_ARROW_HINT_RE.search(tail))


# ─── Fallback LLM ──────────────────────────────────────────────────────────

async def _ask_fallback_llm(question: str, kind: str) -> Optional[str]:
    """Send the interactive prompt to a configured OpenAI-compatible LLM
    and return a single-token decision. Returns None when no LLM is
    configured or the call fails — caller picks a safe default.

    The LLM config is resolved at call time from (in order):
      1. env vars CLAUDE_FALLBACK_LLM_URL/KEY/MODEL (operator override)
      2. the admin-selected entry exposed via /api/internal/runner-llm/claude-fallback

    kind: "yn"     → expect 'y' or 'n'.
          "choice" → expect a digit '1'..'9' (numbered list, type the digit).
          "arrow"  → expect a digit '1'..'9' (arrow-key menu, 1 = first
                      option; caller turns this into N-1 down arrows + Enter).
          "any"    → expect a single char ('y','n','1'-'9') OR the literal
                      string 'enter' to confirm the highlighted default.
                      Used as a catch-all advisor on unrecognised TUI screens
                      so we don't deadlock on a screen we don't have a regex
                      pattern for yet.
    """
    # resolve_fallback_llm does a blocking httpx call on a cache miss — keep
    # it off the event loop.
    cfg = await run_blocking(resolve_fallback_llm)
    if not cfg:
        return None

    if kind == "yn":
        instructions = (
            "You are answering a yes/no confirmation prompt that appeared in "
            "a coding assistant terminal. Reply with exactly ONE character: "
            "'y' to approve or 'n' to refuse. Prefer 'y' when the action is "
            "obviously safe and consistent with completing the user's task; "
            "prefer 'n' for irreversible destructive operations the user did "
            "not explicitly request (rm -rf, force push, etc.)."
        )
    elif kind == "arrow":
        instructions = (
            "You are answering an arrow-key selector that appeared in a "
            "coding assistant terminal. The options are listed in order; the "
            "currently-highlighted option is preceded by `❯`. Reply with "
            "exactly ONE digit (1-9) corresponding to the OPTION INDEX "
            "(1 = first option) that lets the assistant proceed with the "
            "user's task. For onboarding / login screens, prefer the "
            "subscription / default option; never pick options labeled "
            "'Cancel', 'Quit', 'Skip permissions', or 'Untrusted'."
        )
    elif kind == "any":
        instructions = (
            "You are reading a terminal screen displayed by Claude Code's CLI "
            "during startup. The runner is stuck waiting for input and we "
            "don't have a hardcoded handler for this screen. Decide what to "
            "press so the CLI proceeds to the actual chat (the user is "
            "waiting). Reply with EXACTLY one of:\n"
            "  - 'y' or 'n' for a yes/no question\n"
            "  - '1' through '9' to pick an option number\n"
            "  - 'enter' to press Enter (confirms the highlighted default)\n"
            "If the screen looks like a warning to accept, like 'Accept', "
            "'Continue', or a trust folder confirmation: prefer the option "
            "that proceeds (often the highlighted default — reply 'enter'). "
            "Never reply with anything that would cancel, exit, or quit."
        )
    else:
        instructions = (
            "You are answering a multiple-choice prompt that appeared in a "
            "coding assistant terminal. Reply with exactly ONE digit (1-9) "
            "corresponding to the safest option that lets the assistant "
            "proceed with the user's task. Prefer options labeled 'Yes', "
            "'Allow', 'Approve' over 'No' / 'Cancel'; never pick options "
            "labeled 'Delete forever' / 'Skip permissions' / 'Untrusted'."
        )

    body = {
        "model": cfg["model"],
        "messages": [
            {"role": "system", "content": instructions},
            {"role": "user", "content": f"Prompt:\n{question.strip()}\n\nYour reply (single character):"},
        ],
        "temperature": 0,
        # "any" needs room for "enter" (5 chars); the others only need 1.
        "max_tokens": 8 if kind == "any" else 4,
    }

    url = cfg["endpoint"].rstrip("/")
    if not url.endswith("/chat/completions"):
        url = url + "/chat/completions"

    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            r = await client.post(
                url,
                headers={
                    "Authorization": f"Bearer {cfg['apiKey']}",
                    "Content-Type": "application/json",
                },
                json=body,
            )
        if r.status_code != 200:
            logger.warning(f"[Interactive] Fallback LLM returned {r.status_code}: {r.text[:200]}")
            return None
        data = r.json()
        try:
            reply = (data.get("choices", [{}])[0].get("message", {}).get("content") or "").strip().lower()
        except (AttributeError, LookupError, TypeError):
            logger.warning("[Interactive] Fallback LLM returned an unexpected payload", exc_info=True)
            return None
        if not reply:
            return None
        # "any" advisor: accept "enter" as a literal symbolic Enter (returned
        # as the empty string so the caller's _ship_keystroke("") sends just
        # \r). Otherwise fall through to single-char extraction.
        if kind == "any" and "enter" in reply:
            return ""
        # Take the first meaningful char
        for ch in reply:
            if ch in "yn123456789":
                return ch
        return None
    except (httpx.HTTPError, httpx.InvalidURL, ValueError) as e:
        logger.warning(f"[Interactive] Fallback LLM call failed: {e}", exc_info=True)
        return None


# ─── PTY driver ────────────────────────────────────────────────────────────

# Banner sentinels we wait for before sending the user's prompt.
_INPUT_READY_HINTS = (
    "▌",                 # the "type a message" caret
    "> ",                # generic prompt indicator
    "│",                 # box-drawing the input area
    "Type / for commands",
    "Try \"",
)


def _read_pty(fd: int, chunk: int = 4096) -> bytes:
    """Non-blocking-style read. Returns b'' if no data available."""
    try:
        return os.read(fd, chunk)
    except OSError as e:
        if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EIO):
            # EIO is what we get on Linux when the slave side has closed
            return b""
        raise


def _drive_pty_blocking(
    cmd: list[str],
    cwd: str,
    env: dict,
    prompt: str,
    preexec_fn: Optional[Callable] = None,
    idle_secs: float = CLAUDE_INTERACTIVE_IDLE_SECS,
    total_timeout: int = CLAUDE_INTERACTIVE_TIMEOUT,
    fallback_resolver: Optional[Callable[[str, str], Optional[str]]] = None,
    on_event: Optional[Callable[[dict], None]] = None,
) -> dict:
    """Blocking PTY driver. Run from a thread executor — DO NOT call from the
    asyncio event loop directly.

    fallback_resolver is called for unrecognised interactive prompts. It must
    be a synchronous callable returning the single-character reply or None.

    on_event, when provided, is invoked on each new fragment of Claude's
    response as the TUI repaints. The callback runs on the executor thread,
    so callers in an asyncio context should marshal back to the event loop
    via `loop.call_soon_threadsafe(...)`. The dict shape is:
        {"type": "thinking", "content": "<incremental delta>"}
    Deltas are emitted as "thinking" (not "text") so the UI can render them
    in a transient/spinner block while the response is being composed. The
    full, polished reply is returned in the final dict's "output" field —
    the caller is expected to yield it as a single "text" event at the end.
    on_event is purely additive: callers can ignore it.
    """

    master_fd, slave_fd = pty.openpty()

    # Tell the slave-side PTY the agreed dimensions BEFORE the child execs so
    # the TUI lays out at our chosen size (pyte uses the same size to
    # reconstruct the screen). Failure here is non-fatal — the TUI will fall
    # back to its default ~80x24 and pyte will just see a smaller virtual
    # screen.
    try:
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ,
                    struct.pack("HHHH", _TERM_ROWS, _TERM_COLS, 0, 0))
    except OSError as e:
        logger.debug(f"[Interactive] TIOCSWINSZ failed: {e}")

    try:
        proc = subprocess.Popen(
            cmd,
            cwd=cwd,
            env={**env, "COLUMNS": str(_TERM_COLS), "LINES": str(_TERM_ROWS)},
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=subprocess.PIPE,
            preexec_fn=preexec_fn,
            close_fds=True,
        )
    except Exception as e:
        logger.exception("[Interactive] Failed to spawn the CLI")
        os.close(master_fd)
        os.close(slave_fd)
        return {"status": "error", "output": "", "stderr": str(e), "returncode": None}

    # We keep the slave open on the parent side too so we can detect EIO
    # cleanly later. Close it now — the child has its own dup.
    os.close(slave_fd)

    # Pyte virtual terminal — feeds the raw bytes through a proper terminal
    # emulator so we get the final screen state (text laid out at absolute
    # positions, redraws collapsed) instead of the messy concatenation that
    # `_strip_ansi` produces.
    screen = pyte.HistoryScreen(_TERM_COLS, _TERM_ROWS, history=2000, ratio=0.5)
    stream = pyte.ByteStream(screen)

    import time
    deadline = time.monotonic() + total_timeout
    last_data_at = time.monotonic()
    waiting_for_input_ready = True
    prompt_sent = False
    raw_buf = bytearray()
    visible_buf = ""  # ANSI-stripped, used for prompt detection
    # Cooldown so we don't re-ship the same auto-answer while the TUI repaints
    # after our keystroke. Bumped a bit higher than _drive_pty_blocking's
    # select() tick (0.2s) so we don't fire twice on the same screen.
    last_auto_answer_at = 0.0
    AUTO_ANSWER_COOLDOWN_S = 1.0
    # Offset into raw_buf at which to start the next detection. After each
    # auto-answer we bump this to len(raw_buf) so we don't re-detect prompts
    # belonging to screens we've already dismissed (e.g. the theme picker
    # lines are still in raw_buf when the login-method screen renders, and
    # without this offset our numbered-choice regex would keep matching the
    # old options).
    detection_offset = 0
    # Streaming bookkeeping: when on_event is provided, we recompute the
    # pyte-extracted reply after each chunk and push only the new tail to
    # the caller. `last_pushed` is the cumulative text already shipped via
    # the polished pyte path. `stream_raw_offset` tracks how far into
    # raw_buf we've pushed the raw fallback stream — used when pyte can't
    # be trusted (long replies that overflow the virtual screen).
    last_pushed = ""
    last_push_at = 0.0
    stream_raw_offset = 0
    # One-shot screens that we should answer exactly once per session,
    # regardless of detection_offset. Without this, if the TUI renders two
    # such screens in the SAME PTY chunk (e.g. trust folder + bypass-perms
    # warning), the first match bumps detection_offset past the second's
    # text and we never see it again. Tracking by name means we can dispense
    # with the offset bump for these and just consult the whole buffer.
    resolved_screens: set[str] = set()
    # Retry budget for the trust screen (see the trust branch below); a
    # one-element list so the nested resolver can mutate it.
    trust_attempts = [0]
    STREAM_THROTTLE_S = 0.15  # avoid hammering on every single byte arrival
    # Whitespace-stripped, lowercased prefix of the user prompt — used to
    # recognize and skip the TUI's prompt echo in the raw stream fallback.
    # We take up to 40 chars; anything longer than that is enough to be
    # unique versus normal assistant content.
    _prompt_echo_needle = (
        re.sub(r"\s+", "", prompt.strip()[:40]).lower() if prompt.strip() else ""
    )
    # Hide raw-stream chrome that's pure TUI bookkeeping. We strip line by
    # line so we don't accidentally remove user content that happens to
    # contain the same words.
    _CHROME_LINE_RE = re.compile(
        r"("
        # Status bar / footer
        r"⏵⏵.*bypass.*permissions"
        r"|✓\s*Anthropic.*marketplace"
        r"|✻\s*\w+\s+for\s+\d+s"               # ✻ Crunched for 3s
        r"|\(\d+s\s*·\s*[↓↑]?\s*\d+\s*tokens?\)" # (3s · ↓74 tokens)
        r"|●\s*high\s*·"                         # ● high·/effort
        # Welcome banner content
        r"|welcome\s+back"
        r"|tips\s+for\s+getting\s+started"
        r"|run\s+/init"
        r"|what.s\s+new"
        r"|/release-notes"
        r"|/usage.*per-category"
        r"|/diff.*detail.*view"
        r"|/plugin.*to\s+see"
        r"|Opus.*with.*effort.*Claude\s+API"
        r"|~/projects"
        r"|claude\s+code\s+v\d"
        # Pure decoration
        r"|^\s*[─━╌═│┃┌┐└┘├┤┬┴┼╭╮╰╯▐▛▜▌▝▘▚▞]+\s*$"
        r"|^\s*[✶✻✽✢●·*]\s*$"
        r"|^\s*❯\s*$"
        r"|^\s*\d+\s*$"                          # bare numbers (line counters)
        r")",
        re.IGNORECASE,
    )

    def _ship_keystroke(ch: str) -> None:
        try:
            os.write(master_fd, (ch + "\r").encode())
        except OSError:
            pass

    def _push_text_delta() -> None:
        """Push progress to the caller as `thinking` deltas.

        Strategy in two steps:
        1. **Pyte path (clean)**: try to extract the polished `● `-bullet
           reply. If it extends what we've already shipped, push the tail.
        2. **Raw fallback (verbose)**: when pyte produces no usable delta
           (typically because a long reply has scrolled off the virtual
           screen), push freshly-stripped lines from raw_buf — minus the
           known TUI chrome lines. Less clean but guarantees the user sees
           live progress even on long answers.

        Throttled so the executor thread doesn't drown the asyncio queue
        on bursty PTY writes. Skipped when on_event isn't provided.
        """
        nonlocal last_pushed, last_push_at, stream_raw_offset
        if on_event is None:
            return
        now = time.monotonic()
        if now - last_push_at < STREAM_THROTTLE_S:
            return

        # 1) Polished pyte delta
        pushed_clean = False
        try:
            current = _extract_assistant_reply_from_screen(screen)
        except Exception as e:
            logger.warning(f"[Interactive] streaming extract failed: {e}", exc_info=True)
            current = ""
        if current and current != last_pushed and current.startswith(last_pushed):
            delta = current[len(last_pushed):]
            if delta.strip():
                try:
                    on_event({"type": "thinking", "content": delta})
                except Exception as e:
                    logger.warning(f"[Interactive] on_event failed: {e}", exc_info=True)
                last_pushed = current
                last_push_at = now
                # Treat the raw stream as caught up too, otherwise we'd
                # double-emit the same characters.
                stream_raw_offset = len(raw_buf)
                pushed_clean = True

        # 2) Raw fallback — only when pyte didn't produce a usable delta.
        if not pushed_clean:
            new_bytes = bytes(raw_buf[stream_raw_offset:])
            if not new_bytes:
                return
            new_text = _strip_ansi(new_bytes.decode("utf-8", "replace"))
            kept: list[str] = []
            for line in new_text.splitlines():
                if not line.strip():
                    continue
                if _CHROME_LINE_RE.search(line):
                    continue
                # Skip the TUI echoing back the user's prompt. The TUI lays
                # out the prompt with absolute cursor moves so by the time
                # _strip_ansi runs the spaces are gone — compare both
                # sides on a whitespace-stripped basis.
                if (_prompt_echo_needle and
                        _prompt_echo_needle in re.sub(r"\s+", "", line).lower()):
                    continue
                if line.startswith("● "):
                    line = line[2:]
                kept.append(line)
            stream_raw_offset = len(raw_buf)
            if not kept:
                return
            delta = "\n".join(kept)
            try:
                on_event({"type": "thinking", "content": delta})
            except Exception as e:
                logger.warning(f"[Interactive] on_event raw failed: {e}", exc_info=True)
            last_push_at = now

    def _maybe_auto_answer() -> Optional[str]:
        """Detect a known interactive prompt on the NEW content since the last
        auto-answer and ship a reply (consulting the fallback LLM when
        available).

        Called on every chunk — including BEFORE the user's prompt has been
        sent — so first-run onboarding screens (theme picker, login-method,
        trust folder, …) don't deadlock the driver waiting for an input-ready
        hint that will never appear. A 1 s cooldown prevents firing twice on
        the same screen; the `detection_offset` window prevents misfiring on
        stale content from a previous screen.

        Side effect: every time we auto-answer a screen, we also bump
        `stream_raw_offset` so that the dismissed screen's text (e.g. the
        bypass-permissions warning) is not pushed as part of a subsequent
        `thinking` delta. Without this the user would see the warning's
        full text leak into their chat's thinking block.
        """
        nonlocal last_auto_answer_at, detection_offset, stream_raw_offset
        if time.monotonic() - last_auto_answer_at < AUTO_ANSWER_COOLDOWN_S:
            return None

        # `fresh` window = content since the LAST detected/repeat-able prompt
        # (used for Y/N + numbered choice, which can legitimately reappear).
        # `full_tail` window = the whole buffer (used for one-shot onboarding
        # screens like trust, bypass, arrow-selector — we track which ones
        # we've already answered via `resolved_screens` so we can't deadlock
        # if two of them arrive in the same PTY chunk).
        fresh = _strip_ansi(bytes(raw_buf[detection_offset:]).decode("utf-8", "replace"))
        tail = fresh[-1024:]
        full_tail = _strip_ansi(raw_buf.decode("utf-8", "replace"))[-2048:]

        if _looks_like_yn_prompt(tail):
            answer = (fallback_resolver(tail, "yn") if fallback_resolver else None) or "y"
            logger.info(f"[Interactive] Y/N prompt → '{answer}' (prompt_sent={prompt_sent})")
            _ship_keystroke(answer)
            last_auto_answer_at = time.monotonic()
            detection_offset = len(raw_buf)
            stream_raw_offset = len(raw_buf)
            return answer
        if "trust" not in resolved_screens and _TRUST_RE.search(full_tail):
            # The accepting option is NOT reliably the highlighted one: 2.1.258
            # renders "❯ No, exit" first, so the bare Enter this used to send
            # confirmed "No, exit" and the CLI exited at startup. Derive the
            # move from the screen instead (trust_answer_keys); an empty recipe
            # means "unreadable" — send nothing and let a later frame retry,
            # rather than confirming a row we haven't identified.
            # Read the CURRENT screen, not the concatenated stream: the
            # dialog repaints, and choosing a row off a stale frame is how
            # a confirm lands on the wrong option.
            keys = trust_answer_keys("\n".join(screen.display)) or trust_answer_keys(full_tail)
            if not keys:
                logger.debug("[Interactive] Trust-folder prompt unreadable — retrying")
            else:
                logger.info(
                    f"[Interactive] Trust-folder prompt → “Yes, I trust this folder” "
                    f"({len(keys)} key(s)) (prompt_sent={prompt_sent})"
                )
                for item in keys:
                    if item is PAUSE:
                        # Critical: let the TUI repaint its selection before the
                        # confirming Enter lands (same as the bypass branch).
                        _human_pause(0.12)
                        continue
                    try:
                        os.write(master_fd, item)
                    except OSError:
                        pass
                # RETRYABLE on purpose (unlike the other one-shot screens): the
                # dialog paints before the CLI starts reading stdin, so an early
                # attempt is regularly swallowed. Safe to repeat because the keys
                # come from the CURRENT screen — once the dialog is gone the
                # recipe finds no accept row and sends nothing, and if only the
                # move landed the next pass just confirms. Give up after a
                # bounded number of tries and leave the dialog to the user.
                trust_attempts[0] += 1
                if trust_attempts[0] >= _TRUST_MAX_ATTEMPTS:
                    logger.warning(
                        "[Interactive] Trust-folder prompt did not clear after "
                        f"{trust_attempts[0]} attempts — leaving it"
                    )
                    resolved_screens.add("trust")
                last_auto_answer_at = time.monotonic()
                stream_raw_offset = len(raw_buf)
                return "1"
        if "bypass" not in resolved_screens and _BYPASS_PERMS_RE.search(full_tail):
            # `--dangerously-skip-permissions` warning. Option 1 is "No, exit"
            # (the highlighted default) and option 2 is "Yes, I accept". We
            # MUST navigate to option 2 then press Enter — the TUI ignores
            # the `2` keystroke for selection and a bare Enter confirms the
            # currently-highlighted "No, exit" (the CLI then exits rc=1).
            # The pause is critical: without it the `\r` reaches the TUI
            # before it has processed the Down event, so the selection
            # stays on option 1 and the CLI exits.
            logger.info(f"[Interactive] Bypass-permissions warning → option 2 (Down+Enter) (prompt_sent={prompt_sent})")
            try:
                os.write(master_fd, b"\x1b[B")  # CSI B = Down arrow
                _human_pause(0.12)
            except OSError:
                pass
            _ship_keystroke("")  # Bare Enter to confirm
            resolved_screens.add("bypass")
            last_auto_answer_at = time.monotonic()
            stream_raw_offset = len(raw_buf)
            return "2"
        if _looks_like_numbered_choice(tail):
            answer = (fallback_resolver(tail, "choice") if fallback_resolver else None) or "1"
            logger.info(f"[Interactive] Numbered-choice → '{answer}' (prompt_sent={prompt_sent})")
            _ship_keystroke(answer)
            last_auto_answer_at = time.monotonic()
            detection_offset = len(raw_buf)
            stream_raw_offset = len(raw_buf)
            return answer
        if "arrow" not in resolved_screens and _looks_like_arrow_selector(full_tail):
            # Arrow-key menu (e.g. "Select login method"). Consult the
            # fallback LLM with kind="arrow" to pick an option index 1-9.
            # When no LLM is configured, default to 1 (the first / pre-
            # highlighted option, which for onboarding screens is the
            # subscription/Claude default).
            raw = fallback_resolver(full_tail, "arrow") if fallback_resolver else None
            try:
                target = int(raw) if raw else 1
            except (TypeError, ValueError):
                target = 1
            target = max(1, min(9, target))
            logger.info(f"[Interactive] Arrow-selector → option #{target} (prompt_sent={prompt_sent})")
            # Navigate from the top assuming the highlight starts at option 1.
            # That holds for the screens we know about (login method, etc.);
            # if a future screen starts elsewhere we'll land one off, which
            # the LLM can recover from on the next round. A short pause
            # between keystrokes is required: the TUI processes input on its
            # render tick, and back-to-back writes get coalesced before it
            # has updated the selection. Pauses jitter so the input doesn't
            # look mechanical.
            try:
                for _ in range(target - 1):
                    os.write(master_fd, b"\x1b[B")  # CSI B = Down arrow
                    _human_pause(0.07)
            except OSError:
                pass
            _human_pause(0.07)
            _ship_keystroke("")  # Bare Enter to confirm
            resolved_screens.add("arrow")
            last_auto_answer_at = time.monotonic()
            stream_raw_offset = len(raw_buf)
            return str(target)

        # Last-resort "unknown screen advisor": when none of the specific
        # patterns matched, the user prompt hasn't been sent yet, and the
        # TUI has been quiet for a few seconds, consult the fallback LLM
        # with the whole visible buffer and ship whatever it suggests.
        # Without this branch, ANY future Claude Code onboarding screen we
        # haven't modeled yet would deadlock the runner.
        if (
            not prompt_sent
            and fallback_resolver is not None
            and tail.strip()
            and time.monotonic() - last_data_at > 3.0
        ):
            answer = fallback_resolver(tail, "any")
            if answer is not None:
                shipped = answer if answer in "yn123456789" else ""
                logger.info(
                    f"[Interactive] Unknown-screen advisor → "
                    f"{repr(shipped) if shipped else 'Enter'} (prompt_sent=False)"
                )
                _ship_keystroke(shipped)
                last_auto_answer_at = time.monotonic()
                detection_offset = len(raw_buf)
                stream_raw_offset = len(raw_buf)
                return shipped or "enter"
        return None

    try:
        while True:
            if time.monotonic() > deadline:
                logger.warning("[Interactive] Hard timeout reached, killing CLI")
                _terminate_proc(master_fd, proc)
                # Close the master end before draining stderr so a child that
                # survived _terminate_proc (EPERM case) at least sees EOF on
                # its stdin and gets a chance to exit on its own. The finally
                # below tolerates the double close.
                try:
                    os.close(master_fd)
                except OSError:
                    pass
                master_fd = -1
                stderr_out = _drain_stderr(proc)
                return {
                    "status": "timeout",
                    "output": _strip_ansi(visible_buf),
                    "stderr": stderr_out,
                    "returncode": proc.returncode,
                }

            r, _, _ = select.select([master_fd], [], [], 0.2)
            if r:
                chunk = _read_pty(master_fd)
                if chunk:
                    raw_buf.extend(chunk)
                    try:
                        stream.feed(chunk)
                    except Exception as e:
                        # A malformed escape sequence shouldn't kill the
                        # whole session; fall back to text-only extraction.
                        logger.debug(f"[Interactive] pyte feed error (ignored): {e}", exc_info=True)
                    visible_buf = _strip_ansi(raw_buf.decode("utf-8", "replace"))
                    last_data_at = time.monotonic()

                    if waiting_for_input_ready and any(h in visible_buf for h in _INPUT_READY_HINTS):
                        waiting_for_input_ready = False

                    if not prompt_sent and not waiting_for_input_ready:
                        # Send the prompt. In Claude Code's TUI, bare Enter
                        # submits the message — for multi-line prompts we
                        # encode each newline as ESC+Enter (Alt+Enter), which
                        # is how the TUI inserts a literal newline. A final
                        # plain Enter submits.
                        try:
                            encoded = prompt.replace("\n", "\x1b\r")
                            os.write(master_fd, encoded.encode("utf-8"))
                            os.write(master_fd, b"\r")
                        except OSError as e:
                            logger.warning(f"[Interactive] Failed to send prompt: {e}")
                        prompt_sent = True
                        last_data_at = time.monotonic()
                        # Anchor the raw streaming window to NOW so the
                        # welcome banner / "What's new" tips that flashed
                        # right before the input box appeared don't leak
                        # into the user-visible thinking stream.
                        stream_raw_offset = len(raw_buf)
                        continue

                    # Auto-answer interactive prompts — runs both before and
                    # after the user prompt is delivered. Before delivery it
                    # unblocks first-run onboarding (theme picker, login-
                    # method, trust folder); after delivery it answers mid-
                    # turn Y/N and numbered-choice prompts. The helper reads
                    # raw_buf[detection_offset:] directly so stale prompts
                    # from already-dismissed screens don't fire again.
                    _maybe_auto_answer()

                    # Stream incremental assistant text to the caller once
                    # the user prompt has been delivered — before that, any
                    # `●` we see is from the welcome banner / onboarding,
                    # not Claude's reply, so streaming it would just leak
                    # chrome to the chat.
                    if prompt_sent:
                        _push_text_delta()

            # If the child exited, we're done.
            if proc.poll() is not None:
                logger.info(
                    f"[Interactive] Child exited (rc={proc.returncode}, "
                    f"prompt_sent={prompt_sent}, raw_len={len(raw_buf)}) — "
                    f"exiting loop after {time.monotonic() - (deadline - total_timeout):.1f}s"
                )
                break

            # Silence-time auto-answer reprobe: if the CLI rendered two
            # screens in the SAME PTY chunk (e.g. trust folder + bypass
            # warning at startup), the first one matched + consumed our
            # offset-bumped window, and the second one was never re-tested
            # — because `_maybe_auto_answer` only runs on new chunks. Run
            # it again on silence so the second screen gets handled.
            stuck_silence = time.monotonic() - last_data_at
            if stuck_silence > 1.5:
                _maybe_auto_answer()

            # Diagnostic: every ~10s of silence (before the idle window kicks
            # in), dump a short tail of the visible buffer so we can see
            # what's on screen when the CLI looks stuck. Helps distinguish
            # "Claude is generating tokens" from "we missed an interactive
            # screen and the CLI is waiting for input we'll never send".
            if stuck_silence > 10.0 and stuck_silence < 11.0:
                tail_dbg = _strip_ansi(raw_buf[-512:].decode("utf-8", "replace"))
                logger.info(
                    f"[Interactive] Silent for {stuck_silence:.1f}s "
                    f"(prompt_sent={prompt_sent}, raw_len={len(raw_buf)}) — "
                    f"tail: {tail_dbg[-300:]!r}"
                )

            # Idle-based "response complete" detection — only after the prompt
            # has been delivered.
            if prompt_sent and (time.monotonic() - last_data_at) > idle_secs:
                logger.info(f"[Interactive] Idle window ({idle_secs}s) reached — closing CLI")
                # Send `/exit` so the CLI terminates cleanly and flushes.
                try:
                    os.write(master_fd, b"/exit\r")
                except OSError:
                    pass
                # Give it a beat to drain; if it doesn't exit on its own,
                # fall through to the PTY-based Ctrl-C path that doesn't
                # require CAP_KILL.
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    _terminate_proc(master_fd, proc)
                break
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass

    stderr_out = _drain_stderr(proc)

    visible = _strip_ansi(raw_buf.decode("utf-8", "replace"))
    # Prefer the pyte-reconstructed screen when available — it gives us the
    # TUI's true final state with absolute-cursor layout collapsed, so the
    # extractor only has to recognize `● ` bullet lines for Claude's reply.
    output_text = ""
    try:
        output_text = _extract_assistant_reply_from_screen(screen)
    except Exception as e:
        logger.warning(f"[Interactive] pyte extraction failed, falling back: {e}", exc_info=True)
    if not output_text:
        output_text = _extract_assistant_reply(visible, prompt)

    status = "success" if proc.returncode in (0, None) and output_text else "error"
    logger.info(
        f"[Interactive] Returning status={status} rc={proc.returncode} "
        f"output_len={len(output_text)} raw_len={len(visible)} "
        f"stderr_len={len(stderr_out)}"
    )
    if status == "error" and stderr_out:
        logger.warning(f"[Interactive] stderr (first 500): {stderr_out[:500]}")
    return {
        "status": status,
        "output": output_text,
        "raw_visible": visible,
        "stderr": stderr_out,
        "returncode": proc.returncode,
    }


def _pyte_screen_lines(screen) -> list[str]:
    """Flatten a pyte HistoryScreen into a list of rendered lines, history
    scrollback first, then the currently-visible display."""
    lines: list[str] = []
    history = getattr(screen, "history", None)
    if history is not None:
        # `history.top` is a deque of buffers. Each buffer is a dict-like
        # mapping column index → pyte Char. Sort columns to get the line in
        # the right order.
        for buf in list(history.top):
            lines.append("".join(buf[col].data for col in sorted(buf)).rstrip())
    try:
        for line in screen.display:
            lines.append(line.rstrip())
    except (AssertionError, IndexError):
        # pyte cannot measure a cell holding no character: keep the history.
        logger.debug("[Interactive] pyte could not render the screen", exc_info=True)
    return lines


def _extract_assistant_reply_from_screen(screen) -> str:
    """Pull Claude's response out of a fully-rendered pyte screen.

    The TUI marks each assistant message with a `● ` bullet at the start of
    the line; continuation lines are indented with two spaces. Everything
    else (caret `❯`, status banner `⏵⏵ bypass permissions…`, spinner glyphs
    `✶ ✻ ✽ ✢ ·`, box drawing, "What's new" panel) is chrome we want to drop.
    """
    lines = _pyte_screen_lines(screen)
    blocks: list[list[str]] = []
    current: list[str] = []
    in_block = False
    empty_run = 0

    for raw_line in lines:
        line = raw_line.rstrip()
        if line.startswith("● "):
            if current:
                blocks.append(current)
                current = []
            current.append(line[2:].rstrip())
            in_block = True
            empty_run = 0
        elif in_block and line.startswith("  "):
            # Continuation line (Claude wraps its replies with a 2-space hang).
            if empty_run:
                current.extend([""] * empty_run)
                empty_run = 0
            current.append(line[2:].rstrip())
        elif in_block and not line.strip():
            # Tolerate a single blank line inside an answer (paragraph break);
            # two or more close the block.
            empty_run += 1
            if empty_run >= 2:
                blocks.append(current)
                current = []
                in_block = False
                empty_run = 0
        else:
            if current:
                blocks.append(current)
                current = []
            in_block = False
            empty_run = 0

    if current:
        blocks.append(current)

    return "\n\n".join("\n".join(b).strip() for b in blocks if b).strip()


def _extract_assistant_reply(visible: str, user_prompt: str) -> str:
    """Best-effort: drop the CLI's banner/welcome/input echo and return the
    assistant text. If we can't find a clean boundary, return the whole
    visible buffer trimmed."""
    if not visible:
        return ""

    # Try to drop everything up to the echoed user prompt
    needle = user_prompt.strip().splitlines()[0][:80] if user_prompt.strip() else ""
    if needle:
        idx = visible.rfind(needle)
        if idx >= 0:
            visible = visible[idx + len(needle):]

    # Strip box-drawing characters that may surround the input area
    cleaned = re.sub(r"[│┃┌┐└┘├┤┬┴┼─━╭╮╰╯]+", " ", visible)
    # Collapse runs of whitespace
    cleaned = re.sub(r"[ \t]{2,}", " ", cleaned)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip()

    # Drop leading/trailing artefacts known to be CLI chrome
    for sentinel in (
        "Welcome to Claude Code",
        "/help for help",
        "Type / for commands",
        "Press Ctrl+C",
        "Bypassing Permissions",
    ):
        cleaned = cleaned.replace(sentinel, "")

    return cleaned.strip()


async def run_interactive(
    cmd: list[str],
    cwd: str,
    env: dict,
    prompt: str,
    preexec_fn: Optional[Callable] = None,
    on_event: Optional[Callable[[dict], None]] = None,
) -> dict:
    """Async wrapper around the blocking PTY driver. Runs the driver in a
    thread pool so we don't block the FastAPI event loop.

    The fallback-LLM resolver is set up here (async-aware) and bridged into
    the blocking driver via an `asyncio.run_coroutine_threadsafe` shim.

    `on_event` is forwarded to the driver. The driver runs in a thread
    executor, so the callback fires from that thread — wrap it with
    `loop.call_soon_threadsafe(...)` on the caller side to bridge back to
    the asyncio event loop without races.
    """
    loop = asyncio.get_running_loop()

    def _sync_resolver(question: str, kind: str) -> Optional[str]:
        try:
            fut = asyncio.run_coroutine_threadsafe(_ask_fallback_llm(question, kind), loop)
            return fut.result(timeout=25)
        except Exception as e:
            logger.warning(f"[Interactive] Resolver bridge failed: {e}", exc_info=True)
            return None

    return await loop.run_in_executor(
        None,
        lambda: _drive_pty_blocking(
            cmd=cmd,
            cwd=cwd,
            env=env,
            prompt=prompt,
            preexec_fn=preexec_fn,
            idle_secs=CLAUDE_INTERACTIVE_IDLE_SECS,
            total_timeout=CLAUDE_INTERACTIVE_TIMEOUT,
            fallback_resolver=_sync_resolver,
            on_event=on_event,
        ),
    )
