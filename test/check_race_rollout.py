"""Verify the terminal transition of a one-sample PPO rollout."""

from pathlib import Path
import sys

import gymnasium as gym
import numpy as np
from stable_baselines3 import PPO
from stable_baselines3.common.callbacks import BaseCallback
from stable_baselines3.common.vec_env import DummyVecEnv
import torch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "training"))
from race_rollout import learn_race_batch  # noqa: E402


class OneStepRace(gym.Env):
    observation_space = gym.spaces.Box(-10, 10, shape=(1,), dtype=np.float32)
    action_space = gym.spaces.Discrete(2)

    def __init__(self):
        self.steps = 0

    def reset(self, *, seed=None, options=None):
        super().reset(seed=seed)
        return np.array([1.0], dtype=np.float32), {}

    def step(self, action):
        self.steps += 1
        return np.array([2.0], dtype=np.float32), 2.0, False, True, {"outcome": "timeout"}


class Episodes(BaseCallback):
    def __init__(self):
        super().__init__()
        self.episodes = []

    def _on_step(self):
        self.episodes.append(self.locals["infos"][0]["outcome"])
        return True


class ObservedPPO(PPO):
    def train(self):
        self.trained_rewards = self.rollout_buffer.rewards.copy()
        self.trained_returns = self.rollout_buffer.returns.copy()
        super().train()


def main():
    race = OneStepRace()
    env = DummyVecEnv([lambda: race])
    try:
        model = ObservedPPO("MlpPolicy", env, n_steps=8, batch_size=4, n_epochs=1, target_kl=1e-8, seed=17)
        parameters = [tensor.detach().clone() for tensor in model.policy.parameters()]
        with torch.no_grad():
            terminal = model.policy.obs_to_tensor(np.array([2.0], dtype=np.float32))[0]
            expected = 2.0 + model.gamma * model.policy.predict_values(terminal)[0].item()
        progress = Episodes()
        assert learn_race_batch(model, progress, 8, 1) == race.steps == 1
        assert progress.episodes == ["timeout"]
        np.testing.assert_allclose(model.trained_rewards, [[expected]], rtol=1e-6)
        np.testing.assert_allclose(model.trained_returns, [[expected]], rtol=1e-6)
        assert any(not torch.equal(old, new) for old, new in zip(parameters, model.policy.parameters()))
        assert model.policy.optimizer.state and model._n_updates == 1
        assert model._last_episode_starts.tolist() == [True]
        assert model.num_timesteps == 1 and model.n_steps == 8 and model.batch_size == 4
    finally:
        env.close()
    print("One terminal sample contributed to PPO and used the timeout bootstrap.")


if __name__ == "__main__":
    main()
