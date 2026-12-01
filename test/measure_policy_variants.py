"""Compare single-variable policy changes within the same budget and seeds."""

import json
from pathlib import Path
import subprocess
import sys
from time import perf_counter

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "training"))
from publication import latest_path
from settings import saved_settings

VARIANTS = {
    "baseline": {},
    "32ms": {"fullTicks": 2},
    "extended": {"extendedObservation": True},
    "single96": {"instant": True},
    "fiveheads": {"instant": True, "multiHeadActions": True},
}
SEEDS = (17, 23, 29)
STEPS = 256


def main(directory):
    directory.mkdir(parents=True, exist_ok=False)
    results = []
    for seed in SEEDS:
        for name, variant in VARIANTS.items():
            run = directory / f"{name}-{seed}"
            settings = saved_settings({"nSteps": 64, "batchSize": 32, "nEpochs": 1, **variant})
            start = perf_counter()
            command = [sys.executable, str(ROOT / "training/train.py"), "--output", str(run), "--course", "formal",
                       "--steps", str(STEPS), "--seed", str(seed), "--settings", json.dumps(settings)]
            with (directory / (run.name + ".log")).open("wb") as log:
                subprocess.run(command, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, check=True)
            elapsed = perf_counter() - start
            report = json.loads((latest_path(run) / "evaluation.json").read_bytes())
            policy = json.loads((latest_path(run) / "policy.json").read_bytes())
            gate = report["courseReview"]
            result = {"seed": seed, "variant": name, "settings": settings, "decisions": report["steps"],
                      "observations": policy["observationSize"], "actionHeads": policy["policyProtocol"]["definition"]["actionHeads"],
                      "decisionMs": policy["ticksPerAction"] * 16, "policyId": policy["policyProtocol"]["id"],
                      "standard": {key: report["standard"]["candidate"][key] for key in ("outcome", "crashes", "timeMs")},
                      "development": gate, "seconds": elapsed}
            results.append(result)
            (directory / "summary.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
            print(seed, name, gate, round(elapsed, 2), flush=True)


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
