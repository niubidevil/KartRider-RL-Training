"""Write one atomic, versioned checkpoint at a completed PPO update."""

import base64
from contextlib import contextmanager
from io import BytesIO
import json
import os
from pathlib import Path
import random
from tempfile import NamedTemporaryFile
from time import sleep
from zipfile import ZIP_DEFLATED, ZipFile

import numpy as np
from stable_baselines3 import __version__ as sb3_version
from training_metrics import MeasuredPPO as PPO
from publication import replace_json
import torch

from environment import DEFAULT_KART, DEFAULT_TRACK, GAME_REVISION, LEGACY_GAME_REVISION
from settings import saved_settings

FORMAT = 2
STATE_PROTOCOL = "ppkdc-state-v2"
PREVIOUS_SPEED_PROTOCOL = "ba33adc0e96cdf3dfd3a9bf2b42bb22d5395a08fef1eecff45d6d1e345c3c7fe"
PREVIOUS_FIXED_PROTOCOL = "9a989135daaaa85e21c11d3b3002fc4bb17dd55c6de57159fae11ed4fca60abb"
PREVIOUS_CATALOG_PROTOCOL = "e7ca57cc6bb1f37f8451ae594a785e4a7cecaeef39af4dddfb301b49e884c002"
PREVIOUS_EXTENDED_PROTOCOL = "5784e7e77eaf03856fcc7591cb7f1869f7d673aa217350c15c734c8e5ab1324e"
PREVIOUS_TIMED_PRACTICE_PROTOCOL = "293b2fb475d0a278a710e4e08b71f75fa1609d407757bf943ce9ecc7c61165bc"
BEFORE_CONSOLE_REFACTOR = "09cb2e5ce7eb1c83f772a4fbc5a09c41cf28eda60234bd90a834c0980a476205"
BEFORE_RACE_BUDGET = "a99f5c80f66af4ddee75f846227035d9345095bcdc5bbd0be49eeb468d2317d7"
BEFORE_RACE_BUDGET_LF = "bd787fdd25b78f1e7c5beaf580099eb7e05ffad2197e1b2fe83196508de781fb"
BEFORE_EXACT_RACES = "9cf02d87d34b1b07342be0d6003a81b372646b5ea059bae2b870946619af2939"
BEFORE_EXACT_RACES_LF = "b30c1470c252307f9029b65ae3f73e5aa75c78824bc4e90b695cfef5fb27fff5"
BEFORE_SHARED_TRAINING = "f021803b16c70839b0fd70a62e0626d4cbac9853d5335adf1b62e9130189f221"
BEFORE_SHARED_TRAINING_LF = "510d986ea4f99cd209b93df55c2baad4d185b64855535921cc3f5169f33d20e2"
BEFORE_ORIGINAL_PHYSICS = (
    "4c346eb74e6a271ba20e397d1927052afaf66c71e257e538ed46f32d36afed5b",
    "7c1799263961d9ef2d28d570253df46fc5653e380cadd7005556f2919f046910",
    "d86e0fb5ce5763d9e2afaccfd49ddd39d01f345cbd039593ee01444c64abc00b",
)
BEFORE_VERSIONED_STATE = (
    "6e9ef4bdf3512d4e1235b8a8fb24ab09c921f2cbd5816b5e2e724ba12f65fbde",
    "dfbd6fc5403cdf1d597718557cd6a512ba70dbef0e7cd6b6dee2c9db8d176bf0",
)
SHARED_FORMAT = "ppkdc-model-v1"


def fingerprint():
    return {
        "protocol": STATE_PROTOCOL, "torch": str(torch.__version__),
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
    state = {
        "python": random.getstate(),
        "numpy": [algorithm, values.tolist(), position, has_gauss, cached],
        "torch": base64.b64encode(torch.get_rng_state().numpy().tobytes()).decode("ascii"),
    }
    if torch.cuda.is_initialized():
        state["cuda"] = [base64.b64encode(value.numpy().tobytes()).decode("ascii") for value in torch.cuda.get_rng_state_all()]
    return state


def _restore_rng(state):
    random.setstate((state["python"][0], tuple(state["python"][1]), state["python"][2]))
    algorithm, values, position, has_gauss, cached = state["numpy"]
    np.random.set_state((algorithm, np.asarray(values, dtype=np.uint32), position, has_gauss, cached))
    torch.set_rng_state(torch.tensor(list(base64.b64decode(state["torch"])), dtype=torch.uint8))
    if "cuda" in state:
        torch.cuda.set_rng_state_all([torch.tensor(list(base64.b64decode(value)), dtype=torch.uint8) for value in state["cuda"]])


@contextmanager
def preserve_rng():
    state = _global_rng()
    try:
        yield
    finally:
        _restore_rng(state)


def save_checkpoint(path, model, environment, config):
    count = model.get_env().num_envs
    metadata = {
        "format": FORMAT, "runtime": fingerprint(), "steps": model.num_timesteps,
        "config": config, "environment": environment.snapshot(), "rng": _global_rng(),
        "sampling": {"count": count, "transport": "binary-v1" if count > 1 else "line-v1", "device": model.device.type},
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
        for attempt in range(20):
            try:
                temporary.replace(path)
                break
            except PermissionError:
                if os.name != "nt" or attempt == 19:
                    raise
                sleep(0.025)
    finally:
        temporary.unlink(missing_ok=True)
    if count > 1:
        replace_json(path.parent / "batch-committed.json", {"steps": model.num_timesteps})


def read_checkpoint(path):
    with ZipFile(path) as archive:
        state = json.loads(archive.read("state.json"))
    return state


def restore_checkpoint(path, vector_env, environment, device="cpu"):
    identity_environment = vector_env.envs[0]
    with ZipFile(path) as archive:
        metadata = json.loads(archive.read("state.json"))
        current = fingerprint()
        count = vector_env.num_envs
        if metadata["format"] == FORMAT and "sampling" not in metadata:
            raise ValueError("Checkpoint has no sampling contract.")
        previous_count = metadata["config"].get("settings", {}).get("environments", 1)
        previous_sampling = metadata.get("sampling", {"count": previous_count,
            "transport": "binary-v1" if previous_count > 1 else "line-v1", "device": "cpu"})
        if previous_sampling != {"count": count, "transport": "binary-v1" if count > 1 else "line-v1", "device": device}:
            raise ValueError("Checkpoint sampling topology or device differs. Create a derived task.")
        compatible = metadata["runtime"] == current
        if any(metadata["runtime"] == {**current, "protocol": protocol}
               for protocol in (PREVIOUS_CATALOG_PROTOCOL, PREVIOUS_EXTENDED_PROTOCOL, PREVIOUS_TIMED_PRACTICE_PROTOCOL,
                                BEFORE_CONSOLE_REFACTOR, BEFORE_RACE_BUDGET, BEFORE_RACE_BUDGET_LF,
                                BEFORE_EXACT_RACES, BEFORE_EXACT_RACES_LF,
                                BEFORE_SHARED_TRAINING, BEFORE_SHARED_TRAINING_LF, *BEFORE_VERSIONED_STATE,
                                *BEFORE_ORIGINAL_PHYSICS)):
            # Previously selectable courses retain their route. Replay verifies the stored state.
            config = metadata["config"]
            compatible = (config.get("track", DEFAULT_TRACK), config.get("kart", DEFAULT_KART),
                          config.get("policyMode", "speed")) == (identity_environment.track, identity_environment.kart, identity_environment.mode)
        if (identity_environment.track, identity_environment.kart) == (DEFAULT_TRACK, DEFAULT_KART):
            compatible |= metadata["runtime"] == {**current, "protocol": PREVIOUS_FIXED_PROTOCOL}
            if identity_environment.mode == "speed":
                compatible |= metadata["runtime"] == {**current, "protocol": PREVIOUS_SPEED_PROTOCOL}
        if metadata["format"] not in (1, FORMAT, SHARED_FORMAT) or not compatible:
            raise ValueError("Checkpoint requires the simulator and Python library versions that created it.")
        if metadata["format"] == SHARED_FORMAT:
            model = restore_shared_policy(archive, metadata, vector_env, device)
        else:
            model = PPO.load(BytesIO(archive.read("policy.zip")), env=vector_env, device=device, force_reset=False)
    c = metadata["config"]
    if c.get("gameRevision", LEGACY_GAME_REVISION) != GAME_REVISION:
        raise ValueError("Checkpoint game version differs from the active simulator.")
    observation = environment.restore(metadata["environment"])
    for key, actual in (("trackHash", identity_environment.track_hash),
                        ("kartHash", identity_environment.kart_hash)):
        if c.get(key, actual) != actual:
            raise ValueError("Checkpoint game version or installed track/vehicle content differs.")
    for key, actual in (("raceProtocol", identity_environment.race_protocol), ("policyProtocol", identity_environment.policy_protocol)):
        if key in c and c[key]["id"] != actual["id"]:
            raise ValueError(f"Checkpoint {key} differs from the active protocol.")
    observations = observation if vector_env.num_envs > 1 else observation[np.newaxis]
    if metadata["format"] == SHARED_FORMAT:
        model._last_obs = observations
    if model.num_timesteps != metadata["steps"] or not np.array_equal(model._last_obs, observations):
        raise ValueError("The optimizer checkpoint and simulator observation are inconsistent.")
    # PPO.load schedules a fresh seed for an initial reset. This run is already mid-episode.
    vector_env._reset_seeds()
    _restore_rng(metadata["rng"])
    return model, metadata["config"]


def restore_shared_policy(archive, metadata, vector_env, device):
    settings = saved_settings(metadata["config"].get("settings"))
    policy = PPO(
        "MlpPolicy", vector_env, device=device, seed=metadata["config"]["seed"],
        policy_kwargs={"net_arch": [32, 32]}, learning_rate=metadata["config"]["learningRate"],
        gamma=settings["gamma"], gae_lambda=settings["gaeLambda"], clip_range=settings["clipRange"],
        ent_coef=settings["entCoef"], target_kl=settings["targetKl"] or None, n_steps=settings["nSteps"] // vector_env.num_envs,
        batch_size=settings["batchSize"], n_epochs=settings["nEpochs"],
    )
    params = {}
    for name in ("policy", "policy.optimizer"):
        params[name] = torch.load(BytesIO(archive.read(name + ".pth")), weights_only=True, map_location="cpu")
    expected = policy.policy.state_dict()
    weights = params["policy"]
    if weights.keys() != expected.keys() or any(
        not valid_tensor(weights[name], tensor.shape, tensor.dtype) for name, tensor in expected.items()
    ):
        raise ValueError("Model weights have invalid keys, shape, type or values.")
    validate_adam(params["policy.optimizer"], policy.policy.optimizer)
    policy.set_parameters(params, exact_match=True, device=device)
    policy.num_timesteps = metadata["steps"]
    policy._n_updates = metadata["updates"]
    policy._last_episode_starts = np.asarray(metadata["episodeStarts"], dtype=bool)
    return policy


def valid_tensor(value, shape, dtype):
    return (isinstance(value, torch.Tensor) and value.shape == shape and value.dtype == dtype and
            bool(torch.isfinite(value).all()))


def validate_adam(saved, optimizer):
    groups = saved["param_groups"]
    current = optimizer.param_groups
    if len(groups) != len(current) or any(len(a["params"]) != len(b["params"]) for a, b in zip(groups, current)):
        raise ValueError("Incompatible optimizer parameter groups.")
    states = saved["state"]
    ids = [param for group in groups for param in group["params"]]
    if len(ids) != len(set(ids)) or not set(states).issubset(ids):
        raise ValueError("Invalid optimizer parameter identifiers.")
    for saved_group, target_group in zip(groups, current):
        for key in target_group.keys() - {"params", "lr", "initial_lr"}:
            if saved_group.get(key) != target_group[key]:
                raise ValueError(f"Incompatible optimizer option {key}.")
        for param_id, param in zip(saved_group["params"], target_group["params"]):
            if param_id not in states:
                continue
            state = states[param_id]
            moment_keys = {"exp_avg", "exp_avg_sq"}
            if target_group["amsgrad"]:
                moment_keys.add("max_exp_avg_sq")
            step = state.get("step")
            if (set(state) != moment_keys | {"step"} or not isinstance(step, torch.Tensor) or step.ndim != 0 or
                    not bool(torch.isfinite(step).all()) or step.item() < 0 or
                    any(not valid_tensor(state[key], param.shape, param.dtype) for key in moment_keys)):
                raise ValueError("Invalid optimizer state tensors.")
