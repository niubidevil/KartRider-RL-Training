"""Gymnasium environment backed by the selected KartSim track and vehicle."""

import json
from itertools import product
import os
from pathlib import Path
import subprocess

import gymnasium as gym
import numpy as np
from settings import DEFAULTS, validated

ROOT = Path(__file__).resolve().parents[1]
CLIENT = Path(os.environ.get("PPKDC_GAME_ROOT", ROOT / ".runtime" / "KartSim-main")) / "client"
GAME_REVISION = os.environ.get("PPKDC_GAME_REVISION", "b506105df7f7891520296afed2d97b8eb62cf06d")
DEFAULT_TRACK = "village_R01"
DEFAULT_KART = 373
OFFSETS = (-15, 0, 12, 25, 40)
TICKS_PER_ACTION = 16
FULL_ACTIONS = tuple(left_right | pedals | drift | boost for left_right, pedals, drift, boost in product(
    (0, 1, 2, 3), (0, 4, 8), (0, 16), (0, 32)
))
TRAINING_CRUISES = (142, 148, 152, 158)
EVALUATION_CRUISES = (144, 150, 156)
QUALIFICATION_CRUISES = tuple(
    speed for speed in range(137, 161) if speed not in TRAINING_CRUISES
)


class KartSimEnvironment(gym.Env):
    def __init__(self, timeout_ms=None, mode="speed", track=DEFAULT_TRACK, kart=DEFAULT_KART, settings=None, capture=False):
        if mode not in ("speed", "full"):
            raise ValueError(f"Unknown control mode {mode!r}")
        self.mode = mode
        self.track = track
        self.kart = kart
        self.settings = validated(settings)
        self.capture_episodes = capture
        full = mode == "full"
        self.full_actions = FULL_ACTIONS + (tuple(mask | 64 for mask in FULL_ACTIONS) if self.settings['instant'] else ())
        self.ticks = self.settings['fullTicks' if full else 'speedTicks']
        self.action_space = gym.spaces.Discrete(len(self.full_actions) if full else len(OFFSETS))
        self.observation_space = gym.spaces.Box(-np.inf, np.inf, (12 if full else 4,), np.float32)
        self.timeout_ms = timeout_ms if timeout_ms is not None else self.settings['timeoutSeconds'] * 1000
        self.worker = subprocess.Popen(
            [
                "node",
                "--no-warnings",
                "--import", (CLIENT / "src/physics/node-raw-test-hook.mjs").as_uri(),
                "--import", (CLIENT / "node_modules/tsx/dist/loader.mjs").as_uri(),
                str(ROOT / "web-sim/worker.mjs"), track, str(kart), json.dumps(self.settings),
            ],
            cwd=ROOT,
            env={**os.environ, "PPKDC_GAME_REVISION": GAME_REVISION},
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            encoding="utf-8",
            creationflags=(subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS)
            if os.name == "nt" else 0,
        )

    def request_frame(self, operation, **inputs):
        try:
            self.worker.stdin.write(json.dumps({
                "operation": operation, "cruise": getattr(self, 'cruise', 150), "full": self.mode == "full", **inputs,
            }) + "\n")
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

    def _request(self, operation, **inputs):
        frame = self.request_frame(operation, **inputs, capture=self.capture)
        self.state = frame["state"]
        self.read_identity(frame)
        self.telemetry = frame['telemetry']
        if self.capture:
            self.edges.extend(frame.get('edges', []))
        return np.asarray(frame["observation"], dtype=np.float32)

    def reset(self, *, seed=None, options=None):
        super().reset(seed=seed)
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
        self.actions = []
        self.episode_reward = 0.0
        self.reward_components = dict.fromkeys(('progress', 'time', 'crash', 'finish', 'stall', 'drift', 'nitro', 'instant'), 0.0)
        return self._request("reset"), {}

    def step(self, action):
        if not self.action_space.contains(action):
            raise ValueError(f"Unsupported speed action {action!r}")
        return self._step(int(action))

    def step_baseline(self):
        return self._step(1 if self.mode == "speed" else None)

    def _step(self, action):
        previous = self.state
        telemetry_before = self.telemetry
        if self.mode == "full" and action is not None:
            observation = self._request("drive", pressed=self.full_actions[action], ticks=self.ticks)
        else:
            ticks = TICKS_PER_ACTION if self.mode == 'full' else self.ticks
            observation = self._request("step", offset=OFFSETS[1 if action is None else action], ticks=ticks)
        self.actions.append(action)
        state = self.state
        elapsed = (state["timeMs"] - previous["timeMs"]) / 1000
        if state["distance"] > self.best_distance + self.boundaries['stallDistance']:
            self.best_distance = state["distance"]
            self.progress_time = state["timeMs"]
        stalled = state["timeMs"] - self.progress_time >= self.boundaries['stallSeconds'] * 1000
        timeout = state["timeMs"] >= self.episode_timeout
        finished = state["finished"]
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
        for key, value in components.items():
            self.reward_components[key] += value
        reward = sum(components.values())
        self.episode_reward += reward
        outcome = "finished" if finished else "stalled" if stalled else "timeout" if timeout else "running"
        info = {**state, "outcome": outcome}
        if outcome != "running":
            info["episode"] = {"r": self.episode_reward, "l": len(self.actions), "t": state["timeMs"] / 1000}
            info['telemetry'] = self.telemetry
            info['rewardComponents'] = self.reward_components
            if self.capture:
                info['edges'] = self.edges
                info['cruise'] = self.cruise
        return observation, reward, finished or stalled, bool(timeout and not (finished or stalled)), info

    def snapshot(self):
        return {
            "cruise": self.cruise,
            "actions": self.actions,
            "state": self.state,
            "rng": self.np_random.bit_generator.state,
            "rngSeed": self.np_random_seed,
            "actionRng": self.action_space.np_random.bit_generator.state,
        }

    def restore(self, snapshot):
        # Replay this episode with the same KartSim clock and inputs to restore internal physics.
        observation, _ = self.reset(options={"cruise": snapshot["cruise"]})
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
