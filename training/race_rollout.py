"""Collect a single KartSim rollout with a hard race endpoint."""

from gymnasium import spaces
from time import perf_counter
import torch
from stable_baselines3.common.buffers import RolloutBuffer
from stable_baselines3.common.utils import obs_as_tensor


def race_step_budget(races, settings):
    """Enough aligned steps to reach the quota even if every race times out."""
    action_ms = 16 * settings["fullTicks"]
    timeout_steps = (settings["timeoutSeconds"] * 1000 + action_ms - 1) // action_ms
    rollout = settings["nSteps"]
    return (races * timeout_steps + rollout - 1) // rollout * rollout


def learn_race_batch(model, progress, step_limit, races_left):
    """Record the last transition before stopping, then run SB3 GAE and PPO."""
    env = model.get_env()
    if env.num_envs != 1 or not isinstance(model.action_space, (spaces.Discrete, spaces.MultiDiscrete)):
        raise ValueError("A race quota requires one discrete-action KartSim environment.")
    total_steps, callback = model._setup_learn(step_limit, progress, False, "PPO")
    buffer = RolloutBuffer(step_limit, model.observation_space, model.action_space,
                           device=model.device, gamma=model.gamma, gae_lambda=model.gae_lambda)
    model.policy.set_training_mode(False)
    callback.on_training_start(locals(), globals())
    callback.on_rollout_start()
    started = perf_counter()

    for _ in range(step_limit):
        observation = model._last_obs
        with torch.no_grad():
            action, value, log_prob = model.policy(obs_as_tensor(observation, model.device))
        actions = action.cpu().numpy()
        next_obs, rewards, dones, infos = env.step(actions)
        model.num_timesteps += 1
        model._update_info_buffer(infos, dones)

        # A time limit is a truncation. Bootstrap from the terminal observation,
        # just as Stable Baselines3 does, before DummyVecEnv's reset can be used as input.
        terminal = infos[0].get("terminal_observation")
        if dones[0] and terminal is not None and infos[0].get("TimeLimit.truncated", False):
            with torch.no_grad():
                terminal_tensor = model.policy.obs_to_tensor(terminal)[0]
                rewards[0] += model.gamma * model.policy.predict_values(terminal_tensor)[0].item()

        buffer.add(observation, actions, rewards, model._last_episode_starts, value, log_prob)
        model._last_obs = next_obs
        model._last_episode_starts = dones
        callback.update_locals({"infos": infos})
        callback.on_step()
        if len(progress.episodes) >= races_left:
            break

    samples = buffer.pos
    if samples < buffer.buffer_size:
        # RolloutBuffer uses its size to calculate GAE and select minibatches.
        # Keep only actual transitions so neither computation sees padding.
        for field in ("observations", "actions", "rewards", "episode_starts", "values", "log_probs", "advantages"):
            setattr(buffer, field, getattr(buffer, field)[:samples])
        buffer.buffer_size = samples
        buffer.full = True
    with torch.no_grad():
        last_values = model.policy.predict_values(obs_as_tensor(model._last_obs, model.device))
    buffer.compute_returns_and_advantage(last_values, model._last_episode_starts)
    callback.on_rollout_end()
    model.sample_seconds = perf_counter() - started
    model._update_current_progress_remaining(model.num_timesteps, total_steps)

    previous_buffer, batch_size = model.rollout_buffer, model.batch_size
    model.rollout_buffer = buffer
    # Fit a short rollout in one minibatch, so every sample is used on the
    # first optimizer step even when a target KL is configured.
    if samples < model.n_steps:
        model.batch_size = samples
    try:
        model.train()
    finally:
        model.rollout_buffer = previous_buffer
        model.batch_size = batch_size
    callback.on_training_end()
    return samples
