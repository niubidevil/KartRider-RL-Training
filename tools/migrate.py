"""Create or verify a portable project snapshot and its online recovery plan."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import shutil
import stat
from tempfile import TemporaryDirectory
from zipfile import BadZipFile, ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parents[1]
FORMAT = 3
DOWNLOAD_LIST = "tools/downloads.json"
HOLD = ".runtime/migration-hold"
GAME_PREFERENCE = ".runtime/game-version.json"
SCENARIOS = "web-sim/race-scenarios.json"
GENERATION_FILES = ("checkpoint.zip", "policy.zip", "policy.json", "policy.onnx", "evaluation.json")
GAME_REVISION = re.compile(r"[a-f0-9]{40}")
GENERATION = re.compile(r"[0-9]{12}-[a-f0-9]{8}")
TRAIN_RECORD = re.compile(r"train-([0-9]{12})(?:-[a-f0-9]{8})?\.json")
RESOURCE_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,92}")
DIRECTORIES = ("Docs", "test", "tools", "training", "web", "web-sim", "runs")
ROOT_FILES = ("AGENTS.md", ".gitignore", "LICENSE", "THIRD_PARTY_NOTICES.md", "README.md", "README.en.md", "CONTRIBUTING.md")
PERSONAL_RECORDS = ".runtime/jobs/preferences/personal-times.json"
TRAINING_SLOTS = ".runtime/jobs/preferences/training-slots.json"
LOCAL_REFERENCES = (
    "参考资料/AAA关于V8Context的一些思路与资料.docx",
    "参考资料/AI长期记忆约定.zip",
    "参考资料/UI图.png",
    "参考资料/城镇高速-疾影迅-双圈-1分32秒320-按键.json",
)
LIMIT = 8 * 1024 ** 3
METADATA_LIMIT = 16 * 1024 ** 2
SELECTION_FIELDS = ("gameRevision", "track", "trackHash", "kart", "kartHash", "raceMode", "laps")
PROTOCOL_FIELDS = {
    "race": ("gameRevision", "resourceVersion", "track", "trackHash", "kart", "kartHash", "vehicleProfileHash",
             "raceMode", "laps", "engineGrade", "physics", "physicsFrameMs", "inputMap", "startRule", "nitroInventory"),
    "policy": ("raceId", "observation", "actionTableHash", "actionHeads", "decisionMs", "normalization", "inference"),
    "evaluation": ("raceId", "policyId", "scenarioSetHash", "scoringRule", "marginMs"),
}


def native_path(path):
    value = str(path)
    if os.name != "nt" or value.startswith("\\\\?\\"):
        return path
    if value.startswith("\\\\"):
        return Path("\\\\?\\UNC\\" + value[2:])
    return Path("\\\\?\\" + str(path.absolute()))


def asset_location(parts):
    if parts[:3] == (".runtime", "KartSim-main", "ppkdc-assets"):
        return parts[:3], parts[3:]
    if (len(parts) >= 4 and parts[:2] == (".runtime", "game-versions")
            and GAME_REVISION.fullmatch(parts[2]) and parts[3] == "ppkdc-assets"):
        return parts[:4], parts[4:]
    return (), parts


def allowed(name, published_only=True):
    path = PurePosixPath(name)
    if str(path) != name or path.is_absolute() or not path.parts:
        return False
    if any(part in (".", "..", "node_modules", "__pycache__", ".git") or PureWindowsPath(part).is_reserved()
           or part.endswith((".", " ")) or any(char in part for char in "\\:<>\"|?*") for part in path.parts):
        return False
    if path.name in ("pause.request", "training.lock") or path.name.endswith((".tmp", ".pyc", ".part")):
        return False
    if published_only and any(part.startswith((".sealing-", "_deleted-model-", ".checkpoint-", ".publication-",
                                               ".batch-committed-")) for part in path.parts):
        return False
    base, relative = asset_location(path.parts)
    if base:
        if relative == ("registry.json",):
            return True
        if len(relative) != 3 or not RESOURCE_ID.fullmatch(relative[1]):
            return False
        kind, item, filename = relative
        return (kind == "tracks" and filename in ("track.rho", "thumb.png")) or (
            kind == "vehicles" and item.isascii() and item.isdecimal() and filename == "model.glb")
    return name in (*ROOT_FILES, *LOCAL_REFERENCES, PERSONAL_RECORDS, TRAINING_SLOTS, GAME_PREFERENCE) or (len(path.parts) > 1 and path.parts[0] in DIRECTORIES) or (
        len(path.parts) == 3 and path.parts[:2] in ((".runtime", "jobs"), (".runtime", "tuning"), (".runtime", "remotes"))
        and path.suffix in (".json", ".log")
    )


def snapshot_paths(root):
    paths = [root / name for name in (*ROOT_FILES, *LOCAL_REFERENCES, GAME_PREFERENCE)]
    versions = root / ".runtime/game-versions"
    asset_roots = [root / ".runtime/KartSim-main/ppkdc-assets"]
    if versions.is_dir():
        asset_roots.extend(path / "ppkdc-assets" for path in versions.iterdir() if GAME_REVISION.fullmatch(path.name))
    for directory in (*DIRECTORIES, ".runtime/jobs", ".runtime/tuning", ".runtime/remotes", *asset_roots):
        paths.extend((root / directory).rglob("*"))
    generations = {}
    committed = {}
    for path in (root / "runs").glob("*/publication.json"):
        if path.is_file() and path.resolve().is_relative_to(root):
            generations[path.parent.name] = set(read_publication(json.loads(path.read_bytes()), path.as_posix()))
    for path in (root / "runs").glob("*/batch-committed.json"):
        if path.is_file() and path.resolve().is_relative_to(root):
            committed[path.parent.name] = read_cursor(json.loads(path.read_bytes()), path.as_posix())
    return {
        path.relative_to(root).as_posix(): (path.stat().st_size, path.stat().st_mtime_ns)
        for path in paths
        if path.is_file() and not path.is_symlink() and path.resolve().is_relative_to(root)
        and allowed(path.relative_to(root).as_posix())
        and published_member(path.relative_to(root).parts, generations)
        and committed_member(path.relative_to(root).parts, committed)
    }


def published_member(parts, generations):
    if parts[0] != "runs" or len(parts) < 4 or parts[2] != "generations":
        return True
    return parts[3] in generations.get(parts[1], ())


def committed_member(parts, committed):
    if len(parts) != 4 or parts[0] != "runs" or parts[2] != "records" or parts[1] not in committed:
        return True
    match = TRAIN_RECORD.fullmatch(parts[3])
    return not match or int(match[1]) <= committed[parts[1]]


def read_cursor(value, name):
    steps = value.get("steps") if isinstance(value, dict) else None
    if type(steps) is not int or steps < 0:
        raise ValueError(f"Invalid batch archive cursor in {name}.")
    return steps


def read_publication(state, name):
    if not isinstance(state, dict):
        raise ValueError(f"Invalid publication index {name}.")
    ids = state.get("generations")
    if (state.get("version") != 1 or not isinstance(ids, list) or
            any(not isinstance(value, str) or not GENERATION.fullmatch(value) for value in ids) or
            len(set(ids)) != len(ids) or state.get("latest") not in ids):
        raise ValueError(f"Invalid publication index {name}.")
    for key in ("fastest", "champion", "foundation"):
        pointer = state.get(key)
        if pointer is not None and (not isinstance(pointer, dict) or pointer.get("generation") not in ids):
            raise ValueError(f"Invalid {key} pointer in {name}.")
    return ids


def read_metadata(open_member, name):
    with open_member(name) as stream:
        data = stream.read(METADATA_LIMIT + 1)
    if len(data) > METADATA_LIMIT:
        raise ValueError(f"Metadata exceeds supported size: {name}.")
    result = json.loads(data)
    if not isinstance(result, dict):
        raise ValueError(f"Invalid metadata: {name}.")
    return result


def canonical_hash(value, sort_keys=False):
    return sha256(json.dumps(value, ensure_ascii=True, separators=(",", ":"), sort_keys=sort_keys).encode("ascii")).hexdigest()


def verify_protocol(kind, entry, name):
    definition = entry.get("definition") if isinstance(entry, dict) else None
    keys = PROTOCOL_FIELDS[kind]
    if (not isinstance(definition, dict) or set(definition) != set(keys) or
            entry.get("id") != f"{kind}:v1:" + canonical_hash({key: definition[key] for key in keys})):
        raise ValueError(f"Invalid {kind} protocol in {name}.")
    return definition


def verify_contract(config, name, scenario):
    if not isinstance(config, dict):
        raise ValueError(f"Invalid training configuration in {name}.")
    revision = config.get("gameRevision")
    if revision is not None and (not isinstance(revision, str) or not GAME_REVISION.fullmatch(revision)):
        raise ValueError(f"Invalid game revision in {name}.")
    identity = config.get("raceProtocol")
    if identity is not None:
        race = verify_protocol("race", identity, name)
        if any(config.get(key) != race[key] for key in SELECTION_FIELDS):
            raise ValueError(f"Race selection differs from its protocol in {name}.")
    if "policyProtocol" in config:
        policy = verify_protocol("policy", config["policyProtocol"], name)
        if identity is None or policy["raceId"] != identity["id"]:
            raise ValueError(f"Policy and race protocols differ in {name}.")
    course = config.get("course")
    if course is not None:
        phases = {"formal": (100, 1), "foundation": (25, 1), "refinement": (75, 0.25)}
        focus = course.get("focus") if isinstance(course, dict) else None
        if (not isinstance(course, dict) or course.get("version") != "course-v1" or
                phases.get(course.get("phase")) != (course.get("formalPercent"), course.get("auxiliaryScale")) or
                focus is not None and (type(focus) is not int or focus < 0 or course.get("phase") != "refinement")):
            raise ValueError(f"Invalid course contract in {name}.")
    plan = config.get("evaluationPlan")
    if plan is not None and (scenario is None or plan != scenario):
        raise ValueError(f"Qualification scenario set differs in {name}.")


def verify_assets(expected, open_member):
    registries = {}
    for name in expected:
        base, relative = asset_location(PurePosixPath(name).parts)
        if base:
            registries.setdefault("/".join(base), set()).add(relative)
    for base, members in registries.items():
        path = base + "/registry.json"
        if path not in expected:
            raise ValueError(f"Custom assets lack a registry: {base}.")
        registry = read_metadata(open_member, path)
        for kind, filename in (("tracks", "track.rho"), ("vehicles", "model.glb")):
            entries = registry.get(kind, {})
            if not isinstance(entries, dict):
                raise ValueError(f"Invalid {kind} registry in {path}.")
            for key, item in entries.items():
                file = base + f"/{kind}/{key}/{filename}"
                if (not isinstance(item, dict) or str(item.get("id")) != key or
                        expected.get(file, {}).get("sha256") != item.get("fileHash") or file not in expected):
                    raise ValueError(f"Missing or mismatched custom resource {file}.")
                if kind == "tracks" and item.get("thumb") and (kind, key, "thumb.png") not in members:
                    raise ValueError(f"Missing custom resource thumbnail for {file}.")


def verify_contracts(expected, open_member):
    if TRAINING_SLOTS in expected:
        slots = read_metadata(open_member, TRAINING_SLOTS).get("slots")
        if type(slots) is not int or not 1 <= slots <= 4:
            raise ValueError("Invalid local training slot count.")
    if GAME_PREFERENCE in expected:
        preference = read_metadata(open_member, GAME_PREFERENCE)
        if not GAME_REVISION.fullmatch(str(preference.get("revision", ""))):
            raise ValueError("Invalid selected game revision.")
    scenario = None
    if SCENARIOS in expected:
        definitions = read_metadata(open_member, SCENARIOS)
        if definitions.get("version") != "legal-handover-v1":
            raise ValueError("Unknown qualification scenario version.")
        scenario = {"version": definitions["version"], "scenarioSetHash": canonical_hash(definitions, sort_keys=True)}
    verify_assets(expected, open_member)
    generations = {}
    checkpoints = {}
    committed = {}
    for name in expected:
        parts = PurePosixPath(name).parts
        if len(parts) == 3 and parts[:2] == (".runtime", "jobs") and name.endswith(".json"):
            job = read_metadata(open_member, name)
            if (job.get("pid") is not None or "dispatch" in job or "allocation" in job or
                    (job.get("name") is not None and f"{job['name']}.json" != parts[-1])):
                raise ValueError(f"Invalid scheduling state in {name}.")
            if job.get("course") not in (None, "formal", "foundation", "refinement", "drill"):
                raise ValueError(f"Invalid job course in {name}.")
            verify_contract({key: value for key, value in job.items() if key != "course"}, name, scenario)
        if parts[0] != "runs" or len(parts) < 3:
            continue
        if len(parts) == 3 and parts[-1] == "publication.json":
            generations[parts[1]] = read_publication(read_metadata(open_member, name), name)
            for generation in generations[parts[1]]:
                for artifact in GENERATION_FILES:
                    file = f"runs/{parts[1]}/generations/{generation}/{artifact}"
                    if not expected.get(file, {}).get("size"):
                        raise ValueError(f"Incomplete publication, missing {file}.")
        if len(parts) == 3 and parts[-1] == "batch-committed.json":
            committed[parts[1]] = read_cursor(read_metadata(open_member, name), name)
        if parts[-1] == "checkpoint.zip" and len(parts) in (3, 5):
            try:
                with open_member(name) as stream, ZipFile(stream) as checkpoint:
                    state = read_metadata(checkpoint.open, "state.json")
            except (BadZipFile, KeyError) as error:
                raise ValueError(f"Invalid checkpoint {name}.") from error
            if state.get("format") not in (1, 2, "ppkdc-model-v1") or type(state.get("steps")) is not int or state["steps"] < 0:
                raise ValueError(f"Invalid checkpoint version or step in {name}.")
            verify_contract(state.get("config"), name, scenario)
            if len(parts) == 5 and GENERATION.fullmatch(parts[3]) and state["steps"] != int(parts[3][:12]):
                raise ValueError(f"Publication step differs from its checkpoint in {name}.")
            checkpoints["/".join(parts[:-1])] = state["steps"]
        if parts[-1] == "policy.json" and len(parts) in (3, 5):
            model = read_metadata(open_member, name)
            verify_contract(model, name, scenario)
            if "bundleVersion" in model and (model["bundleVersion"] != 1 or not model.get("raceProtocol") or
                    not model.get("policyProtocol") or not model.get("onnxSha256") or
                    model["onnxSha256"] != expected.get(name[:-4] + "onnx", {}).get("sha256")):
                raise ValueError(f"Invalid ONNX bundle in {name}.")
        if parts[-1] == "evaluation.json" and len(parts) in (3, 5):
            report = read_metadata(open_member, name)
            config = report.get("config", {})
            verify_contract(config, name, scenario)
            if "evaluationProtocol" in report:
                definition = verify_protocol("evaluation", report["evaluationProtocol"], name)
                race = report.get("raceProtocol", config.get("raceProtocol"))
                policy = report.get("policyProtocol", config.get("policyProtocol"))
                verify_protocol("race", race, name)
                verify_protocol("policy", policy, name)
                if (scenario is None or definition["scenarioSetHash"] != scenario["scenarioSetHash"] or
                        definition["raceId"] != race["id"] or definition["policyId"] != policy["id"] or
                        any(key in config and config[key] != race["definition"][key] for key in SELECTION_FIELDS)):
                    raise ValueError(f"Evaluation protocol does not match training in {name}.")
    for name in expected:
        parts = PurePosixPath(name).parts
        if not published_member(parts, generations):
            raise ValueError(f"Unpublished generation in {name}.")
        if not committed_member(parts, committed):
            raise ValueError(f"Uncommitted training record in {name}.")
    for run, steps in committed.items():
        if steps > checkpoints.get(f"runs/{run}", -1):
            raise ValueError(f"Batch archive cursor exceeds the saved checkpoint in runs/{run}.")


def copy_hash(source, target=None):
    digest = sha256()
    size = 0
    for block in iter(lambda: source.read(1024 ** 2), b""):
        digest.update(block)
        size += len(block)
        if target is not None:
            target.write(block)
    return size, digest.hexdigest()


def write_bytes(archive, manifest, name, data):
    archive.writestr(name, data)
    manifest["files"].append({"path": name, "size": len(data), "sha256": sha256(data).hexdigest()})


def export(root, package):
    if package.exists():
        raise ValueError("The destination package already exists.")
    package.parent.mkdir(parents=True, exist_ok=True)
    files = snapshot_paths(root)
    if DOWNLOAD_LIST not in files:
        raise ValueError("The recovery download list is missing.")
    if sum(length for length, _ in files.values()) > LIMIT:
        raise ValueError("Snapshot exceeds supported size.")
    manifest = {
        "format": FORMAT, "files": [],
        "downloadList": DOWNLOAD_LIST,
        "runtime": {"node": "24+", "python": "3.12", "platform": "windows-x64"},
    }
    with TemporaryDirectory(dir=package.parent) as directory:
        temporary = Path(directory) / "snapshot.zip"
        with ZipFile(temporary, "w", compression=ZIP_DEFLATED, compresslevel=3) as archive:
            for name in sorted(files):
                path = root / name
                if name.startswith(".runtime/jobs/") and name.count("/") == 2 and name.endswith(".json"):
                    job = json.loads(path.read_text(encoding="utf-8"))
                    job["pid"] = None
                    job.pop("dispatch", None)
                    job.pop("allocation", None)
                    write_bytes(archive, manifest, name, json.dumps(job, ensure_ascii=False).encode("utf-8"))
                    continue
                with path.open("rb") as source, archive.open(name, "w", force_zip64=True) as target:
                    size, digest = copy_hash(source, target)
                manifest["files"].append({"path": name, "size": size, "sha256": digest})
            write_bytes(archive, manifest, HOLD, b"")
            if files != snapshot_paths(root):
                raise ValueError("Tasks changed during packaging. Pause the training slot and retry.")
            archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
        inspect(temporary)
        temporary.rename(package)
    return {"format": FORMAT, "files": len(manifest["files"]), "bytes": package.stat().st_size, "package": str(package),
            "downloadList": DOWNLOAD_LIST}


def manifest_files(manifest):
    if manifest["format"] not in (1, 2, FORMAT):
        raise ValueError("Unsupported migration format.")
    expected = {file["path"]: file for file in manifest["files"]}
    if len(expected) != len(manifest["files"]):
        raise ValueError("Duplicate package members in the manifest.")
    if manifest["format"] >= 2:
        if manifest.get("downloadList") != DOWNLOAD_LIST or DOWNLOAD_LIST not in expected:
            raise ValueError("The package does not contain its recovery download list.")
        if expected.get(HOLD, {}).get("size") != 0:
            raise ValueError("The package does not contain its scheduling hold.")
    for name in expected:
        if not allowed(name, published_only=manifest["format"] == FORMAT) and not (name == HOLD and manifest["format"] >= 2):
            raise ValueError(f"Invalid member {name}.")
    return expected


def summarize(manifest, expected):
    result = {"files": len(expected), "bytes": sum(file["size"] for file in expected.values()),
              "runtime": manifest["runtime"], "format": manifest["format"]}
    if manifest["format"] >= 2:
        result["downloadList"] = manifest["downloadList"]
    else:
        result["resources"] = manifest["resources"]
    return result


def inspect(package, output=None):
    with ZipFile(package) as archive:
        entries = archive.infolist()
        manifests = [entry for entry in entries if entry.filename == "manifest.json"]
        if len(manifests) != 1:
            raise ValueError("The package must contain exactly one migration manifest.")
        manifest_info = manifests[0]
        if manifest_info.file_size > 4 * 1024 ** 2:
            raise ValueError("Migration manifest is too large.")
        manifest_data = archive.read(manifest_info)
        manifest = json.loads(manifest_data)
        expected = manifest_files(manifest)
        members = [entry for entry in entries if entry is not manifest_info]
        names = [entry.filename for entry in members]
        if len(names) != len(expected) or set(names) != set(expected):
            raise ValueError("Unexpected, missing, or duplicate package members.")
        if len({name.casefold() for name in names}) != len(names) or sum(entry.file_size for entry in members) > LIMIT:
            raise ValueError("Package names collide or package exceeds supported size.")
        for entry in members:
            name = entry.filename
            file = expected[name]
            if entry.file_size != file["size"] or stat.S_ISLNK(entry.external_attr >> 16):
                raise ValueError(f"Invalid member {name}.")
            with archive.open(entry) as source:
                if output is None:
                    size, digest = copy_hash(source)
                else:
                    path = native_path(output / name)
                    path.parent.mkdir(parents=True, exist_ok=True)
                    with path.open("xb") as target:
                        size, digest = copy_hash(source, target)
            if size != file["size"] or digest != file["sha256"]:
                raise ValueError(f"Integrity check failed for {name}.")
        if manifest["format"] == FORMAT:
            verify_contracts(expected, archive.open)
        if output is not None:
            (output / "manifest.json").write_bytes(manifest_data)
        return summarize(manifest, expected)


def verify_extracted(root):
    root = native_path(root).resolve()
    manifest_path = root / "manifest.json"
    if manifest_path.stat().st_size > 4 * 1024 ** 2:
        raise ValueError("Migration manifest is too large.")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    expected = manifest_files(manifest)
    if manifest["format"] < 2:
        raise ValueError("Direct extraction verification requires an online recovery package.")
    for name, file in expected.items():
        path = root / name
        if not path.is_file() or not path.resolve().is_relative_to(root):
            raise ValueError(f"Missing or invalid extracted file {name}.")
        with path.open("rb") as source:
            size, digest = copy_hash(source)
        if size != file["size"] or digest != file["sha256"]:
            raise ValueError(f"Integrity check failed for {name}.")
    if manifest["format"] == FORMAT:
        verify_contracts(expected, lambda name: (root / name).open("rb"))
    return summarize(manifest, expected)


def restore(package, target):
    if target.exists():
        raise ValueError("Restore to a new, empty workspace path.")
    target.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=target.parent) as directory:
        staging = Path(directory) / "workspace"
        staging.mkdir()
        report = inspect(package, staging)
        if "downloadList" not in report:
            for path in (staging / ".runtime" / "jobs").glob("*.json"):
                job = json.loads(path.read_text(encoding="utf-8"))
                job["pid"] = None
                job.pop("dispatch", None)
                job.pop("allocation", None)
                path.write_text(json.dumps(job, ensure_ascii=False), encoding="utf-8")
            (staging / HOLD).parent.mkdir(exist_ok=True)
            (staging / HOLD).touch(exist_ok=False)
        staging.rename(target)
        return {**report, "target": str(target)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("export", "verify", "restore", "verify-extracted"))
    parser.add_argument("package", type=Path)
    parser.add_argument("target", type=Path, nargs="?")
    args = parser.parse_args()
    package = args.package.resolve()
    if args.action == "export":
        result = export(ROOT, package)
    elif args.action == "restore":
        if args.target is None:
            parser.error("restore requires a new target workspace path")
        result = restore(package, args.target.resolve())
    elif args.action == "verify-extracted":
        result = verify_extracted(package)
    else:
        result = inspect(package)
    print(json.dumps(result, ensure_ascii=True))


if __name__ == "__main__":
    main()
