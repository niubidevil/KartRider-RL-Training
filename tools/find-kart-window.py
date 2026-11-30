"""Identify local KartRider game windows through Windows window metadata."""

import ctypes
from ctypes import wintypes
import json
import os
from pathlib import PureWindowsPath


STANDARD_NAMES = {"kartrider.exe", "kartrider64.exe", "kartridercn.exe"}
TITLE_WORDS = ("跑跑卡丁车", "카트라이더", "kartrider", "kart rider")
EXCLUDED_TITLE_MATCHES = {"chrome.exe", "msedge.exe", "firefox.exe", "explorer.exe", "codex.exe", "1启动游戏.exe"}


def identify(windows, extra_names=()):
    names = STANDARD_NAMES | {name.strip().casefold() for name in extra_names if name.strip()}
    confirmed, pending, unverified = [], [], []
    for window in windows:
        title = window["title"].casefold()
        executable = window["executable"].casefold()
        main_area = window["width"] >= 640 and window["height"] >= 360
        if executable in names:
            if not window.get("responding", True) or (not main_area and not window["minimized"]):
                pending.append(window)
            else:
                confirmed.append(window)
        elif executable not in EXCLUDED_TITLE_MATCHES and main_area and any(word in title for word in TITLE_WORDS):
            unverified.append(window)
    return {
        "status": ("detected" if len(confirmed) == 1 else "ambiguous" if confirmed else "pending" if pending else "not-found"),
        "selected": confirmed[0] if len(confirmed) == 1 else None,
        "confirmed": confirmed,
        "pending": pending,
        "unverified": unverified,
    }


def windows_metadata():
    user = ctypes.WinDLL("user32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user.EnumWindows.argtypes = [callback_type, wintypes.LPARAM]
    user.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
    user.GetWindow.restype = wintypes.HWND
    user.IsWindowVisible.argtypes = [wintypes.HWND]
    user.IsIconic.argtypes = [wintypes.HWND]
    user.IsHungAppWindow.argtypes = [wintypes.HWND]
    user.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                                 ctypes.POINTER(wintypes.DWORD)]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    windows = []

    @callback_type
    def collect(hwnd, _):
        if not user.IsWindowVisible(hwnd) or user.GetWindow(hwnd, 4):  # GW_OWNER excludes owned dialogs.
            return True
        title = ctypes.create_unicode_buffer(512)
        user.GetWindowTextW(hwnd, title, len(title))
        process_id = wintypes.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(process_id))
        client = wintypes.RECT()
        if not process_id.value or not user.GetClientRect(hwnd, ctypes.byref(client)):
            return True
        handle = kernel.OpenProcess(0x1000, False, process_id.value)
        path = ctypes.create_unicode_buffer(32768)
        length = wintypes.DWORD(len(path))
        if handle:
            try:
                kernel.QueryFullProcessImageNameW(handle, 0, path, ctypes.byref(length))
            finally:
                kernel.CloseHandle(handle)
        windows.append({
            "id": f"{process_id.value}:{hwnd}", "title": title.value or "无标题游戏窗口",
            "executable": PureWindowsPath(path.value).name,
            "width": client.right - client.left, "height": client.bottom - client.top,
            "minimized": bool(user.IsIconic(hwnd)),
            "responding": not user.IsHungAppWindow(hwnd),
        })
        return True

    if not user.EnumWindows(collect, 0):
        raise ctypes.WinError(ctypes.get_last_error())
    return windows


if __name__ == "__main__":
    if os.name != "nt":
        print('{"status":"unsupported","confirmed":[],"unverified":[]}')
    else:
        extra = os.environ.get("PPKDC_KART_EXE_NAMES", "").split(";")
        print(json.dumps(identify(windows_metadata(), extra), ensure_ascii=True))
