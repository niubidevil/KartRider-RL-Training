"""Validate the Gymnasium edge and exact continuation evidence."""

import json
from pathlib import Path
import sys
from zipfile import ZipFile

from stable_baselines3 import PPO
import torch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "training"))
from environment import KartSimEnvironment  # noqa: E402
from settings import saved_settings


def same(left, right):
    if isinstance(left, torch.Tensor):
        assert torch.equal(left, right)
    elif isinstance(left, dict):
        assert left.keys() == right.keys()
        for key in left:
            same(left[key], right[key])
    elif isinstance(left, (tuple, list)):
        assert len(left) == len(right)
        for a, b in zip(left, right):
            same(a, b)
    else:
        assert left == right


def check_checkpoint(first, second):
    roots = [ROOT / ".runtime" / "test-fixtures" / name for name in (first, second)]
    checkpoints = [PPO.load(path / "policy.zip", device="cpu") for path in roots]
    same(checkpoints[0].get_parameters(), checkpoints[1].get_parameters())
    states = []
    for path in roots:
        with ZipFile(path / "checkpoint.zip") as archive:
            states.append(json.loads(archive.read("state.json")))
    for key in ("steps", "environment", "rng"):
        same(states[0][key], states[1][key])
    reports = [json.loads((path / "evaluation.json").read_text(encoding="utf-8")) for path in roots]
    same(reports[0]["candidate"], reports[1]["candidate"])


def check_timeout():
    environment = KartSimEnvironment(timeout_ms=256)
    try:
        environment.reset(seed=23)
        _, _, terminated, truncated, info = environment.step(1)
        assert not terminated and truncated and info["outcome"] == "timeout"
        environment.reset(seed=23)
        assert environment.state["ticks"] == 0
    finally:
        environment.close()


def check_driving_defaults():
    for settings, dimensions, heads, action, mask in (
        (None, 27, [4, 3, 2, 2, 2], [1, 1, 1, 1, 1], 1 | 4 | 16 | 32 | 64),
        (saved_settings({}), 12, [48], 0, 0),
    ):
        environment = KartSimEnvironment(mode="full", settings=settings)
        try:
            observation, _ = environment.reset(seed=23)
            policy = environment.policy_protocol["definition"]
            race = environment.race_protocol["definition"]
            assert observation.shape == (dimensions,) and len(policy["observation"]) == dimensions
            assert policy["actionHeads"] == heads
            assert (race["startRule"] != "disabled-v1") == race["nitroInventory"] == (settings is None)
            assert environment.driving_inputs(action)[1]["pressed"] == mask
            assert environment.step(action)[0].shape == (dimensions,)
        finally:
            environment.close()


if __name__ == "__main__":
    check_driving_defaults()
    check_timeout()
    check_checkpoint("acceptance-exact-continuous", "acceptance-exact-resume")
    print("Checkpoint tensors, optimizer, RNG, simulator state and evaluation trace match exactly.")
