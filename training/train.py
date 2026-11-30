"""Train and evaluate a PPO speed policy against the local KartSim worker."""

import argparse
import json
import os
from pathlib import Path
import tempfile
from time import perf_counter
from uuid import uuid4

from stable_baselines3 import PPO
from stable_baselines3.common.callbacks import BaseCallback
from stable_baselines3.common.utils import FloatSchedule
from stable_baselines3.common.vec_env import DummyVecEnv
import torch

from checkpoint import read_checkpoint, restore_checkpoint, run_lock, save_checkpoint
from environment import (
    DEFAULT_KART, DEFAULT_TRACK, EVALUATION_CRUISES, QUALIFICATION_CRUISES, GAME_REVISION,
    KartSimEnvironment,
)
from export_policy import export_policy
from settings import DEFAULTS, driving_contract, validated

def emit(event, **fields):
    print(json.dumps({"event": event, **fields}, allow_nan=False), flush=True)


class Progress(BaseCallback):
    def __init__(self, record_directory=None, environment=None, attempt=None):
        super().__init__()
        self.episodes = []
        self.record_directory = record_directory
        self.environment = environment
        self.attempt = attempt or uuid4().hex[:8]

    def _on_step(self):
        for info in self.locals["infos"]:
            if info["outcome"] != "running":
                recording = f"train-{self.num_timesteps:012d}-{self.attempt}"
                if self.record_directory is not None:
                    save_json(self.record_directory / (recording + ".json"),
                              race_record(self.environment, info, "training", self.num_timesteps))
                self.episodes.append({
                    "steps": self.num_timesteps, "outcome": info["outcome"],
                    "timeMs": info["timeMs"], "crashes": info["crashes"],
                    "reward": info["episode"]["r"],
                    "laps": self.environment.lap_target if self.environment is not None else None,
                    "raceMode": self.environment.race_mode if self.environment is not None else None,
                    "raceRecord": recording if self.record_directory is not None else None,
                    "telemetry": info['telemetry'], "rewardComponents": info['rewardComponents'],
                })
        return True


def evaluate(environment, model, cruise, qualification=False, capture=False):
    observation, _ = environment.reset(options={"cruise": cruise, 'qualification': qualification, 'capture': capture})
    trajectory = []
    segments = []
    previous = environment.state
    split_start = 0
    while True:
        if model is None:
            observation, _, terminated, truncated, info = environment.step_baseline()
        else:
            action = model.predict(observation, deterministic=True)[0].item()
            observation, _, terminated, truncated, info = environment.step(action)
        trajectory.append([info["timeMs"], info["position"]["x"], info["position"]["z"]])
        if (previous["lap"], previous["section"]) != (info["lap"], info["section"]):
            segments.append([previous["lap"], previous["section"], info["timeMs"] - split_start])
            split_start = info["timeMs"]
        previous = info
        if terminated or truncated:
            result = {
                "cruise": cruise, "outcome": info["outcome"], "timeMs": info["timeMs"],
                "crashes": info["crashes"], "distance": info["distance"], "trajectory": trajectory,
                "lap": info['lap'], "section": info['section'],
                "segments": segments, "telemetry": info['telemetry'], "rewardComponents": info['rewardComponents'],
            }
            if capture:
                result['edges'] = environment.edges
            return result


def configure_cpu(cores):
    torch.set_num_threads(cores)
    if os.name != "nt":
        return
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.GetProcessAffinityMask.argtypes = [
        wintypes.HANDLE, ctypes.POINTER(ctypes.c_size_t), ctypes.POINTER(ctypes.c_size_t),
    ]
    kernel.SetProcessAffinityMask.argtypes = [wintypes.HANDLE, ctypes.c_size_t]
    handle = kernel.GetCurrentProcess()
    process_mask, system_mask = ctypes.c_size_t(), ctypes.c_size_t()
    if not kernel.SetPriorityClass(handle, 0x4000) or not kernel.GetProcessAffinityMask(
        handle, ctypes.byref(process_mask), ctypes.byref(system_mask)
    ):
        raise ctypes.WinError(ctypes.get_last_error())
    available = [1 << i for i in range(process_mask.value.bit_length()) if process_mask.value & (1 << i)]
    if not kernel.SetProcessAffinityMask(handle, sum(available[:cores])):
        raise ctypes.WinError(ctypes.get_last_error())


def make_model(args, vector_env, settings, environment):
    learning_rate = args.learning_rate if args.learning_rate is not None else 0.0003
    ppo = dict(learning_rate=learning_rate, gamma=settings['gamma'], gae_lambda=settings['gaeLambda'],
               clip_range=settings['clipRange'], ent_coef=settings['entCoef'], target_kl=settings['targetKl'] or None,
               n_steps=settings['nSteps'], batch_size=settings['batchSize'], n_epochs=settings['nEpochs'])
    if args.resume:
        manifest = args.resume.with_name("policy.json")
        parent = json.loads(manifest.read_text(encoding="utf-8")) if manifest.is_file() else {}
        expected_format = "ppkdc-full-v1" if args.policy_mode == "full" else "ppkdc-speed-v1"
        if (parent.get("track", DEFAULT_TRACK), parent.get("kart", DEFAULT_KART)) != (args.track, args.kart):
            raise ValueError("The source policy belongs to a different track or vehicle.")
        for key, actual in (('gameRevision', GAME_REVISION), ('trackHash', environment.track_hash),
                            ('kartHash', environment.kart_hash), ('laps', environment.lap_target),
                            ('raceMode', environment.race_mode)):
            if parent.get(key) is not None and parent[key] != actual:
                raise ValueError(f"The source policy uses incompatible race data ({key}).")
        if parent.get("format", expected_format) != expected_format or driving_contract(parent.get('settings', DEFAULTS), args.policy_mode) != driving_contract(settings, args.policy_mode):
            raise ValueError("The source policy uses a different control mode.")
        model = PPO.load(
            args.resume, env=vector_env, device="cpu", custom_objects=ppo,
        )
        model.set_random_seed(args.seed)
    else:
        model = PPO(
            "MlpPolicy", vector_env, seed=args.seed, device="cpu", **ppo, policy_kwargs={"net_arch": [32, 32]},
        )
        if settings['demoEpochs']:
            imitate(model, environment, settings['demoEpochs'])
    config = {
        "seed": args.seed, "learningRate": learning_rate, "parent": str(args.resume or ""),
        "trainingCruises": settings['trainingCruises'], "settings": settings, "settingsVersion": 1,
        "evaluationCruises": QUALIFICATION_CRUISES if args.qualification else EVALUATION_CRUISES,
        "startSteps": model.num_timesteps, "targetSteps": model.num_timesteps + args.steps,
        "learningRateChanges": [], "policyMode": args.policy_mode,
        "track": args.track, "kart": args.kart,
    }
    return model, config


def imitate(model, environment, epochs):
    path = next((Path(__file__).resolve().parents[1] / '参考资料').glob('*1分32秒320-按键.json'))
    replay = environment.request_frame('demo', recording=json.loads(path.read_bytes()))
    actions = {mask: i for i, mask in enumerate(environment.full_actions)}
    examples = [(observation, actions[mask]) for observation, mask in replay['frames'] if mask in actions]
    if len(examples) < 32:
        raise ValueError('The reference replay yielded fewer than 32 clean action frames.')
    observations, targets = zip(*examples)
    inputs = torch.tensor(observations, dtype=torch.float32)
    labels = torch.tensor(targets, dtype=torch.long)
    with torch.no_grad():
        before = -model.policy.get_distribution(inputs).log_prob(labels).mean().item()
    for _ in range(epochs):
        for indices in torch.randperm(len(inputs)).split(128):
            distribution = model.policy.get_distribution(inputs[indices])
            loss = -distribution.log_prob(labels[indices]).mean()
            model.policy.optimizer.zero_grad()
            loss.backward()
            model.policy.optimizer.step()
    with torch.no_grad():
        after = -model.policy.get_distribution(inputs).log_prob(labels).mean().item()
    emit('demonstration', frames=len(examples), cutoffMs=replay['state']['timeMs'],
         finished=replay['state']['finished'], epochs=epochs, lossBefore=before, lossAfter=after)


def save_json(path, data):
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(data, allow_nan=False, ensure_ascii=False), encoding='utf-8')
    temporary.replace(path)


def race_record(environment, result, stage, steps):
    settings = environment.settings
    return {
        'format': 'ppkdc-key-edges-v1',
        'configuration': {
            'track': environment.track, 'kart': environment.kart, 'cruise': result['cruise'],
            'engineGrade': settings['engineGrade'], 'physicsFrameMs': 16, 'controlMs': environment.ticks * 16,
            'speed': 7, 'startSlot': 0, 'personalNitro': True, 'garageParts': [], 'flyingPet': None,
            'resourceVersion': 'p3553', 'startBoost': settings['startBoost'],
            'nitroInventory': settings['nitroInventory'], 'laps': environment.lap_target, 'raceMode': environment.race_mode,
            'gameRevision': GAME_REVISION, 'trackHash': environment.track_hash, 'kartHash': environment.kart_hash,
        },
        'actionIds': {'0': 'left', '1': 'right', '2': 'forward', '3': 'brake/reverse', '4': 'drift', '5': 'nitro', '8': 'instant'},
        'columns': ['milliseconds_since_GO', 'DrivingAction', 'down_1_or_up_0'],
        'stage': stage, 'steps': steps, 'outcome': result['outcome'], 'durationMs': result['timeMs'],
        'crashes': result['crashes'], 'edges': result['edges'], 'section': result['section'],
        'completedLaps': max(0, result['lap'] - 1),
    }


def execute(args):
    session_started = perf_counter()
    checkpoint = args.output / "checkpoint.zip"
    pause_marker = args.output / "pause.request"
    configure_cpu(args.cores)
    saved = read_checkpoint(checkpoint)["config"] if args.continue_session else None
    mode = saved.get("policyMode", "speed") if saved is not None else args.policy_mode
    track = saved.get("track", DEFAULT_TRACK) if saved is not None else args.track
    kart = saved.get("kart", DEFAULT_KART) if saved is not None else args.kart
    settings = validated(saved.get('settings') if saved is not None else args.settings)
    rollout = settings['nSteps']
    if args.checkpoint_interval and args.checkpoint_interval % rollout:
        raise ValueError('Checkpoint interval must be a multiple of the rollout size.')
    interval = args.checkpoint_interval or rollout
    fixed = args.checkpoint_interval > 0
    records_dir = args.output / 'records'
    records_dir.mkdir(exist_ok=True)
    environment = KartSimEnvironment(mode=mode, track=track, kart=kart, settings=settings, capture=True)
    vector_env = DummyVecEnv([lambda: environment])
    try:
        if args.continue_session:
            if (args.output / "evaluation.json").exists():
                raise ValueError("This completed run can be used as the parent of a new experiment.")
            model, config = restore_checkpoint(checkpoint, vector_env, environment)
            config.update(track=track, kart=kart)
            target = config['targetSteps']
            if args.total_training_steps is not None:
                target = config['startSteps'] + args.total_training_steps
            if args.append_steps:
                target += args.append_steps
            if target < config['targetSteps'] or (target - config['startSteps']) % rollout or (
                    not fixed and target - config['startSteps'] > settings['groupStepBudget']):
                raise ValueError('Additional training exceeds the budget or does not align with the rollout size.')
            if target != config['targetSteps']:
                config.setdefault('budgetChanges', []).append({'step': model.num_timesteps, 'from': config['targetSteps'], 'to': target})
                config['targetSteps'] = target
            if args.learning_rate is not None and args.learning_rate != config["learningRate"]:
                config["learningRateChanges"].append({
                    "step": model.num_timesteps, "from": config["learningRate"], "to": args.learning_rate,
                })
                config["learningRate"] = args.learning_rate
                model.learning_rate = args.learning_rate
                model.lr_schedule = FloatSchedule(args.learning_rate)
        else:
            environment.read_identity()
            model, config = make_model(args, vector_env, settings, environment)
        config['fixedInterval'] = args.checkpoint_interval
        config.setdefault('gameRevision', GAME_REVISION)
        config.update(laps=environment.lap_target, raceMode=environment.race_mode,
                      trackHash=environment.track_hash, kartHash=environment.kart_hash)
        if model.n_steps != rollout:
            raise ValueError("This policy uses an incompatible rollout size.")
        emit("start", steps=model.num_timesteps, startSteps=config["startSteps"], targetSteps=config["targetSteps"])
        update_started = perf_counter()
        spent = config.get('updateSeconds', 0)
        stop = config.get('stopReason')
        attempt = uuid4().hex[:8]
        while fixed or model.num_timesteps < config["targetSteps"]:
            if stop:
                break
            progress = Progress(records_dir, environment, attempt)
            model.learn(rollout, callback=progress, reset_num_timesteps=False)
            periodic = settings['evaluationInterval']
            if periodic and (model.num_timesteps - config['startSteps']) % periodic == 0:
                probe = KartSimEnvironment(mode=mode, track=track, kart=kart, settings=settings)
                try:
                    result = evaluate(probe, model, 150, qualification=True, capture=True)
                    save_json(records_dir / f"probe-{model.num_timesteps:012d}-{attempt}.json",
                              race_record(probe, result, 'evaluation', model.num_timesteps))
                finally:
                    probe.close()
                best = config.get('bestPeriodic')
                good = result['outcome'] == 'finished' and (best is None or result['crashes'] < best['crashes'] or
                       (result['crashes'] == best['crashes'] and result['timeMs'] < best['timeMs'] - settings['minImprovementMs']))
                if good:
                    config['bestPeriodic'] = {key: result[key] for key in ('timeMs', 'crashes')}
                config['withoutImprovement'] = 0 if good else config.get('withoutImprovement', 0) + 1
                emit('periodic', steps=model.num_timesteps, outcome=result['outcome'], timeMs=result['timeMs'],
                     crashes=result['crashes'], withoutImprovement=config['withoutImprovement'])
                if settings['earlyPatience'] and config['withoutImprovement'] >= settings['earlyPatience']:
                    stop = 'early-stop'
            config['updateSeconds'] = spent + perf_counter() - session_started
            if settings['wallBudgetSeconds'] and config['updateSeconds'] >= settings['wallBudgetSeconds']:
                stop = 'time-budget'
            if stop:
                config['stopReason'] = stop
            pause = pause_marker.exists() or (args.pause_at is not None and model.num_timesteps >= args.pause_at)
            sealed = stop or pause or (model.num_timesteps - config['startSteps']) % interval == 0
            if sealed:
                save_checkpoint(checkpoint, model, environment, config)
            for episode in progress.episodes:
                emit("episode", **episode)
            update_finished = perf_counter()
            emit("update", steps=model.num_timesteps, learningRate=config["learningRate"],
                 approximateKl=float(model.logger.name_to_value["train/approx_kl"]),
                 stepsPerSecond=rollout / max(update_finished - update_started, 0.001),
                 sessionSeconds=update_finished - session_started, sealed=bool(sealed))
            update_started = update_finished
            if pause:
                pause_marker.unlink(missing_ok=True)
                emit("paused", steps=model.num_timesteps, raceTime=environment.state["timeMs"],
                     distance=environment.state["distance"])
                return
        emit("evaluating", steps=model.num_timesteps)
        with tempfile.TemporaryDirectory(dir=args.output) as temporary:
            candidate = Path(temporary) / "policy.zip"
            model.save(candidate)
            candidate.replace(args.output / "policy.zip")
        export_policy(model, args.output, track, kart, settings, config)
        speeds = config["evaluationCruises"]
        qualification = tuple(speeds) == QUALIFICATION_CRUISES
        def run_evaluations(driver, stage, prefix):
            results = []
            records = []
            for index, speed in enumerate(speeds, start=1):
                race = evaluate(environment, driver, speed, qualification, capture=True)
                index_name = f'{prefix}-{model.num_timesteps:012d}-{index:03d}-{attempt}'
                record = race_record(environment, race, stage, model.num_timesteps)
                save_json(records_dir / (index_name + '.json'), record)
                records.append(record)
                race.pop('edges')
                race['raceRecord'] = index_name
                results.append(race)
            return results, records

        candidates, candidate_records = run_evaluations(model, 'evaluation', 'eval')
        save_json(args.output / 'keys.json', candidate_records)
        baselines, _ = run_evaluations(None, 'baseline', 'baseline')
        grade, ticks, instant, launch, inventory = driving_contract(settings, mode)
        protocol = f"kart{kart}-full-input-v1" if mode == "full" else f"kart{kart}-speed-offset-v1"
        if driving_contract(settings, mode) != driving_contract(DEFAULTS, mode):
            protocol += f'-grade{grade}-ticks{ticks}-instant{int(instant)}-start{int(launch)}-nitro{int(inventory)}'
        report = {
            "steps": model.num_timesteps, "config": config,
            "protocol": protocol,
            "baseline": baselines,
            "candidate": candidates,
        }
        save_json(args.output / 'evaluation.json', report)
        emit("complete", steps=model.num_timesteps, reason=stop or 'target')
    finally:
        vector_env.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--steps", type=int, default=4096)
    parser.add_argument("--seed", type=int, default=17)
    parser.add_argument("--learning-rate", type=float)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--qualification", action="store_true")
    parser.add_argument("--cores", type=int, choices=range(1, 9), default=1)
    parser.add_argument("--policy-mode", choices=("speed", "full"), default="full")
    parser.add_argument("--track", default=DEFAULT_TRACK)
    parser.add_argument("--kart", type=int, default=DEFAULT_KART)
    parser.add_argument("--pause-at", type=int)
    parser.add_argument('--settings', type=json.loads, default={})
    parser.add_argument('--append-steps', type=int, default=0)
    parser.add_argument('--total-training-steps', type=int)
    parser.add_argument('--checkpoint-interval', type=int, default=0)
    start_mode = parser.add_mutually_exclusive_group()
    start_mode.add_argument("--resume", type=Path)
    start_mode.add_argument("--continue-session", action="store_true")
    args = parser.parse_args()
    args.settings = validated(args.settings)
    rollout = args.settings['nSteps']
    if not args.continue_session and (args.steps < rollout or args.steps % rollout or args.steps > args.settings['groupStepBudget']):
        parser.error(f"--steps must be a positive multiple of {rollout} within the budget")
    if args.append_steps < 0 or (not args.continue_session and (args.append_steps or args.total_training_steps is not None)):
        parser.error('Additional steps require --continue-session.')
    if args.settings['demoEpochs'] and (args.resume or args.policy_mode != 'full' or
            (args.track, args.kart) != ('village_R01', 1587) or driving_contract(args.settings, 'full') != (9, 1, True, True, True)):
        parser.error('Reference imitation requires a fresh full-control village_R01 / kart1587 policy, grade 9, instant and one-tick actions.')
    if args.learning_rate is not None and not 0.000001 <= args.learning_rate <= 0.01:
        parser.error("--learning-rate must be between 0.000001 and 0.01")
    if not args.continue_session:
        args.output.mkdir(parents=True, exist_ok=False)
    with run_lock(args.output / "training.lock"):
        execute(args)


if __name__ == "__main__":
    main()
