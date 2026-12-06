"""Compare the binary batch worker with the single-environment entry point."""

import json
from pathlib import Path
import sys

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "training"))
from batch_client import BatchClient, HEADER, MAGIC
from environment import CLIENT, DEFAULT_KART, DEFAULT_TRACK, GAME_REVISION, ROOT, KartSimEnvironment
from settings import validated


def start(size=2):
    return BatchClient(ROOT, CLIENT, GAME_REVISION, DEFAULT_TRACK, DEFAULT_KART, validated(), size)


def verify():
    batch = start()
    single = [KartSimEnvironment(mode="full"), KartSimEnvironment(mode="full")]
    try:
        counts = {"decisions": 0, "physicalSteps": 0}
        actions = list(range(40)) * 3
        previous = [0, 0]
        for tick, index in enumerate([None, *actions]):
            parameters = [{"operation": "reset", "scenario": "qual-forward-4-v1"} if tick == 0 else
                          {"operation": "drive", "ticks": 4, "pressed": single[slot].full_actions[(index + slot) % 48]}
                          for slot in range(2)]
            outgoing = [(slot, {**command, "cruise": 150, "full": True, "capture": True})
                        for slot, command in enumerate(parameters)]
            replies = batch.request(outgoing)
            for slot, result in enumerate(replies):
                command = parameters[slot]
                expected = single[slot].request_frame(command["operation"], capture=True,
                                                      **{k: v for k, v in command.items() if k != "operation"})
                assert result.pop("observation") == tuple(np.asarray(expected.pop("observation"), dtype=np.float32))
                assert result == expected, (tick, slot, result, expected)
                position = result["state"]["ticks"]
                if tick:
                    counts["decisions"] += 1
                    counts["physicalSteps"] += position - previous[slot]
                previous[slot] = position
        analyses = batch.request([(slot, {"operation": "analysis", "cruise": 150}) for slot in range(2)])
        for slot, analysis in enumerate(analyses):
            assert analysis.pop("observation") == ()
            assert analysis == single[slot].request_frame("analysis")
            assert len(analysis["techniques"]["metrics"]) == 24
        try:
            batch.request([(0, {"operation": "reset", "cruise": 150})] * 2)
        except RuntimeError as error:
            assert "重复" in str(error)
        else:
            raise AssertionError("Repeated environment identifiers were accepted.")
        print(json.dumps(counts))
    finally:
        batch.close()
        for environment in single:
            environment.close()

    bad = start(1)
    try:
        bad.worker.stdin.write(HEADER.pack(MAGIC, 9, 1, 1, 2) + b"\0\0")
        bad.worker.stdin.flush()
        assert bad.worker.stdout.read() == b""
        assert bad.worker.wait(timeout=10) != 0
    finally:
        bad.close()

    disconnected = start(1)
    try:
        disconnected.worker.terminate()
        disconnected.worker.wait(timeout=10)
        try:
            disconnected.request([(0, {"operation": "reset", "cruise": 150})])
        except RuntimeError as error:
            assert "simulator" in str(error)
        else:
            raise AssertionError("A disconnected worker was accepted.")
    finally:
        disconnected.close()


if __name__ == "__main__":
    verify()
