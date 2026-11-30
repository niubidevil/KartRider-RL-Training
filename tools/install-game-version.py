"""Prepare an isolated, compatible KartSim revision for the local control panel."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / ".runtime"
BUILTIN = RUNTIME / "KartSim-main"
VERSIONS = RUNTIME / "game-versions"
DOWNLOAD_LIMIT = 640 * 1024 * 1024
INSTALL_LIMIT = 768 * 1024 * 1024


def node_binary():
    portable = RUNTIME / "node" / "node.exe"
    return str(portable) if portable.is_file() else shutil.which("node")


def fetch(revision, file):
    address = f"https://codeload.github.com/kbl13350/KartSim/zip/{revision}"
    with urlopen(address, timeout=35) as response, file.open("xb") as out:
        total = 0
        while chunk := response.read(1024 * 1024):
            total += len(chunk)
            if total > DOWNLOAD_LIMIT:
                raise ValueError("KartSim 源码归档超过支持的大小。")
            out.write(chunk)


def unpack(archive, revision, output):
    prefix = f"KartSim-{revision}/"
    total = 0
    used = set()
    with ZipFile(archive) as source:
        for entry in source.infolist():
            if not entry.filename.startswith(prefix) or entry.is_dir():
                continue
            name = entry.filename[len(prefix):]
            if not name.startswith(("client/", "mirror/__p3553/", "mirror/assets/")):
                continue
            relative = PurePosixPath(name)
            windows = PureWindowsPath(name)
            if (relative.as_posix() != name or windows.is_absolute() or windows.drive or
                    any(part in (".", "..") or part.endswith((".", " ")) or PureWindowsPath(part).is_reserved() or
                        any(char in part for char in '\\:<>|?*"') for part in relative.parts) or
                    name.casefold() in used or entry.external_attr >> 28 == 0xA):
                raise ValueError("KartSim 归档路径无效。")
            used.add(name.casefold())
            total += entry.file_size
            if total > INSTALL_LIMIT:
                raise ValueError("KartSim 解压目录超过支持的大小。")
            target = output.joinpath(*relative.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            with source.open(entry) as content, target.open("xb") as out:
                shutil.copyfileobj(content, out)


def use_available_assets(output):
    read = lambda path: json.loads(path.read_text(encoding="utf-8"))
    relative = Path("mirror/__p3553/resources")
    old = read(BUILTIN / relative)
    current = read(output / relative)
    if current["version"] != "p3553":
        raise ValueError("该版本的资源协议尚未适配。")
    known = {row["name"]: (row["size"], row["sha256"]) for row in old["files"]}
    shared = output / "mirror/p3553"
    shared.mkdir()
    for asset in current["files"]:
        name = asset["name"]
        if not re.fullmatch(r"[a-zA-Z0-9_.@-]+\.(?:rho|rho5|pk)", name):
            raise ValueError("游戏资源文件名无效。")
        source = BUILTIN / "mirror/p3553" / name
        target = shared / name
        if known.get(name) != (asset["size"], asset["sha256"]) or not source.is_file() or source.stat().st_size != asset["size"]:
            continue
        try:
            os.link(source, target)
        except OSError:
            shutil.copyfile(source, target)


def prepare_dependencies(node, output):
    client = output / "client"
    existing = BUILTIN / "client"
    if ((existing / "node_modules").is_dir() and
            (client / "package-lock.json").read_bytes() == (existing / "package-lock.json").read_bytes()):
        shutil.copytree(existing / "node_modules", client / "node_modules")
        return
    npm = Path(node).with_name("node_modules") / "npm/bin/npm-cli.js"
    command = [node, str(npm)] if npm.is_file() else [shutil.which("npm.cmd") or shutil.which("npm") or "npm"]
    subprocess.run(command + ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", str(RUNTIME / "npm-cache")],
                   cwd=client, check=True)


def ensure_probe_asset(revision, output, name):
    manifest = json.loads((output / "mirror/__p3553/resources").read_text(encoding="utf-8"))
    known = next(row for row in manifest["files"] if row["name"] == name)
    target = output / "mirror/p3553" / name
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.is_file() and target.stat().st_size == known["size"]:
        with target.open("rb") as content:
            if sha256(content.read()).hexdigest() == known["sha256"]:
                return
    address = f"https://media.githubusercontent.com/media/kbl13350/KartSim/{revision}/mirror/p3553/{name}"
    with urlopen(address, timeout=35) as response:
        data = response.read(known["size"] + 1)
    if len(data) != known["size"] or sha256(data).hexdigest() != known["sha256"]:
        raise ValueError(f"验证所需的资源 {name} 与所选版本清单不符。")
    temporary = target.with_suffix(".ppkdc-probe.part")
    temporary.write_bytes(data)
    temporary.replace(target)


def probe(node, revision, output):
    client = output / "client"
    runtime = {**os.environ, "PPKDC_GAME_REVISION": revision, "PPKDC_GAME_PROBE_ROOT": str(output),
               "PPKDC_GAME_ROOT": str(output)}
    runtime.pop("PPKDC_RESOURCE_REGISTRY", None)
    args = [node, "--no-warnings", "--import", (client / "src/physics/node-raw-test-hook.mjs").as_uri(),
            "--import", (client / "node_modules/tsx/dist/loader.mjs").as_uri()]
    ensure_probe_asset(revision, output, "track_common.rho")
    metadata = [*args, str(ROOT / "web-sim/install-probe.mjs")]
    detection = subprocess.run(metadata, cwd=ROOT, env=runtime, text=True, encoding="utf-8",
                               capture_output=True, timeout=45)
    if detection.returncode and "当前版本没有可用于验证的地图" in detection.stderr:
        ensure_probe_asset(revision, output, "track_village_R01.rho")
        detection = subprocess.run(metadata, cwd=ROOT, env=runtime, text=True, encoding="utf-8",
                                   capture_output=True, timeout=45)
    if detection.returncode:
        raise ValueError("无法读取该游戏版本的赛制和资源。\n" + detection.stderr.strip())
    selection = json.loads(detection.stdout)
    result = subprocess.run([*args, str(ROOT / "web-sim/worker.mjs"), selection["track"], str(selection["kart"])],
                            cwd=ROOT, env=runtime,
                            input='{"operation":"reset","cruise":150}\n{"operation":"step","cruise":150,"ticks":8,"offset":0}\n',
                            text=True, encoding="utf-8", capture_output=True, check=True, timeout=45)
    frames = [json.loads(line) for line in result.stdout.splitlines()]
    if (len(frames) != 2 or frames[-1].get("state", {}).get("ticks") != 8 or
            frames[-1].get("lapTarget") != selection["laps"]):
        raise ValueError("游戏端未通过实际物理步进检查。")


def install(revision, supplied=None):
    if not re.fullmatch("[a-f0-9]{40}", revision):
        raise ValueError("游戏端提交号无效。")
    VERSIONS.mkdir(parents=True, exist_ok=True)
    target = VERSIONS / revision
    node = node_binary()
    if not node:
        raise ValueError("请先准备项目的 Node.js。")
    if target.exists():
        if (target / ".ppkdc-compatible").is_file():
            probe(node, revision, target)
            return
        raise FileExistsError("该版本安装目录已存在，但缺少兼容记录。")
    with TemporaryDirectory(dir=VERSIONS, prefix="_install-") as temp:
        area = Path(temp)
        output = area / "game"
        source = supplied or area / "download.zip"
        if supplied is None:
            fetch(revision, source)
        unpack(source, revision, output)
        use_available_assets(output)
        prepare_dependencies(node, output)
        probe(node, revision, output)
        digest = sha256()
        with source.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
        (output / ".ppkdc-compatible").write_text(digest.hexdigest(), encoding="ascii")
        output.rename(target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("revision")
    parser.add_argument("archive", nargs="?", type=Path)
    args = parser.parse_args()
    install(args.revision, args.archive)
