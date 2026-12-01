"""Export the discrete speed policy and its action contract for the browser."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import warnings

import onnx
from stable_baselines3 import PPO
import torch
from environment import ACTION_HEADS, DEFAULT_KART, DEFAULT_TRACK, FULL_ACTIONS, OFFSETS
from settings import saved_settings, validated


class PolicyLogits(torch.nn.Module):
    def __init__(self, policy):
        super().__init__()
        self.policy = policy

    def forward(self, observations):
        features = self.policy.extract_features(observations)
        actor = self.policy.mlp_extractor.forward_actor(features)
        return self.policy.action_net(actor)


def export_policy(model, output, track=DEFAULT_TRACK, kart=DEFAULT_KART, settings=None, config=None):
    return export_actor(model.policy, output, track, kart, settings, config)


def export_actor(policy, output, track, kart, settings, config):
    settings = validated(settings)
    wrapper = PolicyLogits(policy).eval()
    dimensions = policy.observation_space.shape[0]
    full = dimensions != 4
    multi = full and settings['multiHeadActions']
    # 固定样本用于检查浏览器运行时和 PyTorch 的 logits 与动作。
    probes = torch.tensor([
        [0.0, 0.0, 0.0, 0.75],
        [0.25, -0.37, 0.29, 0.72],
        [-0.28, 0.1, 0.42, 0.78],
    ], dtype=torch.float32)
    if full:
        probes = torch.nn.functional.pad(probes, (0, dimensions - 4))
    probes = probes.to(policy.device)
    with torch.no_grad():
        logits = wrapper(probes)
    metadata = {
        "format": ("ppkdc-full-v2" if multi or dimensions != 12 else "ppkdc-full-v1") if full else "ppkdc-speed-v1",
        "track": track,
        "kart": kart,
        "ticksPerAction": settings['fullTicks' if full else 'speedTicks'],
        "settings": settings,
        "settingsVersion": 1,
        **{key: config[key] for key in ("gameRevision", "trackHash", "kartHash", "raceMode", "laps",
                                        "raceProtocol", "policyProtocol") if config and key in config},
        "observationSize": dimensions,
        "trainingDevice": policy.device.type,
        **({"actionHeads": ACTION_HEADS} if multi else {}),
        **({"actions": list(FULL_ACTIONS) + ([mask | 64 for mask in FULL_ACTIONS] if settings['instant'] else [])}
           if full else {"offsets": list(OFFSETS)}),
        "probes": [{"input": values.tolist(), "logits": scores.tolist(),
                    "action": policy.predict(values.detach().cpu().numpy(), deterministic=True)[0].tolist()}
                   for values, scores in zip(probes, logits)],
    }
    with TemporaryDirectory(dir=output) as temporary:
        path = Path(temporary)
        with warnings.catch_warnings():
            warnings.filterwarnings("ignore", message=r"You are using the legacy TorchScript-based ONNX export.*",
                                    category=DeprecationWarning)
            torch.onnx.export(
                wrapper, probes[:1], str(path / "policy.onnx"), dynamo=False,
                input_names=["observation"], output_names=["logits"], opset_version=17,
            )
        onnx.checker.check_model(onnx.load(path / "policy.onnx"))
        if "raceProtocol" in metadata and "policyProtocol" in metadata:
            metadata["bundleVersion"] = 1
            metadata["onnxSha256"] = sha256((path / "policy.onnx").read_bytes()).hexdigest()
        (path / "policy.json").write_text(json.dumps(metadata), encoding="utf-8")
        (path / "policy.onnx").replace(output / "policy.onnx")
        (path / "policy.json").replace(output / "policy.json")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path)
    args = parser.parse_args()
    from publication import latest_path
    source = latest_path(args.run)
    if source != args.run:
        raise ValueError("The published ONNX package is already complete.")
    model = PPO.load(source / "policy.zip", device="cpu")
    evaluation = source / "evaluation.json"
    metadata = source / "policy.json"
    if evaluation.is_file():
        config = json.loads(evaluation.read_text(encoding="utf-8"))["config"]
    elif metadata.is_file():
        config = json.loads(metadata.read_text(encoding="utf-8"))
    else:
        from checkpoint import read_checkpoint
        config = read_checkpoint(args.run / "checkpoint.zip")["config"]
    export_policy(model, args.run, config.get("track", DEFAULT_TRACK), config.get("kart", DEFAULT_KART),
                  saved_settings(config.get('settings')), config)


if __name__ == "__main__":
    main()
