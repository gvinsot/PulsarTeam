"""
Runner Service — native file API (ADR sandbox-agentic-loop, lot 4 §13).

    POST /fs/read   {path, encoding?: "utf-8"|"base64", max_bytes?, start_line?, end_line?}
    POST /fs/read-many {reads: [{path, start_line?, end_line?}, ...]}
    POST /fs/write  {path, content, encoding?, append?}
    POST /fs/edit   {path, old_string, new_string, replace_all?}
    POST /fs/list   {path?, limit?, all?}
    POST /fs/glob   {pattern, path?, limit?, include_dirs?, sort?: "name"|"mtime"}
    POST /fs/grep   {query, include?, path?, regex?, case_sensitive?, max_results?,
                     context_lines?, files_only?}

grep and glob use ripgrep when the image has it (.gitignore honoured), else a
Python walk; both always skip .git and node_modules.

Replaces the `sh` command strings the API used to build (`cat '…'`,
`echo b64 | base64 -d > '…'`, `ls -1F … | head`, `grep -r …`). Each call runs
``fs_ops.py`` in a subprocess dropped to the agent's UID, confined to the
agent's primary project directory (see the module docstring of fs_ops.py).

Permissions: ``filesystem.readAccess=false`` refuses read/read-many/list/glob/grep/edit,
``filesystem.writeAccess=false`` refuses write/edit (PERMISSION_DENIED), and
``filesystem.restrictedPaths`` is enforced by the helper (relative entries are
relative to the project root). ``execution.shellAccess=false`` does **not**
disable /fs/*: no shell is spawned, the helper only runs the fixed fs_ops.py
code, so it grants no more than the agent's file tools already imply.
Secondary repos and ``$HOME/task-files`` are outside the confinement root on
purpose; callers needing them use the shell path.

Responses: 200 ``{"ok": true, …}`` or a 4xx/5xx with
``{"ok": false, "error": {"code": <typed code>, "message": …}}``. The API
detects support through ``capabilities`` in ``GET /health`` (``FS_CAPABILITY``)
and otherwise falls back to its shell implementation.
"""

import asyncio
import json
import os
import sys
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, Header
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from config import logger
from fs_ops import MAX_BATCH_READS
from security import extract_api_key, verify_api_key
from agent_user import ensure_agent_user, get_agent_project_dir
from command_security import sanitize_env
from backends.claude_token_store import get_subprocess_kwargs

router = APIRouter()

#: Advertised in GET /health `capabilities`; bump on breaking changes.
FS_CAPABILITY = "fs/v1"
FS_READ_LINES_CAPABILITY = "fs/read-lines/v1"

_HELPER_SOURCE = (Path(__file__).resolve().parent / "fs_ops.py").read_text(encoding="utf-8")
_HELPER_TIMEOUT_S = 60

_HTTP_STATUS = {
    "NOT_FOUND": 404,
    "IS_DIRECTORY": 409,
    "NOT_A_DIRECTORY": 409,
    "NO_WORKSPACE": 409,
    "TOO_LARGE": 413,
    "BINARY": 415,
    "NO_MATCH": 422,
    "AMBIGUOUS_MATCH": 422,
    "PATH_FORBIDDEN": 403,
    "PERMISSION_DENIED": 403,
    "INVALID_ARGUMENT": 400,
    "IO_ERROR": 500,
}


class TextRead(BaseModel):
    path: str
    start_line: Optional[int] = None
    end_line: Optional[int] = None


class FsReadManyRequest(BaseModel):
    reads: list[TextRead] = Field(min_length=1, max_length=MAX_BATCH_READS)


class FsReadRequest(TextRead):
    encoding: str = "utf-8"
    max_bytes: Optional[int] = None


#: fs_ops.MAX_WRITE_BYTES (32 MiB) as base64, plus padding: reject oversized
#: bodies before they are copied into the helper's stdin.
_MAX_CONTENT_CHARS = (32 * 1024 * 1024 + 2) // 3 * 4


class FsWriteRequest(BaseModel):
    path: str = Field(max_length=4096)
    content: str = Field(max_length=_MAX_CONTENT_CHARS)
    encoding: str = "utf-8"
    append: bool = False


class FsEditRequest(BaseModel):
    path: str
    old_string: str
    new_string: str
    replace_all: bool = False


class FsListRequest(BaseModel):
    path: str = "."
    limit: int = 200
    all: bool = False


class FsGlobRequest(BaseModel):
    pattern: str
    path: str = "."
    limit: int = 500
    include_dirs: bool = False
    sort: str = "name"


class FsGrepRequest(BaseModel):
    query: str
    include: str = "*"
    path: str = "."
    regex: bool = True
    case_sensitive: bool = False
    max_results: int = 50
    context_lines: int = 0
    files_only: bool = False


def _error(code: str, message: str) -> JSONResponse:
    return JSONResponse(
        status_code=_HTTP_STATUS.get(code, 500),
        content={"ok": False, "error": {"code": code, "message": message}},
    )


def _fs_permissions(header: Optional[str], agent_id: Optional[str] = None) -> dict:
    """The agent's `filesystem` permission block, resolved like /exec-shell
    does (header first, then the permissions the backend cached)."""
    from routes_api import _resolve_permissions  # lazy: routes_api imports us
    perms = _resolve_permissions(agent_id, header)
    fs = perms.get("filesystem") if isinstance(perms, dict) else None
    return fs if isinstance(fs, dict) else {}


def _restricted_paths(header: Optional[str], agent_id: Optional[str] = None) -> list:
    """`filesystem.restrictedPaths` (strings only)."""
    paths = _fs_permissions(header, agent_id).get("restrictedPaths")
    return [p for p in paths if isinstance(p, str)] if isinstance(paths, list) else []


#: Ops gated by `filesystem.readAccess` / `filesystem.writeAccess` (same
#: mapping as the Claude Code deny rules in backends/claude_code.py).
_READ_OPS = frozenset({"read", "read-many", "list", "glob", "grep"})
_WRITE_OPS = frozenset({"write", "edit"})


def _access_denied(op: str, fs_perms: dict) -> Optional[str]:
    if op in _READ_OPS and fs_perms.get("readAccess", True) is False:
        return "filesystem.readAccess is disabled for this agent"
    if op in _WRITE_OPS and fs_perms.get("writeAccess", True) is False:
        return "filesystem.writeAccess is disabled for this agent"
    # edit also reads the file it rewrites.
    if op == "edit" and fs_perms.get("readAccess", True) is False:
        return "filesystem.readAccess is disabled for this agent"
    return None


async def run_fs_helper(request: dict, subprocess_kwargs: dict, env: dict,
                        timeout: float = _HELPER_TIMEOUT_S) -> dict:
    """Run fs_ops.py (as the agent UID when kwargs drop privileges)."""
    proc = await asyncio.create_subprocess_exec(
        sys.executable, "-I", "-c", _HELPER_SOURCE,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=env,
        cwd="/",
        **subprocess_kwargs,
    )
    payload = json.dumps(request, ensure_ascii=False).encode("utf-8")
    try:
        out, err = await asyncio.wait_for(proc.communicate(payload), timeout=timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return {"ok": False, "error": {"code": "IO_ERROR",
                                       "message": f"fs helper timed out after {timeout}s"}}
    if proc.returncode != 0:
        msg = (err or b"").decode("utf-8", errors="replace").strip()[-500:]
        return {"ok": False, "error": {"code": "IO_ERROR",
                                       "message": msg or f"fs helper exited {proc.returncode}"}}
    return json.loads(out.decode("utf-8"))


async def _dispatch(op: str, args: dict[str, Any], x_api_key, authorization,
                    x_agent_id, x_owner_id, x_agent_permissions):
    verify_api_key(extract_api_key(x_api_key, authorization))
    if not x_agent_id:
        return _error("INVALID_ARGUMENT", "X-Agent-Id header required")
    fs_perms = _fs_permissions(x_agent_permissions, x_agent_id)
    denied = _access_denied(op, fs_perms)
    if denied:
        return _error("PERMISSION_DENIED", denied)
    agent_user = await ensure_agent_user(x_agent_id, owner_id=x_owner_id)
    root = get_agent_project_dir(x_agent_id)
    if not root or not os.path.isdir(root):
        return _error("NO_WORKSPACE", "agent has no project workspace")
    restricted = fs_perms.get("restrictedPaths")
    restricted = [p for p in restricted if isinstance(p, str)] if isinstance(restricted, list) else []
    result = await run_fs_helper(
        {"op": op, "root": root, "restricted": restricted, "args": args},
        get_subprocess_kwargs(agent_user),
        sanitize_env(os.environ, agent_user=agent_user),
    )
    if result.get("ok"):
        return result
    error = result.get("error") or {}
    code = error.get("code") or "IO_ERROR"
    if code in ("IO_ERROR", "PERMISSION_DENIED"):
        logger.warning(f"[fs] {op} failed for agent {x_agent_id[:8]}: {code}")
    return JSONResponse(status_code=_HTTP_STATUS.get(code, 500), content=result)


def _route(op: str, model: type[BaseModel]):
    async def handler(
        request: model,  # type: ignore[valid-type]
        x_api_key: Optional[str] = Header(None),
        authorization: Optional[str] = Header(None),
        x_agent_id: Optional[str] = Header(None),
        x_owner_id: Optional[str] = Header(None),
        x_agent_permissions: Optional[str] = Header(None),
    ):
        return await _dispatch(op, request.model_dump(), x_api_key, authorization,
                               x_agent_id, x_owner_id, x_agent_permissions)

    handler.__name__ = f"fs_{op}"
    router.add_api_route(f"/fs/{op}", handler, methods=["POST"], name=f"fs_{op}")


for _op, _model in (
    ("read", FsReadRequest),
    ("read-many", FsReadManyRequest),
    ("write", FsWriteRequest),
    ("edit", FsEditRequest),
    ("list", FsListRequest),
    ("glob", FsGlobRequest),
    ("grep", FsGrepRequest),
):
    _route(_op, _model)
