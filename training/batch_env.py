"""Keep SB3's terminal handling while moving each vector step over one pipe."""

import numpy as np
from stable_baselines3.common.vec_env import DummyVecEnv

from batch_client import BatchClient
from environment import CLIENT, GAME_REVISION, ROOT, KartSimEnvironment, worker_settings


class BatchSampling(DummyVecEnv):
    def __init__(self, mode, track, kart, settings, course):
        count = settings["environments"]
        self.transport = BatchClient(ROOT, CLIENT, GAME_REVISION, track, kart, worker_settings(settings), count)
        try:
            super().__init__([lambda i=i: KartSimEnvironment(mode=mode, track=track, kart=kart,
                             settings=settings, capture=True, course=course, batch=self.transport, slot=i)
                             for i in range(count)])
        except BaseException:
            self.transport.close()
            raise

    def step_wait(self):
        messages = []
        for index, (environment, action) in enumerate(zip(self.envs, self.actions, strict=True)):
            operation, inputs = environment.driving_inputs(action)
            messages.append((index, environment.command(operation, **inputs, capture=environment.capture)))
        frames = self.transport.request(messages)
        for environment, (_, request), frame in zip(self.envs, messages, frames, strict=True):
            environment.prefetched = (request["operation"], frame)
        return super().step_wait()

    def snapshot(self):
        return {"kind": "batch-v1", "environments": [environment.snapshot() for environment in self.envs]}

    def restore(self, state):
        if state.get("kind") != "batch-v1" or len(state.get("environments", [])) != self.num_envs:
            raise ValueError("The saved sampling topology differs. Create a derived task.")
        return np.stack([environment.restore(saved) for environment, saved in zip(self.envs, state["environments"], strict=True)])

    def close(self):
        super().close()
        self.transport.close()
