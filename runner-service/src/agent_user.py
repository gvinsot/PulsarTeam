"""
Runner Service — Per-agent Linux user isolation and project management.

Each agent gets:
  - An isolated HOME directory under DATA_DIR/agents/<username>
  - A unique UID/GID drawn from a reserved range (AGENT_UID_BASE..AGENT_UID_MAX)
    so that CLI subprocesses launched on its behalf cannot read other agents'
    files via filesystem access. The HOME is chowned to that UID and chmod-ed
    to 0700.

The parent server process must carry ambient CAP_CHOWN / CAP_SETUID / CAP_SETGID
(granted by the entrypoint via setpriv) for this isolation to work. Without
those caps `os.chown` and `subprocess.Popen(user=...)` will fail with EPERM.

Backend-specific credentials (e.g. Claude OAuth tokens) are stored per owner
(PulsarTeam user) when an owner_id is provided.
"""

import os
import stat
import re
import asyncio
import shutil
import hashlib
import time
from pathlib import Path
from typing import Optional

from config import DATA_DIR, logger


# --- UID allocation -----------------------------------------------------------

# Reserved UID range for agent CLI subprocesses. Keep above 10000 to avoid
# collisions with system users and below 65000 to stay under the typical
# /etc/login.defs UID_MAX. Each agent_id deterministically maps to a UID in
# this range — re-using the same UID for the same agent across restarts so
# the on-disk HOME (chowned at first creation) stays accessible.
_AGENT_UID_BASE = 20000
_AGENT_UID_MAX = 60000
_AGENT_UID_RANGE = _AGENT_UID_MAX - _AGENT_UID_BASE

# Supplementary group shared by every agent UID. It owns the per-node toolchain
# trees that agents must WRITE into — the Flutter/Android SDK in /opt/android
# (see android_toolchain.sh): flutter updates its own bin/cache and Gradle
# installs missing SDK packages on demand. Matches `groupadd -g` in the
# Dockerfile; just below _AGENT_UID_BASE so it never collides with an agent GID.
TOOLCHAIN_GID = 19999


def gpu_device_groups(dev: Path = Path("/dev")) -> list[int]:
    """Collect host GIDs of the GPU devices requested by this pool."""
    amd = os.environ.get("AMD_VISIBLE_DEVICES") == "all"
    nvidia = os.environ.get("NVIDIA_VISIBLE_DEVICES") == "all"
    if not (amd or nvidia):
        return []
    groups = set()
    devices = list((dev / "dri").glob("renderD[0-9]*"))
    if amd:
        devices.append(dev / "kfd")
    if nvidia:
        devices.extend(dev.glob("nvidia[0-9]*"))
        devices.extend([dev / "nvidiactl", dev / "nvidia-uvm"])
    for device in devices:
        try:
            info = device.lstat()
        except FileNotFoundError:
            continue
        if (stat.S_ISCHR(info.st_mode) and info.st_uid == 0
                and 0 < info.st_gid < _AGENT_UID_BASE):
            groups.add(info.st_gid)
    return sorted(groups)


def _allocate_agent_uid(agent_id: str) -> int:
    """Deterministic UID, in [_AGENT_UID_BASE, _AGENT_UID_MAX), keyed by the
    SANITIZED username (not the raw agent_id).

    Why: `_sanitize_agent_id` strips non-alphanumerics and truncates to 24
    chars, so two agent_ids like "72b35c69-fdcd-4f9f-bc8d-08e6" and
    "72b35c69-fdcd-4f9f-bc8d-08e67e2bd051" both map to the same HOME
    (`agent_72b35c69fdcd4f9fbc8d08e6`). If we hashed the raw agent_id, each
    would get a different UID — and the second spawn would fail to read
    files chowned by the first. Keying on the username binds UID and HOME
    together, so any caller variation on the suffix still resolves to the
    same UID."""
    username = _sanitize_agent_id(agent_id)
    digest = hashlib.sha256(username.encode("utf-8")).digest()
    offset = int.from_bytes(digest[:4], "big") % _AGENT_UID_RANGE
    return _AGENT_UID_BASE + offset


# --- In-memory caches ---------------------------------------------------------

_agent_user_lock = None  # Lazily initialized (asyncio.Lock needs a running event loop)
_agent_users: dict[str, dict] = {}
_agent_projects: dict[str, dict] = {}
# Per-agent locks serializing ensure_agent_project so two concurrent
# /projects/ensure calls from the API don't race on the same working tree
# and terminal creation share the same project transition lock.
_agent_project_locks: dict[str, asyncio.Lock] = {}
# Skip repeated preparation if we ensured this (agent, project) less
# than this many seconds ago. The API also debounces, but this is a safety
# net for any other caller and for races inside a single batch.
_PROJECT_REFRESH_TTL_SECONDS = 30.0


def _get_project_lock(agent_id: str) -> asyncio.Lock:
    lock = _agent_project_locks.get(agent_id)
    if lock is None:
        lock = asyncio.Lock()
        _agent_project_locks[agent_id] = lock
    return lock


# --- Helpers ------------------------------------------------------------------

def resolve_agent_home(
    agent_user: Optional[dict], agent_id: Optional[str],
) -> tuple[Optional[str], Optional[int], Optional[int]]:
    """Resolve (home, uid, gid) for an agent, falling back to the runtime
    `_agent_users` cache when `agent_user` is None or incomplete —
    the per-agent HOME may already exist before a caller resolves its user.
    Returns (None, None, None) when no HOME is known;
    callers must guard on `home` before using uid/gid."""
    home_user = agent_user
    if (not home_user or not home_user.get("home")) and agent_id:
        home_user = _agent_users.get(agent_id)
    if not home_user or not home_user.get("home"):
        return None, None, None
    uid = home_user.get("uid")
    gid = home_user.get("gid", uid)
    return home_user["home"], uid, gid


def _sanitize_agent_id(agent_id: str) -> str:
    sanitized = re.sub(r'[^a-zA-Z0-9]', '', agent_id)[:24]
    return f"agent_{sanitized}" if sanitized else "agent_default"


def _ensure_passwd_entry(
    username: str, uid: int, gid: int, home: str, passwd_path: str = "/etc/passwd",
) -> None:
    """Give the agent UID an /etc/passwd entry pointing at its HOME.

    Some tools ignore $HOME and resolve the home through getpwuid(): the JVM's
    `user.home` is "?" without an entry, so Gradle and the Android Gradle
    plugin write `?/.gradle` and `?/.android/debug.keystore` inside the project
    and `flutter build apk` fails. ssh and getpass do the same. Best-effort:
    a missing entry only costs those tools, never the launch."""
    try:
        with open(passwd_path, "r+", encoding="utf-8") as f:
            content = f.read()
            for entry in content.splitlines():
                fields = entry.split(":")
                if len(fields) > 2 and fields[2] == str(uid):
                    return
            if content and not content.endswith("\n"):
                f.write("\n")
            f.write(f"{username}:x:{uid}:{gid}::{home}:/bin/bash\n")
    except OSError as e:
        logger.warning(f"[Agent User] cannot add passwd entry for uid {uid}: {e}")


def _chown_home_walk(home_dir: str, agent_uid: int, agent_gid: int) -> None:
    """Recursive chown/chmod of an agent HOME. Walks the whole tree, so it can
    take seconds on a large HOME — callers must run it off the event loop
    (asyncio.to_thread)."""
    for walk_root, dirs, files in os.walk(home_dir):
        for name in dirs:
            dpath = os.path.join(walk_root, name)
            try:
                os.lchown(dpath, agent_uid, agent_gid)
                os.chmod(dpath, 0o700)
            except OSError as ce:
                logger.debug(f"[Agent User] skip chown {dpath}: {ce}")
        for name in files:
            fpath = os.path.join(walk_root, name)
            try:
                os.lchown(fpath, agent_uid, agent_gid)
            except OSError as ce:
                logger.debug(f"[Agent User] skip chown {fpath}: {ce}")
                continue
            try:
                os.chmod(fpath, 0o600)
            except OSError:
                pass


# --- Agent user management ----------------------------------------------------

def require_agent_user(agent_user: Optional[dict]) -> None:
    """Fail closed rather than launch an agent with the server's privileges."""
    uid = (agent_user or {}).get("uid")
    gid = (agent_user or {}).get("gid", uid)
    if type(uid) is not int or uid <= 0 or type(gid) is not int or gid <= 0:
        raise RuntimeError("Agent execution requires a non-root UID and GID")


async def ensure_agent_user(agent_id: str, owner_id: str = None) -> dict:
    """Create an isolated home directory for the given agent ID.

    Allocate a dedicated non-root UID/GID and a private HOME. Provisioning
    errors abort the launch instead of inheriting the server's privileges.
    """
    if not agent_id:
        return None
    if agent_id in _agent_users:
        cached = _agent_users[agent_id]
        if owner_id and cached.get("owner_id") != owner_id:
            cached["owner_id"] = owner_id
        return cached
    global _agent_user_lock
    if _agent_user_lock is None:
        _agent_user_lock = asyncio.Lock()
    async with _agent_user_lock:
        if agent_id in _agent_users:
            cached = _agent_users[agent_id]
            if owner_id and cached.get("owner_id") != owner_id:
                cached["owner_id"] = owner_id
            return cached
        username = _sanitize_agent_id(agent_id)
        home_dir = os.path.join(DATA_DIR, "agents", username)
        agent_uid = _allocate_agent_uid(agent_id)
        agent_gid = agent_uid
        try:
            # Detect whether this HOME was already set up under the agent's UID
            # on a prior run. The UID is deterministic per agent and the HOME
            # lives on the persistent volume, so after a container restart the
            # whole tree (incl. the cloned project, node_modules, .git…) is
            # already owned correctly. In that case the recursive chown below is
            # pure wasted work — re-walking tens of thousands of files is the
            # dominant cost of the first spawn after a restart. We skip it and
            # only fix the handful of config files we (re)copy as root.
            already_isolated = False
            try:
                already_isolated = os.path.isdir(home_dir) and os.stat(home_dir).st_uid == agent_uid
            except OSError:
                already_isolated = False

            agent_claude_dir = os.path.join(home_dir, ".claude")
            os.makedirs(agent_claude_dir, mode=0o700, exist_ok=True)
            coder_home = os.path.expanduser("~")
            # Track the root-owned files we copy in so we can chown just these
            # when we skip the full recursive walk.
            copied_paths: list[str] = []
            coder_settings = os.path.join(coder_home, ".claude", "settings.json")
            if os.path.exists(coder_settings):
                dest = os.path.join(agent_claude_dir, "settings.json")
                shutil.copy2(coder_settings, dest)
                copied_paths.append(dest)
            coder_claude_json = os.path.join(coder_home, ".claude.json")
            if os.path.exists(coder_claude_json):
                dest = os.path.join(home_dir, ".claude.json")
                shutil.copy2(coder_claude_json, dest)
                copied_paths.append(dest)
            # Mirror the root .gitconfig (notably safe.directory='*') so git
            # subcommands launched under the agent's UID don't refuse the repo.
            coder_gitconfig = os.path.join(coder_home, ".gitconfig")
            if os.path.exists(coder_gitconfig):
                dest = os.path.join(home_dir, ".gitconfig")
                shutil.copy2(coder_gitconfig, dest)
                copied_paths.append(dest)
            # Hand ownership to the agent's UID and lock down the HOME so other
            # agents (or anything else running in this container) cannot peek.
            # Per-inode try/except + lchown (don't follow symlinks): a transient
            # socket or broken symlink left by a previous CLI run can be skipped.
            # Failure to secure the HOME itself must abort the launch.
            try:
                os.lchown(home_dir, agent_uid, agent_gid)
                os.chmod(home_dir, 0o700)
            except PermissionError as e:
                raise RuntimeError(
                    f"Cannot isolate agent home {home_dir}: CAP_CHOWN is required"
                ) from e
            else:
                if already_isolated:
                    # Fast path (restart): the tree is already owned by this
                    # UID. Only the freshly copied root-owned config files and
                    # the .claude dir need fixing.
                    os.lchown(agent_claude_dir, agent_uid, agent_gid)
                    try:
                        os.chmod(agent_claude_dir, 0o700)
                    except OSError:
                        pass
                    for fpath in copied_paths:
                        try:
                            os.lchown(fpath, agent_uid, agent_gid)
                            os.chmod(fpath, 0o600)
                        except OSError as ce:
                            logger.debug(f"[Agent User] skip chown {fpath}: {ce}")
                    logger.info(
                        f"[Agent User] Reused isolated home for agent {agent_id[:12]} "
                        f"at {home_dir} (uid={agent_uid}) — skipped recursive chown"
                    )
                else:
                    # Walking tens of thousands of files would freeze every
                    # coroutine (terminals, /health) — run it in a worker thread.
                    await asyncio.to_thread(_chown_home_walk, home_dir, agent_uid, agent_gid)
            _ensure_passwd_entry(username, agent_uid, agent_gid, home_dir)
            user_info = {"username": username, "uid": agent_uid, "gid": agent_gid, "home": home_dir, "owner_id": owner_id}
            _agent_users[agent_id] = user_info
            logger.info(f"[Agent User] Created isolated home for agent {agent_id[:12]} at {home_dir} (uid={agent_uid}, owner={owner_id})")
            return user_info
        except Exception as e:
            logger.error(f"[Agent User] Failed to create home for agent {agent_id}: {e}")
            raise RuntimeError(f"Failed to initialize isolated user for agent {agent_id}") from e


# --- Agent project management -------------------------------------------------

def get_agent_project_dir(agent_id: str) -> Optional[str]:
    """Return the agent's working tree path.

    Looks first at the in-memory cache (populated by `ensure_agent_project`).
    If empty — typically after a container restart where the cache is lost
    but the cloned tree is still on disk under the persistent volume — fall
    back to a filesystem probe: any directory under
    `<HOME>/projects/.../.git` is treated as a valid project root.

    Without this fallback, the next `/v1/chat/completions` after a restart
    would land in `CLI_CWD=/app` (the wrong cwd), and the spawned Claude
    CLI would be working in the wrong tree entirely.
    """
    entry = _agent_projects.get(agent_id)
    if entry:
        cached_path = entry.get("path")
        # Verify the cached path still exists — otherwise the caller would
        # treat it as the cwd, find it missing, and silently fall back to
        # /app. Re-scan the disk to recover the real project location.
        if cached_path and os.path.isdir(os.path.join(cached_path, ".git")):
            return cached_path
        _agent_projects.pop(agent_id, None)
    username = _sanitize_agent_id(agent_id)
    projects_base = os.path.join(DATA_DIR, "agents", username, "projects")
    if not os.path.isdir(projects_base):
        return None
    # Prefer the explicit primary sentinel written by ensure_agent_project: with
    # secondary repos several `.git` trees coexist under `projects/`, so the bare
    # scan below is no longer guaranteed to land on the PRIMARY. The sentinel
    # makes the working dir deterministic even after a restart wiped the cache.
    primary_dir = _read_primary_sentinel(projects_base)
    if primary_dir and os.path.isdir(os.path.join(primary_dir, ".git")):
        rel = os.path.relpath(primary_dir, projects_base)
        _agent_projects[agent_id] = {"project": rel, "path": primary_dir, "updated_at": 0.0}
        return primary_dir
    # An explicit empty/missing primary is authoritative: never resurrect an
    # archived checkout after detaching a project or losing the active tree.
    if os.path.exists(os.path.join(projects_base, _PRIMARY_SENTINEL)):
        return None
    # Scan up to 2 levels deep so `owner/repo` paths are found.
    for entry_name in os.listdir(projects_base):
        first_level = os.path.join(projects_base, entry_name)
        if not os.path.isdir(first_level):
            continue
        if os.path.isdir(os.path.join(first_level, ".git")):
            _agent_projects[agent_id] = {
                "project": entry_name, "path": first_level,
                "updated_at": 0.0,  # 0 so the next ensure call still re-fetches
            }
            return first_level
        try:
            children = os.listdir(first_level)
        except OSError:
            continue
        for sub in children:
            sub_dir = os.path.join(first_level, sub)
            if os.path.isdir(os.path.join(sub_dir, ".git")):
                _agent_projects[agent_id] = {
                    "project": f"{entry_name}/{sub}", "path": sub_dir,
                    "updated_at": 0.0,
                }
                return sub_dir
    return None


def _chown_recursive(path: str, uid: int, gid: int) -> bool:
    """Best-effort recursive chown + chmod dirs to 0o700.

    Without the chmod, dirs created by the parent UID (e.g. via `git clone`)
    keep the parent's umask and may not have the owner-x bit the agent UID
    needs to chdir/traverse. Files keep their existing mode so executable
    bits in the cloned repo are preserved.
    """
    failure_count = 0
    examples = []

    def record_failure(target: str, exc: OSError) -> None:
        nonlocal failure_count
        failure_count += 1
        if len(examples) < 5:
            examples.append(f"{target}: {exc}")

    def walk_error(exc: OSError) -> None:
        record_failure(exc.filename or path, exc)

    # Work relative to the open directory. A checkout can contain links to
    # paths outside the agent's HOME, even on the first clone.
    visited = False
    try:
        for root, _, files, fd in os.fwalk(path, onerror=walk_error):
            visited = True
            try:
                os.fchown(fd, uid, gid)
                os.fchmod(fd, 0o700)
            except OSError as e:
                record_failure(root, e)
            for name in files:
                try:
                    os.chown(name, uid, gid, dir_fd=fd, follow_symlinks=False)
                except OSError as e:
                    record_failure(os.path.join(root, name), e)
    except OSError as e:
        walk_error(e)

    if failure_count:
        logger.warning(
            "[Agent User] chown %s -> uid=%s gid=%s had %s failures%s",
            path,
            uid,
            gid,
            failure_count,
            f" (examples: {'; '.join(examples)})" if examples else "",
        )
    return visited and not failure_count


def _repo_ownership_signature(repo: Path, uid: int, gid: int) -> Optional[bytes]:
    """Bounded probes, independent of the number of working tree files.

    A restore can preserve ownership and mtime. Check directory identity and
    ctime too, and never rely on the receipt alone for current permissions.
    """
    identity = [uid, gid]
    git_dir = repo / ".git"
    try:
        for directory in (repo, git_dir, git_dir / "objects", git_dir / "refs"):
            info = directory.lstat()
            if (info.st_uid, info.st_gid, info.st_mode) != (uid, gid, stat.S_IFDIR | 0o700):
                return None
            identity.extend((info.st_dev, info.st_ino))
            # Even a clean git status can create and remove .git/index.lock.
            if directory != git_dir:
                identity.append(info.st_ctime_ns)
        for name in ("HEAD", "config", "index"):
            try:
                info = (git_dir / name).lstat()
            except FileNotFoundError:
                if name == "index":  # An empty repository has no index yet.
                    continue
                return None
            if not stat.S_ISREG(info.st_mode) or (info.st_uid, info.st_gid) != (uid, gid):
                return None
    except OSError:
        return None
    return repr(identity).encode("ascii")


def _ensure_repo_ownership(path: str, uid: int, gid: int, *, cloned: bool = False) -> None:
    # Keep successful repairs on the persistent volume, outside agent-writable
    # HOMEs. Each agent and checkout has its own record, including secondaries.
    repo = Path(path)
    key = hashlib.sha256(os.fsencode(path)).hexdigest()
    receipt = Path(DATA_DIR, ".project-ownership", key)
    if not cloned:
        signature = _repo_ownership_signature(repo, uid, gid)
        try:
            if signature is not None and receipt.read_bytes() == signature:
                return
        except OSError:
            pass

    # Interrupted or partially failed walks must be retried on the next refresh.
    try:
        receipt.unlink(missing_ok=True)
    except OSError as exc:
        logger.warning("[Project] Cannot invalidate ownership record: %s", exc)
    if not _chown_recursive(path, uid, gid):
        return
    signature = _repo_ownership_signature(repo, uid, gid)
    if signature is not None:
        try:
            receipt.parent.mkdir(mode=0o700, exist_ok=True)
            receipt.write_bytes(signature)
        except OSError as exc:
            logger.warning("[Project] Cannot persist ownership record: %s", exc)


def _ensure_project_parents(projects_base: str, project_dir: str,
                            uid: int, gid: int) -> None:
    """Pre-create every intermediate dir between `projects_base` (exclusive)
    and `project_dir` (exclusive), then chown each to (uid, gid) with mode
    0o700. Without this, a project name containing '/' would let `git clone`
    create the intermediates under the parent UID — and the dropped agent UID
    could not traverse them to reach its own cwd."""
    project_parent = os.path.dirname(project_dir)
    if project_parent == projects_base or project_parent == "":
        return
    os.makedirs(project_parent, exist_ok=True)
    walk = project_parent
    while walk and walk != projects_base:
        try:
            os.chown(walk, uid, gid)
            os.chmod(walk, 0o700)
        except OSError as e:
            logger.warning(f"[Project] chown intermediate {walk} -> uid={uid} failed: {e}")
        parent = os.path.dirname(walk)
        if parent == walk:
            break
        walk = parent


def _prune_stale_project_dirs(projects_base: str, keep_dirs) -> None:
    """Remove any project working tree under `projects_base` that isn't in
    `keep_dirs`.

    `keep_dirs` is an iterable of project roots to preserve — the primary plus
    any secondary repos cloned alongside it. Mirrors the scan in
    `get_agent_project_dir` (top level + one nested level) so leftover repos
    from a previous assignment are removed when the agent switches, while the
    repos still in use are kept. This prevents the filesystem fallback from
    resolving the agent's cwd to an old repo and frees disk."""
    if isinstance(keep_dirs, str):
        keep_dirs = [keep_dirs]
    keep = {os.path.normpath(d) for d in keep_dirs if d}
    # Owner dirs (e.g. `projects/owner`) that hold a kept repo must never be
    # rmdir'd even after a sibling under them is pruned.
    keep_parents = {os.path.dirname(d) for d in keep}
    try:
        entries = os.listdir(projects_base)
    except OSError:
        return
    for entry_name in entries:
        first_level = os.path.join(projects_base, entry_name)
        if not os.path.isdir(first_level):
            continue
        if os.path.isdir(os.path.join(first_level, ".git")):
            if os.path.normpath(first_level) not in keep:
                shutil.rmtree(first_level, ignore_errors=True)
            continue
        # Look one level deeper for `owner/repo` style layouts.
        try:
            children = os.listdir(first_level)
        except OSError:
            continue
        removed_any = False
        for sub in children:
            sub_dir = os.path.join(first_level, sub)
            if os.path.isdir(os.path.join(sub_dir, ".git")) and os.path.normpath(sub_dir) not in keep:
                shutil.rmtree(sub_dir, ignore_errors=True)
                removed_any = True
        # Drop a now-empty owner dir, but never one that holds a kept repo.
        if removed_any and os.path.normpath(first_level) not in keep_parents:
            try:
                if not os.listdir(first_level):
                    os.rmdir(first_level)
            except OSError:
                pass


_SSH_GIT_RE = re.compile(r"^(?:ssh://)?(?:git@)?([^:/]+)[:/](.+?)(?:\.git)?/?$")


def _ssh_to_https(git_url: str) -> Optional[str]:
    """Convert an SSH-style git URL (git@github.com:owner/repo.git) to HTTPS.

    Returns None if the URL is already HTTPS or cannot be parsed.
    """
    if git_url.startswith(("http://", "https://")):
        return git_url
    m = _SSH_GIT_RE.match(git_url.strip())
    if not m:
        return None
    host, path = m.group(1), m.group(2)
    return f"https://{host}/{path}.git"


def _authenticated_https_url(git_url: str, creds: dict) -> Optional[str]:
    """Embed the OAuth token in the HTTPS clone URL so the initial clone
    succeeds even before the credential helper is wired up."""
    https_url = _ssh_to_https(git_url) if not git_url.startswith(("http://", "https://")) else git_url
    if not https_url:
        return None
    token = creds.get("token")
    if not token:
        return None
    user = creds.get("username") or "x-access-token"
    # GitHub accepts either the OAuth token in place of the password (with any
    # username) or the special user "x-access-token". Use the login when known
    # to keep credential helpers happy on subsequent push/pull invocations.
    from urllib.parse import quote
    safe_user = quote(user, safe="")
    safe_token = quote(token, safe="")
    # Strip any existing credentials prefix
    bare = https_url.split("://", 1)[1]
    if "@" in bare.split("/", 1)[0]:
        bare = bare.split("@", 1)[1]
    return f"https://{safe_user}:{safe_token}@{bare}"


def _credential_host(git_url: str) -> Optional[str]:
    """Extract the host (e.g. 'github.com') from a git URL for the credential
    helper entry."""
    if git_url.startswith(("http://", "https://")):
        try:
            return git_url.split("://", 1)[1].split("/", 1)[0].split("@")[-1]
        except IndexError:
            return None
    m = _SSH_GIT_RE.match(git_url.strip())
    return m.group(1) if m else None


def _install_git_credentials(home_dir: str, agent_uid: int, agent_gid: int,
                             git_url: str, creds: dict) -> None:
    """Persist git credentials in the agent's HOME so that any subsequent
    `git` invocation (push, pull, fetch, gh CLI, ...) authenticates without
    re-prompting.

    Writes:
      ~/.git-credentials   (chmod 0600, owned by the agent UID)
      ~/.gitconfig         (adds [credential] helper = store)
    """
    host = _credential_host(git_url)
    if not host:
        return

    token = creds.get("token")
    if not token:
        return
    user = creds.get("username") or "x-access-token"

    from urllib.parse import quote
    line = f"https://{quote(user, safe='')}:{quote(token, safe='')}@{host}\n"

    cred_path = os.path.join(home_dir, ".git-credentials")
    try:
        existing = ""
        if os.path.exists(cred_path):
            with open(cred_path, "r", encoding="utf-8") as f:
                existing = f.read()
        # Replace any prior entry for the same host
        kept = "\n".join(
            l for l in existing.splitlines()
            if l.strip() and not l.rstrip("/").endswith(f"@{host}")
        )
        body = (kept + "\n" if kept else "") + line
        with open(cred_path, "w", encoding="utf-8") as f:
            f.write(body)
        os.chmod(cred_path, 0o600)
        try:
            os.chown(cred_path, agent_uid, agent_gid)
        except (PermissionError, OSError):
            pass
    except OSError as e:
        logger.warning(f"[Project] Failed to write {cred_path}: {e}")
        return

    # Wire up credential.helper=store + force HTTPS for this host so that
    # SSH-style remotes added by the agent still authenticate via the token.
    gitconfig = os.path.join(home_dir, ".gitconfig")
    try:
        for cfg_args in (
            ["credential.helper", "store"],
            [f"url.https://{host}/.insteadOf", f"git@{host}:"],
            [f"url.https://{host}/.insteadOf", f"ssh://git@{host}/"],
        ):
            # `git config -f <file>` doesn't need a working tree.
            p = await_blocking_call(
                ["git", "config", "-f", gitconfig, "--replace-all", *cfg_args]
            )
            if p != 0:
                logger.warning(f"[Project] git config {cfg_args} returned {p}")
        try:
            os.chown(gitconfig, agent_uid, agent_gid)
            os.chmod(gitconfig, 0o600)
        except (PermissionError, OSError):
            pass
    except OSError as e:
        logger.warning(f"[Project] Failed to update {gitconfig}: {e}")


def await_blocking_call(cmd: list) -> int:
    """Tiny synchronous helper for short-lived `git config` invocations."""
    import subprocess
    try:
        return subprocess.call(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        return -1


_GIT_CRED_LINE_RE = re.compile(
    r"^https?://(?P<user>[^:/@]+):(?P<token>[^@]+)@(?P<host>[^/]+)/?$"
)


def read_github_token_from_credentials(home_dir: str) -> Optional[dict]:
    """Parse ~/.git-credentials and return the GitHub entry, if any.

    Returns ``{"token": str, "username": str, "host": str}`` for the first
    line matching `github.com` (or `*.github.com` for GHES), or None when no
    such entry exists / the file is unreadable.

    The CLI runners (claudecode, codex, opencode, openclaw, hermes) and any
    tool the LLM spawns (`gh`, npm scripts using octokit, ...) read
    `GITHUB_TOKEN`/`GH_TOKEN` from the environment. The credential helper
    file only covers raw `git` invocations, so we mirror its token into the
    process env to extend coverage at no extra cost.
    """
    if not home_dir:
        return None
    from urllib.parse import unquote
    cred_path = os.path.join(home_dir, ".git-credentials")
    try:
        with open(cred_path, "r", encoding="utf-8") as f:
            for raw in f:
                line = raw.strip()
                if not line:
                    continue
                m = _GIT_CRED_LINE_RE.match(line)
                if not m:
                    continue
                host = m.group("host")
                # Match `github.com` exactly or any GHES subdomain.
                if host != "github.com" and not host.endswith(".github.com"):
                    continue
                return {
                    "token": unquote(m.group("token")),
                    "username": unquote(m.group("user")),
                    "host": host,
                }
    except OSError:
        pass
    return None


def clear_github_credentials(home: str) -> bool:
    """Remove persisted GitHub credentials, including pre-isolation installs.

    Keep other hosts intact. Errors propagate: failing to revoke must not be
    treated as a successful sync. Returns whether a GitHub entry was removed.
    """
    from urllib.parse import urlsplit
    path = os.path.join(home, ".git-credentials")
    try:
        with open(path, encoding="utf-8") as f:
            lines = f.readlines()
    except FileNotFoundError:
        return False
    kept = []
    for line in lines:
        try:
            host = urlsplit(line.strip()).hostname or ""
        except ValueError:
            host = ""
        if host != "github.com" and not host.endswith(".github.com"):
            kept.append(line)
    if kept == lines:
        return False
    with open(path, "w", encoding="utf-8") as f:
        f.writelines(kept)
    os.chmod(path, 0o600)
    return True


def apply_github_token_env(env: dict, home: Optional[str]) -> None:
    """Mirror the GitHub OAuth token from `<home>/.git-credentials` into the
    spawn env: GITHUB_TOKEN/GH_TOKEN/GITHUB_USER, plus GH_HOST/GITHUB_API_URL
    for GHES hosts.

    The `git` CLI itself doesn't need this — the credential helper installed
    by /projects/ensure or /credentials/git already covers it — but every
    higher-level wrapper the LLM spawns (`gh`, octokit-based npm scripts,
    anything reading GITHUB_TOKEN) does. Best-effort: an unreadable or
    undecodable credentials file removes inherited GitHub environment values."""
    for key in ("GITHUB_TOKEN", "GH_TOKEN", "GITHUB_USER", "GH_HOST", "GITHUB_API_URL",
                "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"):
        env.pop(key, None)
    if not home:
        return
    try:
        gh = read_github_token_from_credentials(home)
    except (OSError, ValueError):
        gh = None
    if not (gh and gh.get("token")):
        return
    env["GITHUB_TOKEN"] = gh["token"]
    env["GH_TOKEN"] = gh["token"]
    if gh.get("username") and gh["username"] != "x-access-token":
        env.setdefault("GITHUB_USER", gh["username"])
    # GHES support: point gh CLI at the right host when the cred entry came
    # from a non-github.com host.
    host = gh.get("host") or "github.com"
    if host != "github.com":
        env.setdefault("GH_HOST", host)
        env.setdefault("GITHUB_API_URL", f"https://{host}/api/v3")


async def install_agent_git_credentials(
    agent_id: str,
    git_credentials: Optional[dict],
    host_hint: Optional[str] = None,
) -> bool:
    """Install plugin git credentials in the agent's HOME without requiring a
    project clone.

    Used by the API to push credentials for agents that have a GitHub plugin
    connected (at the agent or board level) but no project pinned yet — the
    CLI runner still needs `GITHUB_TOKEN`/`GH_TOKEN` so the LLM can clone,
    open PRs, etc. on its own initiative.

    `host_hint` lets the caller override the credential host (defaults to
    `github.com`). Returns True on success, False if the agent user can't be
    resolved. Null credentials revoke persisted GitHub access.
    """
    if not agent_id:
        return False
    cached_user = _agent_users.get(agent_id)
    if not cached_user:
        # ensure_agent_user is async — caller is responsible. But fall back
        # to creating the HOME so the credentials land somewhere usable.
        cached_user = await ensure_agent_user(agent_id)
        if not cached_user:
            return False
    home_dir = cached_user.get("home")
    agent_uid = cached_user.get("uid")
    agent_gid = cached_user.get("gid")
    if not home_dir or agent_uid is None or agent_gid is None:
        return False

    if not git_credentials or not git_credentials.get("token"):
        if clear_github_credentials(home_dir):
            await _close_project_terminal(agent_id)
        return True

    host = host_hint or "github.com"
    pseudo_url = f"https://{host}/_/_.git"
    try:
        os.makedirs(home_dir, exist_ok=True)
        _install_git_credentials(home_dir, agent_uid, agent_gid, pseudo_url, git_credentials)
        logger.info(
            f"[Credentials] Installed git credentials for agent {agent_id[:12]} "
            f"(host={host}, user={git_credentials.get('username') or 'x-access-token'})"
        )
        return True
    except Exception as e:
        logger.warning(
            f"[Credentials] Failed to install git credentials for agent {agent_id[:12]}: {e}",
            exc_info=True,
        )
        return False


_PRIMARY_SENTINEL = ".primary"


def _read_primary_sentinel(projects_base: str) -> Optional[str]:
    """Return the absolute path of the primary repo recorded in the
    `projects/.primary` sentinel, or None when absent/empty/unreadable."""
    try:
        with open(os.path.join(projects_base, _PRIMARY_SENTINEL), "r", encoding="utf-8") as fh:
            rel = fh.read().strip()
    except OSError:
        return None
    return os.path.join(projects_base, rel) if rel else None


def _write_primary_sentinel(projects_base: str, project: str, uid: int, gid: int) -> None:
    """Record the primary repo's relative path so `get_agent_project_dir`
    resolves the cwd deterministically when several repos share `projects/`."""
    try:
        path = os.path.join(projects_base, _PRIMARY_SENTINEL)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(project)
        os.chown(path, uid, gid)
        os.chmod(path, 0o600)
    except OSError as e:
        logger.warning(f"[Project] Failed to write primary sentinel: {e}")


async def _clone_or_update_one(
    projects_base: str,
    repo_dir: str,
    git_url: str,
    git_credentials: Optional[dict],
    agent_uid: int,
    agent_gid: int,
) -> str:
    """Materialize a single repo at `repo_dir`.

    Reuse existing working trees unchanged; otherwise clone fresh (fatal on
    failure so the caller can fail the action). Credentials are assumed already
    installed in the agent HOME; the token is embedded only in the initial clone
    URL and then stripped from `.git/config`."""
    _ensure_project_parents(projects_base, repo_dir, agent_uid, agent_gid)
    if os.path.isdir(os.path.join(repo_dir, ".git")):
        # A working copy belongs to the agent: preparing its context must never
        # reset its branch, index, uncommitted changes or local commits.
        await asyncio.to_thread(_ensure_repo_ownership, repo_dir, agent_uid, agent_gid)
        return repo_dir

    # Clone path — fresh materialization.
    if os.path.exists(repo_dir) and os.listdir(repo_dir):
        raise RuntimeError(f"Refusing to replace non-empty workspace: {repo_dir}")

    ssh_cmd = "ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10"
    env = {**os.environ, "GIT_SSH_COMMAND": ssh_cmd, "GIT_TERMINAL_PROMPT": "0"}
    clone_url = git_url
    if git_credentials and git_credentials.get("token"):
        auth_url = _authenticated_https_url(git_url, git_credentials)
        if auth_url:
            clone_url = auth_url

    proc = await asyncio.create_subprocess_exec(
        "git", "clone", clone_url, repo_dir,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, env=env,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=120)
    except asyncio.TimeoutError:
        proc.kill()
        raise RuntimeError(f"git clone {git_url} timed out after 120s")
    if proc.returncode != 0:
        err_msg = stderr.decode("utf-8", errors="replace").strip()
        # Never echo the token back to the API/log.
        if git_credentials and git_credentials.get("token"):
            err_msg = err_msg.replace(git_credentials["token"], "***")
        raise RuntimeError(f"git clone failed (exit={proc.returncode}): {err_msg or '<no stderr>'}")

    # Reset the remote URL so the embedded token (if any) doesn't end up in
    # `.git/config`. The credential helper installed in HOME takes over.
    if clone_url != git_url:
        public_url = _ssh_to_https(git_url) or git_url
        p = await asyncio.create_subprocess_exec(
            "git", "remote", "set-url", "origin", public_url, cwd=repo_dir,
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        await p.wait()

    git_name = os.getenv("GIT_USER_NAME", "PulsarTeam")
    git_email = os.getenv("GIT_USER_EMAIL", "agent@pulsarteam.local")
    for config_cmd in [
        ["git", "config", "user.name", git_name],
        ["git", "config", "user.email", git_email],
    ]:
        p = await asyncio.create_subprocess_exec(*config_cmd, cwd=repo_dir)
        await p.wait()

    # Hand the freshly cloned tree to the agent UID so the dropped CLI can use it.
    await asyncio.to_thread(_ensure_repo_ownership, repo_dir, agent_uid, agent_gid, cloned=True)
    return repo_dir


async def _close_project_terminal(agent_id: str) -> None:
    # Local import avoids coupling user provisioning to PTY initialization.
    import pty_session
    await pty_session.close_session(agent_id)


async def ensure_agent_project(
    agent_id: str,
    project: Optional[str],
    git_url: Optional[str],
    git_credentials: Optional[dict] = None,
    secondary_repos: Optional[list] = None,
) -> Optional[str]:
    """Clone or update a project repo (plus any secondary repos) for an agent.

    Each agent gets its own clone at DATA_DIR/agents/<username>/projects/<project>.
    `secondary_repos` is a list of {full_name, git_url} cloned alongside the
    primary; archived working copies are preserved, and the primary is cwd.

    When `git_credentials` is provided (typically resolved by the API from the
    GitHub plugin connected to the agent or its board), the token is installed
    in the agent's HOME via `~/.git-credentials` + credential.helper=store so
    `git push/pull` from the LLM agent works against every connected repo.

    Calls are serialized per `agent_id` via an asyncio.Lock so concurrent
    requests cannot race on the same working tree or terminal transition.
    A short TTL also short-circuits repeated preparation
    when the previous successful ensure happened just a few seconds ago.
    """
    async with _get_project_lock(agent_id):
        return await _ensure_agent_project_locked(agent_id, project, git_url, git_credentials, secondary_repos)


async def _ensure_agent_project_locked(
    agent_id: str,
    project: Optional[str],
    git_url: Optional[str],
    git_credentials: Optional[dict] = None,
    secondary_repos: Optional[list] = None,
) -> Optional[str]:
    username = _sanitize_agent_id(agent_id)
    agent_data_dir = os.path.join(DATA_DIR, "agents", username)
    projects_base = os.path.join(agent_data_dir, "projects")

    def project_path(name: str) -> str:
        # Never repair through an agent-controlled link into a different HOME.
        path = Path(projects_base, name)
        if (os.path.isabs(name) or ".." in path.parts or path == Path(projects_base)
                or path.resolve() != path.absolute() or (path / ".git").is_symlink()):
            raise RuntimeError(f"Unsafe project path: {path}")
        return str(path)

    project_dir = project_path(project) if project else None
    if project and not git_url:
        raise ValueError("git_url is required when project is set")
    previous_project_dir = get_agent_project_dir(agent_id)
    cached_user = _agent_users.get(agent_id)
    if not cached_user or cached_user.get("uid") is None or cached_user.get("gid") is None or not cached_user.get("home"):
        raise RuntimeError(
            "Agent user is not initialized; call ensure_agent_user(agent_id, owner_id=...) before ensure_agent_project"
        )
    agent_uid = cached_user["uid"]
    agent_gid = cached_user["gid"]
    await install_agent_git_credentials(agent_id, git_credentials, host_hint=_credential_host(git_url or ""))

    if not project:
        os.makedirs(projects_base, exist_ok=True)
        if previous_project_dir is not None:
            await _close_project_terminal(agent_id)
        _write_primary_sentinel(projects_base, "", agent_uid, agent_gid)
        _agent_projects.pop(agent_id, None)
        return None

    # Resolve the secondary repo working dirs alongside the primary.
    secondary_repos = secondary_repos or []
    secondary_dirs: list[tuple[str, str]] = []
    for sr in secondary_repos:
        fn = (sr or {}).get("full_name")
        url = (sr or {}).get("git_url")
        if fn and url:
            secondary_dirs.append((project_path(fn), url))

    def _all_repos_present() -> bool:
        if not os.path.isdir(os.path.join(project_dir, ".git")):
            return False
        return all(os.path.isdir(os.path.join(d, ".git")) for d, _ in secondary_dirs)

    cached = _agent_projects.get(agent_id)
    # TTL fast path: same primary, ALL repos (primary + secondaries) present,
    # and refreshed very recently. If a secondary is missing, fall through so
    # it gets cloned.
    owner = (agent_uid, agent_gid)
    secondaries = {directory for directory, _ in secondary_dirs}
    if (cached and cached.get("project") == project and cached.get("owner") == owner
            and cached.get("secondaries") == secondaries and _all_repos_present()):
        last = cached.get("updated_at", 0.0)
        if (time.monotonic() - last) < _PROJECT_REFRESH_TTL_SECONDS:
            return project_dir

    os.makedirs(projects_base, exist_ok=True)
    # Hand `projects/` to the agent UID so chdir into <project> succeeds after
    # the CLI subprocess drops privileges (libuv chdirs *after* preexec_fn).
    try:
        os.chown(projects_base, agent_uid, agent_gid)
        os.chmod(projects_base, 0o700)
    except OSError as e:
        logger.warning(f"[Project] chown {projects_base} -> uid={agent_uid} failed: {e}")

    # Establish an authoritative selection before cloning: a failed first
    # preparation must not let filesystem discovery select a partial checkout.
    if not os.path.exists(os.path.join(projects_base, _PRIMARY_SENTINEL)):
        previous = os.path.relpath(previous_project_dir, projects_base) if previous_project_dir else ""
        _write_primary_sentinel(projects_base, previous, agent_uid, agent_gid)

    # Keep previous working copies so returning to a repo preserves unfinished
    # work. The primary sentinel, rather than deletion, selects the active repo.
    await _clone_or_update_one(projects_base, project_dir, git_url, git_credentials, agent_uid, agent_gid)
    for sec_dir, sec_url in secondary_dirs:
        await _clone_or_update_one(projects_base, sec_dir, sec_url, git_credentials, agent_uid, agent_gid)

    # Record the primary (sentinel + cache written LAST, pointing at the primary)
    # so `get_agent_project_dir` resolves the working dir deterministically even
    # with several `.git` trees under `projects/`.
    if previous_project_dir != project_dir:
        await _close_project_terminal(agent_id)
    _write_primary_sentinel(projects_base, project, agent_uid, agent_gid)
    _agent_projects[agent_id] = {
        "project": project, "path": project_dir, "owner": owner,
        "secondaries": secondaries, "updated_at": time.monotonic(),
    }
    logger.info(
        f"[Project] Ready {project} (+{len(secondary_dirs)} secondary) for agent {agent_id[:12]} at {project_dir}"
    )
    return project_dir
