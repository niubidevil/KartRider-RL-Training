from pathlib import Path
from runpy import run_path
import unittest


identify = run_path(str(Path(__file__).resolve().parents[1] / "tools/find-kart-window.py"))["identify"]


def window(executable, title="跑跑卡丁车", handle="123:456"):
    return {"id": handle, "executable": executable, "title": title, "width": 1280, "height": 720, "minimized": False}


class WindowDetectionTests(unittest.TestCase):
    def test_selects_known_client_and_ignores_launcher_and_browser(self):
        game = window("KartRider.exe")
        result = identify([window("1启动游戏.exe"), window("msedge.exe"), game])
        self.assertEqual(result["selected"], game)
        self.assertEqual(result["unverified"], [])

    def test_accepts_configured_process_for_other_clients(self):
        game = window("AlternateKart.exe")
        self.assertEqual(identify([game])["unverified"], [game])
        self.assertEqual(identify([game], [" alternateKART.exe "])["selected"], game)

    def test_never_chooses_between_two_clients(self):
        result = identify([window("KartRider.exe"), window("KartRider64.exe", handle="321:654")])
        self.assertEqual(result["status"], "ambiguous")
        self.assertIsNone(result["selected"])

    def test_startup_windows_and_hung_windows_remain_pending(self):
        splash = window("KartRider.exe") | {"width": 300, "height": 210, "responding": True}
        hung = window("KartRider.exe", handle="123:999") | {"responding": False}
        result = identify([splash, hung])
        self.assertEqual(result["status"], "pending")
        self.assertIsNone(result["selected"])
        self.assertEqual(result["pending"], [splash, hung])
        main = window("KartRider.exe", handle="123:888")
        self.assertEqual(identify([splash, main])["selected"], main)
