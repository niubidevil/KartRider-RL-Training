"""Compare one PPO update after sharing a checkpoint with an ordinary continuation."""

from io import BytesIO
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

import torch

from check_training import ROOT, same
from model_transfer import export_model, inspect_model


def train(directory, *args):
    result = subprocess.run([sys.executable, str(ROOT / "training/train.py"), "--output", str(directory), *args],
                            cwd=ROOT, capture_output=True, text=True, encoding="utf-8")
    if result.returncode:
        raise AssertionError(result.stdout + "\n" + result.stderr)


def snapshot(directory):
    with ZipFile(directory / "checkpoint.zip") as archive:
        state = json.loads(archive.read("state.json"))
        with ZipFile(BytesIO(archive.read("policy.zip"))) as parameters:
            tensors = [torch.load(BytesIO(parameters.read(name)), weights_only=True)
                       for name in ("policy.pth", "policy.optimizer.pth")]
    return {key: state[key] for key in ("steps", "environment", "rng")}, tensors


with TemporaryDirectory(dir=ROOT / ".runtime", prefix="share-model-test-") as tmp:
    directory = Path(tmp)
    source = directory / "original"
    restored = directory / "received"
    restored.mkdir()
    settings = json.dumps({"nSteps": 64, "batchSize": 32, "nEpochs": 1, "stallSeconds": 180})
    train(source, "--steps", "128", "--pause-at", "64", "--settings", settings)
    assert snapshot(source)[0]["environment"]["actions"], "The source checkpoint must be mid-race."
    exported = directory / "share.zip"
    export_model(source / "checkpoint.zip", exported)
    assert inspect_model(exported)["steps"] == 64
    shutil.copyfile(exported, restored / "checkpoint.zip")
    for folder in (source, restored):
        train(folder, "--continue-session", "--pause-at", "128")
    before, continued = snapshot(source), snapshot(restored)
    assert before[0]["steps"] == continued[0]["steps"] == 128
    same(before, continued)
    print("PPO weights, optimizer, RNG and simulator state match exactly after the shared continuation.")
