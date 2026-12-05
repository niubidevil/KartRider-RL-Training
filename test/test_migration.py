import json
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
import warnings
from zipfile import ZipFile

from tools.migrate import DOWNLOAD_LIST, HOLD, PERSONAL_RECORDS, ROOT, TRAINING_SLOTS, export, inspect, restore, verify_extracted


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
        with ZipFile(self.source / self.checkpoint, "w") as checkpoint:
            checkpoint.writestr("state.json", json.dumps({"format": 1, "steps": 256, "config": {}}))
        self.checkpoint_bytes = (self.source / self.checkpoint).read_bytes()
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
        for name in ("LICENSE", "THIRD_PARTY_NOTICES.md"):
            (self.source / name).write_bytes((ROOT / name).read_bytes())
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
            for name in ("LICENSE", "THIRD_PARTY_NOTICES.md"):
                self.assertEqual(archive.read(name), (ROOT / name).read_bytes())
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
        self.assertEqual((self.source / self.checkpoint).read_bytes(), self.checkpoint_bytes)
        self.assertEqual((self.target / self.checkpoint).read_bytes(), self.checkpoint_bytes)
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

    def test_training_queue_keeps_order_and_slot_limit_but_drops_host_reservations(self):
        slots = self.source / TRAINING_SLOTS
        slots.write_text('{"slots":4}', encoding="utf-8")
        queued = self.state | {"name": "example", "queued": True, "queueOrder": 8,
                               "pendingResume": {"steps": 512}, "course": "drill"}
        (self.source / self.job).write_text(json.dumps(queued | {"dispatch": {"id": "previous"},
                                                                "allocation": {"cpuSlots": [0]}}), encoding="utf-8")
        queued_package = self.directory / "queued.zip"
        export(self.source, queued_package)
        restore(queued_package, self.target)
        self.assertTrue((self.target / HOLD).is_file())
        self.assertEqual(json.loads((self.target / TRAINING_SLOTS).read_text(encoding="utf-8")), {"slots": 4})
        self.assertEqual(json.loads((self.target / self.job).read_text(encoding="utf-8")), queued | {"pid": None})
        slots.write_text('{"slots":5}', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "Invalid local training slot count"):
            export(self.source, self.invalid_package)

    def test_format_two_can_still_be_extracted_and_restored(self):
        with ZipFile(self.package) as original, ZipFile(self.invalid_package, "w") as legacy:
            for name in original.namelist():
                data = original.read(name)
                if name == "manifest.json":
                    data = json.dumps(json.loads(data) | {"format": 2}).encode()
                legacy.writestr(name, data)
        self.assertEqual(restore(self.invalid_package, self.target)["format"], 2)
        self.assertEqual(verify_extracted(self.target)["format"], 2)

    def test_format_one_restores_with_the_scheduler_held(self):
        with ZipFile(self.package) as original, ZipFile(self.invalid_package, "w") as legacy:
            for name in original.namelist():
                data = original.read(name)
                if name == HOLD:
                    continue
                if name == "manifest.json":
                    manifest = json.loads(data)
                    manifest["files"] = [file for file in manifest["files"] if file["path"] != HOLD]
                    data = json.dumps(manifest | {"format": 1, "resources": {}}).encode()
                legacy.writestr(name, data)
        self.assertEqual(restore(self.invalid_package, self.target)["format"], 1)
        self.assertTrue((self.target / HOLD).is_file())
        self.assertIsNone(json.loads((self.target / self.job).read_bytes())["pid"])

    def test_unknown_format_is_rejected_before_restoring(self):
        with ZipFile(self.package) as original, ZipFile(self.invalid_package, "w") as invalid:
            for name in original.namelist():
                data = original.read(name)
                if name == "manifest.json":
                    data = json.dumps(json.loads(data) | {"format": 99}).encode()
                invalid.writestr(name, data)
        with self.assertRaisesRegex(ValueError, "Unsupported migration format"):
            restore(self.invalid_package, self.target)
        self.assertFalse(self.target.exists())

    def test_custom_assets_follow_game_revision_and_registry(self):
        revision = "a" * 40
        preference = self.source / ".runtime/game-version.json"
        preference.write_text(json.dumps({"revision": revision}), encoding="utf-8")
        assets = self.source / f".runtime/game-versions/{revision}/ppkdc-assets"
        model = assets / "vehicles/2000000001/model.glb"
        model.parent.mkdir(parents=True)
        model.write_bytes(b"local-model")
        (assets / "registry.json").write_text(json.dumps({"vehicles": {"2000000001": {
            "id": 2000000001, "fileHash": sha256(model.read_bytes()).hexdigest(),
        }}}), encoding="utf-8")
        package = self.directory / "custom.zip"
        export(self.source, package)
        restore(package, self.target)
        self.assertEqual((self.target / model.relative_to(self.source)).read_bytes(), model.read_bytes())
        self.assertEqual((self.target / preference.relative_to(self.source)).read_bytes(), preference.read_bytes())
        model.unlink()
        with self.assertRaisesRegex(ValueError, "Missing or mismatched custom resource"):
            export(self.source, self.invalid_package)

    def test_snapshot_excludes_unpublished_generations_and_checks_cursor(self):
        run = (self.source / self.checkpoint).parent
        unfinished = run / "generations/000000000256-aaaaaaaa"
        unfinished.mkdir(parents=True)
        (unfinished / "checkpoint.zip").write_bytes(self.checkpoint_bytes)
        (run / ".checkpoint-unfinished").write_bytes(b"partial write")
        (run / "batch-committed.json").write_text('{"steps":256}', encoding="utf-8")
        (run / "records").mkdir()
        interim = run / "records/train-000000000320-aaaaaaaa.json"
        interim.write_text("{}", encoding="utf-8")
        package = self.directory / "atomic.zip"
        export(self.source, package)
        with ZipFile(package) as archive:
            self.assertFalse(any("generations/" in name or ".checkpoint-unfinished" in name for name in archive.namelist()))
            self.assertNotIn(interim.relative_to(self.source).as_posix(), archive.namelist())
        self.assertEqual(inspect(package)["format"], 3)
        (run / "batch-committed.json").write_text('{"steps":320}', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "Batch archive cursor exceeds"):
            export(self.source, self.invalid_package)
        (run / "batch-committed.json").write_text('{"steps":256}', encoding="utf-8")
        (run / "publication.json").write_text(json.dumps({"version": 1, "latest": unfinished.name,
            "generations": [unfinished.name]}), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "Incomplete publication"):
            export(self.source, self.invalid_package)
