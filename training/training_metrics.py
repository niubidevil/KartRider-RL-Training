"""Measure SB3 collection and updates with separate clocks."""

from time import perf_counter

from stable_baselines3 import PPO


class MeasuredPPO(PPO):
    sample_seconds = 0.0
    optimizer_seconds = 0.0

    def collect_rollouts(self, *args, **kwargs):
        start = perf_counter()
        result = super().collect_rollouts(*args, **kwargs)
        self.sample_seconds = perf_counter() - start
        return result

    def train(self):
        start = perf_counter()
        super().train()
        self.optimizer_seconds = perf_counter() - start
