"""Revalidate GitHub authorization before every CLI spawn, failing closed.

The API is the authority for plugin attachment and scoped credentials. A stale
HOME or an unavailable API must never silently grant GitHub access.
"""
from typing import Optional

import httpx

from agent_user import _install_git_credentials, clear_github_credentials
from .runner_mcp_config import _API_BASE, _API_KEY, _resolve_home


def configure_github_credentials(agent_user: Optional[dict], agent_id: Optional[str]) -> None:
    if not agent_user or not agent_id:
        return
    home, uid, gid = _resolve_home(agent_user, agent_id)
    if not home or uid is None or gid is None:
        return
    data = None
    if _API_KEY:
        try:
            response = httpx.get(
                f"{_API_BASE}/api/internal/runner-github/agents/{agent_id}",
                headers={"X-Api-Key": _API_KEY}, timeout=10.0,
            )
            if response.status_code == 200:
                data = response.json()
        except (httpx.HTTPError, ValueError):
            pass
    if isinstance(data, dict) and data.get("configured") is True and isinstance(data.get("token"), str) and data["token"]:
        _install_git_credentials(home, uid, gid, "https://github.com/", {
            "token": data["token"], "username": data.get("login") or "x-access-token",
        })
    else:
        clear_github_credentials(home)
