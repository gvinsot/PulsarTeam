"""Exercise the real Swarm templates without requiring a Docker daemon."""
import runpy
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent
configure = runpy.run_path(str(ROOT / "configure-runner-pools.py"))["configure"]


class RunnerPoolsTest(unittest.TestCase):
    def test_two_nodes_get_disjoint_dns_and_keep_the_default(self):
        source = yaml.safe_load((ROOT / "docker-compose.swarm.yml").read_text())
        result = configure(source, "codex@server-d,codex@server-z,claudecode@server-x")
        services = result["services"]
        for runner, host in [("codex", "server-d"), ("codex", "server-z"), ("claudecode", "server-x")]:
            name = f"{runner}-on-{host}"
            pool = services[name]
            base = services[f"{runner}-service"]
            self.assertEqual(pool["image"], base["image"])
            self.assertEqual(pool["deploy"]["resources"], base["deploy"]["resources"])
            self.assertEqual(pool["networks"]["backend"]["aliases"], [name])
            self.assertEqual(pool["deploy"]["placement"]["constraints"], [f"node.hostname == {host}"])
            self.assertEqual(pool["deploy"]["mode"], "global")
            self.assertNotIn("replicas", pool["deploy"])
            self.assertEqual(base["deploy"]["replicas"], 1)
            self.assertEqual(base["networks"]["backend"]["aliases"], [f"{runner}-service"])
            self.assertEqual(base["x-platforms"], "linux/amd64,linux/arm64")

    def test_only_selected_pools_receive_the_amd_gpu(self):
        source = yaml.safe_load((ROOT / "docker-compose.swarm.yml").read_text())
        services = configure(source, "codex@server-y,claudecode@server-y,codex@server-z",
                             "codex@server-y, claudecode@server-y")["services"]
        for name in ["codex-on-server-y", "claudecode-on-server-y", "codex-on-server-z",
                     "codex-service", "claudecode-service"]:
            selected = name.endswith("-on-server-y")
            pool = services[name]
            for env in ["AMD_VISIBLE_DEVICES=all", "GGML_VK_VISIBLE_DEVICES=0"]:
                self.assertEqual(env in pool["environment"], selected)
            constraints = pool["deploy"]["placement"]["constraints"]
            self.assertEqual("node.labels.gpu == amd" in constraints, selected)
            if selected:
                self.assertIn("node.hostname == server-y", constraints)

    def test_unknown_gpu_pool_is_rejected(self):
        source = yaml.safe_load((ROOT / "docker-compose.swarm.yml").read_text())
        with self.assertRaisesRegex(ValueError, "codex@server-y"):
            configure(source, "codex@server-z", "codex@server-y")

    def test_profiles_and_gpu_env_follow_swarm_labels(self):
        labels = {"server-d": {"cpu": "amd-x64", "gpu": "none"},
                  "server-y": {"cpu": "amd-x64", "gpu": "amd"},
                  "server-z": {"cpu": "arm64", "gpu": "nvidia"},
                  "mac": {"cpu": "apple-silicon", "gpu": "apple-silicon"}}
        source = yaml.safe_load((ROOT / "docker-compose.swarm.yml").read_text())
        nodes = [*labels, "future"]
        services = configure(source, ",".join(f"codex@{n}" for n in nodes), labels=labels)["services"]
        for host in nodes:
            pool = services[f"codex-on-{host}"]
            self.assertEqual("NVIDIA_VISIBLE_DEVICES=all" in pool["environment"], host == "server-z")
            self.assertEqual("AMD_VISIBLE_DEVICES=all" in pool["environment"], host == "server-y")
            if host in labels:
                for key, val in labels[host].items():
                    self.assertIn(f"node.labels.{key} == {val}", pool["deploy"]["placement"]["constraints"])
        self.assertIn("RUNNER_POOL_HARDWARE=mac=apple-silicon/apple-silicon,server-d=amd-x64/none,server-y=amd-x64/rocm,server-z=arm64/nvidia",
                      services["team-api"]["environment"])
        self.assertNotIn("NVIDIA_VISIBLE_DEVICES=all", services["codex-service"]["environment"])

    def test_invalid_pairs_abort_rendering(self):
        for entries in ["team-api@server-b", "codex@bad/name", "codex@host,codex@host"]:
            with self.subTest(entries=entries), self.assertRaises(ValueError):
                configure(yaml.safe_load((ROOT / "docker-compose.swarm.yml").read_text()), entries)


if __name__ == "__main__":
    unittest.main()
