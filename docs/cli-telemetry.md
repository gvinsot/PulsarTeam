# Runner CLI telemetry

Every agent CLI runs with its telemetry off. Read this before you add a CLI to
the runner, or when a release changes a CLI's telemetry settings.

| CLI | What turns it off | Where it is set |
| --- | --- | --- |
| Claude Code | `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING` | environment |
| Codex | `analytics.enabled = false` (also stops its built-in metrics exporter) | managed block of `~/.codex/config.toml` |
| Vibe | `VIBE_ENABLE_TELEMETRY`, `VIBE_DISABLE_EXTERNAL_MONITORING` (usage, crash reports, experiments) | environment |
| Gemini | `privacy.usageStatisticsEnabled: false`, `GEMINI_TELEMETRY_ENABLED` | `~/.gemini/settings.json` and the image's `/etc/gemini-cli/settings.json`, environment |
| Aider | `AIDER_ANALYTICS` | environment |
| OpenClaw | `DO_NOT_TRACK`, `OPENCLAW_NO_AUTO_UPDATE`, `CLAWHUB_DISABLE_TELEMETRY` | environment |
| Hermes | `telemetry.shared_metrics.enabled` and `.send: false` | `~/.hermes/config.yaml` |
| OpenCode | nothing to turn off: its OpenTelemetry export is opt-in and needs an endpoint | n/a |

The environment variables live in `TELEMETRY_OPT_OUT_ENV`
(`runner-service/src/command_security.py`). `sanitize_env()` adds them to every
agent subprocess, so they also cover a CLI started from another agent's shell.
The settings files are rewritten at every spawn, so turning telemetry back on in
the terminal does not last.

Two startup requests remain. They download settings and report no usage:

- Codex fetches its feature flags from `ab.chatgpt.com`. With analytics off it
  sends no events there. `features.statsig_gates = false` would stop the fetch,
  at the cost of the features OpenAI rolls out that way.
- Vibe asks `chat.mistral.ai` for the organization's managed configuration.

## Vibe's background calls

Session titles, smart-approve and prompt suggestions each have their own model
in Vibe. Left unset, Vibe may send them to a small Mistral cloud model, with
conversation text, even when the session itself runs on a local model. The runner
sets each of them to `active`, the session's current model (`VIBE_UTILITY_MODELS`).
To use another model, name it in `~/.vibe/config.toml`; the runner leaves the
features set there alone:

```toml
[utility_models]
title = "your-local-model"
smart_approve = "your-local-model"
prompt_suggestion = "your-local-model"
```

## Adding a CLI

Find its opt-out in its documentation, prefer an environment variable in
`TELEMETRY_OPT_OUT_ENV`, and add a row above.
