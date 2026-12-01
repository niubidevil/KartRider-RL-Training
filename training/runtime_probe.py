"""Report the training runtime and an instantaneous process memory sample."""

import ctypes
import json
import os
from pathlib import Path


def working_set(pid):
    if os.name != "nt":
        try:
            return int(next(line for line in Path(f"/proc/{pid}/status").read_text().splitlines()
                            if line.startswith("VmRSS:")).split()[1]) * 1024
        except (OSError, StopIteration):
            return None

    from ctypes import wintypes

    class Counters(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("faults", wintypes.DWORD)] + [
            (key, ctypes.c_size_t) for key in ("peak", "working", "peak_paged", "paged", "peak_nonpaged",
                                               "nonpaged", "pagefile", "peak_pagefile")]

    kernel = ctypes.WinDLL("kernel32")
    psapi = ctypes.WinDLL("psapi")
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD]
    handle = kernel.OpenProcess(0x1010, False, pid)
    if not handle:
        return None
    try:
        metrics = Counters()
        metrics.size = ctypes.sizeof(metrics)
        return metrics.working if psapi.GetProcessMemoryInfo(handle, ctypes.byref(metrics), metrics.size) else None
    finally:
        kernel.CloseHandle(handle)


if __name__ == "__main__":
    import torch

    available = torch.cuda.is_available()
    print(json.dumps({"cuda": available, "cudaRuntime": torch.version.cuda,
                      "torch": str(torch.__version__), "devices": [torch.cuda.get_device_name(i)
                          for i in range(torch.cuda.device_count())] if available else []}))
