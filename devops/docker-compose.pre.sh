#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# PulsarCD exports the effective environment, including QA overrides.
if [[ -n "${RUNNER_NODE_POOLS:-}" ]]; then
    python3 "$SCRIPT_DIR/configure-runner-pools.py" "$SCRIPT_DIR/docker-compose.swarm.yml" \
        "${DEPLOY_COMPOSE_INPUT:?PulsarCD with deployment input support is required}"
fi

echo "========================================"
echo "  PulsarTeam — Pre-deployment"
echo "========================================"

# Last step, once nothing else can abort the deploy: park the running tasks so
# replacing the API and runner containers does not cut them mid-run. The post
# hook restarts them (the pause also expires by itself, see deploy-pause.sh).
echo ""
echo "⏸️  Pausing running tasks..."
bash "$SCRIPT_DIR/deploy-pause.sh" pause

echo ""
echo "✅ Pre-deployment complete"
echo "========================================"
