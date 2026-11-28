"""Render node-specific runners into PulsarCD's temporary deployment input."""
import copy
import json
import subprocess
import os
import re
import sys
from pathlib import Path

import yaml


CPU_LABELS = {"amd-x64", "intel-x64", "arm64", "apple-silicon"}
GPU_LABELS = {"none": "none", "amd": "rocm", "rocm": "rocm",
              "nvidia": "nvidia", "apple-silicon": "apple-silicon"}


def swarm_labels():
    ids = subprocess.check_output(["docker", "node", "ls", "-q"], text=True).split()
    nodes = json.loads(subprocess.check_output(["docker", "node", "inspect", *ids], text=True))
    return {node["Description"]["Hostname"]: node["Spec"].get("Labels") or {} for node in nodes}


def configure(compose, entries, amd_gpu_pools="", labels=None):
    services = compose["services"]
    inventory = {}
    pairs = [entry.strip() for entry in entries.split(",")]
    gpu_pairs = {entry.strip() for entry in amd_gpu_pools.split(",") if entry.strip()}
    missing = gpu_pairs.difference(pairs)
    if missing:
        raise ValueError(f"AMD GPU pools must be configured runner pools: {', '.join(sorted(missing))}")
    for pair in pairs:
        runner, sep, node = pair.partition("@")
        if not sep or not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?", node):
            raise ValueError(f"Invalid runner pool {pair!r}. Expected runner@hostname")
        base = services.get(f"{runner}-service", {})
        if not any(e.startswith("RUNNER_TYPE=") for e in base.get("environment", [])):
            raise ValueError(f"Unknown runner {runner!r}")
        name = f"{runner}-on-{node}"
        if name in services:
            raise ValueError(f"Duplicate runner pool {name}")
        pool = copy.deepcopy(base)
        pool.pop("build", None)
        pool["networks"]["backend"] = {"aliases": [name]}
        if runner == "sandbox":
            # The default sandbox has a writable data volume. Keep each pool's
            # workspace separate even when both services land on the same node.
            volume = f"{name}-data"
            compose.setdefault("volumes", {})[volume] = {}
            pool["volumes"] = [f"{volume}:/app/data" if v == "sandbox-data:/app/data" else v
                               for v in pool["volumes"]]
        deploy = pool["deploy"]
        # A global service constrained to one hostname starts when that node
        # joins (or comes back online), without a permanently pending replica.
        deploy.pop("replicas", None)
        deploy["mode"] = "global"
        # For an explicitly allocated pool the operator picks the host. The
        # base runner's hostname / GPU scheduling policy applies to Automatic.
        deploy["placement"]["constraints"] = [f"node.hostname == {node}"]
        node_labels = (labels or {}).get(node, {})
        cpu, gpu = node_labels.get("cpu"), node_labels.get("gpu")
        if cpu in CPU_LABELS and gpu in GPU_LABELS:
            profile = GPU_LABELS[gpu]
            if cpu == "apple-silicon" and profile != "apple-silicon":
                raise ValueError(f"Incompatible Apple Silicon GPU label on {node}: {gpu}")
            inventory[node] = f"{cpu}/{profile}"
            deploy["placement"]["constraints"].extend([f"node.labels.cpu == {cpu}", f"node.labels.gpu == {gpu}"])
            if profile == "rocm":
                pool["environment"].extend(["AMD_VISIBLE_DEVICES=all", "GGML_VK_VISIBLE_DEVICES=0"])
            elif profile == "nvidia":
                pool["environment"].extend(["NVIDIA_VISIBLE_DEVICES=all", "NVIDIA_DRIVER_CAPABILITIES=compute,utility,video"])
        elif pair in gpu_pairs:
            deploy["placement"]["constraints"].append("node.labels.gpu == amd")
            pool["environment"].extend(["AMD_VISIBLE_DEVICES=all", "GGML_VK_VISIBLE_DEVICES=0"])
        deploy.setdefault("labels", []).append(f"io.pulsarteam.runner-node={node}")
        services[name] = pool
    if inventory:
        profiles = ",".join(f"{node}={profile}" for node, profile in sorted(inventory.items()))
        services["team-api"]["environment"].append(f"RUNNER_POOL_HARDWARE={profiles}")
    return compose


if __name__ == "__main__":
    source, destination = map(Path, sys.argv[1:])
    result = configure(yaml.safe_load(source.read_text()), os.environ["RUNNER_NODE_POOLS"],
                       os.environ.get("RUNNER_AMD_GPU_POOLS", ""), swarm_labels())
    destination.write_text(yaml.safe_dump(result, sort_keys=False, width=4096))
