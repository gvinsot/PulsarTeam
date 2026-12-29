"""Private browser worker. Shared sessions are checkpointed through the API.

One Chromium process per (scope, website): an agent or board can share several
sites, each its own session keyed ``<scope>@<host>``. Interactive login is a
HUMAN-only API; MCP can read and interact with a session explicitly released
by that human. No arbitrary JavaScript, credentials export or local file paths.
"""
import asyncio
import base64
import contextlib
import hmac
import os
import json
import random
import re
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal
from urllib.parse import urlsplit, parse_qs

from fastapi import FastAPI, Header, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from playwright.async_api import Error as PlaywrightError, async_playwright

from egress import PublicProxy, https_origin, public_addresses
from page_state import NetworkTracker, read_page, shared_url
from interactions import AGENT_ACTIONS, perform_action
from autologin import LoginFailed, sign_in, valid_credentials
from safe_log import log_failure
from session_store import SessionStore

MAX_SESSIONS = 6
SCREENSHOT_MAX_HEIGHT = 4000
# Same cap as a task attachment (api lib/taskAttachments.ts MAX_ATTACHMENT_BYTES).
PDF_MAX_BYTES = 10 * 1024 * 1024
SESSION_SECONDS = 8 * 3600
IDLE_SECONDS = 30 * 60
# The human who shared a session may extend its lifetime. The default keeps the
# 30-minute idle limit; a longer lifetime drops it, and the keepalive below
# revisits the website so it can renew sliding cookies while nobody uses it.
LIFETIME_HOURS = (8, 24, 7 * 24, 30 * 24)
KEEPALIVE_SECONDS = 4 * 3600
KEEPALIVE_JITTER_SECONDS = 1800
MAINTENANCE_INTERVAL = 60
# Automatic sign-in (autologin.py): bounded so a wrong password or a changed
# login form cannot lock the account. A human `relogin` resets the counter.
RELOGIN_MAX_FAILURES = 3
RELOGIN_RETRY_SECONDS = 1800
RELOGIN_SECONDS = 30
HUMAN_OPS = {"frame", "click", "text", "key", "wheel", "back", "home", "activate", "takeover", "disconnect",
             "set_lifetime", "relogin"}
KEYS = {"Enter", "Tab", "Shift+Tab", "Backspace", "Delete", "Escape", "ArrowLeft",
        "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Control+A", "Meta+A"}
UPLOAD_MAX_BYTES = 250 * 1024 * 1024
upload_slots = asyncio.Semaphore(2)
STAGED_MAX_BYTES = 500 * 1024 * 1024
staged_bytes = 0


class StagedUpload:
    """Keep the file alive while Chromium may lazily read it for an upload."""
    def __init__(self, filename):
        global staged_bytes
        if staged_bytes + UPLOAD_MAX_BYTES > STAGED_MAX_BYTES:
            raise HTTPException(429, "Upload storage full. Disconnect unused sessions to release files.")
        self.directory = TemporaryDirectory(prefix="browser-upload-")
        self.path = Path(self.directory.name) / filename
        self.reserved = UPLOAD_MAX_BYTES
        staged_bytes += self.reserved
        self.retained = False
        self.closed = False

    def resize(self, size):
        global staged_bytes
        staged_bytes += size - self.reserved
        self.reserved = size

    def close(self):
        global staged_bytes
        if not self.closed:
            self.directory.cleanup()
            staged_bytes -= self.reserved
            self.closed = True

# Cloudflare challenges: the API has FlareSolverr solve the site's root and sends
# back only these cookies plus the solver's user agent, which cf_clearance is
# bound to. The user's own cookies never leave this worker.
CLEARANCE_COOKIES = {"cf_clearance", "__cf_bm", "_cfuvid"}
USER_AGENT = re.compile(r"Mozilla/5\.0 [\x20-\x7e]{10,500}")


def cloudflare_challenge(response) -> bool:
    return response is not None and (response.headers.get("cf-mitigated") or "").lower() == "challenge"


def clearance_cookies(raw, origin) -> list[dict]:
    if not isinstance(raw, list) or not raw or len(raw) > len(CLEARANCE_COOKIES):
        raise ValueError("Invalid clearance")
    result, seen = [], set()
    for c in raw:
        if not isinstance(c, dict) or set(c) - {"name", "value", "expires"}:
            raise ValueError("Invalid clearance cookie")
        name, value, expires = c.get("name"), c.get("value"), c.get("expires", -1)
        if (name not in CLEARANCE_COOKIES or name in seen or not isinstance(value, str) or
                not 0 < len(value) <= 4096 or any(ord(x) < 33 or ord(x) > 126 or x in ";," for x in value) or
                type(expires) not in {int, float} or not -1 <= expires <= 253402300799):
            raise ValueError("Invalid clearance cookie")
        seen.add(name)
        # Scoped to the exact shared host, like imported cookies.
        result.append({"name": name, "value": value, "domain": urlsplit(origin).hostname, "path": "/",
                       "secure": True, "httpOnly": True, "sameSite": "None", "expires": expires})
    if "cf_clearance" not in seen:
        raise ValueError("Missing cf_clearance")
    return result


def secret():
    try:
        return Path("/run/secrets/AUTH_BROWSER_KEY").read_text().strip()
    except FileNotFoundError:
        return os.environ.get("AUTH_BROWSER_KEY", "")


class Target(BaseModel):
    model_config = ConfigDict(extra="forbid")
    by: Literal["role", "label", "css"]
    value: str = Field(min_length=1, max_length=500)
    name: str = Field(default="", max_length=500)


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid")
    scope: str = Field(pattern=r"^(agent|board):[a-zA-Z0-9_-]{1,200}$")
    operation: Literal["status", "start", "frame", "click", "text", "key", "wheel", "back", "home",
                       "activate", "takeover", "disconnect", "read", "navigate", "scroll", "pdf",
                       "screenshot", "clearance", "prepare_import", "import", "list",
                       "agent_click", "agent_fill", "agent_press", "agent_select", "agent_upload",
                       "set_lifetime", "relogin"]
    target: Target | None = None
    values: list[str] = Field(default_factory=list, max_length=30)
    # Which shared website of the scope (any URL on it). Optional while the
    # scope holds a single session or pending transfer.
    site: str = Field(default="", max_length=4000)
    session_id: str | None = Field(default=None, max_length=100)
    controller: str | None = Field(default=None, max_length=200)
    url: str = Field(default="", max_length=4000)
    login_origins: list[str] = Field(default_factory=list, max_length=10)
    text: str = Field(default="", max_length=4000)
    x: int = Field(default=0, ge=0, le=1279)
    y: int = Field(default=0, ge=0, le=799)
    delta: int = Field(default=0, ge=-1400, le=1400)
    storage: dict | None = None
    # `clearance` only: Cloudflare cookies and the user agent they are bound to.
    cookies: list | None = Field(default=None, max_length=5)
    user_agent: str = Field(default="", max_length=512)
    # Agent reads: what to return, and what to wait for before reading.
    format: Literal["text", "aria", "both"] = "both"
    wait_for: str = Field(default="", max_length=200)
    wait_ms: int = Field(default=0, ge=0, le=20000)
    # `screenshot` only: the whole page instead of the viewport, as numbered
    # sections of SCREENSHOT_MAX_HEIGHT px.
    full_page: bool = False
    section: int = Field(default=1, ge=1, le=100)
    # `pdf` only: render with the screen look or the site's print stylesheet.
    media: Literal["screen", "print"] = "screen"
    # `set_lifetime` only: one of LIFETIME_HOURS.
    lifetime_hours: int | None = Field(default=None, ge=1, le=30 * 24)


class Session:
    def __init__(self, controller, origin, login_origins):
        self.id = str(uuid.uuid4())
        self.controller = controller
        self.origin = origin
        self.login_origins = {origin, *login_origins}
        self.phase = "login"
        self.created = self.used = time.time()
        self.browser = self.context = self.page = None
        self.proxy = PublicProxy()
        self.lock = asyncio.Lock()
        self.page_state = "loading"
        self.navigation_blocked = False
        self.imported = False
        self.network = None
        self.uploads = []
        self.shared = False
        self.saved_storage = None
        self.saved_url = origin
        self.user_agent = ""
        self.lifetime = SESSION_SECONDS
        self.keepalive_at = self.created
        self.keepalive_jitter = random.uniform(0, KEEPALIVE_JITTER_SECONDS)
        self.relogin_failures = 0
        self.relogin_at = 0.0

    def expired(self):
        now = time.time()
        if now - self.created > self.lifetime:
            return True
        return self.lifetime <= SESSION_SECONDS and now - self.used > IDLE_SECONDS

    def keepalive_due(self, now=None):
        now = time.time() if now is None else now
        last = max(self.used, self.keepalive_at)
        return (self.shared and self.phase == "ready" and self.lifetime > SESSION_SECONDS and
                now - last > KEEPALIVE_SECONDS + self.keepalive_jitter)

    def relogin_due(self, now=None):
        now = time.time() if now is None else now
        return (self.shared and self.phase == "reauth_required" and
                self.relogin_failures < RELOGIN_MAX_FAILURES and now - self.relogin_at > RELOGIN_RETRY_SECONDS)

    def status(self):
        return {"exists": True, "connected": self.phase == "ready", "phase": self.phase,
                "browserLocation": "server", "canRead": self.phase == "ready",
                "canInteract": self.phase == "ready",
                "pageState": self.page_state,
                "sessionId": self.id, "site": self.origin,
                "expiresAt": int((self.created + self.lifetime) * 1000),
                "lifetimeHours": self.lifetime // 3600,
                "autoLoginBlocked": self.relogin_failures >= RELOGIN_MAX_FAILURES}

    def require_human(self, cmd):
        if not cmd.controller or cmd.controller != self.controller or cmd.session_id != self.id:
            raise HTTPException(403, "Seul l’utilisateur ayant ouvert cette session peut la contrôler.")

    def require_agent(self):
        if self.phase == "reauth_required":
            raise HTTPException(401, "Sign in locally and transfer a new session")
        if self.phase != "ready":
            raise HTTPException(409, "Connexion en cours : attendez que l’utilisateur partage la session.")

    async def open(self, playwright, url, storage=None):
        self.imported = storage is not None
        proxy_url = await self.proxy.start()
        self.browser = await playwright.chromium.launch(
            headless=True, channel="chromium", chromium_sandbox=True,
            proxy={"server": proxy_url, "bypass": "<-loopback>"},
            # No service credentials in the browser's environment.
            env={k: v for k, v in os.environ.items()
                 if k in {"PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SystemRoot", "LOCALAPPDATA"}},
            args=["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"])
        await self.new_context(storage, self.user_agent)
        return await self.navigate(url)

    async def navigate(self, url):
        self.navigation_blocked = False
        self.page_state = "loading"
        try:
            response = await self.active_page().goto(url, wait_until="domcontentloaded", timeout=30000)
        except HTTPException:
            raise
        except Exception as error:  # noqa: BLE001 - logged without its message
            log_failure("Browser navigation failed", error)
            if self.navigation_blocked:
                self.page_state = "login_required"
                self.phase = "reauth_required"
                raise HTTPException(401, "The website redirected outside the shared session")
            self.page_state = "navigation_failed"
            raise HTTPException(502, "Server browser navigation failed")
        if response and not cloudflare_challenge(response):
            if getattr(response, "status", 200) in {401, 403}:
                self.page_state = "login_required"
                self.phase = "reauth_required"
                raise HTTPException(401, "The website rejected the shared session")
            if getattr(response, "status", 200) >= 400:
                self.page_state = "navigation_failed"
                raise HTTPException(502, "The website returned an error to the server browser")
        return response

    async def new_context(self, storage=None, user_agent=None):
        """(Re)build the single browsing context. Playwright fixes the user agent
        per context, so adopting a challenge solver's user agent needs a new one."""
        previous = self.context
        self.user_agent = user_agent or ""
        self.context = await self.browser.new_context(
            viewport={"width": 1280, "height": 800}, accept_downloads=False,
            service_workers="block", permissions=[],
            **({"storage_state": storage} if storage is not None else {}),
            **({"user_agent": user_agent} if user_agent else {}))

        async def route(request_route):
            request = request_route.request
            try:
                origin = https_origin(request.url)
                # Restrict every top-level navigation, including popups/redirects.
                if request.is_navigation_request() and request.frame.parent_frame is None:
                    allowed = self.login_origins if self.phase == "login" and not self.imported else {self.origin}
                    if origin not in allowed:
                        if request.frame.page == self.page:
                            self.navigation_blocked = True
                        raise ValueError("Navigation outside the configured site")
                await request_route.fallback()
            except Exception as error:  # noqa: BLE001 - logged without its message
                # Fail closed on anything, but only a bug is worth a log line.
                if not isinstance(error, (PlaywrightError, ValueError)):
                    log_failure("Browser request guard failed", error)
                await request_route.abort()

        await self.context.route("**/*", route)
        # WebSockets are unnecessary for this browsing-only initial version.
        await self.context.route_web_socket("**/*", lambda ws: ws.close())

        async def new_page(page):
            page.on("dialog", lambda dialog: dialog.dismiss())
            page.on("download", lambda download: download.cancel())
            if self.phase == "login" and not self.imported:
                # Legacy human-only controls may follow a login popup. Imported
                # sessions never enter this path or follow an identity provider.
                self.page = page
            else:
                # A popup must never replace the page the agent owns and reads.
                with contextlib.suppress(PlaywrightError):
                    await page.close()

        self.page = await self.context.new_page()
        self.page.on("dialog", lambda dialog: dialog.dismiss())
        self.page.on("download", lambda download: download.cancel())
        self.page.set_default_timeout(10000)
        self.network = NetworkTracker(self.page)
        await self.guard_redirects(self.page)
        self.context.on("page", new_page)
        if previous:
            await previous.close()

    async def guard_redirects(self, page):
        # Playwright routes only the first request of an HTTP redirect chain.
        # Chromium interception checks every Document request before it leaves,
        # including redirects that otherwise skip the context.route guard.
        cdp = await self.context.new_cdp_session(page)
        tree = await cdp.send("Page.getFrameTree")
        main_frame = tree["frameTree"]["frame"]["id"]

        async def paused(event):
            blocked = False
            if event["frameId"] == main_frame:
                try:
                    url = event["request"]["url"]
                    if self.phase == "login" and not self.imported:
                        if https_origin(url) not in self.login_origins:
                            raise ValueError("Outside login origins")
                    else:
                        shared_url(url, self.origin)
                except ValueError:
                    blocked = True
                    self.navigation_blocked = True
                    if self.imported or self.phase != "login":
                        self.phase = "reauth_required"
                        self.page_state = "login_required"
            with contextlib.suppress(PlaywrightError):
                await cdp.send("Fetch.failRequest" if blocked else "Fetch.continueRequest",
                    {"requestId": event["requestId"], **({"errorReason": "BlockedByClient"} if blocked else {})})

        cdp.on("Fetch.requestPaused", paused)
        await cdp.send("Fetch.enable", {"patterns": [{"resourceType": "Document", "requestStage": "Request"}]})

    def active_page(self):
        pages = [p for p in self.context.pages if not p.is_closed()]
        if not pages:
            raise HTTPException(409, "Navigateur fermé. Reconnectez-vous.")
        if self.page is None or self.page.is_closed():
            if self.phase != "login" or self.imported:
                raise HTTPException(409, "The server-owned page was closed. Reconnect the browser.")
            self.page = pages[-1]
        return self.page

    async def close(self):
        if self.browser:
            await self.browser.close()
        for upload in self.uploads:
            upload.close()
        self.uploads.clear()
        await self.proxy.close()
        self.browser = self.context = self.page = None


sessions: dict[str, Session] = {}
pending_imports: dict[str, dict] = {}
creation_lock = asyncio.Lock()
store = SessionStore(secret)
restoration_ready = not store.enabled


async def checkpoint(key, session):
    """Caller holds session.lock (or creation_lock before publishing it).

    Never checkpoint a human's unfinished login or account changes made while
    paused: only explicitly shared credentials can survive a restart.
    """
    if not store.enabled or not session.shared:
        return
    if session.phase == "ready" and session.context:
        url = shared_url(session.active_page().url, session.origin)
        state = await session.context.storage_state(indexed_db=True)
        session.saved_storage, session.saved_url = state, url
    if session.saved_storage is None:
        raise RuntimeError("No shared browser snapshot")
    await store.save({"version": 1, "key": key, "id": session.id,
                      "controller": session.controller, "origin": session.origin,
                      "phase": session.phase, "created": session.created, "used": session.used,
                      "url": session.saved_url, "user_agent": session.user_agent,
                      "lifetime": session.lifetime, "keepalive_at": session.keepalive_at,
                      "relogin_failures": session.relogin_failures, "relogin_at": session.relogin_at,
                      "storage": session.saved_storage})


def restored_session(record):
    # The API validates its envelope too. Reject the entire restore on corrupt
    # state; silently dropping an agent session could select a board's account.
    if (not isinstance(record, dict) or record.get("version") != 1 or
            record.get("phase") not in {"ready", "login", "reauth_required"}):
        raise ValueError("Invalid persisted session")
    origin = https_origin(record["origin"])
    scope = record["key"].split("@", 1)[0]
    Command(scope=scope, operation="status")
    if record["key"] != site_key(scope, origin) or str(uuid.UUID(record["id"])) != record["id"]:
        raise ValueError("Invalid persisted session identity")
    if not isinstance(record["controller"], str) or not record["controller"]:
        raise ValueError("Invalid persisted controller")
    for field in ("created", "used"):
        if type(record[field]) not in {int, float} or not 0 < record[field] <= time.time() + 60:
            raise ValueError("Invalid persisted session time")
    state = record["storage"]
    if not isinstance(state, dict) or not isinstance(state.get("cookies"), list) or not isinstance(state.get("origins"), list):
        raise ValueError("Invalid persisted storage")
    session = Session(record["controller"], origin, [])
    session.id, session.phase = record["id"], record["phase"]
    session.created, session.used = record["created"], record["used"]
    session.saved_url = shared_url(record["url"], origin)
    session.saved_storage = state
    session.user_agent = record["user_agent"]
    # Snapshots saved before configurable lifetimes keep the former limits.
    lifetime = record.get("lifetime", SESSION_SECONDS)
    if type(lifetime) is not int or lifetime not in {h * 3600 for h in LIFETIME_HOURS}:
        raise ValueError("Invalid persisted lifetime")
    session.lifetime = lifetime
    failures = record.get("relogin_failures", 0)
    if type(failures) is not int or not 0 <= failures <= 1000:
        raise ValueError("Invalid persisted sign-in state")
    session.relogin_failures = failures
    for field in ("keepalive_at", "relogin_at"):
        value = record.get(field, session.created if field == "keepalive_at" else 0.0)
        if type(value) not in {int, float} or not 0 <= value <= time.time() + 60:
            raise ValueError("Invalid persisted session time")
        setattr(session, field, value)
    session.shared = session.imported = True
    session.page_state = "restored"
    return session


async def restore_sessions():
    global restoration_ready
    records = await store.load()
    restored = {}
    for record in records:
        session = restored_session(record)
        if session.expired():
            await store.delete(record["key"])
        else:
            if record["key"] in restored:
                raise ValueError("Duplicate persisted session")
            restored[record["key"]] = session
    if len(restored) > MAX_SESSIONS:
        raise ValueError("Too many persisted sessions")
    sessions.update(restored)
    restoration_ready = True


async def restore_until_ready():
    while not restoration_ready:
        try:
            await restore_sessions()
        except Exception as error:  # noqa: BLE001 - logged without its message
            # API may still be rolling/migrating. Never log snapshots or messages
            # supplied by a database/HTTP client (they may contain credentials).
            log_failure("Browser session restoration pending; retrying", error)
            await asyncio.sleep(5)


async def ensure_open(session):
    if session.context is not None:
        return
    if session.saved_storage is None:
        raise HTTPException(409, "No saved browser session. Reconnect the browser.")
    try:
        response = await session.open(app.state.playwright, session.saved_url, session.saved_storage)
        if cloudflare_challenge(response):
            raise HTTPException(412, "The restored browser encountered a website challenge")
        await snapshot(session)
    except BaseException:
        await session.close()
        raise


def import_storage(raw, origin):
    """No caller-controlled cookie domain or storage origin reaches Chromium."""
    if not isinstance(raw, dict) or set(raw) - {"cookies", "localStorage"}:
        raise ValueError("Invalid storage")
    if len(json.dumps(raw).encode()) > 512_000:
        raise ValueError("Storage too large")
    cookies, local = raw.get("cookies", []), raw.get("localStorage", [])
    if not isinstance(cookies, list) or len(cookies) > 200 or not isinstance(local, list) or len(local) > 200:
        raise ValueError("Too many entries")
    result = []
    seen = set()
    for c in cookies:
        if not isinstance(c, dict) or set(c) - {"name", "value", "path", "expires", "httpOnly", "sameSite", "domain"}:
            raise ValueError("Invalid cookie")
        # Only the explicit Instagram parent-cookie provenance grants its
        # publishing API a copy. Never broaden a host-only or legacy cookie,
        # accept an arbitrary domain, or relax the top-level navigation guard.
        api_host = None
        if "domain" in c:
            if origin != "https://www.instagram.com" or c["domain"] != ".instagram.com":
                raise ValueError("Invalid cookie domain")
            api_host = "i.instagram.com"
        name, value, path = c.get("name"), c.get("value"), c.get("path", "/")
        if (not isinstance(name, str) or not name or len(name) > 256 or
                any(ord(x) < 33 or ord(x) > 126 or x in "=;," for x in name) or
                not isinstance(value, str) or len(value) > 8192 or
                any(ord(x) < 32 or ord(x) == 127 for x in value) or
                not isinstance(path, str) or not path.startswith("/") or len(path) > 2000 or
                any(ord(x) < 32 or ord(x) == 127 for x in path)):
            raise ValueError("Invalid cookie fields")
        same_site = c.get("sameSite", "Lax")
        expires = c.get("expires", -1)
        http_only = c.get("httpOnly", False)
        if (same_site not in {"Strict", "Lax", "None"} or type(http_only) is not bool or
                type(expires) not in {int, float} or not (-1 <= expires <= 253402300799)):
            raise ValueError("Invalid cookie attributes")
        if (name, path) in seen:
            raise ValueError("Ambiguous cookie")
        seen.add((name, path))
        if expires != -1 and expires <= time.time():
            continue
        # Exact host cookies, including the narrowly permitted publishing API.
        result.append({"name": name, "value": value, "domain": urlsplit(origin).hostname,
                       "path": path, "secure": True, "httpOnly": http_only,
                       "sameSite": same_site, "expires": expires})
        if api_host:
            result.append({**result[-1], "domain": api_host})
    local_seen = set()
    for entry in local:
        if (not isinstance(entry, dict) or set(entry) != {"name", "value"} or
                not isinstance(entry["name"], str) or len(entry["name"]) > 1000 or
                not isinstance(entry["value"], str) or len(entry["value"]) > 65536 or
                entry["name"] in local_seen):
            raise ValueError("Invalid local storage")
        local_seen.add(entry["name"])
    if not result and not local:
        raise ValueError("No session data")
    return {"cookies": result, "origins": [{"origin": origin, "localStorage": local}]}


def pending_status(pending, controller):
    return {"exists": True, "connected": False, "phase": "pending",
            "browserLocation": "server", "canRead": False,
            "sessionId": pending["id"], "site": pending["origin"],
            "expiresAt": int(pending["expires"] * 1000),
            "canControl": controller == pending["controller"]}


def site_key(scope, url):
    return f"{scope}@{urlsplit(https_origin(url)).hostname}"


def scope_keys(scope, *stores):
    return sorted({k for store in stores for k in store if k == scope or k.startswith(scope + "@")})


def resolve_key(cmd):
    """The session key a command targets: its site, else the scope's only one."""
    if cmd.site:
        return site_key(cmd.scope, cmd.site)
    keys = scope_keys(cmd.scope, sessions, pending_imports)
    if len(keys) > 1:
        raise HTTPException(409, "Several websites are shared here: choose the website.")
    return keys[0] if keys else cmd.scope


def expire_imports():
    for scope, pending in list(pending_imports.items()):
        if pending["expires"] <= time.time():
            pending_imports.pop(scope, None)


async def reap():
    while True:
        await asyncio.sleep(30)
        expire_imports()
        for scope, session in list(sessions.items()):
            async with session.lock:
                if sessions.get(scope) is not session:
                    continue
                try:
                    if session.expired():
                        await store.delete(scope)
                        sessions.pop(scope)
                        await session.close()
                    else:
                        await checkpoint(scope, session)
                except Exception as error:  # noqa: BLE001 - logged without its message
                    log_failure("Browser session checkpoint pending; retrying", error)


@asynccontextmanager
async def lifespan(app):
    global restoration_ready
    # Disabled until provisioned; health remains available to the orchestrator.
    async with async_playwright() as playwright:
        app.state.playwright = playwright
        restoration_ready = not store.enabled
        restore_task = asyncio.create_task(restore_until_ready())
        task = asyncio.create_task(reap())
        maintenance = asyncio.create_task(maintain())
        yield
        for background in (restore_task, maintenance):
            background.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await background
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        for key, session in list(sessions.items()):
            async with session.lock:
                try:
                    await checkpoint(key, session)
                except Exception as error:  # noqa: BLE001 - logged without its message
                    log_failure("Final browser session checkpoint failed", error)
        await asyncio.gather(*(s.close() for s in sessions.values()), return_exceptions=True)
        sessions.clear()
        pending_imports.clear()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/health")
async def health():
    return {"ok": True, "configured": len(secret()) >= 32, "sessionsRestored": restoration_ready}


async def snapshot(session, cmd=None):
    page = session.active_page()
    if session.navigation_blocked or (session.network and session.network.auth_failure):
        session.page_state = "login_required"
        session.phase = "reauth_required"
        raise HTTPException(401, "The website requires a new local login")
    options = ({"fmt": cmd.format, "wait_for": cmd.wait_for, "wait_ms": cmd.wait_ms} if cmd
               else {"extras": False})
    network = session.network if page is session.page else None
    try:
        data = await read_page(page, session.origin, network, **options)
        if session.navigation_blocked or (session.network and session.network.auth_failure):
            raise HTTPException(401, "The website requires a new local login")
    except HTTPException as error:
        session.page_state = "login_required" if error.status_code == 401 else "empty"
        if error.status_code == 401:
            session.phase = "reauth_required"
        raise
    session.page_state = "ready"
    return data


async def open_for_maintenance(session):
    """Open a lazily restored session WITHOUT discarding it when the website
    rejects it (unlike ensure_open): a rejection is what a sign-in repairs."""
    if session.context is not None:
        return None
    if session.saved_storage is None:
        raise HTTPException(409, "No saved browser session")
    return await session.open(app.state.playwright, session.saved_url, session.saved_storage)


async def keep_alive(session):
    """Revisit the shared page so the website renews sliding cookies, as a
    person's open browser would. Never counts as use: `used` is untouched, so
    the idle limit and the absolute lifetime still apply. Caller holds the lock."""
    session.keepalive_at = time.time()
    session.keepalive_jitter = random.uniform(0, KEEPALIVE_JITTER_SECONDS)
    try:
        if session.context is None:
            response = await open_for_maintenance(session)
        else:
            response = await session.navigate(session.saved_url)
        if cloudflare_challenge(response):
            session.page_state = "challenge"
            return
        await snapshot(session)
    except HTTPException:
        # navigate/snapshot recorded a rejection (reauth_required) or a page
        # failure; an automatic sign-in may follow.
        pass


async def relogin_session(key, session, force=False):
    """Sign in again with the credentials the human stored for this session
    (autologin.py). Caller holds session.lock. True once the session is ready.

    Attempts are spaced and capped (RELOGIN_*), and counted across restarts,
    so a wrong password or a changed form cannot lock the account. Missing
    credentials or unavailable storage are not failed attempts."""
    if not store.enabled or not session.shared or session.phase != "reauth_required":
        return False
    if not force and not session.relogin_due():
        return False
    session.relogin_at = time.time()
    try:
        raw = await store.credentials(key)
    except RuntimeError:
        return False  # Storage unavailable: already logged by the store.
    if not raw:
        return False
    try:
        credentials = valid_credentials(raw, session.origin)
    except ValueError:
        # Unusable stored credentials: stop until the human replaces them.
        session.relogin_failures = RELOGIN_MAX_FAILURES
        return False
    finally:
        raw = None
    try:
        async with asyncio.timeout(RELOGIN_SECONDS):
            with contextlib.suppress(HTTPException):
                await open_for_maintenance(session)
            if session.context is None:
                raise LoginFailed("Browser unavailable")
            await sign_in(session.active_page(), session.origin, credentials)
            # Verify on the shared page with the same checks as an agent read.
            session.navigation_blocked = False
            if session.network:
                session.network.auth_failure = False
            if cloudflare_challenge(await session.navigate(session.saved_url)):
                raise LoginFailed("Website challenge")
            await snapshot(session)
    except Exception as error:  # noqa: BLE001 - logged without its message
        # Playwright messages can carry form values or page text.
        log_failure("Automatic browser sign-in failed", error)
        session.phase = "reauth_required"
        session.page_state = "login_required"
        session.relogin_failures += 1
        return False
    finally:
        credentials = None
    session.phase = "ready"
    session.relogin_failures = 0
    session.keepalive_at = time.time()
    return True


async def maintain():
    """Keepalive and automatic sign-in for shared sessions, one at a time."""
    while True:
        await asyncio.sleep(MAINTENANCE_INTERVAL)
        if not restoration_ready:
            continue
        for key, session in list(sessions.items()):
            if not (session.keepalive_due() or (store.enabled and session.relogin_due())):
                continue
            async with session.lock:
                if sessions.get(key) is not session or session.expired():
                    continue
                was_closed, saved = session.context is None, False
                try:
                    if session.keepalive_due():
                        await keep_alive(session)
                    await relogin_session(key, session)
                    await checkpoint(key, session)
                    saved = True
                except Exception as error:  # noqa: BLE001 - logged without its message
                    log_failure("Browser session maintenance pending; retrying", error)
                finally:
                    # A restored session reopens lazily on real use; keep the
                    # browser only if its renewed cookies could not be saved.
                    if was_closed and saved and session.context is not None:
                        try:
                            await session.close()
                        except Exception as error:  # noqa: BLE001 - logged without its message
                            log_failure("Browser session close failed", error)


async def execute(cmd: Command, upload=None):
    if not restoration_ready:
        raise HTTPException(503, "Browser sessions are being restored; retry shortly")
    try:
        return await execute_command(cmd, upload)
    finally:
        # Save refreshed cookies and state transitions, even when a site rejects
        # the session. Status/list polling must not reset its expiry timestamps.
        if store.enabled and cmd.operation not in {"status", "list", "prepare_import", "disconnect", "import"}:
            key = resolve_key(cmd)
            session = sessions.get(key)
            if session:
                async with session.lock:
                    if sessions.get(key) is session:
                        try:
                            await checkpoint(key, session)
                        except Exception as error:  # noqa: BLE001 - logged without its message
                            log_failure("Browser session checkpoint failed", error)
                            raise HTTPException(503, "Browser action may have completed, but session saving failed. Check the page before retrying.") from None


async def execute_command(cmd: Command, upload=None):
    expire_imports()
    if cmd.operation == "list":
        entries = []
        for key in scope_keys(cmd.scope, sessions, pending_imports):
            if key in pending_imports:
                entries.append(pending_status(pending_imports[key], cmd.controller))
            elif not sessions[key].expired():
                entries.append({**sessions[key].status(), "canControl": cmd.controller == sessions[key].controller})
        return {"sessions": entries}
    if cmd.operation == "prepare_import":
        if not cmd.controller:
            raise HTTPException(403, "Connexion utilisateur requise")
        origin = https_origin(cmd.url)
        # LinkedIn's signed-in website uses www. Bind the request to that exact
        # origin BEFORE granting extension permissions or collecting cookies.
        if origin == "https://linkedin.com":
            origin = "https://www.linkedin.com"
        await public_addresses(urlsplit(origin).hostname)
        key = site_key(cmd.scope, origin)
        async with creation_lock:
            if key in sessions or cmd.scope in sessions:
                raise HTTPException(409, "Déconnectez la session existante.")
            # The extension pairs with exactly one request on the app page.
            if scope_keys(cmd.scope, pending_imports):
                raise HTTPException(409, "Terminez ou annulez le transfert en attente.")
            if len(pending_imports) >= 100:
                raise HTTPException(429, "Trop de connexions en attente.")
            pending = {"id": str(uuid.uuid4()), "origin": origin, "controller": cmd.controller,
                       "expires": time.time() + 600}
            pending_imports[key] = pending
            return pending_status(pending, cmd.controller)
    if cmd.operation == "start":
        key = site_key(cmd.scope, cmd.url)
    else:
        key = resolve_key(cmd)
    if cmd.operation == "import":
        async with creation_lock:
            pending = pending_imports.get(key)
            if not pending or pending["expires"] <= time.time() or pending.get("consumed"):
                raise HTTPException(409, "Connexion expirée")
            if cmd.controller != pending["controller"] or cmd.session_id != pending["id"]:
                raise HTTPException(403, "Connexion incorrecte")
            if not cmd.url:
                raise HTTPException(400, "Update the extension and transfer from the signed-in page")
            start_url = shared_url(cmd.url, pending["origin"])
            state = import_storage(cmd.storage, pending["origin"])
            if key in sessions:
                raise HTTPException(409, "Une session existe déjà")
            if len(sessions) >= MAX_SESSIONS:
                raise HTTPException(429, "Capacité atteinte")
            # Consume before I/O, but keep the scope reserved during launch so
            # agents cannot fall through to their board's different account.
            pending["consumed"] = True
            session = Session(cmd.controller, pending["origin"], [])
            session.phase = "importing"
            try:
                response = await session.open(app.state.playwright, start_url, state)
                if cloudflare_challenge(response):
                    raise HTTPException(412, "The server browser encountered a website challenge")
                await snapshot(session)
                if pending_imports.get(key) is not pending or pending["expires"] <= time.time():
                    raise HTTPException(409, "Transfert annulé ou expiré")
                session.phase = "ready"
                session.shared = True
                await checkpoint(key, session)
                sessions[key] = session
                return {**session.status(), "canControl": True}
            except BaseException:
                await session.close()
                raise
            finally:
                if pending_imports.get(key) is pending:
                    pending_imports.pop(key)
    pending = pending_imports.get(key)
    if pending:
        if cmd.operation == "status":
            return pending_status(pending, cmd.controller)
        if cmd.operation == "disconnect" and cmd.controller and cmd.session_id == pending["id"]:
            pending_imports.pop(key)
            return {"exists": False, "connected": False, "canRead": False, "browserLocation": "server"}
        raise HTTPException(409, "Transfert de session en attente")
    if cmd.operation == "start":
        if not cmd.controller:
            raise HTTPException(403, "Connexion utilisateur requise")
        origin = https_origin(cmd.url)
        login_origins = [https_origin(u) for u in cmd.login_origins]
        await public_addresses(urlsplit(cmd.url).hostname)
        async with creation_lock:
            if key in sessions:
                raise HTTPException(409, "Une session existe déjà. Déconnectez-la avant de la remplacer.")
            if len(sessions) >= MAX_SESSIONS:
                raise HTTPException(429, "Capacité de navigateurs atteinte. Fermez une session.")
            session = Session(cmd.controller, origin, login_origins)
            try:
                await session.open(app.state.playwright, cmd.url)
                sessions[key] = session
                return session.status()
            except BaseException:
                await session.close()
                raise

    session = sessions.get(key)
    if not session:
        if cmd.operation == "status":
            return {"exists": False, "connected": False, "canRead": False, "browserLocation": "server"}
        raise HTTPException(409, "Aucune session. Connectez le navigateur dans les plugins.")
    async with session.lock:
        if sessions.get(key) is not session or session.expired():
            if sessions.get(key) is session:
                await store.delete(key)
                sessions.pop(key)
                await session.close()
            if cmd.operation == "status":
                return {"exists": False, "connected": False, "canRead": False, "browserLocation": "server"}
            raise HTTPException(409, "Session expirée. Reconnectez-vous.")
        if cmd.operation == "status":
            return {**session.status(), "canControl": cmd.controller == session.controller}
        if cmd.operation in HUMAN_OPS:
            # Any authorized editor may revoke, but cannot view/control another
            # user's login screen. Session id prevents stale-tab revocation.
            if cmd.operation == "disconnect":
                if not cmd.controller or cmd.session_id != session.id:
                    raise HTTPException(403, "Session incorrecte")
                await store.delete(key)
                sessions.pop(key)
                await session.close()
                return {"exists": False, "connected": False}
            session.require_human(cmd)
        else:
            if session.phase == "reauth_required":
                # Signs in again only when the human stored credentials.
                await relogin_session(key, session)
            session.require_agent()
        if cmd.operation == "agent_upload" and cmd.session_id != session.id:
            raise HTTPException(409, "The upload session changed")
        if cmd.operation not in {"frame"}:
            session.used = time.time()
        if cmd.operation == "set_lifetime":
            if cmd.lifetime_hours not in LIFETIME_HOURS:
                raise HTTPException(400, "Unsupported session lifetime")
            if time.time() - session.created >= cmd.lifetime_hours * 3600:
                raise HTTPException(409, "The session is already older than this lifetime")
            session.lifetime = cmd.lifetime_hours * 3600
            return {**session.status(), "canControl": True}
        if cmd.operation == "relogin":
            # The human asks for an attempt now (e.g. after storing credentials).
            session.relogin_failures, session.relogin_at = 0, 0.0
            await relogin_session(key, session, force=True)
            return {**session.status(), "canControl": True}
        if cmd.operation == "takeover":
            session.phase = "login"
            return session.status()
        await ensure_open(session)
        page = session.active_page()
        if cmd.operation in AGENT_ACTIONS:
            if upload:
                session.uploads.append(upload)
                upload.retained = True
            try:
                return await perform_action(session, cmd, snapshot, str(upload.path) if upload else None)
            except HTTPException:
                # Validation failed before dispatch, so no browser File uses it.
                if upload:
                    session.uploads.remove(upload)
                    upload.retained = False
                raise
        if cmd.operation == "activate":
            if https_origin(page.url) != session.origin:
                raise HTTPException(409, "Revenez sur le site après la connexion avant de partager.")
            query = parse_qs(urlsplit(page.url).query)
            if {"code", "access_token", "id_token"} & query.keys() or urlsplit(page.url).fragment:
                raise HTTPException(409, "Terminez la redirection de connexion avant de partager.")
            await snapshot(session)
            session.phase = "ready"
            session.shared = True
            # Close login popups and other tabs before the agent can read.
            for other in list(session.context.pages):
                if other != page:
                    await other.close()
            return session.status()
        if cmd.operation == "frame":
            if session.phase != "login":
                raise HTTPException(409, "Reprenez la main avant d’afficher le navigateur.")
            return {"image": base64.b64encode(await page.screenshot(type="jpeg", quality=65)).decode(),
                    "url": page.url, "width": 1280, "height": 800}
        if cmd.operation in {"click", "text", "key", "wheel", "back", "home"}:
            if session.phase != "login":
                raise HTTPException(409, "Reprenez la main avant de contrôler le navigateur.")
            if cmd.operation == "click":
                await page.mouse.click(cmd.x, cmd.y)
            elif cmd.operation == "text":
                await page.keyboard.insert_text(cmd.text)
            elif cmd.operation == "key":
                if cmd.text not in KEYS:
                    raise HTTPException(400, "Touche non autorisée")
                await page.keyboard.press(cmd.text)
            elif cmd.operation == "wheel":
                await page.mouse.wheel(0, cmd.delta)
            elif cmd.operation == "back":
                await page.go_back(wait_until="domcontentloaded", timeout=30000)
            else:
                await page.goto(session.origin, wait_until="domcontentloaded", timeout=30000)
            return {"ok": True}
        if cmd.operation in {"navigate", "clearance"}:
            if https_origin(cmd.url) != session.origin:
                raise HTTPException(403, "Navigation limitée au site partagé")
            shared_url(cmd.url, session.origin)
            if cmd.operation == "clearance":
                cookies = clearance_cookies(cmd.cookies, session.origin)
                if not USER_AGENT.fullmatch(cmd.user_agent):
                    raise HTTPException(400, "User agent invalide")
                # Keep the user's session, swap in the solver's clearance and user agent.
                state = await session.context.storage_state()
                state["cookies"] = [c for c in state["cookies"]
                                    if c["name"] not in CLEARANCE_COOKIES] + cookies
                await session.new_context(state, cmd.user_agent)
                page = session.page
            response = await session.navigate(cmd.url)
            if cloudflare_challenge(response):
                session.page_state = "challenge"
                # The API may answer with a `clearance` command; never read the challenge.
                return {"challenge": True}
        elif cmd.operation == "scroll":
            await page.mouse.wheel(0, cmd.delta)
            await page.wait_for_timeout(400)
        elif cmd.operation == "screenshot":
            # The same checks as a read (site, login page, rendered content)
            # come first: a sign-in screen is never captured.
            data = await snapshot(session, cmd)
            options = {"type": "jpeg", "quality": 70}
            paging = {}
            if cmd.full_page:
                # A tall page is cut into sections of SCREENSHOT_MAX_HEIGHT px,
                # fetched one call at a time so no image is too big to read.
                height = max(1, int(await page.evaluate(
                    "() => document.documentElement.scrollHeight")))
                sections = -(-height // SCREENSHOT_MAX_HEIGHT)
                if cmd.section > sections:
                    raise HTTPException(400, f"The page has {sections} section(s)")
                top = (cmd.section - 1) * SCREENSHOT_MAX_HEIGHT
                options |= {"full_page": True,
                            "clip": {"x": 0, "y": top, "width": 1280,
                                     "height": min(SCREENSHOT_MAX_HEIGHT, height - top)}}
                paging = {"section": cmd.section, "sections": sections, "pageHeight": height}
            elif cmd.section != 1:
                raise HTTPException(400, "Sections apply to full-page screenshots only")
            image = await page.screenshot(**options)
            return {"image": base64.b64encode(image).decode(), "mimeType": "image/jpeg",
                    "url": data["url"], "title": data["title"], "settled": data["settled"], **paging}
        elif cmd.operation == "pdf":
            data = await snapshot(session, cmd)
            # "screen" keeps what the user sees, at the viewport width (print
            # stylesheets often hide content); "print" uses the site's A4 layout.
            if cmd.media == "screen":
                await page.emulate_media(media="screen")
                options = {"width": "1280px", "height": "1810px"}
            else:
                options = {"format": "A4"}
            try:
                document = await page.pdf(print_background=True, **options)
            finally:
                await page.emulate_media(media=None)
            if len(document) > PDF_MAX_BYTES:
                raise HTTPException(413, "The PDF exceeds the attachment size limit")
            return {"pdf": base64.b64encode(document).decode(), "size": len(document),
                    "url": data["url"], "title": data["title"], "settled": data["settled"]}
        return await snapshot(session, cmd)


@app.post("/command")
async def command(cmd: Command, authorization: str = Header(default="")):
    key = secret()
    if len(key) < 32 or not hmac.compare_digest(authorization, "Bearer " + key):
        raise HTTPException(403, "Browser worker authentication required")
    try:
        return await asyncio.wait_for(execute(cmd), 50)
    except HTTPException:
        raise
    except ValueError:
        raise HTTPException(400, "URL HTTPS publique invalide ou destination interdite")
    except Exception as error:  # noqa: BLE001 - logged without its message
        log_failure("Browser command failed", error)
        # Playwright exceptions often contain URLs or DOM/password details.
        raise HTTPException(502, "Le navigateur ne peut pas effectuer cette opération. Vérifiez la connexion ou reconnectez-vous.")


@app.post("/upload")
async def upload_file(request: Request, authorization: str = Header(default=""),
                      x_browser_command: str = Header(default=""),
                      x_upload_filename: str = Header(default="")):
    key = secret()
    if len(key) < 32 or not hmac.compare_digest(authorization, "Bearer " + key):
        raise HTTPException(403, "Browser worker authentication required")
    try:
        if len(x_browser_command) > 12000 or len(x_upload_filename) > 1000:
            raise ValueError("Oversized upload metadata")
        cmd = Command.model_validate_json(base64.b64decode(x_browser_command, validate=True))
        filename = base64.b64decode(x_upload_filename, validate=True).decode("utf-8")
        if (cmd.operation != "agent_upload" or not cmd.target or not filename or
                len(filename) > 180 or filename in {".", ".."} or
                any(c in filename for c in '/\\') or any(ord(c) < 32 for c in filename)):
            raise ValueError("Invalid upload metadata")
    except ValueError:
        raise HTTPException(400, "Invalid upload metadata")
    session = sessions.get(resolve_key(cmd))
    if not session or session.expired():
        raise HTTPException(409, "No active session")
    session.require_agent()
    if cmd.session_id != session.id:
        raise HTTPException(409, "The upload session changed")
    try:
        async with asyncio.timeout(180), upload_slots:
            # Chromium can read a selected file later, after another click.
            # Keep accepted files until session destruction, with a global cap.
            upload = StagedUpload(filename)
            try:
                total = 0
                with upload.path.open("wb") as dest:
                    async for chunk in request.stream():
                        total += len(chunk)
                        if total > UPLOAD_MAX_BYTES:
                            raise HTTPException(413, "Upload exceeds 250 MB")
                        dest.write(chunk)
                if not total:
                    raise HTTPException(400, "Empty upload")
                upload.resize(total)
                result = await asyncio.wait_for(execute(cmd, upload=upload), 50)
                return {**result, "filename": filename, "size": total}
            finally:
                if not upload.retained:
                    upload.close()
    except HTTPException:
        raise
    except Exception as error:  # noqa: BLE001 - logged without its message
        log_failure("Browser upload failed", error)
        raise HTTPException(502, "Upload outcome uncertain. Inspect the page before retrying.")
