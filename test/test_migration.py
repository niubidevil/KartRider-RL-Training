import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
import warnings
from zipfile import ZipFile

from tools.migrate import DOWNLOAD_LIST, HOLD, PERSONAL_RECORDS, ROOT, export, restore, verify_extracted


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(TemporaryDirectory()))
        self.source = self.directory / "source"
        self.package = self.directory / "backup.zip"
        self.invalid_package = self.directory / "invalid.zip"
        self.target = self.directory / "restored"
        self.checkpoint = Path("runs/example/checkpoint.zip")
        self.job = Path(".runtime/jobs/example.json")
        self.tuning = Path(".runtime/tuning/state.json")
        self.state = {"status": "paused", "progress": 256, "pid": 12345}
        self.pending = {"auto": {"rounds": 3}, "pairs": [{"done": False}], "learningRateLocked": True}
        (self.source / self.checkpoint).parent.mkdir(parents=True)
        (self.source / self.checkpoint).write_bytes(b"checkpoint-at-step-256")
        (self.source / self.job).parent.mkdir(parents=True)
        (self.source / self.job).write_text(json.dumps(self.state), encoding="utf-8")
        (self.source / self.tuning).parent.mkdir(parents=True)
        (self.source / self.tuning).write_text(json.dumps(self.pending), encoding="utf-8")
        records = self.source / PERSONAL_RECORDS
        records.parent.mkdir(parents=True)
        records.write_text('{"village_R01":92320}', encoding="utf-8")
        plan = self.source / DOWNLOAD_LIST
        plan.parent.mkdir(parents=True)
        plan.write_bytes((ROOT / DOWNLOAD_LIST).read_bytes())
        self.reference = self.source / "参考资料/UI图.png"
        self.reference.parent.mkdir()
        self.reference.write_bytes(b"local-interface-reference")
        self.downloadable = [
            "参考资料/KartSim-main.zip", "参考资料/Launcher_V2-main.zip", ".runtime/downloads/python.exe",
            ".runtime/KartSim-main/mirror/p3553/track.rho", "web-sim/node_modules/fake/index.js",
        ]
        for name in self.downloadable:
            artifact = self.source / name
            artifact.parent.mkdir(parents=True, exist_ok=True)
            artifact.write_text("downloadable", encoding="utf-8")
        export(self.source, self.package)

    def test_explorer_extraction_has_verified_state_and_no_downloads(self):
        with ZipFile(self.package) as archive:
            self.assertTrue(set(self.downloadable).isdisjoint(archive.namelist()))
            self.assertEqual(archive.read(DOWNLOAD_LIST), (ROOT / DOWNLOAD_LIST).read_bytes())
            archive.extractall(self.target)
        self.assertTrue((self.target / HOLD).is_file())
        self.assertEqual((self.target / PERSONAL_RECORDS).read_text(encoding="utf-8"), '{"village_R01":92320}')
        self.assertEqual((self.target / self.reference.relative_to(self.source)).read_bytes(), self.reference.read_bytes())
        self.assertIsNone(json.loads((self.target / self.job).read_text(encoding="utf-8"))["pid"])
        self.assertEqual(verify_extracted(self.target)["downloadList"], DOWNLOAD_LIST)

    def test_failed_restore_keeps_the_source_and_allows_retry(self):
        with ZipFile(self.package) as original, ZipFile(self.invalid_package, "w") as invalid:
            for name in original.namelist():
                data = original.read(name)
                if name == self.checkpoint.as_posix():
                    data = b"!" + data[1:]
                invalid.writestr(name, data)
        with ZipFile(self.invalid_package) as archive:
            self.assertIsNone(archive.testzip())
        siblings = set(self.directory.iterdir())
        with self.assertRaisesRegex(ValueError, "Integrity check failed for runs/example/checkpoint.zip"):
            restore(self.invalid_package, self.target)
        self.assertEqual(set(self.directory.iterdir()), siblings)
        self.assertEqual(json.loads((self.source / self.job).read_text(encoding="utf-8")), self.state)

        restore(self.package, self.target)
        self.assertEqual((self.source / self.checkpoint).read_bytes(), b"checkpoint-at-step-256")
        self.assertEqual((self.target / self.checkpoint).read_bytes(), b"checkpoint-at-step-256")
        self.assertEqual(json.loads((self.target / self.job).read_text(encoding="utf-8")), self.state | {"pid": None})
        self.assertEqual(json.loads((self.target / self.tuning).read_text(encoding="utf-8")), self.pending)
        self.assertFalse((self.source / ".runtime/migration-hold").exists())
        self.assertTrue((self.target / ".runtime/migration-hold").is_file())

    def test_duplicate_manifest_is_rejected(self):
        with ZipFile(self.package) as original, ZipFile(self.invalid_package, "w") as invalid:
            for name in original.namelist():
                invalid.writestr(name, original.read(name))
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", UserWarning)
                invalid.writestr("manifest.json", original.read("manifest.json"))
        with self.assertRaisesRegex(ValueError, "exactly one migration manifest"):
            restore(self.invalid_package, self.target)
        self.assertFalse(self.target.exists())
