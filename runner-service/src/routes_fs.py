"""
Runner Service — native file API (ADR sandbox-agentic-loop, lot 4 §13).

    POST /fs/read   {path, encoding?: "utf-8"|"base64", max_bytes?}
    POST /fs/write  {path, content, encoding?, append?}
    POST /fs/edit   {path, old_string, new_string, replace_all?}
    POST /fs/list   {path?, limit?, all?}
    POST /fs/glob   {pattern, path?, limit?, include_dirs?}
    POST /fs/grep   {query, include?, path?, regex?, case_sensitive?, max_results?}

Replaces the `sh` command strings the API used to build (`cat '…'`,
`echo b64 | base64 -d > '…'`, `ls -1F … | head`, `grep -r …`). Each call runs
``fs_ops.py`` in a subprocess dropped to the agent's UID, confined to the
agent's primary project directory (see the module docstring of fs_ops.py).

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
from pydantic import BaseModel

from config import logger
from security import extract_api_key, verify_api_key
from agent_user import ensure_agent_user, get_agent_project_dir
from command_security import sanitize_env
from backends.claude_token_store import get_subprocess_kwargs

router = APIRouter()

#: Advertised in GET /health `capabilities`; bump on breaking changes.
FS_CAPABILITY = "fs/v1"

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


class FsReadRequest(BaseModel):
    path: str
    encoding: str = "utf-8"
    max_bytes: Optional[int] = None


class FsWriteRequest(BaseModel):
    path: str
    content: str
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


class FsGrepRequest(BaseModel):
    query: str
    include: str = "*"
    path: str = "."
    regex: bool = True
    case_sensitive: bool = False
    max_results: int = 50


def _error(code: str, message: str) -> JSONResponse:
    return JSONResponse(
        status_code=_HTTP_STATUS.get(code, 500),
        content={"ok": False, "error": {"code": code, "message": message}},
    )


def _restricted_paths(header: Optional[str], agent_id: Optional[str] = None) -> list:
    """`filesystem.restrictedPaths`, resolved like /exec-shell does (header
    first, then the permissions the backend cached for this agent)."""
    from routes_api import _resolve_permissions  # lazy: routes_api imports us
    perms = _resolve_permissions(agent_id, header)
    fs = (perms or {}).get("filesystem") if isinstance(perms, dict) else None
    paths = (fs or {}).get("restrictedPaths") if isinstance(fs, dict) else None
    return [p for p in paths if isinstance(p, str)] if isinstance(paths, list) else []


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
    agent_user = await ensure_agent_user(x_agent_id, owner_id=x_owner_id)
    root = get_agent_project_dir(x_agent_id)
    if not root or not os.path.isdir(root):
        return _error("NO_WORKSPACE", "agent has no project workspace")
    result = await run_fs_helper(
        {"op": op, "root": root, "restricted": _restricted_paths(x_agent_permissions, x_agent_id),
         "args": args},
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
    ("write", FsWriteRequest),
    ("edit", FsEditRequest),
    ("list", FsListRequest),
    ("glob", FsGlobRequest),
    ("grep", FsGrepRequest),
):
    _route(_op, _model)
