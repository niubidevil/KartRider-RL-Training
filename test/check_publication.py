"""Exercise interrupted and repeated generation publication."""

import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "training"))
from publication import ARTIFACTS, generation_path, latest_path, publish, read_index


def build(staging):
    for name in ARTIFACTS:
        (staging / name).write_text(json.dumps({"artifact": name}), encoding="utf-8")


def interrupted(*_args):
    raise RuntimeError("Simulated interruption")


def fails(action):
    try:
        action()
    except RuntimeError as error:
        assert str(error) == "Simulated interruption"
    else:
        raise AssertionError("Expected a publication interruption")


def test(directory):
    first = "000000000064-aaaaaaaa"
    second = "000000000128-bbbbbbbb"
    first_result = publish(directory, first, build, lambda _, report: {
        "fastest": {"generation": first, "record": "eval-000000000064-001-aaaaaaaa"},
    })
    assert latest_path(directory) == generation_path(directory, first)
    fails(lambda: publish(directory, second, interrupted, interrupted))
    assert not generation_path(directory, second).exists()
    assert read_index(directory) == first_result
    fails(lambda: publish(directory, second, build, interrupted))
    assert generation_path(directory, second).is_dir()
    assert read_index(directory) == first_result
    result = publish(directory, second, interrupted, lambda _, _report: {})
    assert result["generations"] == [first, second] and result["latest"] == second
    assert result["fastest"] == first_result["fastest"]
    assert publish(directory, second, interrupted, interrupted) == result


if __name__ == "__main__":
    with TemporaryDirectory(dir=ROOT / ".runtime", prefix="check-publication-") as temporary:
        test(Path(temporary))
    print("Interrupted staging, unindexed generation, index replacement and idempotent restart passed.")
