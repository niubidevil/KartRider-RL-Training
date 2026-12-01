"""Publish an immutable policy generation using one replaceable index."""

import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from time import sleep


INDEX = "publication.json"
ARTIFACTS = ("checkpoint.zip", "policy.zip", "policy.json", "policy.onnx", "evaluation.json")


def read_index(root):
    path = root / INDEX
    if not path.is_file():
        return {"version": 1, "latest": None, "generations": [], "fastest": None, "champion": None}
    result = json.loads(path.read_bytes())
    if result.get("version") != 1 or result["latest"] not in result["generations"]:
        raise ValueError("Invalid publication index.")
    return result


def replace_json(path, data):
    with NamedTemporaryFile(dir=path.parent, prefix="." + path.stem + "-", delete=False) as handle:
        temporary = Path(handle.name)
        try:
            handle.write(json.dumps(data, ensure_ascii=False, allow_nan=False).encode("utf-8"))
            handle.flush()
            os.fsync(handle.fileno())
        except BaseException:
            handle.close()
            temporary.unlink(missing_ok=True)
            raise
    try:
        for attempt in range(20):
            try:
                temporary.replace(path)
                return
            except PermissionError:
                if os.name != "nt" or attempt == 19:
                    raise
                sleep(0.025)
    finally:
        temporary.unlink(missing_ok=True)


def generation_path(root, generation):
    return root / "generations" / generation


def latest_path(root):
    generation = read_index(root)["latest"]
    return generation_path(root, generation) if generation else root


def publish(root, generation, build, choose):
    current = read_index(root)
    if generation in current["generations"]:
        return current
    target = generation_path(root, generation)
    target.parent.mkdir(exist_ok=True)
    if not target.exists():
        with TemporaryDirectory(prefix=".sealing-", dir=target.parent) as temporary:
            staged = Path(temporary) / "generation"
            staged.mkdir()
            build(staged)
            if any(not (staged / name).is_file() or (staged / name).stat().st_size == 0 for name in ARTIFACTS):
                raise ValueError("Policy generation is incomplete.")
            staged.rename(target)
    if any(not (target / name).is_file() or (target / name).stat().st_size == 0 for name in ARTIFACTS):
        raise ValueError("Policy generation is incomplete.")
    report = json.loads((target / "evaluation.json").read_bytes())
    summary = choose(current, report)
    complete = {**current, **summary, "latest": generation, "generations": [*current["generations"], generation]}
    replace_json(root / INDEX, complete)
    return complete
