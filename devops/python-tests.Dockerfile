# ruff + pytest for the five Python services, run by PulsarCD.
#
# PulsarCD builds every image of docker-compose.swarm.yml on each push to main.
# Here the checks ARE the build steps: a failing test fails the build, so the
# version is neither published nor deployed. `scripts/check.sh python` runs the
# same commands locally.
#
# One stage per service. BuildKit runs them in parallel and only re-runs the
# services whose files changed (a failure is never cached). Each stage uses the
# base image of the service it tests and stops if the two differ.
#
# Skipped on purpose, with the reason printed by `-rs`:
#   - tests that drive a real agent CLI: the runner image takes the latest
#     release of each, so an upstream update would break our build;
#   - mcp-auth-browser's Chromium tests (BROWSER_E2E): the Chromium sandbox
#     needs privileges a docker build does not have.

FROM python:3.12-slim AS runner-service
# What the PTY, file-search and checkout tests use from the runner image.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git procps ripgrep tmux \
    && rm -rf /var/lib/apt/lists/*
# Unprivileged, with a second group for the ownership tests.
RUN useradd --create-home --groups users tester
WORKDIR /repo/runner-service
COPY runner-service/requirements*.txt ./
RUN pip install --no-cache-dir -r requirements-test.txt
COPY ruff.toml /repo/
COPY --chown=tester runner-service/ ./
RUN grep -qx 'FROM python:3.12-slim' Dockerfile
USER tester
RUN ruff check --no-cache . && python -m pytest -q -rs -p no:cacheprovider

FROM python:3.11-slim AS mcp-browser
RUN useradd --create-home tester
WORKDIR /repo/mcp-browser
COPY mcp-browser/requirements*.txt ./
RUN pip install --no-cache-dir -r requirements-test.txt
COPY ruff.toml /repo/
COPY --chown=tester mcp-browser/ ./
RUN grep -qx 'FROM python:3.11-slim' Dockerfile
USER tester
RUN ruff check --no-cache . && python -m pytest -q -rs -p no:cacheprovider

FROM python:3.12-slim-bookworm AS mcp-auth-browser
RUN useradd --create-home tester
WORKDIR /repo/mcp-auth-browser
COPY mcp-auth-browser/requirements*.txt ./
RUN pip install --no-cache-dir -r requirements-test.txt
COPY ruff.toml /repo/
# test_deployment.py checks the deploy hooks that configure this service.
COPY devops/configure-auth-browser.py devops/auth-browser-seccomp.json devops/docker-compose.post.sh /repo/devops/
COPY --chown=tester mcp-auth-browser/ ./
RUN grep -qx 'FROM python:3.12-slim-bookworm' Dockerfile
USER tester
RUN ruff check --no-cache . && python -m pytest -q -rs -p no:cacheprovider

# Shipped by the office-service image.
FROM python:3.12-slim AS office-engine
RUN useradd --create-home tester
WORKDIR /repo/office-engine
COPY office-engine/requirements*.txt ./
RUN pip install --no-cache-dir -r requirements-test.txt
COPY ruff.toml /repo/
COPY office-service/Dockerfile /repo/office-service/
COPY --chown=tester office-engine/ ./
RUN grep -qx 'FROM python:3.12-slim' ../office-service/Dockerfile
USER tester
RUN ruff check --no-cache . && python -m pytest -q -rs -p no:cacheprovider

FROM python:3.13-alpine AS io-limiter
RUN adduser -D tester
WORKDIR /repo/io-limiter
COPY io-limiter/requirements*.txt ./
RUN pip install --no-cache-dir -r requirements-test.txt
COPY ruff.toml /repo/
COPY --chown=tester io-limiter/ ./
RUN grep -qx 'FROM python:3.13-alpine' Dockerfile
USER tester
RUN ruff check --no-cache . && python -m pytest -q -rs -p no:cacheprovider

# Copying one file from each stage is what makes BuildKit run all of them. The
# image itself is never started.
FROM scratch
COPY --from=runner-service /repo/runner-service/requirements-test.txt /runner-service
COPY --from=mcp-browser /repo/mcp-browser/requirements-test.txt /mcp-browser
COPY --from=mcp-auth-browser /repo/mcp-auth-browser/requirements-test.txt /mcp-auth-browser
COPY --from=office-engine /repo/office-engine/requirements-test.txt /office-engine
COPY --from=io-limiter /repo/io-limiter/requirements-test.txt /io-limiter
# `docker stack deploy` refuses to create a container spec without a command.
CMD ["/none"]
