"""Native file API (/fs/*): fs_ops helper + routes_fs subprocess plumbing."""

import asyncio
import base64
import os
import shutil
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

import fs_ops  # noqa: E402
from routes_fs import _restricted_paths, run_fs_helper  # noqa: E402


@pytest.fixture
def ws(tmp_path):
    root = tmp_path / "projects" / "repo"
    root.mkdir(parents=True)
    (tmp_path / "secret.txt").write_text("TOP SECRET")
    return root


def call(root, op, restricted=None, **args):
    return fs_ops.run({"op": op, "root": str(root), "restricted": restricted or [], "args": args})


def code(res):
    assert res["ok"] is False, res
    return res["error"]["code"]


# ── Paths with spaces, quotes, unicode ───────────────────────────────────────

WEIRD_NAMES = [
    "dir with spaces/file name.txt",
    "quotes/it's \"quoted\".md",
    "unicode/résumé — 日本語 🚀.txt",
    "shell/$(touch pwned); `id` | rm -rf x.txt",
    "-leading-dash.txt",
]


@pytest.mark.parametrize("name", WEIRD_NAMES)
def test_write_read_edit_roundtrip_with_weird_paths(ws, name):
    content = "héllo 'world' \"x\"\nline2 ✓\n"
    res = call(ws, "write", path=name, content=content)
    assert res["ok"], res
    assert (ws / name).read_text(encoding="utf-8") == content
    assert call(ws, "read", path=name)["content"] == content

    edited = call(ws, "edit", path=name, old_string="line2 ✓", new_string="ligne 2 ✔")
    assert edited["ok"] and edited["replacements"] == 1
    assert "+ligne 2 ✔" in edited["diff"]
    assert (ws / name).read_text(encoding="utf-8").endswith("ligne 2 ✔\n")
    assert not (ws.parent.parent / "pwned").exists()

    listing = call(ws, "list", path=os.path.dirname(name) or ".")
    assert os.path.basename(name) in listing["entries"]
    assert call(ws, "grep", query="ligne 2", include="*")["matches"][0]["path"] == "./" + name


# ── Confinement ──────────────────────────────────────────────────────────────

@pytest.mark.parametrize("path", [
    "../secret.txt", "../../secret.txt", "a/../../secret.txt", "/etc/passwd", "..",
])
def test_traversal_is_rejected(ws, path):
    for op, extra in (("read", {}), ("write", {"content": "x"}), ("list", {}),
                      ("edit", {"old_string": "a", "new_string": "b"})):
        assert code(call(ws, op, path=path, **extra)) == "PATH_FORBIDDEN", (op, path)
    assert (ws.parent.parent / "secret.txt").read_text() == "TOP SECRET"


def test_symlink_escapes_are_rejected(ws):
    outside = ws.parent.parent / "secret.txt"
    (ws / "link.txt").symlink_to(outside)
    (ws / "linkdir").symlink_to(ws.parent.parent)
    (ws / "dangling").symlink_to(ws.parent.parent / "new-file")
    assert code(call(ws, "read", path="link.txt")) == "PATH_FORBIDDEN"
    assert code(call(ws, "write", path="link.txt", content="pwn")) == "PATH_FORBIDDEN"
    assert code(call(ws, "read", path="linkdir/secret.txt")) == "PATH_FORBIDDEN"
    assert code(call(ws, "write", path="linkdir/x", content="pwn")) == "PATH_FORBIDDEN"
    assert code(call(ws, "write", path="dangling", content="pwn")) == "PATH_FORBIDDEN"
    assert outside.read_text() == "TOP SECRET"
    assert not (ws.parent.parent / "new-file").exists()
    # grep and glob do not descend into the outside link either.
    assert call(ws, "grep", query="SECRET")["matches"] == []
    assert "linkdir/secret.txt" not in call(ws, "glob", pattern="**/*.txt")["matches"]


def test_symlink_inside_workspace_is_followed(ws):
    (ws / "real.txt").write_text("a\n")
    (ws / "alias.txt").symlink_to(ws / "real.txt")
    assert call(ws, "read", path="alias.txt")["content"] == "a\n"
    assert call(ws, "edit", path="alias.txt", old_string="a", new_string="b")["ok"]
    assert (ws / "alias.txt").is_symlink()  # the rename targets the real file
    assert (ws / "real.txt").read_text() == "b\n"


def test_restricted_paths(ws):
    (ws / "private").mkdir()
    (ws / "private" / "k").write_text("x")
    restricted = [str(ws / "private")]
    assert code(call(ws, "read", restricted, path="private/k")) == "PATH_FORBIDDEN"
    assert _restricted_paths('{"filesystem": {"restrictedPaths": ["/a", 3]}}') == ["/a"]
    assert _restricted_paths("not json") == []


def test_restricted_relative_entry_is_relative_to_root(ws):
    (ws / "secrets").mkdir()
    (ws / "secrets" / "k").write_text("x")
    assert code(call(ws, "read", ["secrets"], path="secrets/k")) == "PATH_FORBIDDEN"


def test_grep_and_glob_skip_restricted_paths(ws):
    (ws / "private").mkdir()
    (ws / "private" / "k.txt").write_text("needle")
    (ws / "pub.txt").write_text("needle")
    (ws / "link.txt").symlink_to(ws / "private" / "k.txt")
    restricted = [str(ws / "private")]
    grep = call(ws, "grep", restricted, query="needle")
    assert [m["path"] for m in grep["matches"]] == ["./pub.txt"]
    glob = call(ws, "glob", restricted, pattern="*.txt")
    assert "private/k.txt" not in glob["matches"] and "pub.txt" in glob["matches"]
    assert code(call(ws, "read", restricted, path="link.txt")) == "PATH_FORBIDDEN"


def test_fifo_is_not_read(ws):
    os.mkfifo(ws / "pipe")
    assert code(call(ws, "read", path="pipe")) == "INVALID_ARGUMENT"
    assert code(call(ws, "read", path="pipe", encoding="base64")) == "INVALID_ARGUMENT"
    assert code(call(ws, "edit", path="pipe", old_string="a", new_string="b")) == \
        "INVALID_ARGUMENT"
    assert code(call(ws, "write", path="pipe", content="a", append=True)) == "INVALID_ARGUMENT"


def test_access_toggles():
    from routes_fs import _access_denied
    assert _access_denied("read", {"readAccess": False})
    assert _access_denied("read-many", {"readAccess": False})
    assert _access_denied("grep", {"readAccess": False})
    assert _access_denied("edit", {"readAccess": False})
    assert _access_denied("write", {"readAccess": False}) is None
    assert _access_denied("write", {"writeAccess": False})
    assert _access_denied("edit", {"writeAccess": False})
    assert _access_denied("read", {"writeAccess": False}) is None
    assert _access_denied("read", {}) is None


@pytest.mark.parametrize("text,start,end,expected,total", [
    ("", 1, 500, "", 0),
    ("a\n\nb\n", 2, 2, "\n", 3),
    ("a\r\nb\r\n🚀", 2, None, "b\r\n🚀", 3),
    ("a\nb", 3, 5, "", 2),
    ("a\nb\n", 2, 50, "b\n", 2),
    ("a\rb\u2028c\nd", 1, 1, "a\rb\u2028c\n", 2),
])
def test_read_range_matches_tool_line_semantics(ws, text, start, end, expected, total):
    (ws / "f").write_bytes(text.encode())
    res = call(ws, "read", path="f", start_line=start, end_line=end)
    assert res["content"] == expected
    assert res["total_lines"] == total
    assert res["size"] == len(text.encode())
    assert res["utf16_length"] == len(text.encode("utf-16-le")) // 2
    full = call(ws, "read", path="f")
    assert full["content"] == text and "total_lines" not in full


def test_read_range_across_buffer_and_utf8_boundaries(ws):
    # Split an emoji over the first 64 KiB boundary and a line over the next.
    raw = b"1\n" + b"x" * (65536 - 3) + "🚀\r\n".encode() + b"y" * 70000 + b"\n4\xff"
    (ws / "f").write_bytes(raw)
    text = raw.decode("utf-8", errors="replace")
    for start, end in [(1, 1), (2, 2), (2, 3), (3, None), (4, 4), (5, 6)]:
        res = call(ws, "read", path="f", start_line=start, end_line=end)
        assert res["content"] == "".join(text.splitlines(True)[start - 1:end])
        assert res["total_lines"] == 4
        assert res["utf16_length"] == len(text.encode("utf-16-le")) // 2
        assert res["size"] == len(text.encode())


def test_read_many_individual_errors_and_limits(ws):
    (ws / "ok").write_text("one\ntwo")
    (ws / "large").write_bytes(b"x" * (fs_ops.MAX_BATCH_FILE_BYTES + 1))
    (ws / "binary").write_bytes(b"ok\n\x00")
    reads = [{"path": "ok", "start_line": 2}, {"path": "missing"},
             {"path": "large", "max_bytes": fs_ops.MAX_READ_BYTES},
             {"path": "binary", "end_line": 1}, {"path": "ok", "start_line": 0},
             {"path": "ok", "end_line": 1}]
    results = call(ws, "read-many", reads=reads)["results"]
    assert results[0]["content"] == "two" and results[-1]["content"] == "one\n"
    assert [code(r) for r in results[1:-1]] == [
        "NOT_FOUND", "TOO_LARGE", "BINARY", "INVALID_ARGUMENT"]
    assert code(call(ws, "read-many", reads=reads + [{}])) == "INVALID_ARGUMENT"
    assert call(ws, "read", path="large", start_line=1)["ok"]


# ── Typed errors ─────────────────────────────────────────────────────────────

def test_typed_errors(ws, monkeypatch):
    (ws / "d").mkdir()
    (ws / "bin").write_bytes(b"\x00\x01\x02")
    (ws / "f.txt").write_text("foo foo\n")
    assert code(call(ws, "read", path="missing.txt")) == "NOT_FOUND"
    assert code(call(ws, "list", path="missing")) == "NOT_FOUND"
    assert code(call(ws, "read", path="d")) == "IS_DIRECTORY"
    assert code(call(ws, "write", path="d", content="x")) == "IS_DIRECTORY"
    assert code(call(ws, "read", path="bin")) == "BINARY"
    assert code(call(ws, "edit", path="bin", old_string="a", new_string="b")) == "BINARY"
    assert code(call(ws, "edit", path="f.txt", old_string="bar", new_string="x")) == "NO_MATCH"
    res = call(ws, "edit", path="f.txt", old_string="foo", new_string="x")
    assert code(res) == "AMBIGUOUS_MATCH" and res["error"]["occurrences"] == 2
    assert code(call(ws, "edit", path="f.txt", old_string="", new_string="x")) == "INVALID_ARGUMENT"
    assert code(call(ws, "nope")) == "INVALID_ARGUMENT"
    monkeypatch.setattr(fs_ops, "MAX_READ_BYTES", 4)
    assert code(call(ws, "read", path="f.txt")) == "TOO_LARGE"
    # Unchanged after failed edits.
    assert (ws / "f.txt").read_text() == "foo foo\n"


def test_edit_replace_all_and_crlf(ws):
    (ws / "f.txt").write_text("foo foo\n")
    assert call(ws, "edit", path="f.txt", old_string="foo", new_string="bar",
                replace_all=True)["replacements"] == 2
    assert (ws / "f.txt").read_text() == "bar bar\n"
    (ws / "w.txt").write_bytes(b"a\r\nb\r\n")
    assert call(ws, "edit", path="w.txt", old_string="a\nb", new_string="x\ny")["ok"]
    assert (ws / "w.txt").read_bytes() == b"x\r\ny\r\n"


def test_edit_is_atomic_and_keeps_mode(ws):
    p = ws / "run.sh"
    p.write_text("echo a\n")
    p.chmod(0o755)
    assert call(ws, "edit", path="run.sh", old_string="a", new_string="b")["ok"]
    assert p.stat().st_mode & 0o777 == 0o755
    assert [n for n in os.listdir(ws) if n.startswith(".pulsar-")] == []


# ── Parity with the shell implementation ─────────────────────────────────────

def test_write_creates_parents_and_append(ws):
    assert call(ws, "write", path="a/b/c.txt", content="1\n")["ok"]
    assert call(ws, "write", path="a/b/c.txt", content="2\n", append=True)["ok"]
    assert call(ws, "write", path="a/new.txt", content="x", append=True)["ok"]
    assert (ws / "a/b/c.txt").read_text() == "1\n2\n"
    assert (ws / "a/new.txt").read_text() == "x"


def test_base64_read_and_write(ws):
    data = bytes(range(256))
    assert call(ws, "write", path="img.png", content=base64.b64encode(data).decode(),
                encoding="base64")["ok"]
    res = call(ws, "read", path="img.png", encoding="base64")
    assert base64.b64decode(res["content"]) == data and res["size"] == 256


def test_list_matches_ls_1F(ws):
    (ws / "src").mkdir()
    (ws / "b.txt").write_text("")
    (ws / "run.sh").write_text("")
    (ws / "run.sh").chmod(0o755)
    (ws / "ln").symlink_to(ws / "b.txt")
    (ws / ".hidden").write_text("")
    res = call(ws, "list", path=".")
    assert res["text"] == "b.txt\nln@\nrun.sh*\nsrc/\n"
    assert ".hidden" in call(ws, "list", path=".", all=True)["entries"]
    assert call(ws, "list", path=".", limit=2)["truncated"] is True


def test_grep_matches_grep_rni_include(ws):
    (ws / "src").mkdir()
    (ws / "src" / "a.py").write_text("x = 1\nprint(Hello)\n")
    (ws / "src" / "b.js").write_text("hello\n")
    (ws / ".git").mkdir()
    (ws / ".git" / "config").write_text("hello\n")
    res = call(ws, "grep", query="hello", include="*.py")
    assert res["text"] == "./src/a.py:2:print(Hello)\n"
    assert call(ws, "grep", query="hello", case_sensitive=True)["text"] == "./src/b.js:1:hello\n"
    # Invalid regex falls back to a literal search (grep BRE takes "print(" literally).
    assert call(ws, "grep", query="print(")["matches"][0]["line"] == 2
    assert call(ws, "grep", query="nothing-here")["matches"] == []


def test_glob(ws):
    for p in ("a.py", "src/b.py", "src/deep/c.py", "src/d.ts", "node/e.py"):
        (ws / p).parent.mkdir(parents=True, exist_ok=True)
        (ws / p).write_text("")
    assert call(ws, "glob", pattern="*.py")["matches"] == [
        "a.py", "node/e.py", "src/b.py", "src/deep/c.py"]
    assert call(ws, "glob", pattern="src/**/*.py")["matches"] == ["src/b.py", "src/deep/c.py"]
    assert call(ws, "glob", pattern="src/*.{py,ts}")["matches"] == ["src/b.py", "src/d.ts"]
    assert call(ws, "glob", pattern="*.py", path="src")["matches"] == ["src/b.py", "src/deep/c.py"]
    assert call(ws, "glob", pattern="*.py", limit=1)["truncated"] is True


# ── search engines: ripgrep and the Python fallback ─────────────────────────
#
# Every test below runs twice: once forcing the Python walk, once with rg
# (skipped when the machine has no rg; the runner image ships it).

_HAS_RG = shutil.which("rg") is not None


@pytest.fixture(params=["python", "rg"])
def engine(request, monkeypatch):
    if request.param == "python":
        monkeypatch.setattr(fs_ops, "_rg_binary", lambda: None)
    elif not _HAS_RG:
        pytest.skip("ripgrep not installed")
    return request.param


def _tree(ws):
    files = {
        "src/a.py": "a\nb\nhello\nc\nd\ne\nhello again\n",
        "src/b.ts": "HELLO\n",
        "node_modules/pkg/index.js": "hello\n",
        "src/node_modules/x/y.py": "hello\n",
        ".github/ci.yml": "hello\n",
    }
    for rel, text in files.items():
        (ws / rel).parent.mkdir(parents=True, exist_ok=True)
        (ws / rel).write_text(text)


def test_grep_engine_and_node_modules_excluded(ws, engine):
    _tree(ws)
    res = call(ws, "grep", query="hello")
    assert res["engine"] == engine
    paths = {m["path"] for m in res["matches"]}
    assert paths == {"./src/a.py", "./src/b.ts", "./.github/ci.yml"}
    # Explicitly targeting node_modules still works.
    assert call(ws, "grep", query="hello", path="node_modules")["matches"][0]["path"] == \
        "./node_modules/pkg/index.js"


def test_grep_empty_include_means_all_files(ws, engine):
    _tree(ws)
    assert len(call(ws, "grep", query="hello", include="")["matches"]) == 4
    assert call(ws, "grep", query="hello", include="*.ts")["text"] == "./src/b.ts:1:HELLO\n"


def test_grep_options(ws, engine):
    _tree(ws)
    assert call(ws, "grep", query="hello", include="*.ts", case_sensitive=True)["matches"] == []
    assert len(call(ws, "grep", query="hel+o", include="*.py")["matches"]) == 2
    assert call(ws, "grep", query="hel+o", include="*.py", regex=False)["matches"] == []
    # Invalid regex: retried literally.
    assert call(ws, "grep", query="again(", include="*.py")["matches"] == []
    assert call(ws, "grep", query="hello again(", regex=True)["matches"] == []
    ctx = call(ws, "grep", query="hello", include="a.py", context_lines=1)["text"]
    assert ctx == ("./src/a.py-2-b\n./src/a.py:3:hello\n./src/a.py-4-c\n--\n"
                   "./src/a.py-6-e\n./src/a.py:7:hello again\n")
    files = call(ws, "grep", query="hello", files_only=True)
    assert sorted(files["text"].splitlines()) == ["./.github/ci.yml", "./src/a.py", "./src/b.ts"]


def test_grep_truncation_and_cap(ws, engine):
    _tree(ws)
    res = call(ws, "grep", query="hello", include="*.py", max_results=1)
    assert res["truncated"] is True and len(res["matches"]) == 1
    assert call(ws, "grep", query="hello", include="*.py", max_results=2)["truncated"] is False
    (ws / "big.txt").write_text("x\n" * (fs_ops.MAX_GREP_RESULTS + 10))
    res = call(ws, "grep", query="x", include="big.txt", max_results=100000)
    assert len(res["matches"]) == fs_ops.MAX_GREP_RESULTS and res["truncated"] is True


def test_glob_engines(ws, engine):
    _tree(ws)
    assert call(ws, "glob", pattern="*.py")["matches"] == ["src/a.py"]
    assert call(ws, "glob", pattern="*", path="src")["matches"] == ["src/a.py", "src/b.ts"]
    os.utime(ws / "src" / "a.py", (1_000_000, 1_000_000))
    res = call(ws, "glob", pattern="src/*", sort="mtime")
    assert res["matches"] == ["src/b.ts", "src/a.py"]
    assert code(call(ws, "glob", pattern="*", sort="size")) == "INVALID_ARGUMENT"


def test_engines_honour_restricted_paths(ws, engine):
    _tree(ws)
    (ws / "secret").mkdir()
    (ws / "secret" / "key.txt").write_text("hello\n")
    (ws / "src" / "link.txt").symlink_to(ws / "secret" / "key.txt")
    restricted = ["secret"]
    res = call(ws, "grep", restricted=restricted, query="hello")
    assert res["engine"] == engine
    assert not any("secret" in m["path"] or "link" in m["path"] for m in res["matches"])
    assert "secret/key.txt" not in call(ws, "glob", restricted=restricted, pattern="*")["matches"]


@pytest.mark.skipif(not _HAS_RG, reason="ripgrep not installed")
def test_rg_respects_gitignore(ws):
    _tree(ws)
    (ws / ".gitignore").write_text("dist/\n")
    (ws / "dist").mkdir()
    (ws / "dist" / "out.py").write_text("hello\n")
    assert "dist/out.py" not in call(ws, "glob", pattern="*")["matches"]
    assert "./dist/out.py" not in call(ws, "grep", query="hello")["text"]


# ── Subprocess plumbing (as used by the route) ───────────────────────────────

def test_helper_subprocess_roundtrip(ws):
    req = {"op": "write", "root": str(ws), "restricted": [],
           "args": {"path": "sp ace/ü.txt", "content": "ok"}}
    res = asyncio.run(run_fs_helper(req, {}, dict(os.environ)))
    assert res["ok"] and (ws / "sp ace" / "ü.txt").read_text() == "ok"
    bad = asyncio.run(run_fs_helper({**req, "args": {"path": "../x"}, "op": "read"},
                                    {}, dict(os.environ)))
    assert bad["error"]["code"] == "PATH_FORBIDDEN"


# ── HTTP surface ─────────────────────────────────────────────────────────────

def test_routes_status_codes_and_health_capability(ws, monkeypatch):
    import httpx
    import routes_fs
    from server import app

    async def fake_user(agent_id, owner_id=None):
        return None

    monkeypatch.setattr(routes_fs, "ensure_agent_user", fake_user)
    monkeypatch.setattr(routes_fs, "get_agent_project_dir", lambda _a: str(ws))
    monkeypatch.setattr(routes_fs, "verify_api_key", lambda _k: None)
    h = {"X-Agent-Id": "agent-1", "X-Api-Key": "k"}
    asyncio.run(_exercise_routes(httpx, app, routes_fs, ws, h, monkeypatch))


async def _exercise_routes(httpx, app, routes_fs, ws, h, monkeypatch):
    # TestClient is broken with this repo's starlette/httpx pins; use ASGI directly.
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://t") as client:
        await _assert_routes(client, routes_fs, ws, h, monkeypatch)


async def _assert_routes(client, routes_fs, ws, h, monkeypatch):
    caps = (await client.get("/health")).json()["capabilities"]
    assert routes_fs.FS_CAPABILITY in caps and routes_fs.FS_READ_LINES_CAPABILITY in caps
    line = "x" * 63 + "\n"
    (ws / "large").write_text(line * 32768)
    r = await client.post("/fs/read", json={"path": "large", "start_line": 101,
                                            "end_line": 150}, headers=h)
    assert r.json()["content"] == line * 50 and r.json()["total_lines"] == 32768
    assert len(r.content) < 4096

    (ws / "private").write_text("secret")
    (ws / "link").symlink_to(ws / "private")
    (ws / "public").write_text("1\n2\n3")
    reads = [{"path": "private"}, {"path": "public", "start_line": 2, "end_line": 2},
             {"path": "link"}, {"path": "../secret.txt"}]
    restricted = {**h, "X-Agent-Permissions": '{"filesystem":{"restrictedPaths":["private"]}}'}
    r = await client.post("/fs/read-many", json={"reads": reads}, headers=restricted)
    rows = r.json()["results"]
    assert rows[1]["content"] == "2\n" and rows[1]["total_lines"] == 3
    assert all(code(rows[i]) == "PATH_FORBIDDEN" for i in (0, 2, 3))
    denied = {**h, "X-Agent-Id": "agent-read-denied", "X-Agent-Permissions": '{"filesystem":{"readAccess":false}}'}
    r = await client.post("/fs/read-many", json={"reads": reads}, headers=denied)
    assert r.status_code == 403 and code(r.json()) == "PERMISSION_DENIED"
    r = await client.post("/fs/read-many", json={"reads": reads * 2}, headers=h)
    assert r.status_code == 422
    r = await client.post("/fs/write", json={"path": "a b/'q'.txt", "content": "x"}, headers=h)
    assert r.status_code == 200 and r.json()["ok"]
    r = await client.post("/fs/read", json={"path": "../../etc/passwd"}, headers=h)
    assert r.status_code == 403 and r.json()["error"]["code"] == "PATH_FORBIDDEN"
    r = await client.post("/fs/edit", json={"path": "a b/'q'.txt", "old_string": "zz",
                                      "new_string": "y"}, headers=h)
    assert r.status_code == 422 and r.json()["error"]["code"] == "NO_MATCH"
    r = await client.post("/fs/read", json={"path": "nope"}, headers=h)
    assert r.status_code == 404 and r.json()["error"]["code"] == "NOT_FOUND"

    ro = {**h, "X-Agent-Id": "agent-fs-ro", "X-Agent-Permissions": '{"filesystem": {"writeAccess": false}}'}
    r = await client.post("/fs/write", json={"path": "z", "content": "x"}, headers=ro)
    assert r.status_code == 403 and r.json()["error"]["code"] == "PERMISSION_DENIED"
    assert not (ws / "z").exists()

    monkeypatch.setattr(routes_fs, "get_agent_project_dir", lambda _a: None)
    r = await client.post("/fs/list", json={}, headers=h)
    assert r.status_code == 409 and r.json()["error"]["code"] == "NO_WORKSPACE"
