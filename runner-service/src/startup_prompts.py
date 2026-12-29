"""
Startup-prompt knowledge shared by the two PTY drivers.

The shared-PTY broker (pty_session) auto-answers known CLI startup
confirmations from the declarative STARTUP_PROMPTS table below; the one-shot
interactive driver (backends/claude_interactive) reuses the trust/bypass
regexes but keeps its own answer recipes (it ships keystrokes through a
blocking, jittered, offset-tracking path the broker doesn't have).

Leaf module by design: it imports only re/dataclasses. pty_session must not
import anything from the backends package — backends/__init__ instantiates
the BACKEND singleton (and raises on unknown RUNNER_TYPE) at package import.
"""
from __future__ import annotations

import re
from dataclasses import dataclass


# Sentinel inside a StartupPrompt.keys recipe: wait one render tick
# (asyncio.sleep(0.12)) before sending the remaining keystrokes, so the TUI
# has repainted its selection highlight before the confirming Enter lands.
PAUSE = object()


# Trust-folder prompt: the wording varies across Claude Code CLI versions
# AND the TUI lays each word out with absolute cursor positions (so after
# ANSI-stripping the buffer is compacted to e.g. "Isthisaprojectyou…trust?").
# `\s*` between every word matches either form. Each alternative is
# distinctive enough that over-matching against chat content is unlikely.
#
# Shared as an alternation LIST, not a compiled pattern: pty_session appends
# one extra wording (the directory variant) that claude_interactive must NOT
# match — its trust branch preempts the numbered-choice/arrow/fallback-LLM
# branches, so widening its regex would change behavior there.
_TRUST_ALTERNATIVES_BASE = (
    r"do\s*you\s*trust\s*this\s*folder",
    r"is\s*this\s*a\s*project\s*you\s*(created|trust)",
    r"trust\s*this\s*folder\s*\?",
    r"yes,?\s*i\s*trust\s*this\s*folder",
)


def build_trust_re(extra_alternatives: tuple = ()) -> re.Pattern:
    """Compile the trust-folder prompt regex from the shared alternation
    list, optionally extended with caller-specific wordings."""
    alternatives = _TRUST_ALTERNATIVES_BASE + tuple(extra_alternatives)
    return re.compile("(" + "|".join(alternatives) + ")", re.IGNORECASE)


# The trust screen's option ORDER is not stable across Claude Code versions.
# 2.1.258 renders the destructive option as the highlighted default:
#
#     Security guide
#     ❯ No, exit
#       Yes, I trust this folder
#     Enter to confirm · Esc to cancel
#
# so the bare Enter both drivers used to send picked "No, exit" and the CLI
# exited at startup — verified in a runner container: after Enter the tmux
# server is gone, while Down+Enter reaches the prompt. Hardcoding "one Down"
# would just move the bug to the next reordering, so the keystrokes are derived
# from the screen instead: find the accept line, find the selection marker, and
# walk from one to the other.
# Codex >= 0.15x words its accept row "Trust and continue" (question: "Trust
# this folder? Codex can read, edit, and run files here…").
_TRUST_ACCEPT_RE = re.compile(
    r"(yes,?\s*i\s*trust\s*this\s*folder|yes,?\s*continue|trust\s*and\s*continue)",
    re.IGNORECASE,
)
# Markers Claude Code has used for the highlighted row. A bare ">" is
# deliberately absent: it appears in the assistant's own markdown. These are the
# UTF-8 glyphs; the CLI falls back to ASCII ones only without a UTF-8 locale,
# which the runner never does (the image sets LANG=C.UTF-8 and sanitize_env
# allowlists LANG/LC_ALL/LC_CTYPE). If that ever changes the recipe reads no
# marker and answers nothing, which is the safe direction.
_SELECTION_MARKERS = ("❯", "›", "▶")
# The marker must be on a line near the accept line — beyond that we are
# looking at unrelated chrome (the input caret uses ❯ too).
_TRUST_MARKER_WINDOW = 6
# A trust dialog with more options than this is not one we understand.
_TRUST_MAX_STEPS = 4


def _walk_to_option_keys(screen: str, option_re: re.Pattern, max_steps: int) -> tuple:
    """Keystrokes that move the selection marker onto the LAST line matching
    `option_re` and confirm it. Returns () when the layout can't be read."""
    lines = screen.splitlines()
    accept_idx = None
    for idx in range(len(lines) - 1, -1, -1):
        if option_re.search(lines[idx]):
            accept_idx = idx
            break
    if accept_idx is None:
        return ()
    marker_idx = None
    lo = max(0, accept_idx - _TRUST_MARKER_WINDOW)
    hi = min(len(lines), accept_idx + _TRUST_MARKER_WINDOW + 1)
    for idx in range(hi - 1, lo - 1, -1):
        if any(marker in lines[idx] for marker in _SELECTION_MARKERS):
            marker_idx = idx
            break
    if marker_idx is None:
        return ()
    steps = accept_idx - marker_idx
    if abs(steps) > max_steps:
        return ()
    move = b"\x1b[B" if steps > 0 else b"\x1b[A"  # CSI B / CSI A = Down / Up
    keys: tuple = tuple(move for _ in range(abs(steps)))
    # The confirming Enter must land AFTER the TUI has repainted its selection,
    # or it confirms the row we were moving off (see the bypass recipe).
    return keys + (PAUSE, b"\r") if keys else (b"\r",)


def trust_answer_keys(screen: str) -> tuple:
    """Keystrokes that select "Yes, I trust this folder" and confirm it.

    `screen` is the ANSI-stripped tail of the TUI. Returns an empty tuple when
    the layout can't be read — callers must then send NOTHING and retry on a
    later frame. Doing nothing leaves the dialog up for the user; guessing
    wrong exits the CLI, which is how this bug presented.
    """
    return _walk_to_option_keys(screen, _TRUST_ACCEPT_RE, _TRUST_MAX_STEPS)


# Bypass-permissions warning: shown when the CLI is started with
# `--dangerously-skip-permissions`. Two numbered options where the DEFAULT
# (option 1) is "No, exit" — picking the default would terminate the CLI.
BYPASS_PERMS_RE = re.compile(
    r"(bypass\s*permissions\s*mode|yes,?\s*i\s*accept)",
    re.IGNORECASE,
)

# Codex's update prompt. Current releases render
#
#     Update available · 0.150.0 → 0.157.1
#     Release notes: https://github.com/openai/codex/releases/latest
#     › 1. Update now (runs `npm install -g @openai/codex@latest`)
#       2. Skip
#       3. Skip until next version
#
# The "runs `…`" command depends on how Codex was installed (npm, bun, brew,
# the standalone script), so only its "(runs" prefix is matched — the heading
# also changed across releases, so it isn't required. `\s*` everywhere
# tolerates the cursor-positioned layout that ANSI-stripping compacts.
# The match requires the last row ("Skip until next version") so a partially
# painted frame never triggers a keystroke early.
CODEX_UPDATE_RE = re.compile(
    r"(update\s*now\s*\(\s*runs"
    r".{0,400}?skip\s*until\s*next\s*version)",
    re.IGNORECASE | re.DOTALL,
)


def codex_update_answer_keys(screen: str) -> tuple:
    """Keystroke that dismisses Codex's update prompt: Esc ("esc skip").

    Runners normally never see this dialog (configure_codex_permissions writes
    `check_for_update_on_startup = false`); this is the safety net for a config
    that didn't take. It must not contain Enter. The dialog's DEFAULT row is
    "1. Update now", which runs `npm install -g` as the per-agent UID, fails
    with EACCES and exits codex with status 1. The former Down+Enter recipe
    killed the CLI that way in prod: the dialog paints before codex reads
    stdin, the Down was swallowed and the Enter that followed 120 ms later
    landed on "Update now". A swallowed Esc does nothing, so it can be retried.

    Derived from the screen, so it is sent only while the dialog is still
    painted. A stray Esc on the chat screen would interrupt a running turn.
    """
    return (b"\x1b",) if CODEX_UPDATE_RE.search(screen) else ()


OPENCODE_UPDATE_RE = re.compile(
    r"(new\s+release\s+v?\d+(?:\.\d+){1,3}"
    r".{0,500}\bis\s+available\b"
    r".{0,500}would\s+you\s+like\s+to\s+update\s+now\??)",
    re.IGNORECASE | re.DOTALL,
)


@dataclass(frozen=True)
class StartupPrompt:
    """One auto-answerable startup confirmation for the shared PTY broker."""
    key: str                 # dedup key in PtySession._auto_answered
    pattern: re.Pattern      # matched against the ANSI-stripped output tail
    # Keystrokes (bytes), with an optional PAUSE sentinel — or a callable taking
    # the matched screen and returning that tuple, for a dialog whose option
    # order moves between CLI versions. An empty result means "can't read this
    # screen": the caller sends nothing and retries on a later frame instead of
    # confirming a row it hasn't identified.
    keys: object
    description: str         # log wording: "Auto-answer <description> prompt"
    keys_label: str          # log wording for the keystrokes sent


# Table order is match priority (checked first to last).
STARTUP_PROMPTS: tuple[StartupPrompt, ...] = (
    # Codex's update prompt: Esc ("esc skip"), never Enter — the default row
    # is the destructive "Update now". Derived from the screen so it can be
    # retried while the dialog stays up.
    StartupPrompt(
        key="codex_update",
        pattern=CODEX_UPDATE_RE,
        keys=codex_update_answer_keys,
        description="codex update",
        keys_label="Esc (skip)",
    ),
    # OpenCode's update prompt: move Left to "No", confirm after a render tick.
    StartupPrompt(
        key="opencode_update",
        pattern=OPENCODE_UPDATE_RE,
        keys=(b"\x1b[D", PAUSE, b"\r"),
        description="opencode update",
        keys_label="Left+Enter",
    ),
    # Trust folder / directory. The accepting option is NOT reliably the
    # highlighted one
    # (2.1.258 highlights "No, exit"), so the move is computed from the screen
    # — see trust_answer_keys.
    StartupPrompt(
        key="trust",
        pattern=build_trust_re(
            (r"do\s*you\s*trust\s*the\s*contents\s*of\s*this\s*director(y|ies)",)
        ),
        keys=trust_answer_keys,
        description="trust-folder",
        keys_label="move to trust/continue accept option+Enter",
    ),
    # On the bypass-permissions warning, option 1 is "No, exit" and option 2
    # is "Yes, I accept". Move down once, then confirm after a render tick.
    StartupPrompt(
        key="bypass",
        pattern=BYPASS_PERMS_RE,
        keys=(b"\x1b[B", PAUSE, b"\r"),
        description="bypass-permissions",
        keys_label="Down+Enter",
    ),
)


# The shared terminal can contain a user's draft or an entire task. Only
# recognise actionable startup dialogs, never arbitrary quiet terminal text.
_YES_NO = re.compile(r"\by(?:es)?\s*/\s*n(?:o)?\b[\])]?\s*[:?]?\s*$", re.I)
_OPTION = re.compile(r"^([❯›▶>])?\s*([1-9])[.)]\s+\S")
_MENU = re.compile(r"\b(select|choose|pick|enter your choice|use (?:the )?arrow)\b", re.I)
_CONFIRM = re.compile(r"\b(?:press |hit )?enter (?:to )?(?:confirm|continue|select)\b", re.I)
# Searched in a screen reduced to its letters and digits: a terminal wraps a label
# anywhere, draws borders through it, and cursor-positioned TUIs lose its spaces.
_SENSITIVE_LABEL = re.compile(
    r"password|passphrase|passcode|credential|"
    r"(?:api|secret|private|access|auth|license)key|"
    r"(?:access|auth|authentication|refresh|bearer|session|security|api|personal)token|"
    r"(?:device|user|verification|authorization|authentication|auth|security|onetime|"
    r"confirmation|login|signin|pairing|recovery|backup|activation|access|pin|sms|2fa|mfa|digit)code(?!x)|"
    r"(?:enter|paste|type|copy|input|provide)(?:the|your|this|a|following)*(?:code(?!x)|token|secret|pin(?!g))",
)
# Generic labels ("Code: 123456") are only sensitive next to a value. Product names
# and dotted versions ("Claude Code 2.1.145") are not one.
_VERSION = re.compile(r"\bv?\d+(?:\.\s*\d+){2,}")
_SENSITIVE_VALUE = re.compile(
    r"(?:code(?:is)?|(?<!claude)(?<!open)(?<!vs)code(?!x|base)[a-z0-9]{0,40}?|"
    r"otp[a-z]{0,20}|pin(?:is)?)\d{4}|"
    r"\d{4}is(?:the|your)[a-z]{0,20}code(?!x|base)"
)
# Same idea where the separators or the case carry the meaning: whitespace and
# borders are dropped, punctuation is kept.
_SENSITIVE_ASSIGNMENT = re.compile(
    r"(?i:(?<!claude)(?<!open)code|token|secret|pin|passwd|pwd)[:=]\S|"
    r"(?i:key)[:=][\w-]{0,40}?\d{4}|"
    r"(?i:code(?:is)?)[:=]?[A-Z0-9]{3,}-[A-Z0-9]{3,}"
)
_LAYOUT = r"[\s|\u2500-\u257f]"
_OTP = re.compile(rf"\b(?:t{_LAYOUT}*)?o{_LAYOUT}*t{_LAYOUT}*p\b", re.I)
# The rules above need a value of a known shape, but "Your token is private-value" has
# none. So a generic label is sensitive by default, whatever follows it, except in the
# harmless uses below. Do not add value formats here: extend the harmless uses if an
# ordinary startup screen is held back.
_HARMLESS_LABEL = re.compile(
    # Product names, in their own spelling: "Your Claude code" is not one.
    r"(?:Claude-?Code|CLAUDECODE|claude-?code|[Oo]pen-?[Cc]ode|OPENCODE|VS-?Code|vscode)"
    r"(?!(?i:is|:|=)[A-Z0-9])|"
    r"(?i:codex|codebase)|"
    # Source code.
    r"(?i:sourcecode|code(?:theme|editor|style|review|assistant|agent|block|snippet|completion))"
    r"(?!(?i:is)|[-:=])|"
    r"(?i:write|writing|edit|editing|run|running|execute|executing|review|reviewing|with)code"
    r"(?=[.,;!]|and|in|on|with|youtrust|Press)|"
    r"code\.(?:claude|visualstudio)\.com|/code(?=/)|"
    # Model sizes and quotas.
    r"\d[KkMm]?(?i:tokens)(?!(?i:is|are)|[:=])|(?i:tokens?(?:usage|limit|count|budget))(?!(?i:is)|[:=])"
)
_GENERIC_LABEL = re.compile(
    r"code|token|secret|(?:recovery|seed|backup)phrase|"
    r"(?<!any)key(?:is|[:=])|"
    r"(?:your|paste|provide|input|copy)[a-z]{0,12}key(?!s|board|bind|chain|map)",
    re.I,
)
# Too short to be searched without word boundaries ("typing").
_PIN = re.compile(rf"\bp{_LAYOUT}*i{_LAYOUT}*n\b", re.I)
_SENSITIVE_URL = re.compile(r"https?://.*[?&#][\w-]*(?:code|token|key|secret)=", re.I)


def is_sensitive(text: str) -> bool:
    """Whether the text asks for or shows a credential, however it is laid out.
    Such a screen goes to the user, never to a model."""
    squashed = re.sub(_LAYOUT + "+", "", text)
    return bool(
        _SENSITIVE_LABEL.search(re.sub(r"[\W_]+", "", text).lower())
        or _SENSITIVE_VALUE.search(re.sub(r"[\W_]+", "", _VERSION.sub("", text)).lower())
        or _SENSITIVE_ASSIGNMENT.search(squashed)
        or _SENSITIVE_URL.search(squashed)
        or _OTP.search(text)
        or _PIN.search(text)
        # A separator, so that removing a harmless use cannot join its neighbours.
        or _GENERIC_LABEL.search(_HARMLESS_LABEL.sub("\0", squashed))
    )


def unwrap(text: str) -> str:
    """Rejoin wrapped lines, for patterns that need a credential in one piece."""
    return re.sub(rf"{_LAYOUT}*\n{_LAYOUT}*", "", text)


@dataclass(frozen=True)
class StartupDialog:
    kind: str
    question: str
    count: int = 0
    selected: int = 0

    def same_menu(self, other: StartupDialog) -> bool:
        """Only the highlight may change between an arrow key and Enter."""
        def labels(question: str) -> str:
            return re.sub(r"(?m)^[ \t]*[❯›▶>]?[ \t]*", "", question)

        return (self.kind == other.kind == "arrow"
                and self.count == other.count and labels(self.question) == labels(other.question))

    def keys(self, reply: str | None) -> tuple:
        if self.kind == "enter" and reply == "":
            return (b"\r",)
        if self.kind == "yn" and reply in ("y", "n"):
            return (reply.encode(), b"\r")
        if not reply or len(reply) != 1 or reply not in "123456789" or int(reply) > self.count:
            return ()
        if self.kind == "choice":
            return (reply.encode(), b"\r")
        delta = int(reply) - self.selected
        arrow = b"\x1b[B" if delta > 0 else b"\x1b[A"
        return (arrow,) * abs(delta) + (b"\r",)


def startup_dialog(screen: str) -> StartupDialog | None:
    """Parse the visible dialog, leaving even partial known prompts to their recipes."""
    screen = screen.strip()
    if not screen or len(screen) > 4096 or is_sensitive(screen):
        return None
    if any(prompt.pattern.search(screen) for prompt in STARTUP_PROMPTS):
        return None
    lines = [line.strip() for line in screen.splitlines() if line.strip()]
    if _YES_NO.search(lines[-1]):
        return StartupDialog("yn", "\n".join(lines[-2:]))

    numbered = [m for line in lines if (m := _OPTION.match(line))]
    confirm = _CONFIRM.search(lines[-1])
    if numbered:
        if not (_MENU.search(screen) or confirm) or len(numbered) < 2:
            return None
        if [int(m[2]) for m in numbered] != list(range(1, len(numbered) + 1)):
            return None
        markers = [int(m[2]) for m in numbered if m[1]]
        if not markers:
            return StartupDialog("choice", screen, len(numbered))
        if len(markers) == 1:
            return StartupDialog("arrow", screen, len(numbered), markers[0])
        return None

    # Plain arrow menus have a heading followed by one line per option.
    heading = next((i for i, line in enumerate(lines) if _MENU.search(line)), None)
    if heading is not None:
        options = lines[heading + 1:]
        if confirm:
            options = options[:-1]
        markers = [i for i, s in enumerate(options, 1) if s.startswith(_SELECTION_MARKERS)]
        if len(markers) == 1 and 2 <= len(options) <= 9:
            return StartupDialog("arrow", "\n".join(lines[heading:]), len(options), markers[0])
        return None
    if confirm and not any(line.startswith(_SELECTION_MARKERS) for line in lines):
        return StartupDialog("enter", "\n".join(lines[-3:]))
    return None
