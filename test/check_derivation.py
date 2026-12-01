"""Verify independent initialization from a published PPO strategy."""

from argparse import Namespace
from pathlib import Path
import sys

from stable_baselines3 import PPO
from stable_baselines3.common.vec_env import DummyVecEnv
import torch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "training"))
from degradation import check_degradation
from environment import KartSimEnvironment
from publication import latest_path
from settings import validated
from train import configure_cpu, make_model


def probe(outcome, time=150_000, crashes=0):
    return {"outcome": outcome, "timeMs": time, "crashes": crashes}


def check_regression():
    current = check_degradation({}, probe("finished"), 50)
    for result in (probe("stalled"), probe("finished", 150_080)):
        current = check_degradation(current, result, 50)
    assert current["consecutive"] == 2
    assert check_degradation(current, probe("finished", 150_032), 50)["consecutive"] == 0
    assert check_degradation(current, probe("finished", 149_900, 1), 50)["consecutive"] == 3


def verify_derivation(path):
    configure_cpu(1)
    environment = KartSimEnvironment(mode="full")
    vector = DummyVecEnv([lambda: environment])
    try:
        environment.read_identity()
        settings = validated({"nSteps": 64, "batchSize": 32, "nEpochs": 1})
        derivation = {"run": "source", "generation": latest_path(path).name, "priorSteps": 64, "reason": "degradation"}
        source_file = latest_path(path) / "policy.zip"
        source = PPO.load(source_file, device="cpu")
        args = Namespace(learning_rate=0.00015, resume=source_file, track=environment.track, kart=environment.kart,
                         policy_mode="full", seed=23, cores=1, qualification=False, steps=64, target_races=0,
                         checkpoint_races=0, auto_race_budget=False, automatic=False, derive_from=derivation)
        result, metadata = make_model(args, vector, settings, environment)
        assert source.policy.optimizer.state and not result.policy.optimizer.state
        assert source.num_timesteps == 64 and result.num_timesteps == 0
        for name, tensor in source.policy.state_dict().items():
            assert torch.equal(tensor, result.policy.state_dict()[name]), name
        assert metadata["derivedFrom"] == {**derivation, "sourceModelSteps": 64, "optimizer": "reinitialized",
                                           "learningRate": 0.00015, "budgetSteps": 64}
    finally:
        vector.close()


if __name__ == "__main__":
    check_regression()
    verify_derivation(Path(sys.argv[1]))
    print("Regression streaks, copied policy tensors, fresh optimizer and derivation provenance passed.")
