"""Prepare and verify the project-local Windows runtimes."""

import argparse
import json
import os
from pathlib import Path
import struct
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
PLAN = json.loads((ROOT / "tools/downloads.json").read_text(encoding="utf-8"))


def prepare_web(all_assets=False):
    powershell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    command = [str(powershell), "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
               str(ROOT / "tools/prepare-web.ps1")]
    if all_assets:
        command.append("-AllAssets")
    subprocess.run(command, check=True)


def prepare_training():
    if sys.version_info[:2] != (3, 12) or struct.calcsize("P") != 8:
        raise ValueError("Use a 64-bit Python 3.12 interpreter for initial setup.")
    venv = ROOT / PLAN["python"]["venv"]
    interpreter = venv / "Scripts/python.exe"
    try:
        usable = subprocess.run([str(interpreter), "-c",
                                 "import struct,sys; sys.exit(sys.version_info[:2] != (3,12) or struct.calcsize('P') != 8)"],
                                capture_output=True).returncode == 0
    except OSError:
        usable = False
    if not usable:
        subprocess.run([sys.executable, "-m", "venv", str(venv)], check=True)
    wheels = PLAN["pip"]
    options = [str(interpreter), "-m", "pip", "--isolated", "install", "--disable-pip-version-check",
               "--only-binary", ":all:", "--no-deps", "--cache-dir", str(ROOT / ".runtime/pip-cache")]
    subprocess.run(options + ["--index-url", wheels["index"], *wheels["packages"]], check=True)
    subprocess.run(options + ["--index-url", wheels["cpuIndex"], wheels["cpuPackage"]], check=True)
    subprocess.run([str(interpreter), "-m", "pip", "check"], check=True)
    subprocess.run([str(interpreter), "-c", """
import importlib.metadata as metadata
import json, struct, sys, torch
if sys.version_info[:2] != (3, 12) or struct.calcsize("P") != 8 or torch.ones(1).sum().item() != 1:
    raise SystemExit("Python or the PyTorch CPU probe failed.")
for requirement in json.loads(sys.argv[1]):
    name, required = requirement.split("==")
    actual = metadata.version(name)
    if actual != required:
        raise SystemExit(f"{name}: expected {required}, found {actual}")
print("Python versions, dependencies and the PyTorch CPU probe passed.")
""", json.dumps([*wheels["packages"], wheels["cpuPackage"]])], check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("component", choices=("web", "assets", "python"))
    command = parser.parse_args().component
    if command == "python":
        prepare_training()
    else:
        prepare_web(all_assets=command == "assets")
