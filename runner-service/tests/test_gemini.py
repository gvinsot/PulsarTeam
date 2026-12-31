"""Gemini wire contracts and per-agent configuration, without live API calls."""

import json
import os
import sys
from pathlib import Path

import pytest

os.environ.setdefault("RUNNER_TYPE", "gemini")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from backends import gemini as module
from backends.gemini import GeminiBackend, to_gemini_mcp
from backends import runner_instructions_config as instructions
from backends import runner_config_store as store
from _cli_matrix import build_recipe
from pty_session import _ready_recipe, screen_is_input_ready


@pytest.fixture
def backend(monkeypatch):
    result = GeminiBackend()
    monkeypatch.setattr(result, "_get_llm_config", lambda _: None)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    return result


def user(home):
    return {
        "home": str(home),
        "username": "agent_test",
        "uid": os.getuid(),
        "gid": os.getgid(),
    }


def settings(env):
    return json.loads((Path(env["HOME"]) / ".gemini/settings.json").read_text())


def test_commands_model_permissions_and_stdin(backend, monkeypatch):
    monkeypatch.setattr(
        backend,
        "_get_llm_config",
        lambda _: {"provider": "google", "model": "gemini-2.5-pro"},
    )
    for stream, output in [(False, "json"), (True, "stream-json")]:
        cmd = backend._build_command(
            "--malicious prompt\nhello", stream, None, "a", None, None
        )
        assert cmd == [
            "gemini",
            "--skip-trust",
            "--model",
            "gemini-2.5-pro",
            "--approval-mode",
            "yolo",
            "--output-format",
            output,
        ]
        assert backend.pass_prompt_via_stdin
    cmd = backend._interactive_cmd(
        "a", {"execution": {"dangerousSkipPermissions": False}}
    )
    assert cmd[-2:] == ["--approval-mode", "default"]


def test_default_model_is_left_to_cli(backend):
    assert backend._interactive_cmd("a", None) == [
        "gemini",
        "--skip-trust",
        "--approval-mode",
        "yolo",
    ]


def test_mcp_transports_preserve_auth_without_bypassing_permissions():
    assert to_gemini_mcp(
        {
            "gateway": {
                "type": "http",
                "url": "http://api/mcp",
                "headers": {"Authorization": "Bearer test"},
            },
            "events": {"type": "sse", "url": "https://example.test/events"},
            "local": {"command": "node", "args": ["server.js"], "env": {"X": "y"}},
            "invalid": "bad",
            "missing": {"type": "http"},
        }
    ) == {
        "gateway": {
            "httpUrl": "http://api/mcp",
            "headers": {"Authorization": "Bearer test"},
        },
        "events": {"url": "https://example.test/events"},
        "local": {"command": "node", "args": ["server.js"], "env": {"X": "y"}},
    }


def test_settings_isolation_outage_and_revocation(backend, monkeypatch, tmp_path):
    account = user(tmp_path / "alice")
    native = Path(account["home"]) / ".gemini/settings.json"
    native.parent.mkdir(parents=True)
    native.write_text('{"model":{"name":"user-choice"}}')
    monkeypatch.setattr(
        module, "_fetch_servers_or_none", lambda _: {"gw": {"url": "http://api/mcp"}}
    )
    backend._configure_mcp(account, "alice")
    env = backend._agent_env(account, "alice")
    config = settings(env)
    assert config["mcpServers"] == {"gw": {"httpUrl": "http://api/mcp"}}
    assert config["general"]["enableAutoUpdate"] is False
    assert config["general"]["enableAutoUpdateNotification"] is False
    assert config["privacy"]["usageStatisticsEnabled"] is False
    assert config["context"]["fileName"] == ["GEMINI.md", "AGENTS.md"]
    assert "selectedType" not in config["security"]["auth"]
    assert json.loads(native.read_text())["model"]["name"] == "user-choice"
    assert (
        settings(backend._agent_env(user(tmp_path / "bob"), "bob")).get(
            "mcpServers", {}
        )
        == {}
    )
    # Even a new backend retains existing wiring during an API outage.
    backend._gemini_mcp.clear()
    monkeypatch.setattr(module, "_fetch_servers_or_none", lambda _: None)
    backend._configure_mcp(account, "alice")
    assert (
        settings(backend._agent_env(account, "alice"))["mcpServers"]
        == config["mcpServers"]
    )
    monkeypatch.setattr(module, "_fetch_servers_or_none", lambda _: {})
    backend._configure_mcp(account, "alice")
    assert settings(backend._agent_env(account, "alice"))["mcpServers"] == {}


def test_agent_key_wins_and_never_enters_settings(backend, monkeypatch, tmp_path):
    monkeypatch.setenv("GEMINI_API_KEY", "service-key")
    monkeypatch.setattr(
        backend,
        "_get_llm_config",
        lambda _: {"provider": "google", "apiKey": "agent-key"},
    )
    env = backend._agent_env(user(tmp_path), "alice")
    assert env["GEMINI_API_KEY"] == "agent-key"
    assert settings(env)["security"]["auth"]["selectedType"] == "gemini-api-key"
    assert "agent-key" not in (Path(env["HOME"]) / ".gemini/settings.json").read_text()
    monkeypatch.setattr(backend, "_get_llm_config", lambda _: None)
    assert (
        backend._agent_env(user(tmp_path), "alice")["GEMINI_API_KEY"] == "service-key"
    )
    monkeypatch.delenv("GEMINI_API_KEY")
    assert (
        "selectedType"
        not in settings(backend._agent_env(user(tmp_path), "alice"))["security"]["auth"]
    )


def test_instructions_and_native_config_restore(backend, monkeypatch, tmp_path):
    monkeypatch.setattr(
        instructions,
        "_fetch_agent_instructions",
        lambda _: "Follow the board instructions",
    )
    backend._configure_instructions(user(tmp_path), "a")
    assert (
        "Follow the board instructions" in (tmp_path / ".gemini/GEMINI.md").read_text()
    )
    monkeypatch.setattr(
        store,
        "fetch_runner_config",
        lambda *a: {"settings.json": '{"model":{"name":"saved"}}'},
    )
    backend._restore_persisted_config(user(tmp_path), "a")
    assert (
        json.loads((tmp_path / ".gemini/settings.json").read_text())["model"]["name"]
        == "saved"
    )
    assert all("pulsar-settings" not in p for p in backend.persisted_config_files)


def test_sync_response_usage_and_errors(backend):
    result = backend._parse_sync_result(
        json.dumps(
            {
                "response": "Done",
                "stats": {
                    "models": {
                        "first": {
                            "tokens": {
                                "prompt": 20,
                                "candidates": 3,
                                "thoughts": 2,
                                "total": 25,
                            }
                        },
                        "second": {
                            "tokens": {"prompt": 10, "candidates": 4, "total": 14}
                        },
                    }
                },
            }
        )
    )
    assert result == {
        "status": "success",
        "output": "Done",
        "input_tokens": 30,
        "output_tokens": 9,
        "total_tokens": 39,
    }
    assert (
        backend._parse_sync_result('{"error":{"message":"unauthenticated"}}')["status"]
        == "error"
    )
    for bad in ("invalid json", "[]", "null"):
        assert backend._parse_sync_result(bad)["status"] == "error"


def test_stream_filters_echo_and_tool_output_and_reports_usage(backend):
    def parse(event):
        return backend._parse_stream_event(json.dumps(event), {})

    assert parse({"type": "init", "session_id": "s"}) is None
    assert (
        parse({"type": "message", "role": "user", "content": "private prompt"}) is None
    )
    assert parse({"type": "tool_result", "output": "tool stdout"}) is None
    assert parse({"type": "message", "role": "assistant", "content": "Hello"}) == {
        "type": "text",
        "content": "Hello",
    }
    assert parse({"type": "tool_use", "tool_name": "shell"})["type"] == "status"
    assert (
        parse(
            {
                "type": "result",
                "status": "success",
                "stats": {"input_tokens": 20, "output_tokens": 5, "total_tokens": 25},
            }
        )["total_tokens"]
        == 25
    )
    assert parse(
        {"type": "result", "status": "error", "error": {"message": "quota"}}
    ) == {"type": "error", "content": "quota"}
    assert (
        parse({"type": "error", "severity": "warning", "message": "retry"})["type"]
        == "status"
    )


def test_terminal_ready_and_busy():
    recipe = _ready_recipe(["gemini", "--skip-trust", "--approval-mode", "yolo"])
    assert screen_is_input_ready("type your message or @path/to/file", recipe)
    assert not screen_is_input_ready(
        "type your message or @path/to/file\n(esc to cancel, 3s)", recipe
    )


def test_interactive_recipe_carries_managed_settings(tmp_path, monkeypatch):
    recipe = build_recipe("gemini", tmp_path, monkeypatch)
    assert recipe["env"]["HOME"] == str(tmp_path)
    assert (tmp_path / ".gemini/settings.json").is_file()


def test_persistence_strips_gateway_secrets_and_restores_native_auth(
    backend, monkeypatch, tmp_path
):
    native = tmp_path / ".gemini/settings.json"
    native.parent.mkdir()
    native.write_text(
        json.dumps(
            {
                "model": {"name": "user-model"},
                "security": {"auth": {"selectedType": "oauth-personal"}},
                "mcpServers": {"personal": {"command": "local-mcp"}},
            }
        )
    )
    monkeypatch.setattr(
        module,
        "_fetch_servers_or_none",
        lambda _: {
            "gateway": {
                "url": "http://api/mcp",
                "headers": {"Authorization": "Bearer gateway-secret"},
            },
        },
    )
    monkeypatch.setenv("GEMINI_API_KEY", "agent-secret")
    backend._configure_mcp(user(tmp_path), "alice")
    backend._agent_env(user(tmp_path), "alice")
    clean = backend._sanitize_persisted_config("settings.json", native.read_text())
    assert "gateway-secret" not in clean
    assert "agent-secret" not in clean
    saved = json.loads(clean)
    assert saved["mcpServers"] == {"personal": {"command": "local-mcp"}}
    assert saved["model"]["name"] == "user-model"
    assert saved["security"]["auth"]["selectedType"] == "oauth-personal"
    monkeypatch.delenv("GEMINI_API_KEY")
    backend._agent_env(user(tmp_path), "alice")
    assert (
        json.loads(native.read_text())["security"]["auth"]["selectedType"]
        == "oauth-personal"
    )


def test_malformed_native_settings_are_not_overwritten(backend, tmp_path):
    native = tmp_path / ".gemini/settings.json"
    native.parent.mkdir()
    native.write_text("unfinished user edit")
    with pytest.raises(ValueError):
        backend._agent_env(user(tmp_path), "alice")
    assert native.read_text() == "unfinished user edit"


def test_installed_gemini_connects_to_managed_http_mcp(backend, monkeypatch, tmp_path):
    """Real CLI integration: no model credentials or external network required."""
    import shutil
    import subprocess
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    binary = shutil.which("gemini")
    if not binary:
        pytest.skip("Gemini CLI is not installed")
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append((request.get("method"), self.headers.get("Authorization")))
            if "id" not in request:
                self.send_response(202)
                self.end_headers()
                return
            result = (
                {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "test", "version": "1"},
                }
                if request["method"] == "initialize"
                else {}
            )
            body = json.dumps(
                {"jsonrpc": "2.0", "id": request["id"], "result": result}
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        monkeypatch.setattr(
            module,
            "_fetch_servers_or_none",
            lambda _: {
                "pulsar-test": {
                    "type": "http",
                    "url": f"http://127.0.0.1:{server.server_port}/mcp",
                    "headers": {"Authorization": "Bearer test-token"},
                },
            },
        )
        backend._configure_mcp(user(tmp_path), "alice")
        backend._agent_env(user(tmp_path), "alice")
        native = tmp_path / ".gemini/settings.json"
        config = json.loads(native.read_text())
        # `mcp list` doesn't consume the main command's --skip-trust flag.
        config["security"]["folderTrust"] = {"enabled": False}
        native.write_text(json.dumps(config))
        result = subprocess.run(
            [binary, "mcp", "list"],
            text=True,
            capture_output=True,
            timeout=30,
            cwd=tmp_path,
            env={"PATH": os.environ["PATH"], "HOME": str(tmp_path), "NO_COLOR": "1"},
        )
        assert result.returncode == 0, result.stderr
        assert "Connected" in result.stdout + result.stderr
        assert ("initialize", "Bearer test-token") in seen
        assert ("ping", "Bearer test-token") in seen
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
