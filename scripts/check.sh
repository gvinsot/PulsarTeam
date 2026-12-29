#!/usr/bin/env bash
# Run the CI gates locally, the same steps as .github/workflows/ci.yml.
#
#   scripts/check.sh                   # api frontend desktop
#   scripts/check.sh api frontend      # only these
#   scripts/check.sh runner-service    # a Python service: ruff + pytest
#   scripts/check.sh python            # the five Python services
#   scripts/check.sh --fix frontend    # prettier --write + eslint --fix first
#                                      # (Python: ruff --fix)
#
# Exit code is non-zero if any gate of any project failed. Every project still
# runs, so one red project does not hide the state of the others (same as CI's
# fail-fast: false).
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fix=0
projects=()
python_services=(runner-service mcp-browser mcp-auth-browser office-engine io-limiter)
for arg in "$@"; do
  case "$arg" in
    --fix) fix=1 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    python) projects+=("${python_services[@]}") ;;
    *) projects+=("${arg%/}") ;;
  esac
done
[ ${#projects[@]} -eq 0 ] && projects=(api frontend desktop)

failed=()
run() { # project, gate name, command...
  local project=$1 name=$2; shift 2
  local log; log=$(mktemp)
  if "$@" >"$log" 2>&1; then
    printf '  ✓ %s\n' "$name"
    grep '^SKIPPED' "$log" | sed 's/^/      /' # pytest -rs: why tests did not run
  else
    printf '  ✗ %s\n' "$name"; tail -n 40 "$log" | sed 's/^/      /'
    failed+=("$project:$name")
  fi
  rm -f "$log"
}

has_script() { node -e "process.exit(require('./package.json').scripts?.['$1'] ? 0 : 1)"; }

# ruff + pytest in <service>/.venv, which is (re)built when the requirements or
# the Python version change. PulsarCD runs the same two commands through
# devops/python-tests.Dockerfile.
check_python() { # service
  local service=$1 image=$1 version python stamp
  [ "$service" = office-engine ] && image=office-service # deployed by that image
  version=$(sed -n 's/^FROM python:\([0-9]*\.[0-9]*\).*/\1/p' "$root/$image/Dockerfile" | head -1)
  # Debian ships pythonX.Y without ensurepip, which cannot create a virtualenv.
  python=python$version
  "$python" -c 'import ensurepip' 2>/dev/null || python=python3
  "$python" -c "import sys; sys.exit('%d.%d' % sys.version_info[:2] != '$version')" ||
    echo "  … no usable python$version, using $("$python" -V 2>&1); the image uses $version"

  stamp=$( { "$python" -V; cat requirements*.txt; } 2>&1 | cksum)
  if [ "$(cat .venv/.stamp 2>/dev/null)" != "$stamp" ]; then
    run "$service" "pip install" sh -c \
      '"$1" -m venv --clear .venv && .venv/bin/pip install -q -r requirements-test.txt' sh "$python"
    if [ "${failed[*]: -1}" = "$service:pip install" ]; then
      echo "  … skipping $service gates: dependencies did not install"
      return
    fi
    echo "$stamp" >.venv/.stamp
  fi
  [ $fix -eq 1 ] && run "$service" "ruff (fix)" .venv/bin/ruff check --fix .
  run "$service" ruff .venv/bin/ruff check .
  run "$service" pytest .venv/bin/python -m pytest -q -rs
}

for project in "${projects[@]}"; do
  dir="$root/$project"
  if [[ " ${python_services[*]} " == *" $project "* ]]; then
    echo "── $project"
    cd "$dir" || exit 1
    check_python "$project"
    continue
  fi
  if [ ! -f "$dir/package.json" ]; then
    echo "unknown project: $project"
    failed+=("$project:unknown")
    continue
  fi
  echo "── $project"
  cd "$dir" || exit 1
  if [ ! -d node_modules ]; then
    run "$project" "npm ci" npm ci --no-audit --no-fund
    if [ "${failed[*]: -1}" = "$project:npm ci" ] 2>/dev/null; then
      rm -rf node_modules # a partial install would make the next run skip npm ci
      echo "  … skipping $project gates: dependencies did not install"
      continue
    fi
  fi
  if [ $fix -eq 1 ]; then
    has_script format && run "$project" "format (write)" npm run -s format
    has_script lint:fix && run "$project" "lint:fix" npm run -s lint:fix
  fi
  run "$project" typecheck npm run -s typecheck
  has_script lint && run "$project" lint npm run -s lint
  run "$project" test npm test
  run "$project" build npm run -s build
  has_script format:check && run "$project" format:check npm run -s format:check
done

if [ ${#failed[@]} -gt 0 ]; then
  echo; echo "FAILED: ${failed[*]}"; exit 1
fi
echo; echo "all gates green"
