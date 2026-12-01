"""Replay a frozen policy to generate a new diagnostic record."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
from uuid import uuid4

from stable_baselines3 import PPO

from environment import KartSimEnvironment, QUALIFICATION_CRUISES
from scenarios import CRUISE, DEBUG, QUALIFICATION, STANDARD
from settings import saved_settings
from train import configure_cpu, evaluate, race_record, save_json


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("policy", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("generation")
    parser.add_argument("scenario", choices=(STANDARD, *DEBUG, *QUALIFICATION))
    args = parser.parse_args()
    configure_cpu(1)
    manifest = json.loads(args.policy.with_name("policy.json").read_bytes())
    if manifest["format"] not in ("ppkdc-full-v1", "ppkdc-full-v2", "ppkdc-speed-v1"):
        raise ValueError("The published policy format is unavailable.")
    full = manifest["format"] != "ppkdc-speed-v1"
    environment = KartSimEnvironment(mode="full" if full else "speed", track=manifest["track"],
                                    kart=manifest["kart"], settings=saved_settings(manifest.get("settings")))
    try:
        environment.read_identity()
        for key, value in environment.race_protocol["definition"].items():
            if key in ("gameRevision", "trackHash", "kartHash", "laps", "raceMode") and key in manifest and manifest[key] != value:
                raise ValueError(f"Policy race contract differs from local resources ({key}).")
        expected = manifest.get("raceProtocol")
        if expected and expected["id"] != environment.race_protocol["id"]:
            raise ValueError("Policy race protocol differs from the local driving protocol.")
        model = PPO.load(args.policy, device="cpu")
        qualification = True
        report_path = args.policy.with_name('evaluation.json')
        if args.scenario == STANDARD and report_path.is_file():
            config = json.loads(report_path.read_bytes()).get('config', {})
            if config.get('fastestOnly') or config.get('rankedRecords') and not (
                    config.get('course') or config.get('evaluationPlan') or
                    tuple(config.get('evaluationCruises', [])) == QUALIFICATION_CRUISES):
                qualification = False
        result = evaluate(environment, model, CRUISE, qualification=qualification, capture=True, scenario=args.scenario)
        record = race_record(environment, result, "diagnostic", model.num_timesteps)
        record["raceProtocol"] = environment.race_protocol
        record["diagnostic"] = {"generation": args.generation, "modelSha256": sha256(args.policy.read_bytes()).hexdigest()}
        identifier = f"verify-{model.num_timesteps:012d}-{uuid4().hex[:8]}"
        args.destination.mkdir(exist_ok=True)
        save_json(args.destination / (identifier + ".json"), record)
        print(json.dumps({"record": identifier, "scenario": args.scenario, "outcome": result["outcome"]}))
    finally:
        environment.close()


if __name__ == "__main__":
    main()
