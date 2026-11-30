"""Create or verify a portable project snapshot and its online recovery plan."""

import argparse
from hashlib import sha256
import json
from pathlib import Path, PurePosixPath, PureWindowsPath
import shutil
import stat
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parents[1]
FORMAT = 2
DOWNLOAD_LIST = "tools/downloads.json"
HOLD = ".runtime/migration-hold"
DIRECTORIES = ("Docs", "test", "tools", "training", "web", "web-sim", "runs")
ROOT_FILES = ("AGENTS.md", ".gitignore")
PERSONAL_RECORDS = ".runtime/jobs/preferences/personal-times.json"
LOCAL_REFERENCES = (
    "参考资料/AAA关于V8Context的一些思路与资料.docx",
    "参考资料/AI长期记忆约定.zip",
    "参考资料/UI图.png",
    "参考资料/城镇高速-疾影迅-双圈-1分32秒320-按键.json",
)
LIMIT = 8 * 1024 ** 3


def allowed(name):
    path = PurePosixPath(name)
    if str(path) != name or path.is_absolute() or not path.parts:
        return False
    if any(part in (".", "..", "node_modules", "__pycache__", ".git") or PureWindowsPath(part).is_reserved()
           or part.endswith((".", " ")) or any(char in part for char in "\\:<>\"|?*") for part in path.parts):
        return False
    if path.name in ("pause.request", "training.lock") or path.name.endswith((".tmp", ".pyc", ".part")):
        return False
    return name in (*ROOT_FILES, *LOCAL_REFERENCES, PERSONAL_RECORDS) or (len(path.parts) > 1 and path.parts[0] in DIRECTORIES) or (
        len(path.parts) == 3 and path.parts[:2] in ((".runtime", "jobs"), (".runtime", "tuning"), (".runtime", "remotes"))
        and path.suffix in (".json", ".log")
    )


def snapshot_paths(root):
    paths = [root / name for name in (*ROOT_FILES, *LOCAL_REFERENCES)]
    for directory in (*DIRECTORIES, ".runtime/jobs", ".runtime/tuning", ".runtime/remotes"):
        paths.extend((root / directory).rglob("*"))
    return {
        path.relative_to(root).as_posix(): (path.stat().st_size, path.stat().st_mtime_ns)
        for path in paths
        if path.is_file() and not path.is_symlink() and path.resolve().is_relative_to(root)
        and allowed(path.relative_to(root).as_posix())
    }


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
    return {"files": len(manifest["files"]), "bytes": package.stat().st_size, "package": str(package),
            "downloadList": DOWNLOAD_LIST}


def manifest_files(manifest):
    if manifest["format"] not in (1, FORMAT):
        raise ValueError("Unsupported migration format.")
    expected = {file["path"]: file for file in manifest["files"]}
    if len(expected) != len(manifest["files"]):
        raise ValueError("Duplicate package members in the manifest.")
    if manifest["format"] == FORMAT:
        if manifest.get("downloadList") != DOWNLOAD_LIST or DOWNLOAD_LIST not in expected:
            raise ValueError("The package does not contain its recovery download list.")
        if expected.get(HOLD, {}).get("size") != 0:
            raise ValueError("The package does not contain its scheduling hold.")
    for name in expected:
        if not allowed(name) and not (name == HOLD and manifest["format"] == FORMAT):
            raise ValueError(f"Invalid member {name}.")
    return expected


def summarize(manifest, expected):
    result = {"files": len(expected), "bytes": sum(file["size"] for file in expected.values()),
              "runtime": manifest["runtime"]}
    if manifest["format"] == FORMAT:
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
                    path = output / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    with path.open("xb") as target:
                        size, digest = copy_hash(source, target)
            if size != file["size"] or digest != file["sha256"]:
                raise ValueError(f"Integrity check failed for {name}.")
        if output is not None:
            (output / "manifest.json").write_bytes(manifest_data)
        return summarize(manifest, expected)


def verify_extracted(root):
    manifest_path = root / "manifest.json"
    if manifest_path.stat().st_size > 4 * 1024 ** 2:
        raise ValueError("Migration manifest is too large.")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    expected = manifest_files(manifest)
    if manifest["format"] != FORMAT:
        raise ValueError("Direct extraction verification requires an online recovery package.")
    for name, file in expected.items():
        path = root / name
        if not path.is_file() or not path.resolve().is_relative_to(root):
            raise ValueError(f"Missing or invalid extracted file {name}.")
        with path.open("rb") as source:
            size, digest = copy_hash(source)
        if size != file["size"] or digest != file["sha256"]:
            raise ValueError(f"Integrity check failed for {name}.")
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
