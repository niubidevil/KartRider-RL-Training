"""Build the project's reproducible ZIP_STORED game asset release and byte-range index."""

import argparse
import hashlib
import json
import re
import tempfile
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
PACK_LIMIT = 64 * 1024 * 1024


def pack_groups(files):
    group = []
    size = 0
    for entry in sorted(files, key=lambda item: item["name"]):
        if group and size + entry["size"] > PACK_LIMIT:
            yield group
            group = []
            size = 0
        group.append(entry)
        size += entry["size"]
    if group:
        yield group


def build(mirror, destination, index_path):
    plan = json.loads((ROOT / "tools/downloads.json").read_bytes())["p3553"]
    manifest_bytes = (mirror / plan["manifest"]).read_bytes()
    if hashlib.sha256(manifest_bytes).hexdigest() != plan["manifestSha256"]:
        raise ValueError("The game manifest does not match the project's pinned SHA-256.")
    manifest = json.loads(manifest_bytes)
    files = manifest["files"]
    if (manifest["revision"] != plan["manifestRevision"] or len(files) != plan["files"]
            or sum(entry["size"] for entry in files) != plan["bytes"]):
        raise ValueError("Unexpected game manifest revision, file count or size.")
    release = "p3553-" + plan["manifestRevision"][:8]
    index = {"release": release, "packs": {}, "files": {}}
    destination.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="packing-", dir=destination) as scratch:
        for number, group in enumerate(pack_groups(files), start=1):
            pack_name = f"p3553-{number:03}.zip"
            temp_path = Path(scratch) / pack_name
            with temp_path.open("wb") as raw, zipfile.ZipFile(raw, "w", allowZip64=False) as archive:
                for entry in group:
                    name, size, expected = entry["name"], entry["size"], entry["sha256"]
                    if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]*", name) or name in index["files"]:
                        raise ValueError(f"Invalid or repeated game asset name: {name}")
                    info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
                    info.compress_type = zipfile.ZIP_STORED
                    info.create_system = 3
                    info.external_attr = 0o100644 << 16
                    info.file_size = size
                    digest = hashlib.sha256()
                    with (mirror / "p3553" / name).open("rb") as source, archive.open(info, "w") as member:
                        offset = raw.tell()
                        while chunk := source.read(1024 * 1024):
                            member.write(chunk)
                            digest.update(chunk)
                        if raw.tell() - offset != size or digest.hexdigest() != expected:
                            raise ValueError(f"Size or SHA-256 mismatch: {name}")
                    index["files"][name] = [expected, size, pack_name, offset]
            index["packs"][pack_name] = temp_path.stat().st_size
            temp_path.replace(destination / pack_name)
    index_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=index_path.parent, delete=False,
                                     encoding="utf-8", newline="\n") as out:
        json.dump(index, out, indent=2)
        out.write("\n")
    Path(out.name).replace(index_path)
    print(f"{release}: {len(files)} verified containers in {len(index['packs'])} ZIP files")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mirror", type=Path, default=ROOT / ".runtime/KartSim-main/mirror")
    parser.add_argument("--output", type=Path, default=ROOT / ".runtime/p3553-release")
    parser.add_argument("--index", type=Path, default=ROOT / "tools/p3553-release-index.json")
    args = parser.parse_args()
    build(args.mirror, args.output, args.index)
