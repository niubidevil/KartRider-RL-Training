"""Rebuild browser inference files from the tensor weights of one training seal."""

import argparse
from io import BytesIO
import json
from pathlib import Path
from zipfile import ZipFile

from stable_baselines3.common.policies import ActorCriticPolicy
import torch

from checkpoint import valid_tensor
from environment import DEFAULT_KART, DEFAULT_TRACK, driving_spaces
from export_policy import export_actor
from model_transfer import read_member
from settings import saved_settings


def source_weights(directory):
    policy = directory / "policy.zip"
    checkpoint = directory / "checkpoint.zip"
    if policy.is_file():
        with ZipFile(policy) as archive:
            weights = read_member(archive, "policy.pth")
        evaluation = directory / "evaluation.json"
        if evaluation.is_file():
            return weights, json.loads(evaluation.read_bytes())["config"]
        metadata = directory / "policy.json"
        if metadata.is_file():
            return weights, json.loads(metadata.read_bytes())
    with ZipFile(checkpoint) as archive:
        config = json.loads(read_member(archive, "state.json"))["config"]
        if not policy.is_file():
            if "policy.pth" in archive.namelist():
                weights = read_member(archive, "policy.pth")
            else:
                with ZipFile(BytesIO(read_member(archive, "policy.zip"))) as nested:
                    weights = read_member(nested, "policy.pth")
    return weights, config


def rebuild_driver(directory):
    torch.set_num_threads(1)
    weights, config = source_weights(directory)
    mode = config.get("policyMode", "full" if config.get("format", "").startswith("ppkdc-full-") else "speed")
    settings = saved_settings(config.get("settings"))
    track, kart = config.get("track", DEFAULT_TRACK), config.get("kart", DEFAULT_KART)
    observations, actions, _ = driving_spaces(mode, settings)
    policy = ActorCriticPolicy(observations, actions, lambda _: 0.0, net_arch=[32, 32])
    state = torch.load(BytesIO(weights), weights_only=True, map_location="cpu")
    expected = policy.state_dict()
    if not isinstance(state, dict) or state.keys() != expected.keys() or any(
            not valid_tensor(state[name], tensor.shape, tensor.dtype) for name, tensor in expected.items()):
        raise ValueError("Model weights have invalid keys, shape, type or values.")
    policy.load_state_dict(state)
    export_actor(policy, directory, track, kart, settings, config)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    rebuild_driver(parser.parse_args().directory)
