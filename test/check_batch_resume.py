"""Compare all sampling and PPO state after pause and worker loss."""

from io import BytesIO
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

import torch

from check_training import ROOT, same
from model_transfer import export_model, inspect_model


def command(directory, *args):
    return [sys.executable, str(ROOT / "training/train.py"), "--output", str(directory), *args]


def run(directory, *args, reject=None):
    result = subprocess.run(command(directory, *args), cwd=ROOT, capture_output=True, text=True, encoding="utf-8")
    if reject:
        assert result.returncode and reject in result.stderr, result.stdout + result.stderr
    elif result.returncode:
        raise AssertionError(result.stdout + result.stderr)
    return result.stdout


def state(directory):
    with ZipFile(directory / "checkpoint.zip") as archive:
        metadata = json.loads(archive.read("state.json"))
        with ZipFile(BytesIO(archive.read("policy.zip"))) as policy:
            parameters = [torch.load(BytesIO(policy.read(name)), weights_only=True)
                          for name in ("policy.pth", "policy.optimizer.pth")]
    return {key: metadata[key] for key in ("steps", "environment", "sampling", "rng")}, parameters


def check(directory):
    settings = '{"environments":4,"nSteps":64,"batchSize":32,"nEpochs":1,"stallSeconds":1}'
    reference, split, shared = (directory / name for name in ("reference", "split", "shared"))
    run(reference, "--steps", "128", "--pause-at", "128", "--settings", settings)
    run(split, "--steps", "128", "--pause-at", "64", "--settings", settings)
    assert len(state(split)[0]["environment"]["environments"]) == 4
    portable = directory / "shared.zip"
    export_model(split / "checkpoint.zip", portable)
    assert inspect_model(portable)["steps"] == 64
    shared.mkdir()
    (shared / "checkpoint.zip").write_bytes(portable.read_bytes())
    for pending in (split, shared):
        run(pending, "--continue-session", "--pause-at", "128")
        same(state(reference), state(pending))
    assert json.loads((split / "batch-committed.json").read_bytes())["steps"] == 128
    run(split, "--continue-session", "--settings", '{"environments":2}', reject="different sampling topology")
    print("Pause and tensor-only share reproduced four environment states, RNG, optimizer and weights.", flush=True)

    failed = directory / "failed"
    with subprocess.Popen(command(failed, "--steps", "512", "--checkpoint-interval", "256", "--settings", settings),
                          cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf-8") as process:
        worker_pid = None
        for line in process.stdout:
            row = json.loads(line)
            if row.get("event") == "start":
                worker_pid = row["workerPid"]
            if row.get("event") == "update" and row["sealed"]:
                os.kill(worker_pid, signal.SIGTERM)
                break
        process.communicate(timeout=30)
        assert process.returncode != 0
    failed_state = state(failed)
    assert failed_state[0]["steps"] == 256
    run(failed, "--continue-session", "--pause-at", "512")
    comparison = directory / "fault-reference"
    run(comparison, "--steps", "512", "--pause-at", "512", "--settings", settings)
    same(state(failed), state(comparison))
    records = [item.name.split("-")[1] for item in (failed / "records").glob("train-*.json")]
    assert len(records) == len(set(records)) and int(max(records)) <= 512
    print("Worker interruption recovered from step 256 without duplicated races and matched step 512.", flush=True)


if __name__ == "__main__":
    with TemporaryDirectory(dir=ROOT / ".runtime", prefix="batch-resume-") as tmp:
        check(Path(tmp))
