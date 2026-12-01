"""Check real finish and timeout handling inside the same batch."""

from pathlib import Path
import sys

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "training"))
from batch_env import BatchSampling
from settings import validated


def check_terminals():
    batch = BatchSampling("speed", "village_F01", 373, validated({"environments": 2}), None)
    try:
        batch.seed(23)
        batch.reset()
        batch.envs[0].cruise = 150
        batch.envs[1].episode_timeout = 256
        observations, _, dones, info = batch.step(np.asarray([1, 1]))
        assert not dones[0] and dones[1] and info[1]["TimeLimit.truncated"]
        assert info[1]["outcome"] == "timeout" and info[1]["timeMs"] == 256
        assert not np.array_equal(observations[1], info[1]["terminal_observation"])
        for _ in range(350):
            _, _, dones, info = batch.step(np.asarray([1, 1]))
            if dones[0]:
                assert info[0]["outcome"] == "finished" and not info[0]["TimeLimit.truncated"]
                assert batch.envs[0].state["ticks"] == 0
                break
        else:
            raise AssertionError("The fixed rule driver did not finish within the test budget.")
        print("The vector batch preserved distinct terminal observations for a timeout and a completed race.")
    finally:
        batch.close()


if __name__ == "__main__":
    check_terminals()
