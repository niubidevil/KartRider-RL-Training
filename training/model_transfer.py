"""Export and inspect a portable PPO checkpoint with tensor-only model data."""

import argparse
from io import BytesIO
import json
import os
from pathlib import Path
import re
from zipfile import ZIP_DEFLATED, ZipFile

from stable_baselines3.common.vec_env import DummyVecEnv
from batch_env import BatchSampling

from checkpoint import SHARED_FORMAT, restore_checkpoint
from environment import DEFAULT_KART, DEFAULT_TRACK, KartSimEnvironment
from export_policy import export_policy
from race_rollout import race_step_budget
from settings import saved_settings

MEMBERS = {"state.json", "policy.pth", "policy.optimizer.pth"}
MAX_MEMBER = 16 * 1024 * 1024


def read_member(archive, name):
    entry = archive.getinfo(name)
    if entry.file_size > MAX_MEMBER:
        raise ValueError(f"{name} exceeds the model size limit.")
    return archive.read(entry)


def export_model(source, destination, expected_steps=None):
    with ZipFile(BytesIO(source.read_bytes())) as archive:
        state = json.loads(read_member(archive, "state.json"))
        if expected_steps is not None and state["steps"] != expected_steps:
            raise ValueError("现存检查点与该场正式测跑的训练步数不一致。")
        if state["format"] == SHARED_FORMAT and set(archive.namelist()) == MEMBERS:
            params = {name: read_member(archive, name) for name in MEMBERS - {"state.json"}}
        else:
            with ZipFile(BytesIO(read_member(archive, "policy.zip"))) as policy:
                data = json.loads(read_member(policy, "data"))
                params = {name: read_member(policy, name) for name in MEMBERS - {"state.json"}}
                state["updates"] = data["_n_updates"]
                snapshots = state["environment"].get("environments", [state["environment"]])
                state["episodeStarts"] = [not snapshot["actions"] for snapshot in snapshots]
        state["format"] = SHARED_FORMAT
        state["config"].setdefault("track", DEFAULT_TRACK)
        state["config"].setdefault("kart", DEFAULT_KART)
        state["config"].setdefault("policyMode", "speed")
        state["config"]["settings"] = saved_settings(state["config"].get("settings"))
        state["config"]["parent"] = ""
        if state['config'].get('fastestOnly'):
            state['config'].pop('pendingSegmentPublication', None)
        if not state['config'].get('automatic'):
            state['config'].pop('stopReason', None)
        with ZipFile(destination, "x", ZIP_DEFLATED) as output:
            output.writestr("state.json", json.dumps(state, allow_nan=False))
            for name, contents in params.items():
                output.writestr(name, contents)


def inspect_model(path, policy_output=None):
    with ZipFile(path) as archive:
        if len(archive.infolist()) != len(MEMBERS) or set(archive.namelist()) != MEMBERS:
            raise ValueError("Choose a PPKDC model export ZIP.")
        for name in MEMBERS:
            if archive.getinfo(name).file_size > MAX_MEMBER:
                raise ValueError("Model file exceeds the size limit.")
        state = json.loads(read_member(archive, "state.json"))
    if state["format"] != SHARED_FORMAT:
        raise ValueError("Unsupported model export format.")
    config = state["config"]
    config.setdefault("track", DEFAULT_TRACK)
    config.setdefault("kart", DEFAULT_KART)
    config.setdefault("policyMode", "speed")
    active_revision = os.environ.get("PPKDC_GAME_REVISION", "b506105df7f7891520296afed2d97b8eb62cf06d")
    if config.get("gameRevision", active_revision) != active_revision:
        raise ValueError("Select the KartSim version used to train this model.")
    settings = config["settings"] = saved_settings(config.get("settings"))
    steps, target, initial = state["steps"], config["targetSteps"], config["startSteps"]
    fixed = config.get("fixedInterval", 0)
    race_target = config.get("targetRaces", 0)
    race_interval = config.get("checkpointRaces", 0)
    race_count = config.get("completedRaces", 0)
    derived_budget = config.get("autoRaceBudget", False)
    automatic = config.get("automatic", False)
    seconds = config.get('trainingSeconds', 0)
    if type(seconds) is not int or not 0 <= seconds <= 86400 or seconds and (
            config.get('fastestOnly') is not True or fixed or race_target or race_interval):
        raise ValueError('Invalid training time budget.')
    if not all(type(value) is int and 0 <= value <= 2**53 - 1 for value in
               (steps, target, initial, fixed, state["updates"], race_target, race_interval, race_count)):
        raise ValueError("Invalid training counters.")
    if type(derived_budget) is not bool or derived_budget and (not race_target or config["policyMode"] != "full"):
        raise ValueError("Invalid automatic race budget.")
    if type(automatic) is not bool or automatic and (fixed or race_interval or config["policyMode"] != "full"):
        raise ValueError("Invalid automatic training segments.")
    cores = config.get('cores', 1)
    if type(cores) is not int or not 1 <= cores <= 8:
        raise ValueError('Invalid training core count.')
    maximum_steps = race_step_budget(race_target, settings) if derived_budget else settings["groupStepBudget"]
    if steps < initial or target <= initial or fixed > 1_000_000 or fixed % settings["nSteps"] or (
            not (fixed or race_interval) and (not seconds and not automatic and steps > target or target - initial > maximum_steps)) or (
            race_target > 100_000 or race_interval > 100_000 or race_count > steps - initial or
            sum(bool(value) for value in (fixed, race_target, race_interval)) > 1):
        raise ValueError("Invalid training budget.")
    if automatic and not seconds:
        segments = config.get("completedSegments")
        segment_start = config.get("segmentStartSteps")
        first_race = config.get("segmentStartRaces")
        size = target - initial
        if (not all(type(value) is int and 0 <= value <= steps for value in (segments, segment_start, first_race)) or
                not initial <= segment_start <= steps or not first_race <= race_count or
                size % settings["nSteps"] or steps - segment_start > size or
                (race_target and (first_race != segments * race_target or race_count - first_race >= race_target)) or
                (not race_target and (segment_start != initial + segments * size or steps - segment_start >= size))):
            raise ValueError("Invalid automatic segment progress.")
        if 'pendingSegmentPublication' in config:
            publication = config['pendingSegmentPublication']
            if (not isinstance(publication, str) or not re.fullmatch(r'[0-9a-f]{8}', publication) or
                    not segments or segment_start != steps or first_race != race_count):
                raise ValueError('Invalid pending segment publication.')
    if not 0.000001 <= config["learningRate"] <= 0.01 or not 0 <= config["seed"] < 2**32:
        raise ValueError("Invalid training parameters.")
    snapshots = state["environment"].get("environments", [state["environment"]])
    if (len(snapshots) != settings["environments"] or any(len(item["actions"]) > 112_501 for item in snapshots) or
            not isinstance(state["episodeStarts"], list) or len(state["episodeStarts"]) != len(snapshots) or
            any(type(value) is not bool for value in state["episodeStarts"])):
        raise ValueError("Invalid episode state.")
    if settings["environments"] > 1:
        env = BatchSampling(config["policyMode"], config["track"], config["kart"], settings, config.get("course"))
        environment = env
    else:
        environment = KartSimEnvironment(mode=config["policyMode"], track=config["track"], kart=config["kart"],
                                         settings=settings, course=config.get("course"))
        env = DummyVecEnv([lambda: environment])
    try:
        model, _ = restore_checkpoint(path, env, environment, device=state.get("sampling", {}).get("device", "cpu"))
        if policy_output and config.get('fastestOnly') and config['policyMode'] == 'full':
            model.save(policy_output)
            export_policy(model, policy_output.parent, config['track'], config['kart'], settings, config)
    finally:
        env.close()
    return {"config": config, "steps": steps}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("export", "inspect"))
    parser.add_argument("path", type=Path)
    parser.add_argument("output", type=Path, nargs="?")
    parser.add_argument("--expected-steps", type=int)
    args = parser.parse_args()
    if args.operation == "export":
        export_model(args.path, args.output, args.expected_steps)
    else:
        print(json.dumps(inspect_model(args.path, args.output), allow_nan=False))


if __name__ == "__main__":
    main()
