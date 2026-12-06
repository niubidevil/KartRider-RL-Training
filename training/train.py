"""Train and evaluate a PPO speed policy against the local KartSim worker."""

import argparse
from hashlib import sha256
import json
import os
import re
from pathlib import Path
from shutil import copyfile
from time import perf_counter, time_ns
from uuid import uuid4

if __name__ == "__main__":
    dispatch_claim = os.environ.pop("PPKDC_DISPATCH_CLAIM", None)
    if dispatch_claim:
        try:
            # Keep this handle open until process exit so Windows releases the claim even after a crash.
            dispatch_handle = open(dispatch_claim, "x+b", buffering=0)
            if os.name == "nt":
                from msvcrt import LK_NBLCK, locking
                locking(dispatch_handle.fileno(), LK_NBLCK, 1)
                if dispatch_handle.read(1):
                    raise SystemExit("Training dispatch was revoked.")
            dispatch_handle.write(str(os.getpid()).encode("ascii"))
        except FileExistsError:
            raise SystemExit("Training dispatch was revoked or already claimed.") from None

from training_metrics import MeasuredPPO as PPO
from stable_baselines3.common.callbacks import BaseCallback
from stable_baselines3.common.utils import FloatSchedule
from stable_baselines3.common.vec_env import DummyVecEnv
import torch

from checkpoint import preserve_rng, read_checkpoint, restore_checkpoint, run_lock, save_checkpoint
from batch_env import BatchSampling
from curriculum import PHASES, course_plan, development_gate
from degradation import check_degradation
from environment import (
    DEFAULT_KART, DEFAULT_TRACK, EVALUATION_CRUISES, QUALIFICATION_CRUISES, GAME_REVISION,
    KartSimEnvironment,
)
from export_policy import export_policy
from publication import generation_path, latest_path, publish, replace_json
from race_rollout import learn_race_batch, race_step_budget
from runtime_probe import working_set
from scenarios import CRUISE, DEBUG, QUALIFICATION, SCENARIO_HASH, STANDARD, VERSION, evaluation_identity
from settings import LEGACY_DEFAULTS, driving_contract, driving_settings, policy_contract, saved_settings, validated

def emit(event, **fields):
    print(json.dumps({"event": event, **fields}, allow_nan=False), flush=True)


class Progress(BaseCallback):
    def __init__(self, record_directory=None, environment=None, attempt=None):
        super().__init__()
        self.episodes = []
        self.record_directory = record_directory
        self.environment = environment
        self.attempt = attempt or uuid4().hex[:8]
        self.course_counts = {"formal": 0, "practice": 0}
        self.physical_steps = 0

    def _on_step(self):
        if self.environment and self.environment.course:
            for info in self.locals["infos"]:
                self.course_counts["practice" if info.get("practice") else "formal"] += 1
        infos = self.locals["infos"]
        for slot, info in enumerate(infos):
            self.physical_steps += info["physicalSteps"]
            if info["outcome"] != "running":
                step = self.num_timesteps - len(infos) + slot + 1
                recording = f"train-{step:012d}-{self.attempt}"
                if self.record_directory is not None:
                    save_json(self.record_directory / (recording + ".json"),
                              race_record(self.environment, info, "training", step))
                self.episodes.append({
                    "steps": step, "outcome": info["outcome"],
                    "timeMs": info["timeMs"], "crashes": info["crashes"],
                    "distance": info["distance"],
                    "lap": info["lap"], "section": info["section"],
                    **({"practice": info["practice"]} if info.get("practice") else {}),
                    "reward": info["episode"]["r"],
                    "laps": self.environment.lap_target if self.environment is not None else None,
                    "raceMode": self.environment.race_mode if self.environment is not None else None,
                    "raceRecord": recording if self.environment is not None else None,
                    "telemetry": info['telemetry'], "rewardComponents": info['rewardComponents'],
                    **({'techniques': info['techniques']} if info.get('techniques') else {}),
                })
        return True


def evaluate(environment, model, cruise, qualification=False, capture=False, scenario=None):
    observation, _ = environment.reset(options={"cruise": cruise, 'qualification': qualification,
                                                'capture': capture, 'scenario': scenario})
    trajectory = []
    segments = []
    previous = environment.state
    distance_samples = [(previous['distance'], previous['timeMs'])]
    states = sha256() if scenario else None
    handover = environment.state
    split_start = 0
    while True:
        if model is None:
            observation, _, terminated, truncated, info = environment.step_baseline()
        else:
            action = model.predict(observation, deterministic=True)[0]
            observation, _, terminated, truncated, info = environment.step(action)
        trajectory.append([info["timeMs"], info["position"]["x"], info["position"]["z"]])
        distance_samples.append((info['distance'], info['timeMs']))
        if states is not None:
            states.update(json.dumps(environment.state, sort_keys=True, separators=(",", ":"), allow_nan=False).encode())
            states.update(b"\n")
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
                if info.get('techniques'):
                    result['techniques'] = info['techniques']
                result.update(environment.resources)
                if info['outcome'] == 'finished':
                    threshold = info['distance'] - 500
                    if distance_samples[0][0] <= threshold:
                        crossing = next(at for distance, at in distance_samples if distance >= threshold)
                        result['final500Ms'] = info['timeMs'] - crossing
            if states is not None:
                launch = [handover[key] for key in ("position", "forward", "speedKmh")]
                result.update(scenario=scenario, handoverTick=handover["ticks"], decisions=len(trajectory),
                              physicalSteps=info["ticks"], trajectoryHash=states.hexdigest(),
                              startHash=sha256(json.dumps(launch, sort_keys=True, separators=(",", ":")).encode()).hexdigest())
            return result


def configure_cpu(cores, slots=None):
    torch.set_num_threads(cores)
    if os.name != "nt":
        if slots is not None and hasattr(os, "sched_setaffinity"):
            available = sorted(os.sched_getaffinity(0))
            os.sched_setaffinity(0, {available[index] for index in slots})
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
    selected = available[:cores] if slots is None else [available[index] for index in slots]
    if not kernel.SetProcessAffinityMask(handle, sum(selected)):
        raise ctypes.WinError(ctypes.get_last_error())


def parent_manifest(policy):
    metadata = policy.with_name("policy.json")
    return json.loads(metadata.read_bytes()) if metadata.is_file() else {}


def make_model(args, vector_env, settings, environment):
    device = getattr(args, "device", None) or "cpu"
    learning_rate = args.learning_rate if args.learning_rate is not None else 0.0003
    ppo = dict(learning_rate=learning_rate, gamma=settings['gamma'], gae_lambda=settings['gaeLambda'],
               clip_range=settings['clipRange'], ent_coef=settings['entCoef'], target_kl=settings['targetKl'] or None,
               n_steps=settings['nSteps'] // vector_env.num_envs, batch_size=settings['batchSize'], n_epochs=settings['nEpochs'])
    if args.resume:
        initialize = bool(args.derive_from or getattr(args, 'fastest_only', False))
        parent = parent_manifest(args.resume)
        parent_settings = saved_settings(parent.get('settings'))
        formats = ("ppkdc-full-v1", "ppkdc-full-v2") if args.policy_mode == "full" else ("ppkdc-speed-v1",)
        if (parent.get("track", DEFAULT_TRACK), parent.get("kart", DEFAULT_KART)) != (args.track, args.kart):
            raise ValueError("The source policy belongs to a different track or vehicle.")
        for key, actual in (('gameRevision', GAME_REVISION), ('trackHash', environment.track_hash),
                            ('kartHash', environment.kart_hash), ('laps', environment.lap_target),
                            ('raceMode', environment.race_mode)):
            if parent.get(key) is not None and parent[key] != actual:
                raise ValueError(f"The source policy uses incompatible race data ({key}).")
        if parent.get("format", formats[0]) not in formats or (
                policy_contract(parent_settings, args.policy_mode) != policy_contract(settings, args.policy_mode)):
            raise ValueError("The source policy uses a different control mode.")
        if parent_settings['environments'] != settings['environments'] and not initialize:
            raise ValueError("Changing the source sampling topology requires a derived task.")
        if parent.get("trainingDevice", "cpu") != device and not initialize:
            raise ValueError("Changing the source training device requires a derived task.")
        if initialize:
            source = PPO.load(args.resume, device="cpu")
            model = PPO("MlpPolicy", vector_env, seed=args.seed, device=device, **ppo,
                        policy_kwargs={"net_arch": source.policy.net_arch})
            model.policy.load_state_dict(source.policy.state_dict())
        else:
            model = PPO.load(args.resume, env=vector_env, device=device, custom_objects=ppo)
            model.set_random_seed(args.seed)
    else:
        model = PPO(
            "MlpPolicy", vector_env, seed=args.seed, device=device, **ppo, policy_kwargs={"net_arch": [32, 32]},
        )
        if settings['demoEpochs']:
            imitate(model, environment, settings['demoEpochs'])
    config = {
        "seed": args.seed, "learningRate": learning_rate, "parent": str(args.resume or ""), "cores": args.cores,
        "trainingCruises": settings['trainingCruises'], "settings": settings, "settingsVersion": 1,
        "evaluationCruises": EVALUATION_CRUISES,
        "startSteps": model.num_timesteps, "targetSteps": model.num_timesteps + args.steps,
        "targetRaces": args.target_races, "checkpointRaces": args.checkpoint_races, "completedRaces": 0,
        "autoRaceBudget": args.auto_race_budget,
        "learningRateChanges": [], "policyMode": args.policy_mode,
        "track": args.track, "kart": args.kart,
    }
    if args.qualification:
        config["evaluationPlan"] = {"version": VERSION, "scenarioSetHash": SCENARIO_HASH}
    if args.derive_from:
        config["derivedFrom"] = {**args.derive_from, "sourceModelSteps": source.num_timesteps,
                                 "optimizer": "reinitialized", "learningRate": learning_rate, "budgetSteps": args.steps}
    if environment.course:
        config["course"] = environment.course
        config["courseDecisions"] = {"formal": 0, "practice": 0}
    if args.automatic:
        config.update(automatic=True, completedSegments=0, segmentStartSteps=model.num_timesteps, segmentStartRaces=0)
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
            **({'practice': result['practice']} if result.get('practice') else {}),
        },
        'actionIds': {'0': 'left', '1': 'right', '2': 'forward', '3': 'brake/reverse', '4': 'drift', '5': 'nitro', '8': 'instant'},
        'columns': ['milliseconds_since_GO', 'DrivingAction', 'down_1_or_up_0'],
        'stage': stage, 'steps': steps, 'outcome': result['outcome'], 'durationMs': result['timeMs'],
        'createdAt': time_ns() // 1_000_000,
        'crashes': result['crashes'], 'edges': result['edges'], 'section': result['section'],
        'completedLaps': max(0, result['lap'] - 1),
        **({'techniques': result['techniques']} if result.get('techniques') else {}),
        **({'scenario': result['scenario']} if 'scenario' in result else {}),
        **({'raceProtocol': environment.race_protocol} if hasattr(environment, 'race_protocol') else {}),
    }


def build_segment(staging, environment, model, config, attempt):
    records_dir = staging / 'records'
    records_dir.mkdir()
    track, kart, mode, settings = environment.track, environment.kart, environment.mode, environment.settings
    target_races = config.get("targetRaces", 0)
    speeds = config["evaluationCruises"]
    scenario_plan = config.get("evaluationPlan")
    course = config.get("course")
    if scenario_plan and scenario_plan != {"version": VERSION, "scenarioSetHash": SCENARIO_HASH}:
        raise ValueError("The saved evaluation scenario set is unavailable.")
    qualification = bool(scenario_plan) or tuple(speeds) == QUALIFICATION_CRUISES
    evaluation_start = perf_counter()
    ranked = config.get('rankedRecords', False)
    fastest_only = config.get('fastestOnly', False)
    if not target_races or qualification or course or ranked:
        emit("evaluating", steps=model.num_timesteps, completedRaces=config["completedRaces"])

    def run_evaluations(driver, stage, prefix):
        results = []
        cases = ([(CRUISE, scenario) for scenario in (
            (*QUALIFICATION, STANDARD, *DEBUG) if scenario_plan else (STANDARD, *DEBUG))]
                 if scenario_plan or course else [(speed, None) for speed in speeds])
        for index, (speed, scenario) in enumerate(cases, start=1):
            race = evaluate(environment, driver, speed, qualification or bool(course), capture=True, scenario=scenario)
            index_name = f'{prefix}-{model.num_timesteps:012d}-{index:03d}-{attempt}'
            if not ranked or (stage == 'evaluation' and scenario == STANDARD and race['outcome'] == 'finished'):
                save_json(records_dir / (index_name + '.json'), race_record(environment, race, stage, model.num_timesteps))
            race.pop('edges')
            race['raceRecord'] = index_name
            results.append(race)
        return results

    if fastest_only:
        race = evaluate(environment, model, CRUISE, capture=True, scenario=STANDARD)
        record = f'eval-{model.num_timesteps:012d}-000-{attempt}'
        if race['outcome'] == 'finished':
            save_json(records_dir / (record + '.json'), race_record(environment, race, 'evaluation', model.num_timesteps))
        race.pop('edges')
        race['raceRecord'] = record
        candidates, baselines = [race], []
    elif qualification or course or (not ranked and not target_races):
        candidates = run_evaluations(model, 'evaluation', 'eval')
        baselines = run_evaluations(None, 'baseline', 'baseline')
    else:
        candidates, baselines = [], []
    grade, ticks, instant, launch, inventory = driving_contract(settings, mode)
    protocol = f"kart{kart}-full-input-v1" if mode == "full" else f"kart{kart}-speed-offset-v1"
    if driving_contract(settings, mode) != driving_contract(LEGACY_DEFAULTS, mode):
        protocol += f'-grade{grade}-ticks{ticks}-instant{int(instant)}-start{int(launch)}-nitro{int(inventory)}'
    report = {
        "steps": model.num_timesteps, "config": config,
        "protocol": protocol,
        "baseline": baselines,
        "candidate": candidates,
        "metrics": {**config.get("metrics", {}), "evaluationSeconds": perf_counter() - evaluation_start},
    }
    if fastest_only:
        report.update(standard={'candidate': candidates[0]}, publishedAt=time_ns() // 1_000_000)
    elif scenario_plan:
        holdout_size = len(QUALIFICATION)
        report.update(evaluationPlan=scenario_plan, baseline=baselines[:holdout_size], candidate=candidates[:holdout_size],
                      standard={"candidate": candidates[holdout_size], "baseline": baselines[holdout_size]},
                      debug={"candidate": candidates[holdout_size + 1:], "baseline": baselines[holdout_size + 1:]},
                      raceProtocol=environment.race_protocol, policyProtocol=environment.policy_protocol,
                      evaluationProtocol=evaluation_identity(environment.race_protocol, environment.policy_protocol),
                      publishedAt=time_ns() // 1_000_000)
    elif course:
        report.update(candidate=[], baseline=[], standard={"candidate": candidates[0], "baseline": baselines[0]},
                      debug={"candidate": candidates[1:], "baseline": baselines[1:]})
    elif ranked:
        standard = {}
        for driver, stage, prefix in ((model, 'evaluation', 'eval'), (None, 'baseline', 'baseline')):
            race = evaluate(environment, driver, CRUISE, capture=True, scenario=STANDARD)
            index_name = f'{prefix}-{model.num_timesteps:012d}-000-{attempt}'
            if driver is not None and race['outcome'] == 'finished':
                save_json(records_dir / (index_name + '.json'), race_record(environment, race, stage, model.num_timesteps))
            race.pop('edges')
            standard['candidate' if driver is not None else 'baseline'] = {**race, 'raceRecord': index_name}
        report.update(candidate=[standard['candidate']], baseline=[standard['baseline']], standard=standard,
                      debug={'candidate': [], 'baseline': []})
    if course and not fastest_only:
        report["courseReview"] = development_gate(report["standard"]["candidate"], report["debug"]["candidate"])
    report["generation"] = f"{model.num_timesteps:012d}-{attempt}"
    model.save(staging / 'policy.zip')
    export_policy(model, staging, track, kart, settings, config)
    save_json(staging / 'evaluation.json', report)


def publish_segment(output, environment, model, config, attempt):
    generation = f"{model.num_timesteps:012d}-{attempt}"

    def build(staging):
        build_segment(staging, environment, model, config, attempt)
        copyfile(output / 'checkpoint.zip', staging / 'checkpoint.zip')

    def compare(index, report):
        result = {}
        official = report.get('standard', {}).get('candidate')
        if official and official['outcome'] == 'finished' and (
                not index['fastest'] or official['timeMs'] < index['fastest']['timeMs']):
            result['fastest'] = {'generation': generation, 'timeMs': official['timeMs'], 'record': official['raceRecord']}
        if config.get('course', {}).get('phase') == 'foundation' and report.get('courseReview', {}).get('ready'):
            result['foundation'] = {'generation': generation, 'record': official['raceRecord'],
                                    'timeMs': official['timeMs'], 'debugFinished': report['courseReview']['debugFinished']}
        if not report.get('evaluationProtocol'):
            return result
        protocol = report['evaluationProtocol']
        champion = index['champion']
        control = report['baseline']
        if champion and champion['protocol'] == protocol['id']:
            previous = generation_path(output, champion['generation']) / 'evaluation.json'
            control = json.loads(previous.read_bytes())['candidate']
        keys = ('scenario', 'outcome', 'timeMs', 'lap', 'crashes', 'startHash', 'trajectoryHash')
        pair = lambda rows: [{key: row[key] for key in keys} for row in rows]
        verdict = environment.request_frame('qualify', candidate=pair(report['candidate']), control=pair(control),
                                            marginMs=protocol['definition']['marginMs'])['verdict']
        if verdict['accepted']:
            result['champion'] = {'generation': generation, 'protocol': protocol['id'],
                                  'record': official['raceRecord'], 'improvementMs': verdict['improvementMs']}
        return result

    return publish(output, generation, build, compare)


def protect_fastest(output, model, config, best, result, rollback):
    regressed = best and (result['outcome'] != 'finished' or
                         result['timeMs'] > best['timeMs'] + max(2000, best['timeMs'] * 0.03))
    config['regressedRaces'] = config.get('regressedRaces', 0) + 1 if regressed else 0
    if not rollback or config['regressedRaces'] < 3:
        return
    best_model = PPO.load(generation_path(output, best['generation']) / 'policy.zip', device='cpu')
    model.policy.load_state_dict(best_model.policy.state_dict())
    rate = max(0.000001, config['learningRate'] * 0.5)
    model.policy.optimizer = model.policy.optimizer_class(model.policy.parameters(), lr=rate, **model.policy.optimizer_kwargs)
    model.learning_rate = rate
    model.lr_schedule = FloatSchedule(rate)
    config.update(learningRate=rate, regressedRaces=0)
    emit('rollback', steps=model.num_timesteps, generation=best['generation'], learningRate=rate)


def execute(args):
    session_started = perf_counter()
    checkpoint = args.output / "checkpoint.zip"
    pause_marker = args.output / "pause.request"
    configure_cpu(args.cores, getattr(args, "cpu_slots", None))
    saved_state = read_checkpoint(checkpoint) if args.continue_session else None
    saved = saved_state["config"] if saved_state is not None else None
    saved_device = saved_state.get("sampling", {}).get("device", "cpu") if saved_state is not None else None
    if saved_device and args.device and args.device != saved_device:
        raise ValueError("Changing the checkpoint training device requires a derived task.")
    args.device = saved_device or args.device or "cpu"
    if args.device == "cuda" and not torch.cuda.is_available():
        raise ValueError("CUDA is unavailable in the installed PyTorch runtime.")
    mode = saved.get("policyMode", "speed") if saved is not None else args.policy_mode
    track = saved.get("track", DEFAULT_TRACK) if saved is not None else args.track
    kart = saved.get("kart", DEFAULT_KART) if saved is not None else args.kart
    settings = saved_settings(saved.get('settings')) if saved is not None else args.settings
    if saved and 'environments' in args.explicit_settings and args.explicit_settings['environments'] != settings['environments']:
        raise ValueError('A different sampling topology requires a derived task.')
    course = saved.get('course') if saved is not None else course_plan(args.course, args.focus_section, args.flying_start)
    if course and course != course_plan(course['phase'], course.get('focus'), course.get('flying', False)):
        raise ValueError('The saved course plan is unavailable.')
    if course and course['phase'] == 'refinement' and saved is None:
        parent = json.loads(args.resume.with_name('evaluation.json').read_bytes())
        if not parent.get('courseReview', {}).get('ready') or parent['config'].get('course', {}).get('phase') != 'foundation':
            raise ValueError('Refinement requires a verified foundation checkpoint.')
    rollout = settings['nSteps']
    fixed_steps = saved.get('fixedInterval', args.checkpoint_interval) if saved is not None else args.checkpoint_interval
    fixed_races = saved.get('checkpointRaces', 0) if saved is not None else args.checkpoint_races
    if fixed_steps and fixed_steps % rollout:
        raise ValueError('Checkpoint interval must be a multiple of the rollout size.')
    interval = fixed_steps or rollout
    fixed = bool(fixed_steps or fixed_races)
    automatic = saved.get('automatic', False) if saved is not None else args.automatic
    records_dir = args.output / 'records'
    records_dir.mkdir(exist_ok=True)
    if settings["environments"] > 1:
        if args.target_races or args.checkpoint_races or saved and (saved.get('targetRaces') or saved.get('checkpointRaces')):
            raise ValueError("Race-count budgets require a single environment.")
        vector_env = BatchSampling(mode, track, kart, settings, course)
        environment = vector_env.envs[0]
        sampling = vector_env
    else:
        environment = KartSimEnvironment(mode=mode, track=track, kart=kart, settings=settings, capture=True, course=course)
        vector_env = DummyVecEnv([lambda: environment])
        sampling = environment
    try:
        if args.continue_session:
            report_file = latest_path(args.output) / "evaluation.json"
            continuation_races = args.total_training_races or saved.get('targetRaces', 0)
            if not automatic and report_file.exists() and 'pendingSegmentPublication' not in saved:
                reported_step = json.loads(report_file.read_text(encoding="utf-8")).get("steps")
                if not saved.get('targetRaces') or (reported_step == saved_state['steps'] and
                        continuation_races <= saved.get('completedRaces', 0)):
                    raise ValueError("This completed run needs a larger race target or a new experiment.")
            model, config = restore_checkpoint(checkpoint, vector_env, sampling, device=args.device)
            if vector_env.num_envs > 1:
                for record in records_dir.iterdir():
                    key = re.fullmatch(r'train-(\d{12})-[a-f0-9]{8}\.json', record.name)
                    if key and int(key[1]) > model.num_timesteps:
                        record.unlink()
                replace_json(args.output / "batch-committed.json", {"steps": model.num_timesteps})
            config.update(track=track, kart=kart, settings=settings)
            target = config['targetSteps']
            if args.total_training_steps is not None:
                target = config['startSteps'] + args.total_training_steps
            if args.append_steps:
                target += args.append_steps
            if automatic and (target != config['targetSteps'] or continuation_races != config.get('targetRaces', 0) or
                              args.learning_rate not in (None, config['learningRate'])):
                raise ValueError('Automatic training continues with the original parameters.')
            training_steps = target - config['startSteps']
            maximum_steps = (race_step_budget(continuation_races, settings) if config.get('autoRaceBudget')
                             else settings['groupStepBudget'])
            if target < config['targetSteps'] or training_steps % rollout or (not fixed and training_steps > maximum_steps):
                raise ValueError('Additional training exceeds the budget or does not align with the rollout size.')
            if target != config['targetSteps']:
                config.setdefault('budgetChanges', []).append({'step': model.num_timesteps, 'from': config['targetSteps'], 'to': target})
                config['targetSteps'] = target
            if args.total_training_races is not None:
                if not config.get('targetRaces') or args.total_training_races < config['targetRaces']:
                    raise ValueError('Additional races require an existing race budget.')
                config['targetRaces'] = args.total_training_races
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
            if vector_env.num_envs > 1:
                replace_json(args.output / "batch-committed.json", {"steps": model.num_timesteps})
        config['fixedInterval'] = fixed_steps
        completed_races = config.setdefault('completedRaces', 0)
        target_races = config.get('targetRaces', 0)
        previous_stop = config.get('stopReason')
        if (target_races or automatic) and not (automatic and previous_stop == 'time-budget'):
            config.pop('stopReason', None)
        if automatic and previous_stop == 'early-stop':
            config['withoutImprovement'] = 0
        if previous_stop == 'degradation':
            config['degradation']['consecutive'] = 0
            config.pop('stopReason', None)
        config.setdefault('gameRevision', GAME_REVISION)
        config.update(laps=environment.lap_target, raceMode=environment.race_mode,
                      trackHash=environment.track_hash, kartHash=environment.kart_hash)
        config.update(raceProtocol=environment.race_protocol, policyProtocol=environment.policy_protocol)
        config["device"] = args.device
        config['rankedRecords'] = args.ranked_records or config.get('rankedRecords', False)
        config['fastestOnly'] = args.fastest_only or config.get('fastestOnly', False)
        training_seconds = args.training_seconds or config.get('trainingSeconds', 0)
        if training_seconds:
            config['trainingSeconds'] = training_seconds
        timed = bool(training_seconds)
        if model.n_steps * vector_env.num_envs != rollout:
            raise ValueError("This policy uses an incompatible rollout size.")
        segment_progress = {}
        if automatic:
            segment_progress = {'completedSegments': config['completedSegments'],
                                'segmentProgress': completed_races - config['segmentStartRaces'] if target_races
                                else model.num_timesteps - config['segmentStartSteps']}
        step_limit = config['targetSteps'] + (config['segmentStartSteps'] - config['startSteps'] if automatic else 0)
        race_limit = target_races + (config['segmentStartRaces'] if automatic else 0) if target_races else 0
        worker_pid = vector_env.transport.worker.pid if vector_env.num_envs > 1 else environment.worker.pid
        emit("start", steps=model.num_timesteps, startSteps=config["startSteps"], targetSteps=step_limit,
             completedRaces=completed_races, trainerPid=os.getpid(), workerPid=worker_pid, device=args.device, **segment_progress)
        if target_races and completed_races < race_limit and model.num_timesteps >= step_limit:
            emit("paused", steps=model.num_timesteps, completedRaces=completed_races, reason='step-budget', **segment_progress)
            return
        update_started = perf_counter()
        spent = config.get('updateSeconds', 0)
        stop = config.get('stopReason')
        attempt = uuid4().hex[:8]

        def publish_pending_segment():
            publication = config.pop('pendingSegmentPublication')
            evaluation_started = perf_counter()
            with preserve_rng():
                probe = KartSimEnvironment(mode=mode, track=track, kart=kart, settings=settings)
                try:
                    index = publish_segment(args.output, probe, model, config, publication)
                finally:
                    probe.close()
            if automatic:
                config['updateSeconds'] = config.get('updateSeconds', 0) + perf_counter() - evaluation_started
                if settings['wallBudgetSeconds'] and config['updateSeconds'] >= settings['wallBudgetSeconds']:
                    config['stopReason'] = 'time-budget'
            save_checkpoint(checkpoint, model, sampling, config)
            return index

        def checkpoint_fastest(rollback):
            config['pendingSegmentPublication'] = attempt
            save_checkpoint(checkpoint, model, sampling, config)
            index = publish_pending_segment()
            result = json.loads((latest_path(args.output) / 'evaluation.json').read_bytes())['standard']['candidate']
            emit('periodic', steps=model.num_timesteps, outcome=result['outcome'], timeMs=result['timeMs'],
                 crashes=result['crashes'])
            protect_fastest(args.output, model, config, index['fastest'], result, rollback)
            save_checkpoint(checkpoint, model, sampling, config)

        if 'pendingSegmentPublication' in config:
            publish_pending_segment()
            if not automatic:
                emit("complete", steps=model.num_timesteps, reason=previous_stop or 'target', completedRaces=completed_races)
                return
            if pause_marker.exists() or config.get('stopReason') == 'time-budget':
                pause_marker.unlink(missing_ok=True)
                emit('paused', steps=model.num_timesteps, completedRaces=completed_races,
                     reason=config.get('stopReason'), **segment_progress)
                return
            emit('segment-ready', steps=model.num_timesteps, completedRaces=completed_races,
                 queuedAt=time_ns() // 1_000_000, **segment_progress)
            if args.yield_segment:
                return
        if automatic and previous_stop == 'time-budget':
            emit('paused', steps=model.num_timesteps, completedRaces=completed_races, reason=previous_stop, **segment_progress)
            return
        budget_started = perf_counter() if automatic or timed else session_started
        while timed or automatic or fixed or (model.num_timesteps < step_limit and (not target_races or completed_races < race_limit)):
            if stop:
                break
            progress = Progress(None if config['rankedRecords'] else records_dir, environment, attempt)
            previous_steps = model.num_timesteps
            previous_updates = model._n_updates
            if target_races:
                learn_race_batch(model, progress, min(rollout, step_limit - previous_steps),
                                 race_limit - completed_races)
            else:
                model.learn(rollout, callback=progress, reset_num_timesteps=False)
            samples = model.num_timesteps - previous_steps
            measured = {"decisions": samples, "physicalSteps": progress.physical_steps,
                        "samplingSeconds": model.sample_seconds, "optimizerSeconds": model.optimizer_seconds}
            totals = config.setdefault("metrics", {})
            for key, value in measured.items():
                totals[key] = totals.get(key, 0) + value
            if course:
                for role, total in progress.course_counts.items():
                    config["courseDecisions"][role] += total
            previous_races = completed_races
            completed_races += len(progress.episodes)
            config['completedRaces'] = completed_races
            periodic = 0 if config['fastestOnly'] else settings['evaluationInterval']
            if periodic and (previous_steps - config['startSteps']) // periodic < (
                    model.num_timesteps - config['startSteps']) // periodic:
                probe = KartSimEnvironment(mode=mode, track=track, kart=kart, settings=settings)
                try:
                    result = evaluate(probe, model, 150, qualification=True, capture=True)
                    if not config['rankedRecords']:
                        save_json(records_dir / f"probe-{model.num_timesteps:012d}-{attempt}.json",
                                  race_record(probe, result, 'evaluation', model.num_timesteps))
                finally:
                    probe.close()
                best = config.get('bestPeriodic')
                improved = result['outcome'] == 'finished' and (best is None or result['timeMs'] < best['timeMs'])
                reference = config.get('periodicImprovementMs', best['timeMs'] if best else None)
                significant = improved and (reference is None or reference - result['timeMs'] >= settings['minImprovementMs'])
                if improved:
                    config['bestPeriodic'] = {key: result[key] for key in ('timeMs', 'crashes')}
                    config.setdefault('periodicImprovementMs', reference)
                if significant:
                    config['periodicImprovementMs'] = result['timeMs']
                config['withoutImprovement'] = 0 if significant else config.get('withoutImprovement', 0) + 1
                regression = check_degradation(config.get('degradation', {}), result, settings['minImprovementMs'])
                config['degradation'] = regression
                emit('periodic', steps=model.num_timesteps, outcome=result['outcome'], timeMs=result['timeMs'],
                     crashes=result['crashes'], withoutImprovement=config['withoutImprovement'],
                     consecutiveDegradation=regression['consecutive'])
                if not target_races and settings['earlyPatience'] and config['withoutImprovement'] >= settings['earlyPatience']:
                    stop = 'early-stop'
                if settings['regressionPatience'] and regression['consecutive'] >= settings['regressionPatience']:
                    stop = 'degradation'
            config['updateSeconds'] = spent + perf_counter() - budget_started
            elapsed = perf_counter() - session_started if target_races and not automatic else config['updateSeconds']
            budget_seconds = training_seconds or settings['wallBudgetSeconds']
            if budget_seconds and elapsed >= budget_seconds:
                stop = 'time-budget'
            if stop and (automatic or not target_races):
                config['stopReason'] = stop
            pause = pause_marker.exists() or (args.pause_at is not None and model.num_timesteps >= args.pause_at)
            if timed and stop == 'time-budget':
                pause = False
            pause_reason = None
            segment_done = automatic and not timed and (completed_races == race_limit if target_races else model.num_timesteps == step_limit)
            if segment_done:
                config.update(completedSegments=config['completedSegments'] + 1, segmentStartSteps=model.num_timesteps,
                              segmentStartRaces=completed_races, pendingSegmentPublication=attempt)
                pause_reason = stop
                pause = pause or pause_reason is not None
            elif automatic and not timed or target_races and completed_races < race_limit:
                pause_reason = stop or ('step-budget' if target_races and model.num_timesteps >= step_limit else None)
                pause = pause or pause_reason is not None
            elif target_races:
                pause = False
                pause_marker.unlink(missing_ok=True)
            race_save = fixed_races and previous_races // fixed_races < completed_races // fixed_races
            step_save = not timed and not fixed_races and (model.num_timesteps - config['startSteps']) % interval == 0
            race_eval = config['fastestOnly'] and (model.num_timesteps - config['startSteps']) // (rollout * 20) > (
                previous_steps - config['startSteps']) // (rollout * 20)
            last_race = target_races and not automatic and completed_races >= race_limit
            sealed = ((segment_done or pause) if automatic else target_races or stop or pause or race_save or step_save) or race_eval
            if sealed:
                save_checkpoint(checkpoint, model, sampling, config)
            if automatic:
                segment_progress = {'completedSegments': config['completedSegments'],
                                    'segmentProgress': completed_races - config['segmentStartRaces'] if target_races
                                    else model.num_timesteps - config['segmentStartSteps']}
            for episode in progress.episodes:
                emit("episode", **episode)
            update_finished = perf_counter()
            workers_memory = [working_set(os.getpid()), working_set(worker_pid)]
            emit("update", steps=model.num_timesteps, learningRate=config["learningRate"],
                 updatedAt=time_ns() // 1_000_000, elapsedSeconds=config['updateSeconds'],
                 totalPhysicalSteps=totals['physicalSteps'],
                 approximateKl=float(model.logger.name_to_value["train/approx_kl"]),
                 stepsPerSecond=samples / max(update_finished - update_started, 0.001),
                 samples=samples, optimizerEpochs=model._n_updates - previous_updates,
                 **{key: value for key, value in measured.items() if key != "decisions"},
                 residentBytes=sum(value for value in workers_memory if value is not None) if all(
                     value is not None for value in workers_memory) else None,
                 sessionSeconds=update_finished - session_started, trainingElapsedSeconds=elapsed,
                 sealed=bool(sealed), completedRaces=completed_races,
                 **({"courseDecisions": config["courseDecisions"]} if course else {}),
                 **segment_progress)
            update_started = update_finished
            if config['fastestOnly'] and (race_eval or pause or segment_done) and not (timed and stop or last_race):
                if segment_done:
                    config.pop('pendingSegmentPublication')
                checkpoint_fastest(not pause and not stop)
                pause = pause or pause_marker.exists()
                if timed and spent + perf_counter() - budget_started >= training_seconds:
                    config['stopReason'] = stop = 'time-budget'
            if segment_done:
                if not config['fastestOnly']:
                    publish_pending_segment()
                if config.get('stopReason') == 'time-budget':
                    pause_reason = 'time-budget'
                    pause = True
                pause = pause or pause_marker.exists()
                if not pause and args.yield_segment:
                    emit('segment-ready', steps=model.num_timesteps, completedRaces=completed_races,
                         queuedAt=time_ns() // 1_000_000, **segment_progress)
                    return
                if not pause:
                    emit('segment-ready', steps=model.num_timesteps, completedRaces=completed_races, **segment_progress)
                    step_limit = model.num_timesteps + config['targetSteps'] - config['startSteps']
                    if target_races:
                        race_limit = completed_races + target_races
                    spent = config['updateSeconds']
                    budget_started = update_started = perf_counter()
                    stop = None
            if pause:
                pause_marker.unlink(missing_ok=True)
                emit("paused", steps=model.num_timesteps, raceTime=environment.state["timeMs"],
                     distance=environment.state["distance"], completedRaces=completed_races, reason=pause_reason,
                     **segment_progress)
                return
        config['pendingSegmentPublication'] = attempt
        save_checkpoint(checkpoint, model, sampling, config)
        publish_pending_segment()
        pause_marker.unlink(missing_ok=True)
        reason = 'target' if target_races and completed_races >= target_races else stop or 'target'
        emit("complete", steps=model.num_timesteps, reason=reason, completedRaces=completed_races)
    finally:
        vector_env.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--steps", type=int, default=4096)
    parser.add_argument("--seed", type=int, default=17)
    parser.add_argument("--ranked-records", action="store_true")
    parser.add_argument("--fastest-only", action="store_true")
    parser.add_argument("--training-seconds", type=int, default=0)
    parser.add_argument("--learning-rate", type=float)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--qualification", action="store_true")
    parser.add_argument("--cores", type=int, choices=range(1, 9), default=1)
    parser.add_argument("--cpu-slots", type=lambda value: tuple(map(int, value.split(","))))
    parser.add_argument("--device", choices=("cpu", "cuda"))
    parser.add_argument("--policy-mode", choices=("speed", "full"), default="full")
    parser.add_argument("--track", default=DEFAULT_TRACK)
    parser.add_argument("--kart", type=int, default=DEFAULT_KART)
    parser.add_argument("--pause-at", type=int)
    parser.add_argument('--settings', type=json.loads, default={})
    parser.add_argument('--append-steps', type=int, default=0)
    parser.add_argument('--total-training-steps', type=int)
    parser.add_argument('--checkpoint-interval', type=int, default=0)
    parser.add_argument('--target-races', type=int, default=0)
    parser.add_argument('--checkpoint-races', type=int, default=0)
    parser.add_argument('--total-training-races', type=int)
    parser.add_argument('--auto-race-budget', action='store_true')
    parser.add_argument('--automatic', action='store_true')
    parser.add_argument('--yield-segment', action='store_true')
    parser.add_argument('--derive-from', type=json.loads)
    parser.add_argument('--course', choices=PHASES)
    parser.add_argument('--focus-section', type=int)
    parser.add_argument('--flying-start', action='store_true')
    start_mode = parser.add_mutually_exclusive_group()
    start_mode.add_argument("--resume", type=Path)
    start_mode.add_argument("--continue-session", action="store_true")
    args = parser.parse_args()
    if args.device == "cuda" and not torch.cuda.is_available():
        parser.error("CUDA is unavailable in the installed PyTorch runtime.")
    if args.derive_from is not None and (not args.resume or not isinstance(args.derive_from, dict) or not args.derive_from):
        parser.error('A derivation requires a selected source policy.')
    if args.course == "refinement" and not args.derive_from:
        parser.error('Refinement requires derivation from a verified foundation.')
    if (args.focus_section is not None and (args.course not in ('refinement', 'drill') or args.focus_section < 0)
            or args.course == 'drill' and args.focus_section is None or args.flying_start and args.course != 'drill'):
        parser.error('A drill requires a valid focus section and can use a flying start.')
    if not 0 <= args.training_seconds <= 86400 or args.training_seconds and (
            not args.fastest_only or args.continue_session or args.target_races or args.checkpoint_races or args.checkpoint_interval):
        parser.error('Invalid time budget.')
    race_options = (args.target_races, args.checkpoint_races, args.total_training_races or 0)
    if not 0 <= args.checkpoint_interval <= 1_000_000 or not all(0 <= value <= 100_000 for value in race_options) or (
            sum(bool(value) for value in (args.target_races, args.checkpoint_races, args.checkpoint_interval)) > 1
            or (args.target_races or args.checkpoint_races) and args.continue_session
            or args.total_training_races is not None and (not args.continue_session or args.total_training_races < 1)):
        parser.error('Invalid training race budget or checkpoint interval.')
    args.explicit_settings = args.settings
    try:
        base = LEGACY_DEFAULTS if args.continue_session else None
        if args.resume:
            base = driving_settings(saved_settings(parent_manifest(args.resume).get('settings')))
        args.settings = validated(args.settings, base=base)
    except ValueError as error:
        parser.error(str(error))
    if args.settings['environments'] > 1 and (args.target_races or args.checkpoint_races or args.settings['demoEpochs']):
        parser.error("Race-count budgets and reference imitation require a single environment.")
    if args.automatic and (args.checkpoint_races or args.checkpoint_interval or args.continue_session or
                           args.policy_mode != 'full') or args.yield_segment and not (args.automatic or args.continue_session):
        parser.error('Automatic segments require a full-control training budget.')
    rollout = args.settings['nSteps']
    if args.auto_race_budget and (not args.target_races or args.continue_session or args.policy_mode != 'full' or
                                 args.steps != race_step_budget(args.target_races, args.settings)):
        parser.error('Automatic step allowance must match the race count.')
    if not args.continue_session and (args.steps < rollout or args.steps % rollout or (
            not args.auto_race_budget and args.steps > args.settings['groupStepBudget'])):
        parser.error(f"--steps must be a positive multiple of {rollout} within the budget")
    if args.append_steps < 0 or (not args.continue_session and (args.append_steps or args.total_training_steps is not None)):
        parser.error('Additional steps require --continue-session.')
    if args.settings['demoEpochs'] and (args.resume or args.policy_mode != 'full' or
            args.settings['multiHeadActions'] or args.settings['extendedObservation'] or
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
