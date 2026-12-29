"""
Runner Service — background commands for the native `run_command` tool.

`run_command(background: true)` starts a shell command that outlives the HTTP
request (dev server, long test suite). The API then polls it with
`read_output(command_id, since)` and stops it with `kill(command_id)`.

Isolation is the same as /exec-shell: the caller (routes_api) resolves the
agent's UID, a sanitized environment and the cwd before calling `start()`.
This module adds two things of its own:

* every command runs in a NEW SESSION (`setsid`), so its process group can be
  signalled as a whole. `bash -c 'npm run dev'` forks node; killing bash alone
  would orphan node. The group also survives the leader: `sleep 600 &` makes
  bash exit at once while `sleep` keeps running in the group, so liveness and
  kill are tracked on the group, not just the leader pid.
* bounded resources: at most MAX_PER_AGENT live commands per agent, each killed
  after MAX_LIFETIME_S, output kept as a rolling MAX_BUFFER_BYTES window, and
  finished records forgotten after RETENTION_S. The API also kills every
  command of an agent when its task run ends (`kill_agent`).

A process that calls `setsid` itself (a daemonizing server) leaves the group and
escapes this tracking. Containment for that case is the per-agent UID and the
container limits, exactly as for anything the agent's PTY spawns.
"""

from __future__ import annotations

import asyncio
import os
import signal
import time
import uuid
from dataclasses import dataclass, field
from typing import Callable, Optional

from config import logger

MAX_PER_AGENT = int(os.environ.get("BG_COMMANDS_MAX_PER_AGENT", "5"))
MAX_LIFETIME_S = int(os.environ.get("BG_COMMANDS_MAX_LIFETIME_S", "3600"))
RETENTION_S = int(os.environ.get("BG_COMMANDS_RETENTION_S", "900"))
MAX_BUFFER_BYTES = 1024 * 1024
READ_CHUNK_MAX = 64 * 1024
REAP_INTERVAL_S = 15
KILL_GRACE_S = 3.0


@dataclass
class BackgroundCommand:
    id: str
    agent_id: str
    command: str
    cwd: str
    uid: Optional[int]
    proc: asyncio.subprocess.Process
    started_at: float = field(default_factory=time.time)
    ended_at: Optional[float] = None
    exit_code: Optional[int] = None
    killed: Optional[str] = None  # why it was killed: "user", "task_end", "max_lifetime", ...
    buffer: bytearray = field(default_factory=bytearray)
    total_bytes: int = 0
    reader: Optional[asyncio.Task] = None

    @property
    def pgid(self) -> int:
        # setsid() in the child makes it the leader of a group named after its pid.
        return self.proc.pid

    def append(self, chunk: bytes) -> None:
        self.buffer.extend(chunk)
        self.total_bytes += len(chunk)
        overflow = len(self.buffer) - MAX_BUFFER_BYTES
        if overflow > 0:
            del self.buffer[:overflow]

    @property
    def base_offset(self) -> int:
        return self.total_bytes - len(self.buffer)

    def leader_running(self) -> bool:
        return self.proc.returncode is None

    def alive(self) -> bool:
        """The leader or any process left in its group is still running."""
        return self.leader_running() or group_alive(self.pgid, self.uid)


_commands: dict[str, BackgroundCommand] = {}
_reaper: Optional[asyncio.Task] = None


class BackgroundCommandError(Exception):
    """A refusal the caller should report to the agent as-is."""


def group_alive(pgid: int, uid: Optional[int]) -> bool:
    """Is any process left in group `pgid` (owned by `uid` when known)?

    Scans /proc instead of `killpg(pgid, 0)`: once the leader exited, its pid
    may be reused, so the check also requires the agent's UID to rule out an
    unrelated process that happens to lead a group with the same id.
    """
    try:
        entries = os.listdir("/proc")
    except OSError:
        return False
    for entry in entries:
        if not entry.isdigit():
            continue
        try:
            with open(f"/proc/{entry}/stat", "rb") as fh:
                stat = fh.read().decode("utf-8", "replace")
            # Fields after the ")" of comm: state ppid pgrp ...
            rest = stat[stat.rfind(")") + 2:].split()
            if int(rest[2]) != pgid or rest[0] == "Z":
                continue
            if uid is not None and os.stat(f"/proc/{entry}").st_uid != uid:
                continue
            return True
        except (OSError, ValueError, IndexError):
            continue
    return False


def _with_new_session(preexec: Optional[Callable[[], None]]) -> Callable[[], None]:
    def _run() -> None:
        os.setsid()
        if preexec:
            preexec()
    return _run


def new_session_kwargs(subprocess_kwargs: dict) -> dict:
    """Popen kwargs that also put the child in its own session/process group.

    Composed into preexec_fn (setsid BEFORE the UID drop) rather than passed as
    `start_new_session`, which uvloop's subprocess_exec does not reliably honour.
    """
    kwargs = dict(subprocess_kwargs)
    kwargs["preexec_fn"] = _with_new_session(kwargs.get("preexec_fn"))
    return kwargs


def signal_group(pgid: int, sig: int) -> None:
    try:
        os.killpg(pgid, sig)
    except (ProcessLookupError, PermissionError):
        pass


async def terminate_group(proc: asyncio.subprocess.Process, uid: Optional[int] = None) -> None:
    """SIGTERM the whole group, then SIGKILL whatever is left after a grace period."""
    pgid = proc.pid
    signal_group(pgid, signal.SIGTERM)
    deadline = time.monotonic() + KILL_GRACE_S
    while time.monotonic() < deadline:
        if proc.returncode is None:
            try:
                await asyncio.wait_for(proc.wait(), timeout=0.2)
            except asyncio.TimeoutError:
                continue
        if not group_alive(pgid, uid):
            return
        await asyncio.sleep(0.1)
    signal_group(pgid, signal.SIGKILL)
    if proc.returncode is None:
        try:
            await asyncio.wait_for(proc.wait(), timeout=2)
        except asyncio.TimeoutError:
            pass


def _live_count(agent_id: str) -> int:
    return sum(1 for c in _commands.values() if c.agent_id == agent_id and c.alive())


async def _pump(cmd: BackgroundCommand) -> None:
    stream = cmd.proc.stdout
    try:
        if stream is not None:
            while True:
                chunk = await stream.read(4096)
                if not chunk:
                    break
                cmd.append(chunk)
    finally:
        await cmd.proc.wait()
        cmd.exit_code = cmd.proc.returncode
        cmd.ended_at = cmd.ended_at or time.time()


async def start(
    agent_id: str,
    command: str,
    cwd: str,
    env: dict,
    subprocess_kwargs: dict,
    uid: Optional[int],
) -> BackgroundCommand:
    if _live_count(agent_id) >= MAX_PER_AGENT:
        raise BackgroundCommandError(
            f"Too many background commands for this agent (max {MAX_PER_AGENT}). "
            "kill one with kill(command_id) first."
        )
    proc = await asyncio.create_subprocess_exec(
        "bash", "-c", command,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
        cwd=cwd,
        env=env,
        **new_session_kwargs(subprocess_kwargs),
    )
    cmd = BackgroundCommand(
        id=uuid.uuid4().hex[:16], agent_id=agent_id, command=command, cwd=cwd, uid=uid, proc=proc,
    )
    cmd.reader = asyncio.create_task(_pump(cmd))
    _commands[cmd.id] = cmd
    ensure_reaper()
    logger.info(f"[BgCmd] Started {cmd.id} pid={proc.pid} agent={agent_id[:12]}")
    return cmd


def get(agent_id: str, command_id: str) -> Optional[BackgroundCommand]:
    """The command, only if it belongs to `agent_id` (no cross-agent access)."""
    cmd = _commands.get(command_id)
    if cmd is None or cmd.agent_id != agent_id:
        return None
    return cmd


def status(cmd: BackgroundCommand) -> dict:
    running = cmd.alive()
    return {
        "command_id": cmd.id,
        "command": cmd.command,
        "state": "running" if running else "exited",
        # Leader exited but a child it left in the group (`cmd &`) still runs.
        "detached_children": running and not cmd.leader_running(),
        "exit_code": cmd.exit_code,
        "killed": cmd.killed,
        "started_at": cmd.started_at,
        "ended_at": cmd.ended_at,
        "runtime_s": round((cmd.ended_at or time.time()) - cmd.started_at, 1),
    }


def read(cmd: BackgroundCommand, since: int = 0, max_bytes: int = READ_CHUNK_MAX) -> dict:
    """Output from byte offset `since`; `next_offset` is the value for the next call."""
    since = max(0, since)
    max_bytes = max(1, min(max_bytes, READ_CHUNK_MAX))
    dropped = max(0, cmd.base_offset - since)
    start_at = max(since, cmd.base_offset)
    begin = start_at - cmd.base_offset
    chunk = bytes(cmd.buffer[begin:begin + max_bytes])
    next_offset = start_at + len(chunk)
    return {
        **status(cmd),
        "output": chunk.decode("utf-8", errors="replace"),
        "since": since,
        "next_offset": next_offset,
        "more": next_offset < cmd.total_bytes,
        "dropped_bytes": dropped,
    }


async def kill(cmd: BackgroundCommand, reason: str = "user") -> dict:
    if cmd.alive():
        cmd.killed = reason
        await terminate_group(cmd.proc, cmd.uid)
        cmd.ended_at = cmd.ended_at or time.time()
        logger.info(f"[BgCmd] Killed {cmd.id} ({reason}) agent={cmd.agent_id[:12]}")
    if cmd.reader is not None:
        try:
            await asyncio.wait_for(asyncio.shield(cmd.reader), timeout=2)
        except asyncio.TimeoutError:
            pass
        except Exception:
            logger.warning(f"[BgCmd] Output reader of {cmd.id} failed", exc_info=True)
    return status(cmd)


async def kill_agent(agent_id: str, reason: str = "task_end") -> int:
    """Kill every live background command of one agent. Returns how many were killed."""
    targets = [c for c in _commands.values() if c.agent_id == agent_id and c.alive()]
    await asyncio.gather(*(kill(c, reason) for c in targets), return_exceptions=True)
    return len(targets)


def list_agent(agent_id: str) -> list[dict]:
    return [status(c) for c in _commands.values() if c.agent_id == agent_id]


async def reap_once(now: Optional[float] = None) -> None:
    now = now or time.time()
    for cmd in list(_commands.values()):
        if cmd.alive():
            if now - cmd.started_at > MAX_LIFETIME_S:
                await kill(cmd, "max_lifetime")
        elif cmd.ended_at and now - cmd.ended_at > RETENTION_S:
            _commands.pop(cmd.id, None)


async def _reap_loop() -> None:
    while True:
        await asyncio.sleep(REAP_INTERVAL_S)
        try:
            await reap_once()
        except Exception as e:  # never let the reaper die
            logger.warning(f"[BgCmd] Reaper error: {e}", exc_info=True)


def ensure_reaper() -> None:
    global _reaper
    if _reaper is None or _reaper.done():
        _reaper = asyncio.get_running_loop().create_task(_reap_loop())


async def shutdown() -> None:
    """Kill everything (runner shutdown): no process survives its runner."""
    global _reaper
    if _reaper is not None:
        _reaper.cancel()
        _reaper = None
    await asyncio.gather(
        *(kill(c, "shutdown") for c in list(_commands.values()) if c.alive()),
        return_exceptions=True,
    )
