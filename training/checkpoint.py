"""Write one atomic, versioned checkpoint at a completed PPO update."""

import base64
from contextlib import contextmanager
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import random
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile

import numpy as np
from stable_baselines3 import PPO, __version__ as sb3_version
import torch

from environment import DEFAULT_KART, DEFAULT_TRACK, ROOT

FORMAT = 1
PREVIOUS_SPEED_PROTOCOL = "ba33adc0e96cdf3dfd3a9bf2b42bb22d5395a08fef1eecff45d6d1e345c3c7fe"
PREVIOUS_FIXED_PROTOCOL = "9a989135daaaa85e21c11d3b3002fc4bb17dd55c6de57159fae11ed4fca60abb"
PREVIOUS_CATALOG_PROTOCOL = "e7ca57cc6bb1f37f8451ae594a785e4a7cecaeef39af4dddfb301b49e884c002"
PREVIOUS_EXTENDED_PROTOCOL = "5784e7e77eaf03856fcc7591cb7f1869f7d673aa217350c15c734c8e5ab1324e"
PREVIOUS_TIMED_PRACTICE_PROTOCOL = "293b2fb475d0a278a710e4e08b71f75fa1609d407757bf943ce9ecc7c61165bc"
BEFORE_CONSOLE_REFACTOR = "09cb2e5ce7eb1c83f772a4fbc5a09c41cf28eda60234bd90a834c0980a476205"
SHARED_FORMAT = "ppkdc-model-v1"


def fingerprint():
    paths = (
        "web-sim/kartsim.mjs", "web-sim/load-node.mjs", "web-sim/worker.mjs",
        "training/environment.py", "training/train.py",
        "web-sim/archive-files.mjs", "web-sim/race-catalog.mjs",
        "web-sim/track-runtime.mjs", "web-sim/prepare-track-runtime.mjs",
        "web-sim/timed-practice.mjs", "training/settings.py", "training/settings.json", "web-sim/recording.mjs",
        "web-sim/recording-format.mjs",
    )
    digest = sha256()
    for path in paths:
        digest.update((ROOT / path).read_bytes())
    return {
        "protocol": digest.hexdigest(), "torch": str(torch.__version__),
        "numpy": np.__version__, "sb3": sb3_version,
    }


@contextmanager
def run_lock(path):
    with path.open("a+b") as handle:
        handle.seek(0)
        if os.name == "nt":
            from msvcrt import LK_NBLCK, locking
            locking(handle.fileno(), LK_NBLCK, 1)
        else:
            from fcntl import LOCK_EX, LOCK_NB, flock
            flock(handle.fileno(), LOCK_EX | LOCK_NB)
        yield


def _global_rng():
    algorithm, values, position, has_gauss, cached = np.random.get_state()
    return {
        "python": random.getstate(),
        "numpy": [algorithm, values.tolist(), position, has_gauss, cached],
        "torch": base64.b64encode(torch.get_rng_state().numpy().tobytes()).decode("ascii"),
    }


def _restore_rng(state):
    random.setstate((state["python"][0], tuple(state["python"][1]), state["python"][2]))
    algorithm, values, position, has_gauss, cached = state["numpy"]
    np.random.set_state((algorithm, np.asarray(values, dtype=np.uint32), position, has_gauss, cached))
    torch.set_rng_state(torch.tensor(list(base64.b64decode(state["torch"])), dtype=torch.uint8))


def save_checkpoint(path, model, environment, config):
    metadata = {
        "format": FORMAT, "runtime": fingerprint(), "steps": model.num_timesteps,
        "config": config, "environment": environment.snapshot(), "rng": _global_rng(),
    }
    policy = BytesIO()
    model.save(policy)
    with NamedTemporaryFile(dir=path.parent, prefix=".checkpoint-", delete=False) as handle:
        temporary = Path(handle.name)
        try:
            with ZipFile(handle, "w", compression=ZIP_DEFLATED) as archive:
                archive.writestr("state.json", json.dumps(metadata, allow_nan=False))
                archive.writestr("policy.zip", policy.getvalue())
            handle.flush()
            os.fsync(handle.fileno())
        except BaseException:
            handle.close()
            temporary.unlink(missing_ok=True)
            raise
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def read_checkpoint(path):
    with ZipFile(path) as archive:
        state = json.loads(archive.read("state.json"))
    return state


def restore_checkpoint(path, vector_env, environment):
    with ZipFile(path) as archive:
        metadata = json.loads(archive.read("state.json"))
        current = fingerprint()
        compatible = metadata["runtime"] == current
        if any(metadata["runtime"] == {**current, "protocol": protocol}
               for protocol in (PREVIOUS_CATALOG_PROTOCOL, PREVIOUS_EXTENDED_PROTOCOL, PREVIOUS_TIMED_PRACTICE_PROTOCOL,
                                BEFORE_CONSOLE_REFACTOR)):
            # Previously selectable courses retain their route. Replay verifies the stored state.
            config = metadata["config"]
            compatible = (config.get("track", DEFAULT_TRACK), config.get("kart", DEFAULT_KART),
                          config.get("policyMode", "speed")) == (environment.track, environment.kart, environment.mode)
        if (environment.track, environment.kart) == (DEFAULT_TRACK, DEFAULT_KART):
            compatible |= metadata["runtime"] == {**current, "protocol": PREVIOUS_FIXED_PROTOCOL}
            if environment.mode == "speed":
                compatible |= metadata["runtime"] == {**current, "protocol": PREVIOUS_SPEED_PROTOCOL}
        if metadata["format"] not in (FORMAT, SHARED_FORMAT) or not compatible:
            raise ValueError("Checkpoint requires the simulator and Python library versions that created it.")
        if metadata["format"] == SHARED_FORMAT:
            model = restore_shared_policy(archive, metadata, vector_env)
        else:
            model = PPO.load(BytesIO(archive.read("policy.zip")), env=vector_env, device="cpu", force_reset=False)
    observation = environment.restore(metadata["environment"])
    if metadata["format"] == SHARED_FORMAT:
        model._last_obs = observation[np.newaxis]
    if model.num_timesteps != metadata["steps"] or not np.array_equal(model._last_obs[0], observation):
        raise ValueError("The optimizer checkpoint and simulator observation are inconsistent.")
    # PPO.load schedules a fresh seed for an initial reset. This run is already mid-episode.
    vector_env._reset_seeds()
    _restore_rng(metadata["rng"])
    return model, metadata["config"]


def restore_shared_policy(archive, metadata, vector_env):
    settings = metadata["config"]["settings"]
    policy = PPO(
        "MlpPolicy", vector_env, device="cpu", seed=metadata["config"]["seed"],
        policy_kwargs={"net_arch": [32, 32]}, learning_rate=metadata["config"]["learningRate"],
        gamma=settings["gamma"], gae_lambda=settings["gaeLambda"], clip_range=settings["clipRange"],
        ent_coef=settings["entCoef"], target_kl=settings["targetKl"] or None, n_steps=settings["nSteps"],
        batch_size=settings["batchSize"], n_epochs=settings["nEpochs"],
    )
    params = {}
    for name in ("policy", "policy.optimizer"):
        params[name] = torch.load(BytesIO(archive.read(name + ".pth")), weights_only=True, map_location="cpu")
    policy.set_parameters(params, exact_match=True, device="cpu")
    policy.num_timesteps = metadata["steps"]
    policy._n_updates = metadata["updates"]
    policy._last_episode_starts = np.asarray(metadata["episodeStarts"], dtype=bool)
    return policy
