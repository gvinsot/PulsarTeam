"""Read/write native CLI login data as the agent UID (never as runner root).

The same split is used to keep credentials out of per-agent config backups.
Only local, fixed paths are opened. Server-supplied names are never paths.
"""

import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from dotenv.parser import parse_stream
import yaml

PATHS = {
    "vibe": (".vibe/.env", ".vibe/auth_mechanism.json", ".vibe/oidc_tokens.json"),
    "opencode": (".local/share/opencode/auth.json",),
    "hermes": (".hermes/.env", ".hermes/auth.json"),
    "gemini": (
        ".gemini/.env",
        ".gemini/oauth_creds.json",
        ".gemini/google_accounts.json",
        ".gemini/settings.json",
    ),
    "aider": (".env", ".aider.conf.yml"),
    "openclaw": (".openclaw/.env",),
}
# OpenClaw stores profiles alongside unrelated data in SQLite. Use its SDK to
# move only the profiles, never copy or edit the database itself.
OPENCLAW_DB = (
    ".openclaw/state/openclaw.sqlite",
    ".openclaw/agents/main/agent/openclaw-agent.sqlite",
)
_OPENCLAW = """
import {readFileSync} from 'node:fs';
import {ensureAuthProfileStoreForLocalUpdateAsync as load,
        updateAuthProfileStoreWithLock as save} from 'openclaw/plugin-sdk/provider-auth';
const input = readFileSync(0, 'utf8');
if (input) {
    const profiles = JSON.parse(input);
    if (!await save({updater: store => { store.profiles = profiles; return true; }})) {
        process.exit(1);
    }
} else {
    process.stdout.write(JSON.stringify((await load()).profiles));
}
"""


def _profiles(value=None):
    cli = Path(shutil.which("openclaw")).resolve()
    return subprocess.run(
        ["node", "--input-type=module", "-e", _OPENCLAW],
        cwd=cli.parent,
        input=value or "",
        text=True,
        capture_output=True,
        timeout=15,
        check=True,
    ).stdout


def split_file(name, raw, keys):
    """Return the private preferences and the portable authentication part."""
    if name == ".env":
        local, auth = [], []
        for binding in parse_stream(io.StringIO(raw)):
            if binding.error:
                raise ValueError("Invalid dotenv file")
            if binding.key in keys:
                if binding.value:
                    auth.append(binding.original.string.strip() + "\n")
            else:
                local.append(binding.original.string)
        return "".join(local), "".join(auth)
    if name == ".aider.conf.yml":
        cfg = yaml.safe_load(raw) or {}
        allowed = ("api-key", "openai-api-key", "anthropic-api-key")
        auth = {k: cfg.pop(k) for k in allowed if k in cfg}
        return (yaml.safe_dump(cfg) if auth else raw), json.dumps(auth) if auth else ""
    if name == "settings.json":
        cfg = json.loads(raw)
        auth = cfg.get("security", {}).get("auth", {})
        selected = cfg.get("__pulsarManagedAuthType", auth.get("selectedType"))
        auth.pop("selectedType", None)
        return json.dumps(cfg), selected or ""
    # Dedicated credential files. Never publish a partial JSON write.
    if raw:
        json.loads(raw)
    return "", raw


def _merge(name, local, auth, keys):
    if name == ".env":
        _, filtered = split_file(name, auth, keys)
        return local + ("\n" if local and not local.endswith("\n") else "") + filtered
    if name == ".aider.conf.yml":
        cfg = yaml.safe_load(local) or {}
        _, filtered = split_file(name, auth or "{}", keys)
        cfg.update(json.loads(filtered or "{}"))
        return yaml.safe_dump(cfg) if cfg else ""
    if name == "settings.json":
        cfg = json.loads(local or "{}")
        if auth:
            cfg.setdefault("security", {}).setdefault("auth", {})["selectedType"] = auth
        return json.dumps(cfg)
    return auth


def _write(path, text):
    if not text:
        path.unlink(missing_ok=True)
        return
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as tmp:
        tmp.write(text)
    os.replace(tmp.name, path)


def exchange(runner, keys, incoming=None):
    result = {}
    for rel in PATHS[runner]:
        path = Path.home() / rel
        try:
            if path.is_symlink() or (path.exists() and not path.is_file()):
                raise ValueError("Invalid credential path")
            raw = path.read_text()
        except FileNotFoundError:
            raw = ""
        if incoming is None and not raw and path.exists() and path.suffix == ".json":
            # A CLI may truncate in place before writing its refreshed token.
            raise ValueError("Incomplete credential file")
        local, auth = split_file(path.name, raw, keys) if raw else ("", "")
        if incoming is not None:
            desired = incoming.get(path.name, "")
            if desired != auth:
                _write(path, _merge(path.name, local, desired, keys))
                auth = desired
        if auth:
            result[path.name] = auth
    if runner == "openclaw":
        desired = (incoming or {}).get("profiles")
        if desired or any((Path.home() / p).exists() for p in OPENCLAW_DB):
            profiles = json.loads(_profiles())
            if incoming is not None and profiles != json.loads(desired or "{}"):
                _profiles(desired or "{}")
                profiles = json.loads(desired or "{}")
            if profiles:
                result["profiles"] = json.dumps(profiles, sort_keys=True)
    return result


if __name__ == "__main__":
    os.umask(0o077)
    print(json.dumps(exchange(**json.load(sys.stdin))))
