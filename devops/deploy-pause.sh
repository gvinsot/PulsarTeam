#!/bin/bash
#
# Pause / resume PulsarTeam task execution around a deploy.
#
#   deploy-pause.sh pause    # from docker-compose.pre.sh
#   deploy-pause.sh resume   # from docker-compose.post.sh
#
# pause  stops every running task of the deployed environment (a regular Stop,
#        recorded as "deploy-pause") and holds new runs, then waits for the
#        interrupted CLI runs to wind down so the deploy does not cut them.
# resume lifts the pause and restarts exactly the tasks the pause stopped.
# See api/src/services/deployPause.ts.
#
# The API's /api/internal/* routes are not reachable through Traefik, so the
# call goes over the stack's attachable `backend` overlay from a throwaway curl
# container. The pause always expires (DEPLOY_PAUSE_TTL): a deploy that fails
# before its post hook (PulsarCD skips it after a failed verification) cannot
# leave the board frozen.
#
# Never fails the deploy: on any problem it warns and exits 0 (first deploy,
# API down, older API without the route, ...).
#
# Environment (PulsarCD exports devops/.env and its deploy variables):
#   DEPLOY_PAUSE_TASKS=false        disable the whole mechanism
#   DEPLOY_PAUSE_TTL=1800           seconds before the pause lifts by itself
#   DEPLOY_PAUSE_DRAIN_TIMEOUT=90   seconds pause waits for runs to wind down
#   DEPLOY_PAUSE_API_URL            default http://team-api:3001
#   DEPLOY_PAUSE_CURL_IMAGE         default curlimages/curl:8.24.0
#   DEPLOY_CONTROL_TOKEN            explicit token; otherwise derived from
#                                   JWT_SECRET (same derivation as the API,
#                                   middleware/deployControlAuth.ts)
set -u

ACTION="${1:-}"
case "$ACTION" in
    pause | resume) ;;
    *)
        echo "Usage: $0 pause|resume" >&2
        exit 0
        ;;
esac

warn() { echo "⚠️  [deploy-pause] $*" >&2; }
info() { echo "[deploy-pause] $*"; }

if [ "${DEPLOY_PAUSE_TASKS:-true}" = "false" ]; then
    info "DEPLOY_PAUSE_TASKS=false — tasks are not paused"
    exit 0
fi

STACK="${DEPLOY_STACK_NAME:-${STACK_NAME:-pulsarteam}}"
NETWORK="${STACK}_backend"
API_URL="${DEPLOY_PAUSE_API_URL:-http://team-api:3001}/api/internal/deploy-pause"
CURL_IMAGE="${DEPLOY_PAUSE_CURL_IMAGE:-curlimages/curl:8.24.0}"
TTL="${DEPLOY_PAUSE_TTL:-1800}"
DRAIN_TIMEOUT="${DEPLOY_PAUSE_DRAIN_TIMEOUT:-90}"

# The environment the API replica serves: APP_ENVIRONMENT when pinned, else
# PulsarCD's DEPLOY_ENV for prod/QA. Other deploys (previews) let the API use
# its own; it refuses a mismatch rather than pausing another environment.
ENVIRONMENT="${APP_ENVIRONMENT:-}"
if [ -z "$ENVIRONMENT" ]; then
    case "${DEPLOY_ENV:-prod}" in
        prod | qa) ENVIRONMENT="${DEPLOY_ENV:-prod}" ;;
    esac
fi
ENVIRONMENT="$(printf '%s' "$ENVIRONMENT" | tr '[:upper:]' '[:lower:]')"

if [ -n "${DEPLOY_CONTROL_TOKEN:-}" ]; then
    DP_TOKEN="$DEPLOY_CONTROL_TOKEN"
elif [ -n "${JWT_SECRET:-}" ]; then
    DP_TOKEN="$(JWT_SECRET="$JWT_SECRET" python3 -c '
import hashlib, hmac, os
print(hmac.new(os.environ["JWT_SECRET"].encode(), b"pulsarteam-deploy-control", hashlib.sha256).hexdigest())
')" || DP_TOKEN=""
else
    DP_TOKEN=""
fi
if [ -z "$DP_TOKEN" ]; then
    warn "neither DEPLOY_CONTROL_TOKEN nor JWT_SECRET is set — tasks are not ${ACTION}d"
    exit 0
fi
export DP_TOKEN

if ! docker network inspect "$NETWORK" >/dev/null 2>&1; then
    info "network $NETWORK not found (first deploy?) — nothing to $ACTION"
    exit 0
fi

if [ -n "$ENVIRONMENT" ]; then
    ENV_JSON="\"environment\":\"$ENVIRONMENT\""
    ENV_QUERY="?environment=$ENVIRONMENT"
else
    ENV_JSON=""
    ENV_QUERY=""
fi
if [ "$ACTION" = "pause" ]; then
    REASON="PulsarCD deploy of $STACK"
    BODY="{${ENV_JSON:+$ENV_JSON,}\"ttlSeconds\":$TTL,\"reason\":\"$REASON\"}"
else
    BODY="{${ENV_JSON}}"
fi

# Everything runs inside one container: the token travels in its environment
# (never on a command line) and the drain poll needs no extra container.
# shellcheck disable=SC2016 # expanded by the container's shell
SCRIPT='
set -u
call() {
  curl -sS --max-time 30 -o /tmp/out -w "%{http_code}" \
    -H "Authorization: Bearer $DP_TOKEN" -H "Content-Type: application/json" "$@"
}
code=$(call -X POST -d "$DP_BODY" "$DP_URL/$DP_ACTION") || { echo "request failed" >&2; exit 2; }
cat /tmp/out; echo
case "$code" in 2*) ;; *) echo "HTTP $code" >&2; exit 2 ;; esac
[ "$DP_ACTION" = pause ] || exit 0
deadline=$(( $(date +%s) + DP_DRAIN_TIMEOUT ))
while :; do
  code=$(call "$DP_URL$DP_QUERY") || code=000
  if [ "$code" = 200 ] && grep -q "\"running\":\[\]" /tmp/out; then
    echo "all paused runs have wound down"; exit 0
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "runs still winding down after ${DP_DRAIN_TIMEOUT}s: $(cat /tmp/out)" >&2; exit 3
  fi
  sleep 3
done
'

info "${ACTION} tasks of environment '${ENVIRONMENT:-<api default>}' via $NETWORK"
RC=0
docker run --rm --network "$NETWORK" \
    -e DP_TOKEN \
    -e DP_ACTION="$ACTION" -e DP_URL="$API_URL" -e DP_BODY="$BODY" \
    -e DP_QUERY="$ENV_QUERY" -e DP_DRAIN_TIMEOUT="$DRAIN_TIMEOUT" \
    --entrypoint sh "$CURL_IMAGE" -c "$SCRIPT" || RC=$?

case "$RC" in
    0) info "tasks ${ACTION}d" ;;
    3) warn "some runs were still stopping; the deploy goes on (they resume after it)" ;;
    *) warn "could not $ACTION tasks (exit $RC) — the deploy goes on" ;;
esac
exit 0
