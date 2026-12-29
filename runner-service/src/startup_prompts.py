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
import unicodedata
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
_LAYOUT = r"[\s|\u2500-\u257f]"
# A screen that mentions one of these is sensitive, whatever comes before or after:
# earlier versions tried to recognise the value or the sentence and kept missing some.
# Searched in the letters and digits only, because a terminal wraps a label anywhere,
# draws borders through it, and cursor-positioned TUIs lose its spaces.
_SENSITIVE_LABEL = re.compile(
    r"code|token|secret|key|password|passwd|pwd|passphrase|credential|2fa|mfa|mnemonic|"
    r"(?:recovery|seed|backup)phrase|pin|otp|"
    r"verif|authenticat|authorization|bearer|activation|confirmationnumber|"
    # A request to type something is not a confirmation: no answer of ours can be right,
    # and what is already typed may be a credential, whatever its name. The verb is enough;
    # "Press Enter to continue" and the like are excluded below.
    r"enter|type|input|provide|paste|insert|submit|supply|specify|fillin"
)
# A one-time code needs no label at all: six digits are sensitive whatever separates them,
# except in these forms.
_HARMLESS_NUMBER = re.compile(
    r"""
    (?:\bv|\bversion\s+|\b(?:claude\s?code|opencode|codex|cli)\s+v?)
      \d{1,3}\.\d{1,3}\.\d{1,5}(?![\w-]|\.\d)
    | (?<![\w.-])20\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![\w-]|\.\d)
    | (?<![\w.-])(?:127\.0\.0\.1|0\.0\.0\.0)(?::\d{2,5})?(?![\w-]|\.\d)
    # The number of a menu option.
    | ^[^\w\n]*\d[.)][ \t]+(?=[^\W\d])
    """,
    re.I | re.X | re.M,
)
# The only exceptions, matched on the screen as displayed so that each one is made of
# whole words. When in doubt leave a use out: the cost is one manual answer, while a
# wrong exception sends a credential to the provider. List what may follow a use, never
# what may not: "Press any key private-value". "~" stands for optional layout, "END" for
# the end of a phrase.
_HARMLESS_USE = re.compile(
    r"""
    (?<![a-z0-9])(?:codex|codebase|keyboard|keybindings?)(?![\w-])(?!~[:=→])
    | \bkey~bindings(?=~(?:END|(?:is|are)~(?:ready|available|enabled)(?![\w-])))
    # Product names, only before something known not to be a value.
    | (?P<product>claude~-?code|open-?code|vs~-?code)(?=~(?:
          END
        | v?\d+(?:\.\d+){2,}(?![\w-])
        | (?:press|detected|can|will|may|wants|requires
            |is~(?:ready|installed|running|starting|available|up~to~date))(?![\w-])
      ))
    # Source code.
    | \b(?P<topic>code~(?:theme|editor|style|review|assistant|agent|block|snippet|completion)s?)
      (?=~(?:END))
    | \b(?:write|writing|edit|editing|run|running|execute|executing|review|reviewing)~code
      (?=[.,;!]~(?:$|only\b|press\b))
    | \bwith~code~you~trust\b
    | \bcode\.(?:claude|visualstudio)\.com(?=/|\s|$)
    # Model sizes.
    | \b\d+(?:\.\d+)?[km]~tokens(?=~(?:END))
    # Keys to press, and menus.
    | \b(?:press|hit)~enter(?=~(?:END|(?:to~)?(?:CONFIRM)~(?:END)))
    | \benter~(?:to~)?(?:CONFIRM)(?=~(?:END))
    | \benter~(?:your~(?:choice|selection|option)|the~number~of~your~(?:choice|selection))
      (?=(?:~[\[(]1-\d[\])])?(?:~:)?~(?:$|[❯›▶]|\d[.)]\s))
    | \b(?:project|account|session|plan)~type(?=~(?:END))
    | \b(?:press|hit)~any~key(?=~(?:$|to~(?:continue|start|exit|close|skip)(?![\w-])))
    | \barrow~keys?(?=~(?:$|to~(?:choose|select|navigate|move|change|pick)(?![\w-])))
    """.replace("END", r"$|[.,;!?)❯›▶·•↑↓]|\d[.)]\s")
    .replace("CONFIRM", "confirm|continue|select|proceed|start|accept|close|exit|skip")
    .replace("~", _LAYOUT + "*"),
    re.I | re.X,
)
# "Your code editor", "Enter Claude Code": what follows may well be a credential.
_ASKS_FOR = re.compile(r"(?:your|new|enter|paste|type|copy|input|provide|the)$", re.I)
# Short enough to appear inside or across ordinary words, which are excluded below. Any
# other occurrence counts, wherever the terminal cuts it ("YourP INis…").
_HARMLESS_WORD = re.compile(
    r"\b(?:then|enterprise|center|typescript|providers?|provided|typing|mapping|skipping|shipping|stopping|dropping|wrapping|helping|keeping|"
    r"developing|grouping|scraping|escaping|spinners?|spinning|pinned|opinions?|alpine)\b",
    re.I,
)
# "skip in", "not possible": only the gap after a whole known word is excluded, so a label
# further on is still found. Leave out words that a cut label can produce: "to PIN" gives
# "toP IN", "a PIN" gives "aPI N", "TOTP" gives "TOT P".
_HARMLESS_GAP = re.compile(
    r"\b(?:(?:skip|up|help|app|step|stop|setup|startup|backup|popup|keep|group|loop|drop|"
    r"desktop|laptop|develop|mcp|pip)(?=[\W_]+in)|(?:not|cannot|root|boot|robot)(?=[\W_]+p))",
    re.I,
)


def _drop_harmless(match: re.Match) -> str:
    before = re.sub(_LAYOUT + "+", "", match.string[:match.start()][-200:])
    if (match["product"] or match["topic"]) and _ASKS_FOR.search(before):
        return match[0]
    # A separator, so that removing a harmless use cannot join its neighbours.
    return "\0"


# Leetspeak digit→letter substitutions used to evade label detection.
# A malicious CLI could display "Your t0k3n is: …" to bypass the filter.
# 2 and 6 are skipped: too common in versions, ports and dates, where mapping
# would false-positive. 1 maps to i (not l): l-substitution does not occur in
# any sensitive label, while i does (pin, verification, credential, …).
_LEET_MAP = str.maketrans({
    "0": "o",
    "1": "i",
    "3": "e",
    "4": "a",
    "5": "s",
    "7": "t",
    "8": "b",
    "9": "g",
})


def is_sensitive(text: str) -> bool:
    """Whether the text may ask for or show a credential, however it is laid out.
    Such a screen goes to the user, never to a model."""
    text = unicodedata.normalize("NFKC", text).replace("\0", "")
    if re.search(r"\d{6}", re.sub(r"[\W_]+", "", _HARMLESS_NUMBER.sub("x", text))):
        return True
    text = _HARMLESS_USE.sub(_drop_harmless, text)
    text = _HARMLESS_GAP.sub("\\g<0>\0", _HARMLESS_WORD.sub("\0", text))
    reduced = re.sub(r"[^a-z0-9\0]+", "", text.lower())
    if _SENSITIVE_LABEL.search(reduced):
        return True
    # Also check the leetspeak-decoded form: "t0k3n" must match "token".
    return bool(_SENSITIVE_LABEL.search(reduced.translate(_LEET_MAP)))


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
