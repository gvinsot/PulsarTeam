"""
Runner Service — native file API helper (ADR sandbox-agentic-loop, lot 4 §13).

This module is executed **as the agent's UID** in a short-lived subprocess
(``routes_fs.py`` runs ``python -I -c <this source>`` with the privilege drop
from ``get_subprocess_kwargs``). It reads one JSON request on stdin and prints
one JSON response on stdout:

    request : {"op": "read", "root": "/…/projects/repo", "restricted": [...], "args": {...}}
    success : {"ok": true, ...op-specific fields}
    failure : {"ok": false, "error": {"code": "NOT_FOUND", "message": "..."}}

Why a subprocess and not in-process file I/O: the runner process is root (it
needs CAP_SETUID to create per-agent users). Doing I/O there would let a
symlink planted by the agent read or overwrite any file of the container.
Running as the agent means the kernel enforces the agent's own permissions,
and the workspace confinement below is a second layer on top.

Confinement: every path is resolved with ``os.path.realpath`` (which follows
symlinks, including dangling ones and every intermediate component) and the
result must equal the workspace root or sit under ``root + "/"``. A symlink
inside the workspace that points outside is therefore PATH_FORBIDDEN. The
check-then-open window (TOCTOU) is accepted: whoever could swap a path
component in between is the agent itself, and it only reaches what its own UID
can reach anyway.

Pure Python standard library only: it must run under ``python -I``. grep and
glob shell out to ``rg`` (ripgrep) when it is on PATH, and fall back to a
Python walk otherwise.
"""

import base64
import codecs
import difflib
import fnmatch
import io
import itertools
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile

# ── Typed error codes (mirrored in api/src/services/execution/fsErrors.ts) ──
NOT_FOUND = "NOT_FOUND"
IS_DIRECTORY = "IS_DIRECTORY"
NOT_A_DIRECTORY = "NOT_A_DIRECTORY"
TOO_LARGE = "TOO_LARGE"
BINARY = "BINARY"
NO_MATCH = "NO_MATCH"
AMBIGUOUS_MATCH = "AMBIGUOUS_MATCH"
PATH_FORBIDDEN = "PATH_FORBIDDEN"
INVALID_ARGUMENT = "INVALID_ARGUMENT"
PERMISSION_DENIED = "PERMISSION_DENIED"
IO_ERROR = "IO_ERROR"

MAX_READ_BYTES = 10 * 1024 * 1024
MAX_BATCH_FILE_BYTES = 64 * 1024
MAX_BATCH_READS = 6
MAX_WRITE_BYTES = 32 * 1024 * 1024
MAX_GREP_FILE_BYTES = 2 * 1024 * 1024
MAX_WALK_ENTRIES = 200_000
MAX_GREP_LINE_CHARS = 500
MAX_DIFF_CHARS = 4000
BINARY_SNIFF_BYTES = 8192
#: Never walked by the Python fallback (rg excludes the same two by default).
SKIP_DIRS = frozenset({".git", "node_modules"})
MAX_GREP_RESULTS = 500
MAX_GREP_CONTEXT = 10


class FsError(Exception):
    def __init__(self, code: str, message: str, **extra):
        super().__init__(message)
        self.code = code
        self.message = message
        self.extra = extra

    def to_dict(self) -> dict:
        return {"code": self.code, "message": self.message, **self.extra}


# ── Path confinement ─────────────────────────────────────────────────────────

def _is_within(path: str, base: str) -> bool:
    return path == base or path.startswith(base.rstrip(os.sep) + os.sep)


def resolve_path(root: str, rel: str, restricted=None) -> str:
    """Resolve ``rel`` against ``root``; raise PATH_FORBIDDEN if it escapes.

    Absolute paths are accepted only when they resolve inside the workspace.
    """
    if not isinstance(rel, str):
        raise FsError(INVALID_ARGUMENT, "path must be a string")
    if "\x00" in rel:
        raise FsError(PATH_FORBIDDEN, "path contains a NUL byte")
    root_real = os.path.realpath(root)
    target = os.path.realpath(os.path.join(root_real, rel or "."))
    if not _is_within(target, root_real):
        raise FsError(PATH_FORBIDDEN, f"path escapes the workspace: {rel}")
    if _is_restricted(target, _restricted_bases(root, restricted)):
        raise FsError(PATH_FORBIDDEN, f"path is under a restricted path: {rel}")
    return target


def _restricted_bases(root: str, restricted) -> list:
    """Resolve ``restrictedPaths`` entries. Relative entries are taken relative
    to the workspace root (the helper's cwd is ``/``, so resolving them against
    the cwd would silently turn ``secrets`` into ``/secrets``)."""
    root_real = os.path.realpath(root)
    bases = []
    for raw in restricted or []:
        raw = (raw or "").strip() if isinstance(raw, str) else ""
        if not raw:
            continue
        bases.append(os.path.realpath(os.path.join(root_real, os.path.expanduser(raw))))
    return bases


def _is_restricted(real: str, bases) -> bool:
    return any(_is_within(real, b) for b in bases)


def _rel(root: str, real: str) -> str:
    return os.path.relpath(real, os.path.realpath(root))


def _stat(real: str, rel: str) -> os.stat_result:
    try:
        return os.stat(real)
    except FileNotFoundError:
        raise FsError(NOT_FOUND, f"no such file or directory: {rel}")
    except NotADirectoryError:
        raise FsError(NOT_FOUND, f"no such file or directory: {rel}")


def _looks_binary(data: bytes) -> bool:
    return b"\x00" in data[:BINARY_SNIFF_BYTES]


def _require_regular(real: str, rel: str, max_bytes: int) -> os.stat_result:
    """Only regular files are read: a FIFO or socket would block the helper
    until its timeout."""
    st = _stat(real, rel)
    if stat.S_ISDIR(st.st_mode):
        raise FsError(IS_DIRECTORY, f"is a directory: {rel}")
    if not stat.S_ISREG(st.st_mode):
        raise FsError(INVALID_ARGUMENT, f"not a regular file: {rel}")
    if st.st_size > max_bytes:
        raise FsError(TOO_LARGE, f"file is {st.st_size} bytes (limit {max_bytes}): {rel}",
                      size=st.st_size, limit=max_bytes)
    return st


def _read_text(real: str, rel: str, max_bytes: int = MAX_READ_BYTES) -> str:
    _require_regular(real, rel, max_bytes)
    with open(real, "rb") as f:
        data = f.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise FsError(TOO_LARGE, f"file exceeds {max_bytes} bytes: {rel}", limit=max_bytes)
    if _looks_binary(data):
        raise FsError(BINARY, f"binary file: {rel}")
    return data.decode("utf-8", errors="replace")


def _read_range(real, rel, max_bytes, start, end):
    """Scan once for totals, keeping only the requested lines in memory."""
    _require_regular(real, rel, max_bytes)
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    selected = []
    line = 1
    size = units = consumed = 0
    has_tail = False
    with open(real, "rb") as f:
        while True:
            data = f.read(min(64 * 1024, max_bytes - consumed + 1))
            if not consumed and _looks_binary(data):
                raise FsError(BINARY, f"binary file: {rel}")
            consumed += len(data)
            if consumed > max_bytes:
                raise FsError(TOO_LARGE, f"file exceeds {max_bytes} bytes: {rel}", limit=max_bytes)
            text = decoder.decode(data, final=not data)
            if text:
                # Preserve JS String.length and the original decoded byte size.
                size += len(text) if text.isascii() else len(text.encode("utf-8"))
                units += len(text) if text.isascii() else len(text.encode("utf-16-le")) // 2
                # LF alone advances the line number, even across chunk boundaries.
                last = line + text.count("\n")
                if start <= line and (end is None or last <= end):
                    selected.append(text)
                elif start <= last and (end is None or line <= end):
                    first = max(0, start - line)
                    stop = min(end or last, last) - line + 1
                    selected.extend(itertools.islice(io.StringIO(text), first, stop))
                line = last
                has_tail = not text.endswith("\n")
            if not data:
                break
    return {"content": "".join(selected), "encoding": "utf-8", "size": size,
            "total_lines": line - 1 + int(has_tail), "utf16_length": units}


def _atomic_write(real: str, data: bytes) -> None:
    """Write via a temp file in the same directory, then rename over the target.

    Keeps the existing file's mode; a new file gets 0666 & ~umask like `>`.
    """
    directory = os.path.dirname(real)
    try:
        mode = stat.S_IMODE(os.stat(real).st_mode)
    except FileNotFoundError:
        umask = os.umask(0)
        os.umask(umask)
        mode = 0o666 & ~umask
    fd, tmp = tempfile.mkstemp(prefix=".pulsar-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, real)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _ensure_parent(root: str, real: str, rel: str, restricted) -> None:
    parent = os.path.dirname(real)
    if os.path.isdir(parent):
        return
    if os.path.exists(parent):
        raise FsError(NOT_A_DIRECTORY, f"parent is not a directory: {rel}")
    os.makedirs(parent, exist_ok=True)
    # makedirs may have walked through a symlink created concurrently: recheck.
    resolve_path(root, _rel(root, parent), restricted)


# ── Operations ───────────────────────────────────────────────────────────────

def op_read(root, restricted, args) -> dict:
    rel = args.get("path") or ""
    real = resolve_path(root, rel, restricted)
    encoding = args.get("encoding") or "utf-8"
    max_bytes = min(int(args.get("max_bytes") or MAX_READ_BYTES), MAX_READ_BYTES)
    start, end = args.get("start_line"), args.get("end_line")
    ranged = start is not None or end is not None
    if ranged and (encoding != "utf-8" or (start is not None and start < 1)
                   or (end is not None and end < (start or 1))):
        raise FsError(INVALID_ARGUMENT, "invalid UTF-8 line range")
    if encoding == "base64":
        _require_regular(real, rel, max_bytes)
        with open(real, "rb") as f:
            data = f.read(max_bytes + 1)
        if len(data) > max_bytes:
            raise FsError(TOO_LARGE, f"file exceeds {max_bytes} bytes: {rel}", limit=max_bytes)
        return {"content": base64.b64encode(data).decode("ascii"), "encoding": "base64",
                "size": len(data)}
    if encoding != "utf-8":
        raise FsError(INVALID_ARGUMENT, f"unsupported encoding: {encoding}")
    if ranged:
        return _read_range(real, rel, max_bytes, start or 1, end)
    content = _read_text(real, rel, max_bytes)
    return {"content": content, "encoding": "utf-8", "size": len(content.encode("utf-8"))}


def op_read_many(root, restricted, args) -> dict:
    """Only small text reads, confined to this request's UID and root."""
    reads = args.get("reads") or []
    if not 1 <= len(reads) <= MAX_BATCH_READS:
        raise FsError(INVALID_ARGUMENT, "invalid read batch size")
    # Use the normal dispatch for typed per-item errors. Never accept a
    # nested op, root, permissions or size limit from the client.
    return {"results": [
        run({"op": "read", "root": root, "restricted": restricted,
             "args": {**item, "encoding": "utf-8", "max_bytes": MAX_BATCH_FILE_BYTES}})
        for item in reads
    ]}


def op_write(root, restricted, args) -> dict:
    rel = args.get("path") or ""
    if not rel or rel in (".", "/"):
        raise FsError(INVALID_ARGUMENT, "path is required")
    real = resolve_path(root, rel, restricted)
    content = args.get("content")
    if not isinstance(content, str):
        raise FsError(INVALID_ARGUMENT, "content must be a string")
    if args.get("encoding") == "base64":
        try:
            data = base64.b64decode(content, validate=True)
        except ValueError:
            raise FsError(INVALID_ARGUMENT, "content is not valid base64")
    else:
        data = content.encode("utf-8")
    if len(data) > MAX_WRITE_BYTES:
        raise FsError(TOO_LARGE, f"content exceeds {MAX_WRITE_BYTES} bytes", limit=MAX_WRITE_BYTES)
    if os.path.isdir(real):
        raise FsError(IS_DIRECTORY, f"is a directory: {rel}")
    _ensure_parent(root, real, rel, restricted)
    if args.get("append"):
        if os.path.exists(real) and not os.path.isfile(real):
            raise FsError(INVALID_ARGUMENT, f"not a regular file: {rel}")
        with open(real, "ab") as f:
            f.write(data)
    else:
        _atomic_write(real, data)
    return {"path": _rel(root, real), "bytes": len(data), "size": os.path.getsize(real)}


def _short_diff(rel: str, before: str, after: str) -> str:
    diff = "".join(difflib.unified_diff(
        before.splitlines(keepends=True), after.splitlines(keepends=True),
        fromfile=f"a/{rel}", tofile=f"b/{rel}", n=3,
    ))
    if len(diff) > MAX_DIFF_CHARS:
        diff = diff[:MAX_DIFF_CHARS] + "\n… (diff truncated)\n"
    return diff


def op_edit(root, restricted, args) -> dict:
    rel = args.get("path") or ""
    real = resolve_path(root, rel, restricted)
    old = args.get("old_string")
    new = args.get("new_string")
    replace_all = bool(args.get("replace_all"))
    if not isinstance(old, str) or not isinstance(new, str):
        raise FsError(INVALID_ARGUMENT, "old_string and new_string must be strings")
    if old == "":
        raise FsError(INVALID_ARGUMENT, "old_string must not be empty")
    if old == new:
        raise FsError(INVALID_ARGUMENT, "old_string and new_string are identical")
    _require_regular(real, rel, MAX_READ_BYTES)
    with open(real, "rb") as f:
        raw = f.read(MAX_READ_BYTES + 1)
    if len(raw) > MAX_READ_BYTES:
        raise FsError(TOO_LARGE, f"file exceeds {MAX_READ_BYTES} bytes: {rel}",
                      limit=MAX_READ_BYTES)
    if _looks_binary(raw):
        raise FsError(BINARY, f"binary file: {rel}")
    try:
        before = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise FsError(BINARY, f"file is not valid UTF-8: {rel}")

    count = before.count(old)
    if count == 0 and "\r\n" in before and "\n" in old and "\r\n" not in old:
        # Models send LF; keep a CRLF file CRLF.
        old = old.replace("\n", "\r\n")
        new = new.replace("\n", "\r\n")
        count = before.count(old)
    if count == 0:
        raise FsError(NO_MATCH, f"old_string not found in {rel}")
    if count > 1 and not replace_all:
        raise FsError(AMBIGUOUS_MATCH,
                      f"old_string occurs {count} times in {rel}; add context or set replace_all",
                      occurrences=count)
    after = before.replace(old, new) if replace_all else before.replace(old, new, 1)
    _atomic_write(real, after.encode("utf-8"))
    return {"path": _rel(root, real), "replacements": count if replace_all else 1,
            "diff": _short_diff(_rel(root, real), before, after)}


def _ls_suffix(full: str) -> str:
    try:
        lst = os.lstat(full)
    except OSError:
        return ""
    mode = lst.st_mode
    if stat.S_ISLNK(mode):
        return "@"
    if stat.S_ISDIR(mode):
        return "/"
    if stat.S_ISFIFO(mode):
        return "|"
    if stat.S_ISSOCK(mode):
        return "="
    if mode & (stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH):
        return "*"
    return ""


def op_list(root, restricted, args) -> dict:
    """`ls -1F` equivalent (hidden entries skipped unless ``all``)."""
    rel = args.get("path") or "."
    real = resolve_path(root, rel, restricted)
    limit = max(1, min(int(args.get("limit") or 200), 5000))
    show_all = bool(args.get("all"))
    st = _stat(real, rel)
    if not stat.S_ISDIR(st.st_mode):
        name = os.path.basename(rel.rstrip("/")) or rel
        entries = [name + _ls_suffix(real)]
        return {"entries": entries, "text": "\n".join(entries) + "\n", "total": 1,
                "truncated": False}
    names = sorted(n for n in os.listdir(real) if show_all or not n.startswith("."))
    entries = [n + _ls_suffix(os.path.join(real, n)) for n in names[:limit]]
    return {"entries": entries, "text": "".join(e + "\n" for e in entries),
            "total": len(names), "truncated": len(names) > limit}


def glob_to_regex(pattern: str) -> "re.Pattern[str]":
    """Translate a glob with ``**`` support to a regex on '/'-separated paths."""
    i, n, out = 0, len(pattern), []
    while i < n:
        c = pattern[i]
        if c == "*":
            if pattern[i:i + 3] == "**/":
                out.append("(?:.*/)?")
                i += 3
                continue
            if pattern[i:i + 2] == "**":
                out.append(".*")
                i += 2
                continue
            out.append("[^/]*")
        elif c == "?":
            out.append("[^/]")
        elif c == "[":
            j = pattern.find("]", i + 1)
            if j == -1:
                out.append(re.escape(c))
            else:
                body = pattern[i + 1:j]
                if body.startswith("!"):
                    body = "^" + body[1:]
                out.append("[" + body.replace("\\", "\\\\") + "]")
                i = j + 1
                continue
        elif c == "{":
            j = pattern.find("}", i + 1)
            if j == -1:
                out.append(re.escape(c))
            else:
                alts = pattern[i + 1:j].split(",")
                out.append("(?:" + "|".join(glob_to_regex(a).pattern[4:-3] for a in alts) + ")")
                i = j + 1
                continue
        else:
            out.append(re.escape(c))
        i += 1
    return re.compile("(?s:" + "".join(out) + r")\Z")


def _walk(base: str, restricted_bases=()):
    """Yield (dirpath, filenames) without following symlinked directories.

    Entries under a restricted path are pruned, so grep/glob from an
    unrestricted ancestor cannot read or enumerate them."""
    seen = 0
    for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
        dirnames[:] = sorted(
            d for d in dirnames
            if d not in SKIP_DIRS
            and not _is_restricted(os.path.join(dirpath, d), restricted_bases)
        )
        filenames = [f for f in filenames
                     if not _is_restricted(os.path.join(dirpath, f), restricted_bases)]
        seen += len(dirnames) + len(filenames)
        yield dirpath, sorted(filenames), dirnames
        if seen > MAX_WALK_ENTRIES:
            return


# ── ripgrep (preferred) ──────────────────────────────────────────────────────
#
# ``rg`` respects .gitignore/.ignore (even outside a git repo with
# --no-require-git), is much faster than the Python walk, and is shipped in the
# runner image. When it is missing (older image, local dev) every op falls back
# to the pure-Python walk below, which only skips SKIP_DIRS.

def _rg_binary():
    """Path of ``rg``, or None. Tests monkeypatch this to force the fallback."""
    return shutil.which("rg")


def _rg_target(root: str, base: str) -> str:
    rel = os.path.relpath(base, os.path.realpath(root))
    return "." if rel == "." else "./" + rel


def _rg_common(rel: str, include: str = "") -> list:
    """Flags shared by grep and glob: hidden files yes, .git and (unless the
    caller explicitly targets it) node_modules no, user config ignored.

    rg override globs beat .gitignore and the last matching one wins, so the
    caller's ``include`` goes first and the exclusions after it."""
    args = ["--no-config", "--hidden", "--no-require-git"]
    if include and include != "*":
        args += ["--glob", include]
    args += ["--glob", "!.git"]
    if "node_modules" not in rel.replace("\\", "/").split("/"):
        args += ["--glob", "!node_modules"]
    return args


def _rg_text(obj) -> str:
    if not isinstance(obj, dict):
        return ""
    if "text" in obj:
        return obj["text"]
    try:
        return base64.b64decode(obj.get("bytes") or "").decode("utf-8", errors="replace")
    except (ValueError, TypeError):
        return ""


def _rg_grep(rg, root, base, rel, rx_source, literal, case_sensitive, include, context,
             files_only, max_results, restricted_bases=()):
    """Run ``rg --json`` and stream results; returns (results, truncated) or None
    when rg rejected the regex (caller retries literally)."""
    cmd = [rg, "--json", "--sort", "path", *_rg_common(rel, include), "--max-filesize", str(MAX_GREP_FILE_BYTES),
           "--case-sensitive" if case_sensitive else "--ignore-case"]
    if literal:
        cmd.append("--fixed-strings")
    if context and not files_only:
        cmd += ["--context", str(context)]
    if files_only:
        cmd += ["--max-count", "1"]
    cmd += ["--", rx_source, _rg_target(root, base)]
    root_real = os.path.realpath(root)
    proc = subprocess.Popen(cmd, cwd=root_real, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, stdin=subprocess.DEVNULL)
    results, truncated, matches = [], False, 0
    try:
        assert proc.stdout is not None
        for raw in proc.stdout:
            try:
                ev = json.loads(raw)
            except ValueError:
                continue
            kind = ev.get("type")
            if kind not in ("match", "context"):
                continue
            data = ev.get("data") or {}
            path = _rg_text(data.get("path"))
            # Same rule as _walk: nothing under a restricted path, even via a
            # symlink (rg only follows the ones given on its command line).
            if restricted_bases and _is_restricted(
                    os.path.realpath(os.path.join(root_real, path)), restricted_bases):
                continue
            if kind == "match":
                if matches >= max_results:
                    truncated = True
                    break
                matches += 1
            if files_only:
                results.append({"path": path, "line": 0, "text": "", "match": True})
                continue
            line = _rg_text(data.get("lines")).rstrip("\r\n")
            results.append({"path": path, "line": data.get("line_number") or 0,
                            "text": line, "match": kind == "match"})
    finally:
        if proc.poll() is None:
            proc.kill()
        _, err = proc.communicate()
    if proc.returncode == 2 and not results and not literal and b"regex" in (err or b""):
        return None
    return results, truncated


# ── grep / glob ──────────────────────────────────────────────────────────────

def _format_grep(results, files_only: bool, context: int) -> str:
    """grep -n output: ``path:line:text`` for matches, ``path-line-text`` for
    context lines, ``--`` between non-contiguous groups; ``path`` with -l."""
    if files_only:
        return "".join(r["path"] + "\n" for r in results)
    out, prev = [], None
    for r in results:
        if len(r["text"]) > MAX_GREP_LINE_CHARS:
            r["text"] = r["text"][:MAX_GREP_LINE_CHARS] + "…"
        if context and prev is not None and (prev[0] != r["path"] or r["line"] != prev[1] + 1):
            out.append("--\n")
        sep = ":" if r["match"] else "-"
        out.append(f"{r['path']}{sep}{r['line']}{sep}{r['text']}\n")
        prev = (r["path"], r["line"])
    return "".join(out)


def _py_grep(root, base, rel, rx, include, context, files_only, max_results, restricted_bases):
    root_real = os.path.realpath(root)
    if os.path.isfile(base):
        files = [base]
    elif os.path.isdir(base):
        files = (os.path.join(d, f) for d, fs, _ in _walk(base, restricted_bases) for f in fs
                 if fnmatch.fnmatch(f, include))
    else:
        _stat(base, rel)
        files = []

    results, truncated, matches = [], False, 0
    for full in files:
        try:
            if os.path.islink(full):
                target = os.path.realpath(full)
                if not _is_within(target, root_real) or _is_restricted(target,
                                                                       restricted_bases):
                    continue
            st = os.stat(full)
            if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_GREP_FILE_BYTES:
                continue
            with open(full, "rb") as f:
                data = f.read()
        except OSError:
            continue
        if _looks_binary(data):
            continue
        shown = "./" + os.path.relpath(full, root_real)
        lines = data.decode("utf-8", errors="replace").splitlines()
        hits = [i for i, line in enumerate(lines) if rx.search(line)]
        if not hits:
            continue
        if files_only:
            if matches >= max_results:
                truncated = True
                break
            matches += 1
            results.append({"path": shown, "line": 0, "text": "", "match": True})
            continue
        if matches + len(hits) > max_results:
            hits = hits[:max_results - matches]
            truncated = True
        matches += len(hits)
        wanted = set()
        for i in hits:
            wanted.update(range(max(0, i - context), min(len(lines), i + context + 1)))
        hit_set = set(hits)
        last_hit = hits[-1] if hits else -1
        for i in sorted(wanted):
            # When truncated, drop the context that follows the last kept hit's window.
            if truncated and i > last_hit + context:
                break
            results.append({"path": shown, "line": i + 1, "text": lines[i],
                            "match": i in hit_set})
        if truncated:
            break
    return results, truncated


def op_glob(root, restricted, args) -> dict:
    """Files matching a glob below ``path``.

    A pattern without '/' matches the basename at any depth (like .gitignore).
    With rg, .gitignore is respected; node_modules and .git are always skipped.
    ``sort``: "name" (default) or "mtime" (most recently modified first).
    """
    pattern = args.get("pattern") or ""
    if not pattern:
        raise FsError(INVALID_ARGUMENT, "pattern is required")
    rel = args.get("path") or "."
    base = resolve_path(root, rel, restricted)
    if not os.path.isdir(base):
        _stat(base, rel)
        raise FsError(NOT_A_DIRECTORY, f"not a directory: {rel}")
    limit = max(1, min(int(args.get("limit") or 500), 5000))
    sort = args.get("sort") or "name"
    if sort not in ("name", "mtime"):
        raise FsError(INVALID_ARGUMENT, f"unknown sort: {sort!r}")
    if pattern.startswith("./"):
        pattern = pattern[2:]
    include_dirs = bool(args.get("include_dirs"))
    root_real = os.path.realpath(root)

    basename_only = "/" not in pattern
    rx = glob_to_regex(pattern)
    rg = None if include_dirs else _rg_binary()
    restricted_bases = _restricted_bases(root, restricted)
    listed = _rg_files(rg, base, rel) if rg else None
    if listed is not None:
        found = [os.path.relpath(os.path.join(base, p), root_real) for p in listed
                 if rx.match(p.rsplit("/", 1)[-1] if basename_only else p)
                 and not _is_restricted(os.path.join(base, p), restricted_bases)]
    else:
        found = _py_glob(root_real, base, rx, basename_only, include_dirs, restricted_bases)
    if sort == "mtime":
        def mtime(p):
            try:
                return os.lstat(os.path.join(root_real, p)).st_mtime
            except OSError:
                return 0.0
        found.sort(key=lambda p: (-mtime(p), p))
    else:
        found.sort()
    return {"matches": found[:limit], "truncated": len(found) > limit, "total": len(found)}


def _rg_files(rg, base, rel):
    """``rg --files`` below ``base`` (paths relative to it, .gitignore honoured);
    None when rg fails so the caller falls back to the Python walk.

    The pattern is matched in Python rather than passed as ``-g``: a positive
    rg glob such as ``*`` would whitelist ignored files and node_modules."""
    cmd = [rg, "--files", *_rg_common(rel), "."]
    try:
        proc = subprocess.run(cmd, cwd=base, capture_output=True, timeout=45)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode not in (0, 1):
        return None
    out = []
    for line in proc.stdout.decode("utf-8", errors="replace").splitlines():
        if line:
            out.append(line[2:] if line.startswith("./") else line)
            if len(out) >= MAX_WALK_ENTRIES:
                break
    return out


def _py_glob(root_real, base, rx, basename_only, include_dirs, restricted_bases):
    out = []
    for dirpath, filenames, dirnames in _walk(base, restricted_bases):
        for name in filenames + (dirnames if include_dirs else []):
            full = os.path.join(dirpath, name)
            subject = name if basename_only else os.path.relpath(full, base)
            if rx.match(subject):
                out.append(os.path.relpath(full, root_real))
    return out


def op_grep(root, restricted, args) -> dict:
    """`rg` / `grep -r -n [-i] [-C N] [-l] --include=<include> -- <query> <path>`.

    ``query`` is a regex by default (``regex: false`` for a literal); a query
    that does not compile is searched literally (grep's BRE takes ``foo(``
    literally, so this keeps the common case working). Lines are reported as
    ``./rel:line:text`` (context lines ``./rel-line-text``), or one path per
    line with ``files_only``. ``max_results`` counts matches (files with
    ``files_only``) and is capped at MAX_GREP_RESULTS.
    """
    query = args.get("query")
    if not isinstance(query, str) or query == "":
        raise FsError(INVALID_ARGUMENT, "query is required")
    include = args.get("include") or "*"
    rel = args.get("path") or "."
    base = resolve_path(root, rel, restricted)
    max_results = max(1, min(int(args.get("max_results") or 50), MAX_GREP_RESULTS))
    context = max(0, min(int(args.get("context_lines") or 0), MAX_GREP_CONTEXT))
    files_only = bool(args.get("files_only"))
    case_sensitive = bool(args.get("case_sensitive"))
    use_regex = args.get("regex", True) is not False

    restricted_bases = _restricted_bases(root, restricted)
    found = None
    rg = _rg_binary()
    if rg and os.path.exists(base):
        try:
            found = _rg_grep(rg, root, base, rel, query, not use_regex, case_sensitive,
                             include, context, files_only, max_results, restricted_bases)
            if found is None:  # invalid regex for rg: retry literally
                found = _rg_grep(rg, root, base, rel, query, True, case_sensitive,
                                 include, context, files_only, max_results, restricted_bases)
        except OSError:
            found = None
    engine = "rg"
    if found is None:
        engine = "python"
        flags = 0 if case_sensitive else re.IGNORECASE
        try:
            rx = re.compile(query if use_regex else re.escape(query), flags)
        except re.error:
            rx = re.compile(re.escape(query), flags)
        found = _py_grep(root, base, rel, rx, include, context, files_only, max_results,
                         restricted_bases)
    results, truncated = found
    text_out = _format_grep(results, files_only, context)
    matches = [{"path": r["path"], "line": r["line"], "text": r["text"]}
               for r in results if r["match"]]
    return {"matches": matches, "text": text_out, "truncated": truncated, "engine": engine}


OPS = {
    "read": op_read,
    "read-many": op_read_many,
    "write": op_write,
    "edit": op_edit,
    "list": op_list,
    "glob": op_glob,
    "grep": op_grep,
}


def run(request: dict) -> dict:
    """Execute one request; always returns a JSON-serialisable dict."""
    try:
        op = OPS.get(request.get("op"))
        if op is None:
            raise FsError(INVALID_ARGUMENT, f"unknown op: {request.get('op')!r}")
        root = request.get("root")
        if not root or not os.path.isdir(root):
            raise FsError(NOT_FOUND, "workspace root does not exist")
        result = op(root, request.get("restricted") or [], request.get("args") or {})
        return {"ok": True, **result}
    except FsError as e:
        return {"ok": False, "error": e.to_dict()}
    except PermissionError as e:
        return {"ok": False, "error": {"code": PERMISSION_DENIED, "message": str(e)}}
    except IsADirectoryError as e:
        return {"ok": False, "error": {"code": IS_DIRECTORY, "message": str(e)}}
    except NotADirectoryError as e:
        return {"ok": False, "error": {"code": NOT_A_DIRECTORY, "message": str(e)}}
    except FileNotFoundError as e:
        return {"ok": False, "error": {"code": NOT_FOUND, "message": str(e)}}
    except (TypeError, ValueError) as e:
        return {"ok": False, "error": {"code": INVALID_ARGUMENT, "message": str(e)}}
    except OSError as e:
        return {"ok": False, "error": {"code": IO_ERROR, "message": str(e)}}


def main() -> None:
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    sys.stdout.write(json.dumps(run(request), ensure_ascii=False))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
