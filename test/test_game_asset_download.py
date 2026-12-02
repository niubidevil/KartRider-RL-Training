import importlib.util
import io
import json
from hashlib import sha256
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.request import Request


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("install_game_version", ROOT / "tools/install-game-version.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class ProbeDownloadTest(unittest.TestCase):
    name = "track_common.rho"
    revision = "a" * 40
    base = "https://github.com/niubidevil/KartRider-RL-Training/releases/download/"

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        tools = self.root / "tools"
        tools.mkdir()
        self.start = 50
        self.pack_size = 210
        self.data = b"original track data"
        self.sha = sha256(self.data).hexdigest()
        (tools / "p3553-release-index.json").write_text(json.dumps({
            "release": "game-fixture", "packs": {"p3553-001.zip": self.pack_size},
            "files": {self.name: [self.sha, len(self.data), "p3553-001.zip", self.start]},
        }))
        (tools / "downloads.json").write_text(json.dumps({"p3553": {"releaseBase": self.base}}))
        manifest = self.root / "mirror/__p3553/resources"
        manifest.parent.mkdir(parents=True)
        self.manifest = manifest
        self.set_manifest(self.data)
        self.target = self.root / "mirror/p3553" / self.name
        self.enterContext(patch.object(installer, "ROOT", self.root))
        self.open = self.enterContext(patch.object(installer, "build_opener")).return_value.open
        self.span = f"{self.start}-{self.start + len(self.data) - 1}"
        self.range = f"bytes {self.span}/{self.pack_size}"

    def set_manifest(self, data):
        self.manifest.write_text(json.dumps({"files": [{
            "name": self.name, "size": len(data), "sha256": sha256(data).hexdigest(),
        }]}))

    def reply(self, data, status, content_range=None):
        response = io.BytesIO(data)
        response.status = status
        response.headers = {"Content-Range": content_range}
        self.open.return_value = response

    def ensure(self):
        installer.ensure_probe_asset(self.revision, self.root, self.name)

    def test_matching_resource_uses_its_bytes_in_project_release(self):
        self.reply(self.data, 206, self.range)
        self.ensure()
        req = self.open.call_args.args[0]
        self.assertEqual(req.full_url, self.base + "game-fixture/p3553-001.zip?range=" + self.span)
        self.assertEqual(req.get_header("Range"), "bytes=" + self.span)
        self.assertEqual(self.target.read_bytes(), self.data)
        self.ensure()
        self.open.assert_called_once()

    def test_changed_resource_uses_selected_revision(self):
        alternative = b"x" * len(self.data)
        self.set_manifest(alternative)
        self.reply(alternative, 200)
        self.ensure()
        req = self.open.call_args.args[0]
        self.assertEqual(req.full_url, "https://media.githubusercontent.com/media/kbl13350/KartSim/" +
                         self.revision + "/mirror/p3553/" + self.name)
        self.assertIsNone(req.get_header("Range"))
        self.assertEqual(self.target.read_bytes(), alternative)

    def test_large_probe_downloads_consecutive_segments(self):
        self.enterContext(patch.object(installer, "RANGE_SIZE", 8))
        def fetch(req, timeout):
            start, end = map(int, req.get_header("Range")[6:].split("-"))
            self.assertTrue(req.full_url.endswith(f"?range={start}-{end}"))
            self.reply(self.data[start-self.start:end-self.start+1], 206,
                       f"bytes {start}-{end}/{self.pack_size}")
            return self.open.return_value
        self.open.side_effect = fetch
        self.ensure()
        self.assertEqual(self.open.call_count, 3)
        self.assertEqual(self.target.read_bytes(), self.data)

    def test_invalid_download_leaves_existing_file_intact(self):
        self.target.parent.mkdir(parents=True)
        prior = b"z" * len(self.data)
        self.target.write_bytes(prior)
        for data, status, span in [(self.data, 200, None), (self.data, 206, "bytes 0-18/19"),
                                   (prior, 206, self.range), (self.data[:-1], 206, self.range),
                                   (self.data + b"x", 206, self.range)]:
            with self.subTest(status=status, span=span, length=len(data)):
                self.reply(data, status, span)
                with self.assertRaises(ValueError):
                    self.ensure()
                self.assertEqual(self.target.read_bytes(), prior)
                self.assertEqual(list(self.target.parent.iterdir()), [self.target])

    def test_release_redirect_preserves_range_only_on_trusted_cdn(self):
        handler = installer.ReleaseRedirect()
        req = Request(self.base + "game-fixture/p3553-001.zip", headers={"Range": "bytes=10-15"})
        cdn = "https://release-assets.githubusercontent.com/fixture?sig=abc"
        redirected = handler.redirect_request(req, None, 302, "Found", {}, cdn)
        self.assertEqual(redirected.get_header("Range"), "bytes=10-15")
        self.assertEqual(redirected.full_url, cdn + "&range=10-15")
        for address in ["http://release-assets.githubusercontent.com/file", "https://example.org/file",
                        "https://release-assets.githubusercontent.com@other.example/file"]:
            with self.assertRaises(ValueError):
                handler.redirect_request(req, None, 302, "Found", {}, address)
        with self.assertRaises(ValueError):
            handler.redirect_request(redirected, None, 302, "Found", {}, cdn)


if __name__ == "__main__":
    unittest.main()
