"""Owner login propagation across stateless CLI spawns, without real accounts."""

import asyncio
import json
import os
from pathlib import Path
import sys
import uuid

import httpx
import pytest

os.environ.setdefault("RUNNER_TYPE", "vibe")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from backends import cli_backend, runner_config_store as store
from backends.aider import AiderBackend
from backends.gemini import GeminiBackend
from backends.hermes import HermesBackend
from backends.openclaw import OpenClawBackend
from backends.opencode import OpenCodeBackend
from backends.vibe import VibeBackend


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
    asyncio.run(watcher.poll_once())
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


def test_vibe_recipe_shares_oidc_without_service_override(homes, api, monkeypatch):
    _, agents = api

    async def ensure(agent_id, owner_id):
        return homes(agent_id, owner_id)

    monkeypatch.setattr(cli_backend, "ensure_agent_user", ensure)
    monkeypatch.setenv("MISTRAL_API_KEY", "fallback")
    backend = VibeBackend()
    for name in (
        "_configure_mcp",
        "_configure_instructions",
        "_configure_github",
        "_configure_azure",
    ):
        monkeypatch.setattr(backend, name, lambda *_: None)
    monkeypatch.setattr(backend, "_get_llm_config", lambda _: None)
    recipe = asyncio.run(backend.prepare_interactive("a", "owner"))
    assert recipe["env"]["VIBE_TOKEN_STORE"] == "file"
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
    script = """
import json
from pathlib import Path
path = Path.home() / '.vibe/oidc_tokens.json'
assert json.loads(path.read_text()) == {'token':'original'}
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
