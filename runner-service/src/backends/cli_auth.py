"""One native login per (CLI, owner), copied into separate agent HOMEs.

A session mirrors only changes made since its own spawn. The API checks both
ownership and the version that was hydrated, including for logout.
"""

import asyncio
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time
import weakref

import httpx
import yaml

from command_security import sanitize_env
from config import logger
from . import cli_auth_files as native
from .claude_token_store import get_subprocess_kwargs

# Logins restored in this process, to pass a rotated token on to the owner's
# other open sessions. Keyed by HOME: a replaced session must not write to the
# files its successor watches. Entries vanish with their session.
_live_logins = weakref.WeakValueDictionary()
_live_logins_lock = threading.Lock()

# Renew a Vibe login this long before it expires. Vibe itself waits for the last
# 30 seconds: as all agents of an owner hold the same token, they would all use
# the same single-use refresh token at once, and all but one be signed out.
VIBE_RENEW_BEFORE_SECONDS = 180
_VIBE_RENEW_RETRY_SECONDS = 60
# Vibe's own code, so that its locks, checks and file format apply.
_VIBE_RENEW = """
import asyncio, sys
from vibe.setup.auth._oidc_service import OidcService
try:
    asyncio.run(OidcService.from_env().access_tokens(force_refresh=True))
except Exception as exc:
    sys.exit(type(exc).__name__)
"""
_owner_locks = {}
# owner → version of the login whose refresh token Mistral refused.
_refused_logins = {}


def _vibe_python():
    """The interpreter of the environment Vibe is installed in."""
    cli = shutil.which("vibe")
    python = Path(cli).resolve().with_name("python") if cli else None
    return str(python) if python and python.exists() else None


def vibe_oidc_expires_within(files, seconds):
    """Whether a renewable OIDC login (Vibe's v1 file store) is about to expire."""
    try:
        if json.loads(files["auth_mechanism.json"])["mechanism"] != "oidc":
            return False
        store = json.loads(files["oidc_tokens.json"])
        bundle = json.loads(store["entries"]["cli-oidc:v1:tokens"])
        if not bundle["refresh_token"]:
            return False
        now = time.time()
        # The ID token authenticates model calls. One already expired next to a
        # valid access token is one the issuer does not renew.
        id_expiry = bundle.get("id_token_expires_at") or 0
        return bundle["expires_at"] <= now + seconds or now < id_expiry <= now + seconds
    except (KeyError, TypeError, ValueError):
        # Leave unknown formats and non-OIDC logins to the CLI.
        return False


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
        self.version = None
        self.baseline = {}
        self.retry_at = 0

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

    def _install(self, files):
        """Write `files` to the HOME and make them the state sync() compares to."""
        self.baseline = self._exchange(files)
        self.signature = self._signature()
        # The CLI may have rotated the login between the write and the stat. The
        # signature would then hide that change for good: forget it, so the next
        # sync() saves the rotated token. A later change alters the signature.
        if self.runner == "vibe" and self._exchange() != self.baseline:
            self.signature = None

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
        self._install(record["files"])
        if self.runner == "vibe":
            with _live_logins_lock:
                _live_logins[self.user["home"]] = self

    def sync(self):
        with self.lock:
            if self.stale:
                return
            signature = self._signature()
            if signature == self.signature:
                return
            files = self._exchange()
            previous = self.version
            rejected = False
            if files != self.baseline:
                if self.runner == "vibe" and _vibe_oidc_without_tokens(files):
                    logger.info("[vibe] OIDC selector without tokens, skipping incomplete login")
                    rejected = True
                else:
                    self._save(files)
            self.signature = signature
            saved = self.version != previous
        # Never hold two sessions' locks at once.
        if rejected:
            self._adopt_newer()
        elif saved and self.runner == "vibe" and files.get("oidc_tokens.json"):
            self._share()

    def _share(self):
        """Pass a rotated OIDC login on to the owner's other open Vibe sessions.

        A refresh token works once: they hold the one that was just used, and
        would be signed out at their next refresh. Vibe re-reads its token file
        before refreshing, so replacing the file is enough."""
        with _live_logins_lock:
            peers = [
                peer for peer in _live_logins.values()
                if peer is not self
                and peer.runner == self.runner
                and peer.user["owner_id"] == self.user["owner_id"]
            ]
        for peer in peers:
            peer._adopt_newer()

    def _adopt_newer(self):
        """Replace this HOME's login with a newer one from the owner store."""
        try:
            with self.lock:
                # A change not saved yet is the CLI's or the user's: sync()
                # decides. Once superseded, it can never be saved.
                if not self.stale and self._signature() != self.signature:
                    return
                record = self._request("GET")
                if record["version"] == self.version or not record["files"]:
                    return
                # Before the files: once they are written, a rotation is saved
                # on top of this version, even if checking them fails.
                self.version = record["version"]
                self.stale = False
                self.signature = None
                self._install(record["files"])
            logger.info("[%s] Adopted newer owner login for agent %s", self.runner, self.agent_id[:12])
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, httpx.HTTPError):
            logger.warning("[%s] Could not adopt the newer owner login", self.runner)

    def renewal_due(self):
        return (
            self.runner == "vibe"
            and not self.stale
            and time.monotonic() >= self.retry_at
            and vibe_oidc_expires_within(self.baseline, VIBE_RENEW_BEFORE_SECONDS)
            and _refused_logins.get(self.user["owner_id"]) != self.version
        )

    def renew(self):
        """Renew the owner's Vibe login once, for all their open sessions."""
        owner = self.user["owner_id"]
        with _live_logins_lock:
            lock = _owner_locks.setdefault(owner, threading.Lock())
        with lock:
            # Another session may have renewed it while this one waited.
            self.sync()
            python = _vibe_python()
            if not python or not self.renewal_due():
                return
            self.retry_at = time.monotonic() + _VIBE_RENEW_RETRY_SECONDS
            version = self.version
            result = subprocess.run(
                [python, "-I", "-c", _VIBE_RENEW],
                env={**sanitize_env(os.environ, self.user), "VIBE_TOKEN_STORE": "file"},
                cwd=self.user["home"],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                # Above Vibe's own HTTP timeouts: stopping it between Mistral's
                # answer and the save would lose the login.
                timeout=90,
                **get_subprocess_kwargs(self.user),
            )
            self.sync()
            if not result.returncode:
                logger.info("[vibe] Renewed the owner's login before it expired")
                return
            # Vibe removes the tokens Mistral refused. Do not try them again.
            if self.version == version and _vibe_oidc_without_tokens(self._exchange()):
                _refused_logins[owner] = version
                logger.warning("[vibe] Mistral refused to renew the login: sign in again in a terminal")
            else:
                # Only the exception type: a message could hold a secret.
                reason = (result.stderr.strip().splitlines() or ["unknown"])[-1][:60]
                logger.warning("[vibe] Could not renew the login (%s), will retry", reason)

    def _poll(self):
        self.sync()
        if self.renewal_due():
            self.renew()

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
                time.monotonic()
                if not self.stale and self._signature() != self.signature or self.renewal_due()
                else 0
            ),
            read=lambda: {},
            dedup_key=None,
            on_change=lambda _: self._poll(),
            log_success=lambda _: f"[{self.runner}] Checked native login changes",
        )
