"""One native login per (CLI, owner), copied into separate agent HOMEs.

A session mirrors only changes made since its own spawn. The API checks both
ownership and the version that was hydrated, including for logout.
"""

import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time

import httpx
import yaml

from command_security import sanitize_env
from config import logger
from . import cli_auth_files as native
from .claude_token_store import get_subprocess_kwargs


def _vibe_oidc_without_tokens(files):
    """Vibe keeps the OIDC selector on invalid_grant, but removes it on sign-out.

    Two isolated HOMEs can race to refresh the same session. Publishing the
    loser's selector alone would consume the owner's version and prevent the
    winner from saving the rotated token. Wait for the next file change instead.
    """
    selector = json.loads(files.get("auth_mechanism.json", "{}"))
    if not isinstance(selector, dict) or selector.get("mechanism") != "oidc":
        return False
    tokens = json.loads(files.get("oidc_tokens.json", "{}"))
    return not tokens or (isinstance(tokens, dict) and tokens.get("entries") == {})


class OwnerAuth:
    def __init__(self, runner, agent_id, user, url, headers, keys):
        self.runner = runner
        self.agent_id = agent_id
        self.user = dict(user)
        self.url = url
        self.headers = headers
        self.keys = sorted(keys)
        self.paths = [Path(user["home"]) / rel for rel in native.PATHS[runner]]
        if runner == "openclaw":
            for db in native.OPENCLAW_DB:
                self.paths.extend(Path(user["home"]) / (db + suffix) for suffix in ("", "-wal"))
        self.lock = threading.Lock()
        self.stale = False

    def split(self, files):
        local = dict(files)
        credentials = {}
        for rel in native.PATHS[self.runner]:
            name = os.path.basename(rel)
            if local.get(name):
                try:
                    local[name], auth = native.split_file(name, local[name], self.keys)
                except (ValueError, TypeError, AttributeError, yaml.YAMLError):
                    # Parser diagnostics can include the offending secret line.
                    raise ValueError(f"Invalid {self.runner} credential file") from None
                if auth:
                    credentials[name] = auth
        return local, credentials

    def _exchange(self, incoming=None):
        # The HOME is writable by the CLI. Even a symlink swap must never
        # cause the privileged runner to read or overwrite another UID's file.
        result = subprocess.run(
            [sys.executable, "-I", native.__file__],
            input=json.dumps({"runner": self.runner, "keys": self.keys, "incoming": incoming}),
            env=sanitize_env(os.environ, self.user),
            cwd=self.user["home"],
            text=True,
            capture_output=True,
            timeout=40,
            **get_subprocess_kwargs(self.user),
        )
        if result.returncode:
            # stderr may contain lines from secrets files.
            raise RuntimeError(f"Unable to access {self.runner} login files")
        return json.loads(result.stdout)

    def _signature(self):
        stamps = []
        for path in self.paths:
            try:
                info = path.stat()
                stamps.append((info.st_ino, info.st_mtime_ns, info.st_size))
            except FileNotFoundError:
                stamps.append(None)
        return stamps

    def _request(self, method, **kwargs):
        for attempt in range(3):
            try:
                response = httpx.request(
                    method, self.url, headers=self.headers, timeout=4, **kwargs
                )
                if response.status_code < 500 or attempt == 2:
                    break
            except httpx.TransportError:
                if attempt == 2:
                    raise
            time.sleep(0.5 * (attempt + 1))
        if method == "PUT" and response.status_code == 409:
            if attempt:
                # The first PUT may have committed before its response was
                # lost. Resume only if the owner still has that exact login.
                current = self._request("GET")
                if current["version"] and current["files"] == kwargs["json"]["files"]:
                    return current
            self.stale = True
            logger.info("[%s] Superseded login, keeping newer owner credentials", self.runner)
            return None
        response.raise_for_status()
        return response.json()

    def _save(self, files):
        saved = self._request("PUT", json={"version": self.version, "files": files})
        if saved:
            self.version = saved["version"]
            self.baseline = files

    def restore(self, legacy):
        record = self._request("GET")
        self.version = record["version"]
        # Import credentials previously saved with this agent's preferences
        # only once. An empty versioned record is an explicit sign-out.
        if self.version is None and legacy:
            self._save(legacy)
            if self.stale:
                record = self._request("GET")
                self.stale = False
                self.version = record["version"]
            else:
                record = {"files": legacy}
        self.baseline = self._exchange(record["files"])
        self.signature = self._signature()

    def sync(self):
        with self.lock:
            if self.stale:
                return
            signature = self._signature()
            if signature == self.signature:
                return
            files = self._exchange()
            if files != self.baseline:
                if self.runner == "vibe" and _vibe_oidc_without_tokens(files):
                    logger.info("[vibe] OIDC selector without tokens, skipping incomplete login")
                else:
                    self._save(files)
            self.signature = signature

    def watch_headless(self):
        """A long-running CLI can rotate at startup and outlive a deployment."""
        return asyncio.create_task(self.watcher().run(lambda: self.stale))

    def finish(self):
        """Flush changes since the last poll, serialized with any in-flight sync."""
        try:
            self.sync()
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, httpx.HTTPError):
            logger.warning("[%s] Could not sync credentials on exit", self.runner)

    def watcher(self):
        from pty_session import _FileWatcher

        # Use the same polling, retry, final flush and orphan-tmux handling
        # as Claude/Codex. A deletion matters as much as a newer mtime.
        return _FileWatcher(
            agent_id=self.agent_id,
            name="creds",
            probe_mtime=lambda: (
                time.monotonic() if not self.stale and self._signature() != self.signature else 0
            ),
            read=lambda: {},
            dedup_key=None,
            on_change=lambda _: self.sync(),
            log_success=lambda _: f"[{self.runner}] Checked native login changes",
        )
