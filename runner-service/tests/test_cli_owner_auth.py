"""Owner login propagation across stateless CLI spawns, without real accounts."""

import asyncio
import json
import os
from pathlib import Path
import sys
import time
import uuid

import httpx
import pytest

os.environ.setdefault("RUNNER_TYPE", "vibe")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from backends import cli_auth, cli_backend, runner_config_store as store
from backends.aider import AiderBackend
from backends.gemini import GeminiBackend
from backends.hermes import HermesBackend
from backends.openclaw import OpenClawBackend
from backends.opencode import OpenCodeBackend
from backends.vibe import VibeBackend
from pty_session import PtySession


@pytest.fixture(autouse=True)
def no_real_vibe(monkeypatch):
    # Never send test tokens to Mistral when Vibe is installed.
    monkeypatch.setattr(cli_auth, "_vibe_python", lambda: None)
    monkeypatch.setattr(cli_auth, "_refused_logins", {})


@pytest.fixture
def homes(tmp_path, monkeypatch):
    # Exercise the actual isolated helper with the current test process UID.
    # A root test container has no dedicated test account.
    if os.getuid() == 0:
        monkeypatch.setattr("backends.cli_auth.get_subprocess_kwargs", lambda user: {})

    def agent(name, owner="owner"):
        home = tmp_path / name
        home.mkdir(exist_ok=True)
        return dict(
            username="test",
            home=str(home),
            uid=os.getuid() or 20001,
            gid=os.getgid() or 20001,
            owner_id=owner,
        )

    return agent


@pytest.fixture
def api(monkeypatch):
    records, agents = {}, {}

    def request(method, url, headers, **options):
        runner, _, agent, _ = url.rsplit("/", 4)[1:]
        key = runner, headers["X-Owner-Id"]
        row = records.get(key, {"version": None, "files": {}})
        req = httpx.Request(method, url)
        if method == "PUT":
            body = options["json"]
            if row["version"] != body["version"]:
                return httpx.Response(409, request=req)
            records[key] = row = dict(version=str(uuid.uuid4()), files=body["files"])
        return httpx.Response(200, json=row, request=req)

    def save(runner, agent, files):
        agents[agent] = files
        return True

    monkeypatch.setattr(store, "_API_KEY", "fake")
    monkeypatch.setattr(httpx, "request", request)
    monkeypatch.setattr(store, "fetch_runner_config", lambda runner, agent: agents.get(agent))
    monkeypatch.setattr(store, "save_runner_config", save)
    return records, agents


@pytest.mark.parametrize(
    "backend, path, value",
    [
        (VibeBackend, ".vibe/.env", "MISTRAL_API_KEY=fake\n"),
        (VibeBackend, ".vibe/oidc_tokens.json", '{"token":"fake"}'),
        (HermesBackend, ".hermes/auth.json", '{"providers":{"openai":"fake"}}'),
        (HermesBackend, ".hermes/.env", "OPENAI_API_KEY=fake\n"),
        (OpenCodeBackend, ".local/share/opencode/auth.json", '{"mistral":{"key":"fake"}}'),
        (OpenClawBackend, ".openclaw/.env", "ANTHROPIC_API_KEY=fake\n"),
        (GeminiBackend, ".gemini/oauth_creds.json", '{"access_token":"fake"}'),
        (AiderBackend, ".env", "GEMINI_API_KEY=fake\n"),
    ],
)
def test_owner_login_and_logout(backend, path, value, homes, api):
    auth = backend()._restore_persisted_config(homes("a"), "a")
    watcher = auth.watcher()
    watcher.capture_baseline()
    source = Path(homes("a")["home"]) / path
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_text(value)
    # A deploy can stop the terminal before its first scheduled poll.
    session = PtySession(agent_id="a", cmd=[], cwd=homes("a")["home"], env={}, _creds_watcher=watcher)
    asyncio.run(session.close())
    fresh = homes("replacement")
    restored = backend()._restore_persisted_config(fresh, "a")
    source = Path(fresh["home"]) / path
    assert source.read_text() == value
    watcher = restored.watcher()
    watcher.capture_baseline()
    backend()._restore_persisted_config(homes("b"), "b")
    target = Path(homes("b")["home"]) / path
    assert target.read_text() == value
    assert target.stat().st_mode & 0o777 == 0o600
    for other in ("other", None):
        user = homes(str(other), other)
        backend()._restore_persisted_config(user, str(other))
        assert not (Path(user["home"]) / path).exists()
    source.unlink()
    asyncio.run(watcher.poll_once())
    backend()._restore_persisted_config(homes("b"), "b")
    assert not target.exists()


def test_vibe_legacy_key_and_agent_preferences(homes, api):
    records, agents = api
    agents["a"] = {".env": "MISTRAL_API_KEY=first\nPRIVATE=local\n", "config.toml": "model = 'a'"}
    agents["b"] = {"config.toml": "model = 'b'"}
    a = VibeBackend()._restore_persisted_config(homes("a"), "a")
    assert agents["a"][".env"] == "PRIVATE=local\n"
    b = VibeBackend()._restore_persisted_config(homes("b"), "b")
    folder = Path(homes("b")["home"]) / ".vibe"
    assert (folder / ".env").read_text() == "MISTRAL_API_KEY=first\n"
    assert (folder / "config.toml").read_text() == "model = 'b'"
    (folder / ".env").write_text("MISTRAL_API_KEY=second\n")
    b.sync()
    (Path(homes("a")["home"]) / ".vibe/.env").write_text("MISTRAL_API_KEY=stale\n")
    a.sync()
    assert records["vibe", "owner"]["files"] == {".env": "MISTRAL_API_KEY=second\n"}
    agents["a"][".env"] += "MISTRAL_API_KEY=stale\n"
    (folder / ".env").unlink()
    b.sync()
    VibeBackend()._restore_persisted_config(homes("a"), "a")
    assert (Path(homes("a")["home"]) / ".vibe/.env").read_text() == "PRIVATE=local\n"


@pytest.mark.parametrize(
    "backend,path,raw,local",
    [
        (
            GeminiBackend,
            ".gemini/settings.json",
            '{"security":{"auth":{"selectedType":"oauth-personal"}},"model":"private"}',
            "oauth-personal",
        ),
        (AiderBackend, ".aider.conf.yml", "model: private\nopenai-api-key: testkey\n", "testkey"),
    ],
)
def test_mixed_files_share_only_auth(backend, path, raw, local, homes, api):
    _, agents = api
    agents["a"] = {Path(path).name: raw}
    backend()._restore_persisted_config(homes("a"), "a")
    backend()._restore_persisted_config(homes("b"), "b")
    restored = (Path(homes("b")["home"]) / path).read_text()
    assert local in restored and "private" not in restored
    assert local not in agents["a"][Path(path).name]


@pytest.fixture
def vibe_backend(homes, monkeypatch):
    async def ensure(agent_id, owner_id):
        return homes(agent_id, owner_id)

    monkeypatch.setattr(cli_backend, "ensure_agent_user", ensure)
    backend = VibeBackend()
    for name in (
        "_configure_mcp",
        "_configure_instructions",
        "_configure_github",
        "_configure_azure",
    ):
        monkeypatch.setattr(backend, name, lambda *_: None)
    monkeypatch.setattr(backend, "_get_llm_config", lambda _: None)
    return backend


def test_vibe_recipe_shares_oidc_without_service_override(vibe_backend, api, monkeypatch):
    _, agents = api
    backend = vibe_backend
    monkeypatch.setenv("MISTRAL_API_KEY", "fallback")
    recipe = asyncio.run(backend.prepare_interactive("a", "owner"))
    assert recipe["env"]["VIBE_TOKEN_STORE"] == "file"
    # The shared app server would outlive the terminal and rotate the login.
    assert recipe["env"]["VIBE_EXPERIMENTAL_SHARED_APP_SERVER"] == "0"
    watcher = recipe["creds_watcher"]
    watcher.capture_baseline()
    folder = Path(recipe["env"]["HOME"]) / ".vibe"
    folder.mkdir(exist_ok=True)
    (folder / "oidc_tokens.json").write_text('{"token":"test"}')
    (folder / "auth_mechanism.json").write_text('{"mechanism":"oidc"}')
    asyncio.run(watcher.poll_once())
    recipe["files_on_change"]({"config.toml": "model = 'a'", ".env": "MISTRAL_API_KEY=secret\n"})
    assert "secret" not in json.dumps(agents["a"])
    second = asyncio.run(backend.prepare_interactive("b", "owner"))
    assert "MISTRAL_API_KEY" not in second["env"]
    assert (Path(second["env"]["HOME"]) / ".vibe/auth_mechanism.json").is_file()


@pytest.mark.parametrize("stream", [False, True])
def test_headless_hydrates_and_saves_rotation(stream, api, homes, monkeypatch):
    records, _ = api
    records["vibe", "owner"] = {
        "version": str(uuid.uuid4()),
        "files": {"oidc_tokens.json": '{"token":"original"}'},
    }
    backend = VibeBackend()

    async def ensure(agent_id, owner_id):
        return homes(agent_id, owner_id)

    monkeypatch.setattr(cli_backend, "ensure_agent_user", ensure)
    monkeypatch.setattr(cli_backend, "CLI_PREP_DELAY_S", 0)
    monkeypatch.setattr("pty_session.CREDS_SYNC_INTERVAL_SEC", 0.02)
    if os.getuid() == 0:
        monkeypatch.setattr(cli_backend, "get_subprocess_kwargs", lambda user: {})
    monkeypatch.setattr(backend, "_resolve_cwd", lambda _: homes("a")["home"])
    monkeypatch.setattr(backend, "_get_llm_config", lambda _: None)
    for name in (
        "_configure_mcp",
        "_configure_instructions",
        "_configure_github",
        "_configure_azure",
    ):
        monkeypatch.setattr(backend, name, lambda *_: None)
    # Keep the CLI running until its rotation has reached the store. A
    # forced replacement could discard the private HOME before process exit.
    request = httpx.request
    saved = Path(homes("a")["home"]) / "saved"

    def signal_save(method, url, **kwargs):
        response = request(method, url, **kwargs)
        if method == "PUT" and response.is_success:
            saved.touch()
        return response

    monkeypatch.setattr(httpx, "request", signal_save)
    script = """
import json
import time
from pathlib import Path
path = Path.home() / '.vibe/oidc_tokens.json'
assert json.loads(path.read_text()) == {'token':'original'}
path.write_text(json.dumps({'token':'mid-run'}))
deadline = time.monotonic() + 3
while not (Path.home() / 'saved').exists():
    assert time.monotonic() < deadline
    time.sleep(0.01)
path.write_text(json.dumps({'token':'rotated'}))
print('ok')
"""
    monkeypatch.setattr(backend, "_build_command", lambda *a, **k: [sys.executable, "-c", script])

    async def run():
        if stream:
            return [
                item async for item in backend.stream_events("hi", agent_id="a", owner_id="owner")
            ]
        return await backend.run_sync("hi", agent_id="a", owner_id="owner")

    asyncio.run(run())
    assert json.loads(records["vibe", "owner"]["files"]["oidc_tokens.json"]) == {"token": "rotated"}


def test_incomplete_json_does_not_replace_valid_auth(api, homes):
    records, _ = api
    auth = OpenCodeBackend()._restore_persisted_config(homes("a"), "a")
    path = Path(homes("a")["home"]) / ".local/share/opencode/auth.json"
    path.parent.mkdir(parents=True)
    path.write_text('{"token": "valid"}')
    auth.sync()
    path.write_text('{"token": "partial')
    auth.finish()
    assert records["opencode", "owner"]["files"]["auth.json"] == '{"token": "valid"}'
    path.write_text('{"token": "rotated"}')
    auth.sync()
    assert records["opencode", "owner"]["files"]["auth.json"] == '{"token": "rotated"}'


def _vibe_oidc_files(label, **fields):
    # Vibe 3.x's file store wraps the serialized OIDC bundle in a named slot.
    bundle = json.dumps({"refresh_token": label, "session_id": "test-session", **fields})
    return {
        "auth_mechanism.json": json.dumps({"version": 1, "mechanism": "oidc", "source": "explicit"}),
        "oidc_tokens.json": json.dumps({"version": 1, "entries": {"cli-oidc:v1:tokens": bundle}}),
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("logout", [False, True])
async def test_vibe_cold_start_waits_for_owner_rotation(vibe_backend, api, logout):
    records, _ = api
    old = _vibe_oidc_files("old", expires_at=time.time() - 60)
    fresh = _vibe_oidc_files("new", expires_at=time.time() + 3600)
    for owner in ("owner", "other"):
        records["vibe", owner] = {"version": str(uuid.uuid4()), "files": old}
    start = vibe_backend.prepare_interactive
    first = await start("a", "owner")
    watcher = first["creds_watcher"]
    watcher.capture_baseline()
    peer = asyncio.create_task(start("b", "owner"))
    # Waiting for the first CLI to rotate must not stall unrelated owners.
    # The 8 s bounds tolerate a loaded CI machine and stay under the 12 s
    # _REFRESH_WAIT_SECONDS that a real stall would take.
    await asyncio.wait_for(start("c", "other"), timeout=8)
    done, _ = await asyncio.wait({peer}, timeout=0.1)
    assert not done

    tokens = Path(first["env"]["HOME"]) / ".vibe/oidc_tokens.json"
    if logout:
        tokens.unlink()
        tokens.with_name("auth_mechanism.json").unlink()
    else:
        tokens.write_text(fresh["oidc_tokens.json"])
    await watcher.poll_once()
    second = await asyncio.wait_for(peer, timeout=8)
    restored = Path(second["env"]["HOME"]) / ".vibe/oidc_tokens.json"
    assert records["vibe", "other"]["files"] == old
    if logout:
        assert not restored.exists()
        assert not restored.with_name("auth_mechanism.json").exists()
        return
    assert restored.read_text() == fresh["oidc_tokens.json"]
    # The waiting session must also have adopted the new API version.
    rotated = _vibe_oidc_files("next", expires_at=time.time() + 7200)
    restored.write_text(rotated["oidc_tokens.json"])
    await second["creds_watcher"].poll_once()
    assert records["vibe", "owner"]["files"] == rotated


@pytest.mark.asyncio
async def test_vibe_stalled_refresh_does_not_block_recovery(vibe_backend, api, monkeypatch):
    records, _ = api
    records["vibe", "owner"] = {
        "version": str(uuid.uuid4()),
        "files": _vibe_oidc_files("old", expires_at=time.time() + 10),
    }
    monkeypatch.setattr("backends.vibe._REFRESH_WAIT_SECONDS", 0.3)
    await vibe_backend.prepare_interactive("a", "owner")
    # No CLI starts for a. Allow b to launch and sign in if necessary.
    await asyncio.wait_for(vibe_backend.prepare_interactive("b", "owner"), timeout=8)


def test_vibe_only_coordinates_refreshable_oidc_sessions():
    from backends.vibe import _needs_oidc_refresh

    assert _needs_oidc_refresh(_vibe_oidc_files("old", expires_at=time.time() + 10))
    assert not _needs_oidc_refresh(_vibe_oidc_files("fresh", expires_at=time.time() + 3600))
    assert not _needs_oidc_refresh(_vibe_oidc_files(None, expires_at=0))
    assert not _needs_oidc_refresh({".env": "MISTRAL_API_KEY=example"})
    assert not _needs_oidc_refresh({"auth_mechanism.json": '{"mechanism":"oidc"}'})
    assert not _needs_oidc_refresh(_vibe_oidc_files("unknown"))


@pytest.mark.parametrize("rejected_first", [True, False])
def test_vibe_rejected_refresh_cannot_erase_peer_rotation_on_redeploy(
    homes, api, rejected_first
):
    records, _ = api
    records["vibe", "owner"] = {"version": str(uuid.uuid4()), "files": _vibe_oidc_files("old")}
    backend = VibeBackend()
    first = backend._restore_persisted_config(homes("a"), "a")
    second = backend._restore_persisted_config(homes("b"), "b")
    rotated = _vibe_oidc_files("rotated")
    # The successful refresh and a peer's invalid_grant can reach the API
    # in either order. Vibe leaves the OIDC selector on refresh rejection.
    (Path(homes("a")["home"]) / ".vibe/oidc_tokens.json").write_text(rotated["oidc_tokens.json"])
    (Path(homes("b")["home"]) / ".vibe/oidc_tokens.json").unlink()
    for auth in ([second, first] if rejected_first else [first, second]):
        auth.finish()

    # Same agent ID after replacement, no files from the previous runner.
    fresh = homes("replacement")
    VibeBackend()._restore_persisted_config(fresh, "a")
    folder = Path(fresh["home"]) / ".vibe"
    for name, value in rotated.items():
        assert (folder / name).read_text() == value
    assert not first.stale


def test_vibe_rotation_reaches_the_owners_other_open_sessions(homes, api):
    records, _ = api
    old = _vibe_oidc_files("old")
    for owner in ("owner", "other"):
        records["vibe", owner] = {"version": str(uuid.uuid4()), "files": old}
    # A closed session of b, not collected yet, must not disturb its successor.
    closed = VibeBackend()._restore_persisted_config(homes("b"), "b")
    first, second, late = (
        VibeBackend()._restore_persisted_config(homes(name), name) for name in "abc"
    )
    stranger = VibeBackend()._restore_persisted_config(homes("d", "other"), "d")
    tokens = {
        name: Path(homes(name)["home"]) / ".vibe/oidc_tokens.json" for name in "abcd"
    }
    # c was refused its refresh, but its watcher has not looked yet.
    tokens["c"].unlink()
    fresh = _vibe_oidc_files("fresh")["oidc_tokens.json"]
    tokens["a"].write_text(fresh)
    first.sync()
    assert tokens["b"].read_text() == fresh
    assert tokens["d"].read_text() == old["oidc_tokens.json"]
    assert not tokens["c"].exists()
    late.sync()
    assert tokens["c"].read_text() == fresh

    # The next rotation can come from any of them.
    tokens["b"].write_text(_vibe_oidc_files("next")["oidc_tokens.json"])
    second.sync()
    assert records["vibe", "owner"]["files"] == _vibe_oidc_files("next")
    assert tokens["a"].read_text() == tokens["c"].read_text() == tokens["b"].read_text()
    assert not (first.stale or second.stale or late.stale or stranger.stale)
    assert closed.baseline == old


def test_vibe_rotation_right_after_adopting_a_login_is_saved(homes, api, monkeypatch):
    records, _ = api
    key = "vibe", "owner"
    records[key] = {"version": str(uuid.uuid4()), "files": _vibe_oidc_files("T1")}
    first = VibeBackend()._restore_persisted_config(homes("a"), "a")
    second = VibeBackend()._restore_persisted_config(homes("b"), "b")
    tokens = Path(homes("b")["home"]) / ".vibe/oidc_tokens.json"
    exchange = second._exchange

    def rotate_after_write(incoming=None):
        files = exchange(incoming)
        if incoming is not None:
            # b's CLI uses T2 before the runner has recorded the file's state.
            tokens.write_text(_vibe_oidc_files("T3")["oidc_tokens.json"])
        return files

    monkeypatch.setattr(second, "_exchange", rotate_after_write)
    (Path(homes("a")["home"]) / ".vibe/oidc_tokens.json").write_text(
        _vibe_oidc_files("T2")["oidc_tokens.json"]
    )
    first.sync()
    asyncio.run(second.watcher().poll_once())
    assert records[key]["files"] == _vibe_oidc_files("T3")
    assert not second.stale


def _fake_vibe(monkeypatch, tmp_path, body):
    """Stand in for Vibe's refresh code; each run appends to the returned log."""
    log = tmp_path / "renewals"
    log.touch()
    monkeypatch.setattr(cli_auth, "_vibe_python", lambda: sys.executable)
    monkeypatch.setattr(
        cli_auth,
        "_VIBE_RENEW",
        "import sys, time\nfrom pathlib import Path\n"
        f"open({str(log)!r}, 'a').write('x')\ntime.sleep(0.2)\n"
        "tokens = Path.home() / '.vibe/oidc_tokens.json'\n" + body,
    )
    return log


def test_vibe_login_is_renewed_once_for_all_open_sessions(homes, api, monkeypatch, tmp_path):
    records, _ = api
    key = "vibe", "owner"
    old = _vibe_oidc_files("old", expires_at=time.time() + 100)
    fresh = _vibe_oidc_files("fresh", expires_at=time.time() + 900)
    records[key] = {"version": str(uuid.uuid4()), "files": old}
    log = _fake_vibe(
        monkeypatch, tmp_path, f"tokens.write_text({fresh['oidc_tokens.json']!r})"
    )
    sessions = [VibeBackend()._restore_persisted_config(homes(a), a) for a in "abc"]

    async def tick():
        await asyncio.gather(*(s.watcher().poll_once() for s in sessions))

    asyncio.run(tick())
    asyncio.run(tick())
    assert log.read_text() == "x"
    assert records[key]["files"] == fresh
    for a in "abc":
        folder = Path(homes(a)["home"]) / ".vibe"
        assert (folder / "oidc_tokens.json").read_text() == fresh["oidc_tokens.json"]


def test_vibe_refused_login_is_not_renewed_again_until_the_next_sign_in(
    homes, api, monkeypatch, tmp_path
):
    records, _ = api
    key = "vibe", "owner"
    records[key] = {"version": "v", "files": _vibe_oidc_files("dead", expires_at=0)}
    log = _fake_vibe(monkeypatch, tmp_path, "tokens.unlink(); sys.exit('OidcError')")
    monkeypatch.setattr(cli_auth, "_VIBE_RENEW_RETRY_SECONDS", 0)
    first, second = (VibeBackend()._restore_persisted_config(homes(a), a) for a in "ab")
    for _ in range(2):
        for session in (first, second):
            asyncio.run(session.watcher().poll_once())
    assert log.read_text() == "x"
    # Signing in again in one terminal repairs the other.
    login = _vibe_oidc_files("login", expires_at=time.time() + 900)
    tokens = [Path(homes(a)["home"]) / ".vibe/oidc_tokens.json" for a in "ab"]
    tokens[0].write_text(login["oidc_tokens.json"])
    asyncio.run(first.watcher().poll_once())
    assert records[key]["files"] == login
    assert tokens[1].read_text() == login["oidc_tokens.json"]


@pytest.mark.asyncio
async def test_vibe_expired_login_is_renewed_before_launch(vibe_backend, api, monkeypatch, tmp_path):
    records, _ = api
    fresh = _vibe_oidc_files("fresh", expires_at=time.time() + 900)
    records["vibe", "owner"] = {"version": "v", "files": _vibe_oidc_files("old", expires_at=0)}
    log = _fake_vibe(
        monkeypatch, tmp_path, f"tokens.write_text({fresh['oidc_tokens.json']!r})"
    )
    await asyncio.gather(*(vibe_backend.prepare_interactive(a, "owner") for a in "ab"))
    assert log.read_text() == "x"
    assert records["vibe", "owner"]["files"] == fresh


def test_vibe_explicit_logout_still_persists_across_separate_file_changes(homes, api):
    records, _ = api
    key = "vibe", "owner"
    records[key] = {"version": str(uuid.uuid4()), "files": _vibe_oidc_files("original")}
    auth = VibeBackend()._restore_persisted_config(homes("a"), "a")
    watcher = auth.watcher()
    watcher.capture_baseline()
    folder = Path(homes("a")["home"]) / ".vibe"
    before = records[key]
    (folder / "oidc_tokens.json").unlink()
    asyncio.run(watcher.poll_once())
    assert records[key] == before
    (folder / "auth_mechanism.json").unlink()
    asyncio.run(watcher.poll_once())
    assert records[key]["files"] == {}
    assert records[key]["version"] != before["version"]


@pytest.mark.parametrize("peer_logout", [False, True])
def test_lost_save_response_resumes_sync_only_for_matching_login(homes, api, monkeypatch, peer_logout):
    records, _ = api
    key = "opencode", "owner"
    request = httpx.request
    dropped = False

    def drop_first_response(method, url, **kwargs):
        nonlocal dropped
        response = request(method, url, **kwargs)
        if method == "PUT" and not dropped:
            dropped = True
            if peer_logout:
                records[key] = {"version": str(uuid.uuid4()), "files": {}}
            raise httpx.ReadTimeout("Lost reply after commit")
        return response

    monkeypatch.setattr(httpx, "request", drop_first_response)
    auth = OpenCodeBackend()._restore_persisted_config(homes("a"), "a")
    path = Path(homes("a")["home"]) / ".local/share/opencode/auth.json"
    path.parent.mkdir(parents=True)
    for token in ("first", "rotated"):
        path.write_text(json.dumps({"token": token}))
        auth.sync()
        assert auth.stale == peer_logout
        assert records[key]["files"] == ({} if peer_logout else {"auth.json": path.read_text()})
