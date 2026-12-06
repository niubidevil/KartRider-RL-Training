"""Validate the Gymnasium edge and exact continuation evidence."""

import json
from pathlib import Path
import sys
from zipfile import ZipFile

import numpy as np
from stable_baselines3 import PPO
import torch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "training"))
from environment import KartSimEnvironment  # noqa: E402
from settings import DEFAULTS, saved_settings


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
    five_head = [4, 3, 2, 2, 2]
    old_detailed = saved_settings({key: value for key, value in DEFAULTS.items() if key != 'techniqueObservation'})
    old_extended = saved_settings({key: value for key, value in old_detailed.items() if key != 'detailedObservation'})
    samples = {}
    for settings, dimensions, heads, action, mask in (
        (None, 114, five_head, [1, 1, 1, 1, 1], 1 | 4 | 16 | 32 | 64),
        (old_detailed, 96, five_head, [1, 1, 1, 1, 1], 1 | 4 | 16 | 32 | 64),
        (old_extended, 27, five_head, [1, 1, 1, 1, 1], 1 | 4 | 16 | 32 | 64),
        (saved_settings({}), 12, [48], 0, 0),
    ):
        environment = KartSimEnvironment(mode="full", settings=settings)
        try:
            observation, _ = environment.reset(seed=23)
            policy = environment.policy_protocol["definition"]
            race = environment.race_protocol["definition"]
            assert observation.shape == (dimensions,) and len(policy["observation"]) == dimensions
            assert policy["actionHeads"] == heads
            assert (race["startRule"] != "disabled-v1") == race["nitroInventory"] == (dimensions != 12)
            assert environment.driving_inputs(action)[1]["pressed"] == mask
            next_observation = environment.step(action)[0]
            assert next_observation.shape == (dimensions,) and np.isfinite(next_observation).all()
            samples[dimensions] = policy['observation'], observation, next_observation
        finally:
            environment.close()
    fields, starting, moving = samples[96]
    old_fields, old_starting, old_moving = samples[27]
    assert fields[:27] == old_fields
    np.testing.assert_array_equal(starting[:27], old_starting)
    np.testing.assert_array_equal(moving[:27], old_moving)
    assert starting[fields.index('finish-distance')] > 0 and starting[fields.index('last-lap')] == 0
    assert moving[fields.index('previous-steer')] == -1 and moving[fields.index('previous-pedals')] == 1
    assert moving[fields.index('previous-nitro')] == moving[fields.index('previous-instant')] == 1
    names, initial, after_action = samples[114]
    assert names[:96] == fields
    np.testing.assert_array_equal(initial[:96], starting)
    np.testing.assert_array_equal(after_action[:96], moving)
    assert initial[names.index('since-drift-down')] == 1
    np.testing.assert_allclose(after_action[names.index('since-drift-down')], 0.064)


if __name__ == "__main__":
    check_driving_defaults()
    check_timeout()
    check_checkpoint("acceptance-exact-continuous", "acceptance-exact-resume")
    print("Checkpoint tensors, optimizer, RNG, simulator state and evaluation trace match exactly.")
