"""
Runner Service — Interactive terminal endpoints.

Exposes a shared-PTY WebSocket for backends that support a real CLI TUI
(claude-code, codex, opencode, openclaw). One agent = one subprocess + one
PTY, attached by any number of concurrent WebSocket clients. The chat-style
`/v1/chat/completions` endpoint is intentionally NOT used for these runners
in interactive mode anymore — the frontend points its terminal pane at the
WebSocket below and the user sees / drives the real CLI.

Routes:
    GET    /terminal/sessions                   — list active sessions
    GET    /terminal/sessions/{agent_id}        — status of one session
    GET    /terminal/sessions/{agent_id}/output — this execution's CLI output
    DELETE /terminal/sessions/{agent_id}        — kill a session
    POST   /terminal/sessions/{agent_id}/input  — paste task prompt into TUI
    POST   /terminal/sessions/{agent_id}/interrupt — abort active TUI run
    WS     /ws/terminal/{agent_id}              — attach to / create a session

The WS protocol is bidirectional binary + small JSON control frames:
    server → client : binary frames (raw PTY output bytes)
                      OR text frames: {type: "reset"} | {type: "size", cols,
                      rows} (the authoritative shared grid, sent on attach and
                      after every resize) | {type: "exit"|"error", ...}
                      | {type: "oauth_callback_result", ok, message}
    client → server : binary frames (raw keystrokes to write into the PTY)
                      OR text frames carrying JSON {type: "resize", cols, rows}
                      (a claim: latest wins) | {type: "refresh"}
                      | {type: "oauth_callback", url} (a pasted loopback
                      sign-in callback, see oauth_callback_relay)

Authentication mirrors the rest of the service: the caller (team-api proxy)
supplies the shared `CODER_API_KEY` via the `Authorization: Bearer …` header.

`?api_key=` on the WS handshake is still accepted so an older team-api can
talk to a current runner, but it is deprecated and callers must not use it:
uvicorn logs the handshake target verbatim, which published the shared key to
the container log. Such lines are scrubbed by log_redaction, installed from
config.py — the query parameter is a defused leak, not a supported channel.
"""
from __future__ import annotations

import json
import os
import asyncio
from typing import Optional

from fastapi import APIRouter, HTTPException, Header, Query, WebSocket, WebSocketDisconnect, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from config import API_KEY, logger
from backends import BACKEND
import oauth_callback_relay
import pty_session


router = APIRouter()


class TerminalInputRequest(BaseModel):
    input: str = Field(..., min_length=1)
    submit: bool = True
    bracketed_paste: bool = True
    cols: int = 120
    rows: int = 40


def _check_api_key(header: Optional[str], qs_key: Optional[str]) -> None:
    presented = None
    if header and header.lower().startswith("bearer "):
        presented = header.split(" ", 1)[1].strip()
    elif header:
        presented = header.strip()
    if not presented and qs_key:
        presented = qs_key
    if not presented or presented != API_KEY:
        raise HTTPException(status_code=401, detail="Invalid API key")


def _maybe_set_permissions(agent_id: Optional[str], header: Optional[str]) -> None:
    if agent_id and header:
        try:
            permissions = json.loads(header)
            if isinstance(permissions, dict):
                BACKEND.set_agent_permissions(agent_id, permissions)
        except (json.JSONDecodeError, TypeError):
            pass


def _maybe_set_llm_config(agent_id: Optional[str], header: Optional[str]) -> bool:
    if agent_id and header:
        try:
            cfg = json.loads(header)
            if isinstance(cfg, dict):
                previous = getattr(BACKEND, "_llm_configs", {}).get(agent_id)
                BACKEND.set_agent_llm_config(agent_id, cfg)
                return previous != cfg
            if cfg is None:
                previous = getattr(BACKEND, "_llm_configs", {}).get(agent_id)
                BACKEND.set_agent_llm_config(agent_id, None)
                return previous is not None
        except (json.JSONDecodeError, TypeError):
            pass
    return False


def _llm_config_fingerprint(header: Optional[str]) -> Optional[str]:
    if not header:
        return None
    try:
        return json.dumps(json.loads(header), sort_keys=True, separators=(",", ":"))
    except (json.JSONDecodeError, TypeError):
        return header.strip() or None


def _effort_from_config(header: Optional[str]) -> Optional[str]:
    try:
        config = json.loads(header) if header else None
        return config.get("reasoningEffort") if isinstance(config, dict) else None
    except (ValueError, TypeError):
        return None


@router.get("/terminal/sessions")
def list_terminal_sessions(authorization: Optional[str] = Header(None)) -> JSONResponse:
    _check_api_key(authorization, None)
    return JSONResponse({"sessions": pty_session.list_sessions()})


@router.get("/terminal/sessions/{agent_id}")
def get_terminal_session(agent_id: str, authorization: Optional[str] = Header(None)) -> JSONResponse:
    _check_api_key(authorization, None)
    session = pty_session.get_session(agent_id)
    if session is None:
        raise HTTPException(status_code=404, detail="No session for that agent")
    return JSONResponse(session.status())


@router.get("/terminal/sessions/{agent_id}/output")
def get_terminal_output(agent_id: str, authorization: Optional[str] = Header(None)) -> JSONResponse:
    """Safe history diagnostic; a shared pane does not prove task provenance.

    Raw terminal text stays in the interactive terminal. Structured completion
    notes are stored separately by the API (see PtySession.history_output).
    """
    _check_api_key(authorization, None)
    session = pty_session.get_session(agent_id)
    if session is None:
        raise HTTPException(status_code=404, detail="No session for that agent")
    return JSONResponse({"output": session.history_output()})


@router.delete("/terminal/sessions/{agent_id}")
async def delete_terminal_session(agent_id: str, authorization: Optional[str] = Header(None)) -> JSONResponse:
    _check_api_key(authorization, None)
    closed = await pty_session.close_session(agent_id)
    return JSONResponse({"closed": closed})


@router.post("/terminal/sessions/{agent_id}/interrupt")
async def interrupt_terminal_session(agent_id: str, authorization: Optional[str] = Header(None)) -> JSONResponse:
    _check_api_key(authorization, None)
    if not getattr(BACKEND, "supports_interactive_terminal", False):
        raise HTTPException(
            status_code=501,
            detail=f"Backend {BACKEND.name} does not support interactive terminals",
        )
    result = await pty_session.interrupt_session(agent_id)
    return JSONResponse(result)


@router.post("/terminal/sessions/{agent_id}/input")
async def send_terminal_input(
    agent_id: str,
    request: TerminalInputRequest,
    authorization: Optional[str] = Header(None),
    x_owner_id: Optional[str] = Header(None),
    x_agent_permissions: Optional[str] = Header(None),
    x_llm_config: Optional[str] = Header(None),
) -> JSONResponse:
    """Inject a real prompt into the backend TUI.

    This is reserved for workflow execute actions: when the API has selected
    an idle CLI runner, it pastes the task instruction into the actual
    terminal input instead of mirroring synthetic text into scrollback.
    """
    _check_api_key(authorization, None)
    if not getattr(BACKEND, "supports_interactive_terminal", False):
        raise HTTPException(
            status_code=501,
            detail=f"Backend {BACKEND.name} does not support interactive terminals",
        )

    _maybe_set_permissions(agent_id, x_agent_permissions)
    existing = pty_session.get_session(agent_id)
    session_was_alive = bool(existing and existing.is_alive())
    effort_changed = bool(
        session_was_alive
        and x_llm_config is not None
        and _effort_from_config(existing.config_fingerprint) != _effort_from_config(x_llm_config)
    )
    if session_was_alive and not effort_changed:
        # Preserve the terminal's model/auth choices. An explicit effort change
        # needs a fresh CLI process so the next task receives its own setting.
        config_fingerprint = existing.config_fingerprint
    else:
        _maybe_set_llm_config(agent_id, x_llm_config)
        config_fingerprint = _llm_config_fingerprint(x_llm_config)
        if effort_changed:
            session_was_alive = False

    async def factory() -> dict:
        return await BACKEND.prepare_interactive(agent_id=agent_id, owner_id=x_owner_id)

    session = await pty_session.get_or_create_session(
        agent_id=agent_id,
        factory=factory,
        cols=request.cols,
        rows=request.rows,
        config_fingerprint=config_fingerprint,
    )

    # Record the initial observation for a safe history diagnostic, including
    # auth-preflight refusals. This observation does not establish provenance:
    # history_output must still withhold all raw text from the shared pane.
    session.begin_history_capture()

    # Auth preflight: a logged-out CLI (claude-code with no usable token) sits
    # at a `/login` screen and silently swallows the pasted prompt, then goes
    # quiet — which the workflow misreads as "task done". Verify the backend
    # can actually run the task BEFORE pasting; if not, latch the error onto
    # the session (the API's status probe reads it and fails the task) and skip
    # the inject entirely. The session stays up so the user can still attach
    # and run /login in the terminal. We don't clear a stale error here — only
    # an authenticated preflight below resets it — so a still-broken login
    # isn't masked by the per-injection clear.
    preflight = getattr(BACKEND, "interactive_preflight_auth", None)
    if preflight is not None:
        try:
            auth_err = await preflight(agent_id, x_owner_id)
        except Exception as e:
            logger.warning(f"[Terminal] Auth preflight raised for agent {agent_id}: {e}", exc_info=True)
            auth_err = None
        if auth_err:
            session.set_auth_error(auth_err)
            logger.warning(
                f"[Terminal] Refusing task injection for agent {agent_id} — "
                f"not authenticated: {auth_err}"
            )
            return JSONResponse({
                "status": "auth_required",
                "alive": session.is_alive(),
                "auth_error": session.auth_error,
            })

    # The session owns readiness, serialization and Stop cancellation, so an
    # interrupt while waiting cannot be followed by a stale task submission.
    ready_timeout = float(os.getenv(
        "TERMINAL_INPUT_READY_TIMEOUT_SEC",
        "45" if not session_was_alive else "30",
    ))
    try:
        await session.send_input(
            request.input, bracketed_paste=request.bracketed_paste,
            submit=request.submit, ready_timeout=ready_timeout,
        )
    except (InterruptedError, TimeoutError) as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    except OSError as e:
        raise HTTPException(status_code=503, detail=str(e)) from e
    return JSONResponse({"status": "success", "alive": session.is_alive()})


# Strong refs to in-flight OAuth callback relays (asyncio only keeps weak
# ones). Module-level so a relay outlives the WebSocket that started it: the
# login completes either way, only the result frame is lost.
_relay_tasks: set[asyncio.Task] = set()


async def _relay_oauth_callback(agent_id: str, owner_id: Optional[str], url, push) -> None:
    """Replay a pasted OAuth callback URL into the CLI's loopback listener and
    report the outcome to the viewer that pasted it."""
    result = await oauth_callback_relay.relay_callback(url if isinstance(url, str) else "")
    if result["ok"]:
        logger.info(f"[Terminal] Relayed an OAuth callback into the CLI for agent {agent_id}")
        # The user just signed in on purpose: let the backend store the fresh
        # credentials as authoritative (the creds watcher only ever moves the
        # store forward, which a re-login after a revocation may not be).
        hook = getattr(BACKEND, "after_terminal_login", None)
        if hook is not None:
            try:
                await hook(agent_id, owner_id)
            except Exception as e:
                logger.warning(f"[Terminal] after_terminal_login failed for agent {agent_id}: {e}", exc_info=True)
    else:
        logger.warning(f"[Terminal] OAuth callback relay failed for agent {agent_id}: {result['message']}")
    try:
        await push({"type": "oauth_callback_result", **result})
    except pty_session.CLIENT_GONE:
        pass  # viewer gone; the login itself is unaffected


@router.websocket("/ws/terminal/{agent_id}")
async def ws_terminal(
    websocket: WebSocket,
    agent_id: str,
    api_key: Optional[str] = Query(None),
    owner_id: Optional[str] = Query(None),
    cols: int = Query(120),
    rows: int = Query(40),
):
    """Attach a WebSocket client to the (shared) PTY session for `agent_id`.

    If no session exists yet for this agent_id, spawn one using the backend's
    `prepare_interactive` recipe. Otherwise replay the scrollback and join.

    Disconnection (client side OR PTY EOF) just detaches this client — the
    session lives on for other connected admins until either the subprocess
    exits or the idle timeout in pty_session.IDLE_TIMEOUT_SEC kicks in.
    """
    # Authenticate on the handshake. The team-api proxy is the only caller and
    # dials server-side, so it presents the key on the Authorization header.
    # The `?api_key=` query parameter stays accepted for older proxies only —
    # it ends up in uvicorn's handshake log line (scrubbed by log_redaction,
    # but still the wrong place for a credential).
    auth_header = websocket.headers.get("authorization")
    try:
        _check_api_key(auth_header, api_key)
    except HTTPException:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return

    if not getattr(BACKEND, "supports_interactive_terminal", False):
        await websocket.close(code=status.WS_1003_UNSUPPORTED_DATA,
                              reason=f"Backend {BACKEND.name} does not support interactive terminals")
        return

    await websocket.accept()
    _maybe_set_permissions(agent_id, websocket.headers.get("x-agent-permissions"))
    x_llm_config = websocket.headers.get("x-llm-config")
    existing = pty_session.get_session(agent_id)
    if existing and existing.is_alive():
        # Attaching a browser must never kill a task that was just injected by
        # POST /terminal/sessions/:id/input. The running CLI owns its config
        # until an explicit terminal reset/reload starts a new process.
        config_fingerprint = existing.config_fingerprint
    else:
        _maybe_set_llm_config(agent_id, x_llm_config)
        config_fingerprint = _llm_config_fingerprint(x_llm_config)

    async def factory() -> dict:
        # Per-spawn provisioning (agent HOME, token hydration, project clone,
        # env, preexec_fn for the per-agent UID drop). Each backend that
        # supports interactive mode implements this in its prepare_interactive.
        return await BACKEND.prepare_interactive(agent_id=agent_id, owner_id=owner_id)

    try:
        session = await pty_session.get_or_create_session(
            agent_id=agent_id, factory=factory, cols=cols, rows=rows,
            config_fingerprint=config_fingerprint,
        )
    except NotImplementedError as e:
        await websocket.send_text(json.dumps({"type": "error", "message": str(e)}))
        await websocket.close(code=status.WS_1003_UNSUPPORTED_DATA)
        return
    except Exception as e:
        logger.exception(f"[Terminal] Failed to start session for agent {agent_id}")
        await websocket.send_text(json.dumps({"type": "error", "message": f"Failed to start session: {e}"}))
        await websocket.close(code=status.WS_1011_INTERNAL_ERROR)
        return

    # Adopt this client's geometry up front so the shared PTY matches the
    # browser terminal that just attached. A PTY has one canonical size, so the
    # latest active terminal wins, like an SSH session resized from its client.
    if cols != session.cols or rows != session.rows:
        await session.resize(cols, rows)

    async def push_bytes_to_client(data: bytes) -> None:
        # A zero-length payload is the convention used by PtySession to
        # tell us the subprocess just exited — close the socket politely.
        if not data:
            try:
                await websocket.send_text(json.dumps({
                    "type": "exit",
                    "code": session.exit_code,
                    "tail": session.tail_text(2048),
                }))
            finally:
                try:
                    await websocket.close()
                except pty_session.CLIENT_GONE:
                    pass
            return
        await websocket.send_bytes(data)

    async def push_control_to_client(frame: dict) -> None:
        await websocket.send_text(json.dumps(frame))

    label = f"ws@{websocket.client.host}:{websocket.client.port}" if websocket.client else "ws"
    await websocket.send_text(json.dumps({"type": "reset"}))
    # The grid in force BEFORE any byte: the viewer sizes its xterm to it, so
    # history and the repaint below wrap exactly as the CLI drew them.
    await push_control_to_client(session.size_frame())
    await pty_session.replay_terminal_transcript(agent_id, push_bytes_to_client)
    # Seed this viewer's scrollback with the session's tmux history (only this
    # viewer: the others already hold it). attach() then repaints the screen.
    history = await asyncio.to_thread(session.history_snapshot)
    if history:
        await push_bytes_to_client(history)
    client_id = await session.attach(
        push_bytes_to_client, label=label, on_control=push_control_to_client,
    )

    try:
        while True:
            msg = await websocket.receive()
            # WS messages can be binary, text, or a close envelope.
            if msg.get("type") == "websocket.disconnect":
                break
            if "bytes" in msg and msg["bytes"] is not None:
                try:
                    delivered = await session.write(msg["bytes"])
                except InterruptedError:
                    delivered = False
                if not delivered:
                    # The PTY may already have accepted a prefix. Never replay
                    # it or let a queued Enter submit a truncated command.
                    await push_control_to_client({
                        "type": "error",
                        "reason": "input_incomplete",
                        "message": "Terminal input incomplete. Check the line before continuing.",
                    })
                    break
            elif "text" in msg and msg["text"] is not None:
                # Control frames (resize, refresh) piggy-back on text messages;
                # keystrokes only ever arrive as binary frames. Unparseable
                # text frames are ignored.
                try:
                    ctrl = json.loads(msg["text"])
                except ValueError:
                    continue
                ctype = ctrl.get("type") if isinstance(ctrl, dict) else None
                if ctype == "resize":
                    try:
                        c = int(ctrl.get("cols", session.cols))
                        r = int(ctrl.get("rows", session.rows))
                    except (TypeError, ValueError):
                        continue
                    await session.resize(c, r)
                elif ctype == "refresh":
                    # Client asks for an immediate repaint of the current screen
                    # (e.g. it just attached and wants live state now, not on the
                    # next output). tmux re-emits the authoritative screen.
                    await session.request_repaint()
                elif ctype == "oauth_callback":
                    # The user pasted the dead 127.0.0.1:1455 page their browser
                    # landed on after signing in (see oauth_callback_relay). Off
                    # the loop: the CLI's code exchange can take seconds, and
                    # keystrokes must keep flowing meanwhile.
                    task = asyncio.create_task(_relay_oauth_callback(
                        agent_id, owner_id, ctrl.get("url"), push_control_to_client,
                    ))
                    _relay_tasks.add(task)
                    task.add_done_callback(_relay_tasks.discard)
                # Unknown control frames are ignored on purpose — keeps the
                # protocol forward-compatible.
    except WebSocketDisconnect:
        pass
    except Exception as e:
        logger.warning(f"[Terminal] ws_terminal loop error for {agent_id}: {e}", exc_info=True)
    finally:
        await session.detach(client_id)
        try:
            await websocket.close()
        except pty_session.CLIENT_GONE:
            pass
