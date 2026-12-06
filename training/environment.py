"""Gymnasium environment backed by the selected KartSim track and vehicle."""

import json
from itertools import product
import os
from pathlib import Path
import re
import subprocess

import gymnasium as gym
import numpy as np
from curriculum import practice_for
from settings import DEFAULTS, validated

ROOT = Path(__file__).resolve().parents[1]
KARTSIM = json.loads((ROOT / "tools/downloads.json").read_text(encoding="utf-8"))["kartsim"]
LEGACY_GAME_REVISION = KARTSIM["commit"]


def selected_game_revision():
    if revision := os.environ.get("PPKDC_GAME_REVISION"):
        return revision
    preference = Path(os.environ.get("PPKDC_GAME_VERSION_FILE", ROOT / ".runtime/game-version.json"))
    try:
        saved = json.loads(preference.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        saved = None
    revision = saved.get("revision") if isinstance(saved, dict) else None
    return revision if isinstance(revision, str) and re.fullmatch(r"[0-9a-f]{40}", revision) else KARTSIM["defaultCommit"]


GAME_REVISION = selected_game_revision()
GAME_DIRECTORY = ROOT / ".runtime" / ("KartSim-main" if GAME_REVISION == LEGACY_GAME_REVISION else f"game-versions/{GAME_REVISION}")
CLIENT = Path(os.environ.get("PPKDC_GAME_ROOT", GAME_DIRECTORY)) / "client"
DEFAULT_TRACK = "village_R01"
DEFAULT_KART = 373
OFFSETS = (-15, 0, 12, 25, 40)
TICKS_PER_ACTION = 16
FULL_ACTIONS = tuple(left_right | pedals | drift | boost for left_right, pedals, drift, boost in product(
    (0, 1, 2, 3), (0, 4, 8), (0, 16), (0, 32)
))
ACTION_HEADS = (4, 3, 2, 2, 2)
TRAINING_CRUISES = (142, 148, 152, 158)
EVALUATION_CRUISES = (144, 150, 156)
QUALIFICATION_CRUISES = tuple(
    speed for speed in range(137, 161) if speed not in TRAINING_CRUISES
)


def worker_settings(settings):
    return {**settings, **({"physics": "kartsim-vehicle-v1"} if settings["originalVehicle"] else {})}


def driving_spaces(mode, settings):
    if mode not in ("speed", "full"):
        raise ValueError(f"Unknown control mode {mode!r}")
    full = mode == "full"
    actions = FULL_ACTIONS + (tuple(mask | 64 for mask in FULL_ACTIONS) if settings["instant"] else ())
    action_space = (gym.spaces.MultiDiscrete(ACTION_HEADS) if full and settings["multiHeadActions"]
                    else gym.spaces.Discrete(len(actions) if full else len(OFFSETS)))
    dimensions = 12 if full else 4
    if full and settings["extendedObservation"]:
        dimensions = 96 if settings["detailedObservation"] else 27
        if settings["detailedObservation"] and settings["techniqueObservation"]:
            dimensions = 114
    return gym.spaces.Box(-np.inf, np.inf, (dimensions,), np.float32), action_space, actions


class KartSimEnvironment(gym.Env):
    def __init__(self, timeout_ms=None, mode="speed", track=DEFAULT_TRACK, kart=DEFAULT_KART, settings=None, capture=False,
                 course=None, batch=None, slot=0):
        self.mode = mode
        self.track = track
        self.kart = kart
        self.settings = validated(settings)
        self.course = course
        self.capture_episodes = capture
        full = mode == "full"
        self.multi_head = full and self.settings['multiHeadActions']
        self.extended_observation = full and self.settings['extendedObservation']
        self.observation_space, self.action_space, self.full_actions = driving_spaces(mode, self.settings)
        self.ticks = self.settings['fullTicks' if full else 'speedTicks']
        self.timeout_ms = timeout_ms if timeout_ms is not None else self.settings['timeoutSeconds'] * 1000
        self.batch = batch
        self.slot = slot
        self.prefetched = None
        self.worker = None
        if batch is not None:
            return
        self.worker = subprocess.Popen(
            [
                "node",
                "--no-warnings",
                "--import", (CLIENT / "src/physics/node-raw-test-hook.mjs").as_uri(),
                "--import", (CLIENT / "node_modules/tsx/dist/loader.mjs").as_uri(),
                str(ROOT / "web-sim/worker.mjs"), track, str(kart), json.dumps(worker_settings(self.settings)),
            ],
            cwd=ROOT,
            env={**os.environ, "PPKDC_GAME_REVISION": GAME_REVISION},
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            encoding="utf-8",
            creationflags=(subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS)
            if os.name == "nt" else 0,
        )

    def command(self, operation, **inputs):
        return {"operation": operation, "cruise": getattr(self, "cruise", 150), "full": self.mode == "full", **inputs}

    def request_frame(self, operation, **inputs):
        if self.prefetched is not None:
            expected, response = self.prefetched
            self.prefetched = None
            if operation != expected:
                raise RuntimeError("The batch response was consumed by a different operation.")
            return response
        request = self.command(operation, **inputs)
        if self.batch is not None:
            return self.batch.request([(self.slot, request)])[0]
        try:
            self.worker.stdin.write(json.dumps(request) + "\n")
            self.worker.stdin.flush()
        except OSError as error:
            raise RuntimeError("KartSim worker closed its input pipe") from error
        line = self.worker.stdout.readline()
        if not line:
            raise RuntimeError(f"KartSim worker stopped with exit code {self.worker.poll()}")
        frame = json.loads(line)
        if "error" in frame:
            raise RuntimeError(frame["error"])
        return frame

    def read_identity(self, frame=None):
        if frame is None:
            frame = self.request_frame("reset")
        self.lap_target = frame["lapTarget"]
        self.race_mode = frame["raceMode"]
        self.track_hash = frame["trackHash"]
        self.kart_hash = frame["kartHash"]
        if "raceProtocol" in frame:
            self.race_protocol = frame["raceProtocol"]
            self.policy_protocol = frame["policyProtocol"]

    def _request(self, operation, **inputs):
        frame = self.request_frame(operation, **inputs, capture=self.capture)
        self.state = frame["state"]
        self.read_identity(frame)
        self.telemetry = frame['telemetry']
        self.resources = frame.get('resources', {})
        if self.capture:
            self.edges.extend(frame.get('edges', []))
        return np.asarray(frame["observation"], dtype=np.float32)

    def reset(self, *, seed=None, options=None):
        super().reset(seed=seed)
        if seed is not None:
            self.action_space.seed(seed)
        options = options or {}
        self.cruise = options.get("cruise")
        if self.cruise is None:
            self.cruise = int(self.np_random.choice(self.settings['trainingCruises']))
        self.capture = options.get('capture', self.capture_episodes)
        self.edges = []
        self.boundaries = DEFAULTS if options.get('qualification') else self.settings
        self.episode_timeout = DEFAULTS['timeoutSeconds'] * 1000 if options.get('qualification') else self.timeout_ms
        self.best_distance = 0
        self.progress_time = 0
        self.scenario = options.get("scenario")
        self.practice = options.get("practice")
        if "practice" not in options and not self.scenario and not options.get("qualification"):
            self.practice = practice_for(self.course, self.np_random)
        self.actions = []
        self.episode_reward = 0.0
        self.reward_components = dict.fromkeys(('progress', 'time', 'crash', 'finish', 'stall', 'drift', 'nitro', 'instant'), 0.0)
        if self.course:
            self.reward_components['shortcut'] = 0.0
        reset_options = {key: value for key, value in (("scenario", self.scenario), ("practice", self.practice))
                         if value is not None}
        observation = self._request("reset", **reset_options)
        self.practice = self.state.get("practice")
        if self.scenario is not None or self.practice is not None:
            self.best_distance = self.state["distance"]
            self.progress_time = self.state["timeMs"]
        return observation, {}

    def step(self, action):
        if not self.action_space.contains(action):
            raise ValueError(f"Unsupported speed action {action!r}")
        return self._step(np.asarray(action, dtype=int).tolist() if self.multi_head else int(action))

    def step_baseline(self):
        return self._step(1 if self.mode == "speed" else None)

    def driving_inputs(self, action):
        if self.mode == "full" and action is not None:
            if self.multi_head:
                steer, pedals, drift, boost, instant = action
                pressed = steer | (0, 4, 8)[pedals] | drift * 16 | boost * 32 | instant * 64
            else:
                pressed = self.full_actions[action]
            return "drive", {"pressed": pressed, "ticks": self.ticks}
        ticks = TICKS_PER_ACTION if self.mode == 'full' else self.ticks
        return "step", {"offset": OFFSETS[1 if action is None else int(action)], "ticks": ticks}

    def _step(self, action):
        previous = self.state
        telemetry_before = self.telemetry
        operation, inputs = self.driving_inputs(action)
        observation = self._request(operation, **inputs)
        self.actions.append(action)
        state = self.state
        elapsed = (state["timeMs"] - previous["timeMs"]) / 1000
        if state["distance"] > self.best_distance + self.boundaries['stallDistance']:
            self.best_distance = state["distance"]
            self.progress_time = state["timeMs"]
        stalled = state["timeMs"] - self.progress_time >= self.boundaries['stallSeconds'] * 1000
        timeout = state["timeMs"] >= self.episode_timeout
        finished = state["finished"]
        drill_clear = bool(self.practice and self.practice['kind'] == 'drill' and
                           state['section'] != self.practice['section'] and state['distance'] > previous['distance'])
        settings = self.settings
        progress = state['distance'] - previous['distance']
        crashes = state['crashes'] - previous['crashes']
        components = {
            'progress': progress * settings['progressReward'], 'time': -elapsed * settings['timePenalty'],
            'crash': -crashes * settings['crashPenalty'], 'finish': settings['finishReward'] if finished else 0,
            'stall': -settings['stallPenalty'] if stalled and not finished else 0,
            'drift': 0, 'nitro': 0, 'instant': 0,
        }
        if progress > 0 and not crashes:
            components.update(drift=(self.telemetry['driftMs'] - telemetry_before['driftMs']) / 1000 * settings['driftReward'],
                              nitro=(self.telemetry['nitroMs'] - telemetry_before['nitroMs']) / 1000 * settings['nitroReward'],
                              instant=(self.telemetry['instantStarts'] - telemetry_before['instantStarts']) * settings['instantReward'])
        if self.course:
            components['shortcut'] = (self.telemetry.get('shortcutClears', 0) - telemetry_before.get('shortcutClears', 0)) * settings['shortcutReward']
            for key in ('drift', 'nitro', 'instant', 'shortcut'):
                components[key] *= self.course['auxiliaryScale']
        for key, value in components.items():
            self.reward_components[key] += value
        reward = sum(components.values())
        self.episode_reward += reward
        outcome = "drill-clear" if drill_clear else "finished" if finished else "stalled" if stalled else "timeout" if timeout else "running"
        info = {**state, "outcome": outcome, "physicalSteps": state["ticks"] - previous["ticks"]}
        if outcome != "running":
            info["episode"] = {"r": self.episode_reward, "l": len(self.actions), "t": state["timeMs"] / 1000}
            info['telemetry'] = self.telemetry
            info['rewardComponents'] = self.reward_components
            if self.capture:
                info['edges'] = self.edges
                info['cruise'] = self.cruise
                info['techniques'] = self.request_frame('analysis').get('techniques')
        terminated = finished or stalled or drill_clear
        return observation, reward, terminated, bool(timeout and not terminated), info

    def snapshot(self):
        return {
            "cruise": self.cruise,
            "actions": self.actions,
            "state": self.state,
            "rng": self.np_random.bit_generator.state,
            "rngSeed": self.np_random_seed,
            "actionRng": self.action_space.np_random.bit_generator.state,
            **({"scenario": self.scenario} if self.scenario is not None else {}),
            **({"practice": self.practice} if self.practice is not None else {}),
        }

    def restore(self, snapshot):
        # Replay this episode with the same KartSim clock and inputs to restore internal physics.
        observation, _ = self.reset(options={"cruise": snapshot["cruise"], "scenario": snapshot.get("scenario"),
                                            "practice": snapshot.get("practice")})
        for action in snapshot["actions"]:
            observation, _, terminated, truncated, _ = self.step(action)
            if terminated or truncated:
                raise ValueError("Checkpoint crosses an episode boundary.")
        if self.state != snapshot["state"]:
            raise ValueError("Simulator state diverged while restoring the checkpoint.")
        self.np_random.bit_generator.state = snapshot["rng"]
        self._np_random_seed = snapshot["rngSeed"]
        self.action_space.np_random.bit_generator.state = snapshot["actionRng"]
        return observation

    def close(self):
        if self.worker is None:
            return
        if self.worker.poll() is None:
            try:
                self.worker.stdin.close()
            except OSError:
                pass
            try:
                self.worker.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.worker.terminate()
                self.worker.wait(timeout=5)
        self.worker.stdout.close()
