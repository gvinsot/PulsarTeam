"""Run from runner-service with python scripts/benchmark_fs_reads.py.

Exercise the ASGI routes and real helper processes on temporary files under
one local UID. Excludes network, credential verification and user provisioning.
"""
import asyncio
import logging
import resource
import statistics
import sys
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import FastAPI

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import routes_fs  # noqa: E402


def cpu_seconds():
    return sum(u.ru_utime + u.ru_stime for u in (
        resource.getrusage(resource.RUSAGE_SELF),
        resource.getrusage(resource.RUSAGE_CHILDREN),
    ))


async def measure(client, root):
    line = "x" * 63 + "\n"
    (root / "large").write_text(line * 32768)
    for bounds in ({}, {"start_line": 101, "end_line": 150}):
        response = await client.post("/fs/read", json={"path": "large", **bounds})
        response.raise_for_status()
        assert response.json()["content"] == line * (50 if bounds else 32768)
        print(bounds, len(response.content), "response bytes")

    reads = [{"path": str(i), "start_line": 1, "end_line": 500} for i in range(6)]
    for item in reads:
        (root / item["path"]).write_text(line * 64)

    samples = {"parallel": [], "batch": []}
    for i in range(22):  # alternate order, discard the first two pairs
        for mode in list(samples)[::1 if i % 2 else -1]:
            start, cpu = time.perf_counter(), cpu_seconds()
            if mode == "parallel":
                replies = await asyncio.gather(*(client.post("/fs/read", json={"path": r["path"]}) for r in reads))
                rows = [r.raise_for_status().json() for r in replies]
            else:
                reply = await client.post("/fs/read-many", json={"reads": reads})
                rows = reply.raise_for_status().json()["results"]
            elapsed, used = time.perf_counter() - start, cpu_seconds() - cpu
            assert len(rows) == 6 and all(row["content"] == line * 64 for row in rows)
            if i >= 2:
                samples[mode].append((elapsed * 1000, used * 1000))
    for mode, pairs in samples.items():
        wall, cpu = map(statistics.median, zip(*pairs))
        print(f"{mode} n={len(pairs)} median wall={wall:.2f} ms CPU={cpu:.2f} ms")


async def main():
    logging.getLogger("httpx").setLevel(logging.WARNING)
    app = FastAPI()
    app.include_router(routes_fs.router)
    with (tempfile.TemporaryDirectory() as root,
          patch.object(routes_fs, "verify_api_key"),
          patch.object(routes_fs, "ensure_agent_user", return_value=None),
          patch.object(routes_fs, "get_agent_project_dir", return_value=root)):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                     base_url="http://local", headers={"X-Agent-Id": "bench"}) as client:
            await measure(client, Path(root))


if __name__ == "__main__":
    asyncio.run(main())
