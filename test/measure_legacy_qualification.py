"""Freeze and measure the pre-refactor qualification and sampling behavior."""

from gzip import open as open_gzip
from hashlib import sha256
import json
from pathlib import Path
import sys
from time import perf_counter

from stable_baselines3 import PPO
from stable_baselines3.common.vec_env import DummyVecEnv

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "training"))
from checkpoint import fingerprint
from environment import GAME_REVISION, QUALIFICATION_CRUISES, KartSimEnvironment
from train import configure_cpu, evaluate


def encoded(value):
    return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("ascii")


class MeasuredEnvironment(KartSimEnvironment):
    def reset(self, **kwargs):
        observation, info = super().reset(**kwargs)
        self.trace = []
        return observation, info

    def _step(self, action):
        result = super()._step(action)
        self.trace.append(self.state)
        return result


class MeasuredPPO(PPO):
    def collect_rollouts(self, *args, **kwargs):
        start = perf_counter()
        result = super().collect_rollouts(*args, **kwargs)
        self.sample_seconds = perf_counter() - start
        return result

    def train(self):
        start = perf_counter()
        super().train()
        self.update_seconds = perf_counter() - start


def summarize(rows):
    finished = [row for row in rows if row["outcome"] == "finished"]
    return {
        "races": len(rows), "distinctTrajectories": len({row["stateHash"] for row in rows}),
        "finished": len(finished), "fastestMs": min((row["timeMs"] for row in finished), default=None),
        "crashes": sum(row["crashes"] for row in rows), "decisions": sum(row["decisions"] for row in rows),
        "physicalSteps": sum(row["physicalSteps"] for row in rows), "seconds": sum(row["seconds"] for row in rows),
    }


def main(directory):
    directory.mkdir(parents=True, exist_ok=False)
    configure_cpu(1)
    training = MeasuredEnvironment(mode="full")
    vector = DummyVecEnv([lambda: training])
    try:
        model = MeasuredPPO("MlpPolicy", vector, seed=23, device="cpu", n_steps=256, batch_size=64,
                            n_epochs=5, gamma=0.995, gae_lambda=0.95, policy_kwargs={"net_arch": [32, 32]})
        model.learn(256)
        model.save(directory / "policy.zip")
        sampling = {"seed": 23, "decisions": model.num_timesteps, "physicalSteps": training.state["ticks"],
                    "sampleSeconds": model.sample_seconds, "updateSeconds": model.update_seconds,
                    "optimizerEpochs": model._n_updates, "batchSize": model.batch_size, "cores": 1}
        assert model.num_timesteps == len(training.trace) == 256
        assert sampling["physicalSteps"] == 1024
    finally:
        vector.close()

    probe = MeasuredEnvironment(mode="full")
    races = {"candidate": [], "baseline": []}
    try:
        with open_gzip(directory / "evidence.jsonl.gz", "wb") as evidence:
            for label, driver in (("candidate", model), ("baseline", None)):
                for cruise in QUALIFICATION_CRUISES:
                    start = perf_counter()
                    result = evaluate(probe, driver, cruise, qualification=True, capture=True)
                    seconds = perf_counter() - start
                    state = encoded(probe.trace)
                    row = {key: result[key] for key in ("outcome", "crashes", "timeMs", "lap", "section", "segments")}
                    row.update(cruise=cruise, decisions=len(probe.trace), physicalSteps=probe.state["ticks"],
                               stateHash=sha256(state).hexdigest(), seconds=seconds)
                    races[label].append(row)
                    evidence.write(encoded({"driver": label, **row, "state": probe.trace, "edges": result["edges"]}) + b"\n")
    finally:
        probe.close()

    totals = {key: summarize(rows) for key, rows in races.items()}
    assert totals["candidate"]["races"] == totals["baseline"]["races"] == 20
    assert totals["candidate"]["distinctTrajectories"] == 1
    assert totals["baseline"]["distinctTrajectories"] > 1
    report = {
        "gameRevision": GAME_REVISION, "track": probe.track, "kart": probe.kart,
        "trackHash": probe.track_hash, "kartHash": probe.kart_hash, "checkpointRuntime": fingerprint(),
        "modelSha256": sha256((directory / "policy.zip").read_bytes()).hexdigest(),
        "sampling": sampling, "races": races, "totals": totals,
    }
    (directory / "summary.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"sampling": sampling, "totals": totals}, indent=2))


if __name__ == "__main__":
    if sys.argv[1] == "--recount":
        directory = Path(sys.argv[2])
        report = json.loads((directory / "summary.json").read_text(encoding="utf-8"))
        regrouped = {"candidate": [], "baseline": []}
        with open_gzip(directory / "evidence.jsonl.gz", "rt", encoding="ascii") as evidence:
            for line in evidence:
                row = json.loads(line)
                states = row.pop("state")
                assert row["stateHash"] == sha256(encoded(states)).hexdigest()
                assert row["decisions"] == len(states) and row["physicalSteps"] == states[-1]["ticks"]
                regrouped[row.pop("driver")].append(row)
        totals = {key: summarize(rows) for key, rows in regrouped.items()}
        assert totals == report["totals"]
        print(json.dumps(totals, indent=2))
    else:
        main(Path(sys.argv[1]))
