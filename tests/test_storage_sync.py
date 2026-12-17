"""Storage boundary regressions. All HTTP interactions are mocked; no credentials needed."""
import contextlib
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch

MODULE = Path(__file__).resolve().parents[1] / "scripts/storage/sync_supabase.py"
spec = importlib.util.spec_from_file_location("airs_storage_sync", MODULE)
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)


def glb(name):
    payload = json.dumps({"asset": {"version": "2.0"}, "extras": {"test": name}}).encode()
    payload += b" " * (-len(payload) % 4)
    return struct.pack("<4sIII4s", b"glTF", 2, 20 + len(payload), len(payload), b"JSON") + payload


class StorageTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "metadata").mkdir()
        self.assets = []
        for aid in ("ANY-001", "ANY-002"):
            path = f"assets/raw/{aid}/source.glb"
            data = glb(aid)
            (self.root / path).parent.mkdir(parents=True)
            (self.root / path).write_bytes(data)
            version = {"path": path, "variant": "raw", "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
            self.assets.append({"asset_id": aid, "title": aid, "publishable": False, "status": "draft_pending_approval",
                                "delivery_candidate": {key: version[key] for key in ("path", "variant", "sha256")},
                                "versions": [version]})
        (self.root / "airs.config.json").write_text(json.dumps({
            "generated_catalog": "metadata/anything.json", "curriculum_mappings": "metadata/mappings.json"}))
        (self.root / "metadata/mappings.json").write_text(json.dumps({"segments": [{
            "draft_segment_id": "any-segment", "title": "A concept", "asset_mappings": [
                {"asset_id": "ANY-001", "relevance": "primary", "rationale": "Direct concept"}]}]}))
        self.save()

    def tearDown(self):
        self.tmp.cleanup()

    def save(self):
        (self.root / "metadata/anything.json").write_text(json.dumps({"assets": self.assets}))

    def manifest(self, **kwargs):
        return sync.build_manifest(self.root, include_drafts=True, **kwargs)

    def test_default_skips_unpublished_and_cli_never_constructs_network_client(self):
        result = sync.build_manifest(self.root)
        self.assertEqual(result["versions"], [])
        self.assertEqual(len(result["skipped"]), 2)
        with patch.object(sync, "SupabaseClient", side_effect=AssertionError("Network initialized")), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(sync.main(["--root", str(self.root)]), 0)
        self.assertTrue((self.root / "reports/storage-manifest.json").exists())

    def test_staging_is_deterministic_and_all_imports_stay_pending(self):
        first, second = self.manifest(), self.manifest()
        self.assertEqual(first["versions"], second["versions"])
        self.assertEqual(first["sources"], second["sources"])
        for entry in first["versions"]:
            self.assertEqual(entry["storage_path"], f"{entry['asset_id']}/{entry['sha256']}/model.glb")
        self.assertTrue(all(a["publication_status"] == "draft" for a in first["assets"]))
        self.assertEqual(first["mappings"][0]["review_status"], "pending")
        self.assertNotIn("version_reviews", first)

    def test_rejected_selected_version_is_never_staged(self):
        self.assets[0]["versions"][0]["curated_review"] = {"visual_review": "rejected"}
        self.save()
        self.assertEqual([a["asset_id"] for a in self.manifest()["assets"]], ["ANY-002"])

    def test_selected_checksum_mismatch_stops_staging(self):
        self.assets[0]["delivery_candidate"]["sha256"] = "0" * 64
        self.save()
        with self.assertRaisesRegex(ValueError, "selected version checksum"):
            self.manifest()

    def test_all_versions_requires_explicit_staging_and_still_omits_rejected_variant(self):
        with self.assertRaisesRegex(ValueError, "explicit"):
            sync.build_manifest(self.root, all_versions=True)
        bad = dict(self.assets[0]["versions"][0], path="assets/processed/ANY-001/bad.glb",
                   variant="optimized", curated_review={"visual_review": {"status": "rejected"}})
        self.assets[0]["versions"].append(bad)  # Rejected missing file needn't be uploaded/read.
        self.save()
        result = self.manifest(all_versions=True)
        self.assertEqual(len(result["versions"]), 2)
        self.assertTrue(any(s["reason"] == "rejected version" for s in result["skipped"]))

    def test_local_hash_mismatch_aborts_before_network_mutations(self):
        result = self.manifest()
        path = self.root / result["versions"][0]["local_path"]
        path.write_bytes(path.read_bytes()[:-1] + b"x")
        class Never:
            def ensure_private_bucket(self):
                raise AssertionError("Remote work started")
        with self.assertRaisesRegex(ValueError, "file changed"):
            sync.apply_manifest(self.root, result, Never())

    def test_path_escape_wrong_asset_and_symlink_escape_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "inside"):
            sync.local_path(self.root, "../private.glb", asset=True)
        self.assets[0]["versions"][0]["path"] = self.assets[1]["versions"][0]["path"]
        self.assets[0]["delivery_candidate"]["path"] = self.assets[1]["versions"][0]["path"]
        self.save()
        with self.assertRaisesRegex(ValueError, "another asset"):
            self.manifest()
        with tempfile.TemporaryDirectory() as outside:
            target = Path(outside) / "file.glb"
            target.write_bytes(glb("outside"))
            link = self.root / "assets/raw/ANY-001/link.glb"
            try:
                link.symlink_to(target)
            except (NotImplementedError, OSError):
                return  # Windows without symlink privilege still checks other paths.
            with self.assertRaisesRegex(ValueError, "symlink escapes"):
                sync.local_path(self.root, "assets/raw/ANY-001/link.glb", asset=True)

    def test_duplicate_asset_ids_and_size_limits_fail_closed(self):
        self.assets.append(self.assets[0])
        self.save()
        with self.assertRaisesRegex(ValueError, "duplicate"):
            self.manifest()
        self.assets.pop()
        self.save()
        with self.assertRaisesRegex(ValueError, "limit"):
            self.manifest(limit=10)

    def test_reported_license_does_not_become_verified_source_metadata(self):
        self.assets[0]["reported_license"] = "CC-BY-4.0"
        self.assets[0]["reported_source"] = "unconfirmed"
        self.save()
        source = self.manifest()["sources"][0]
        self.assertIsNone(source["license_code"])
        self.assertIsNone(source["source_url"])
        self.assertFalse(source["commercial_use_allowed"])
        self.assertEqual(source["evidence"]["reported_license"], "CC-BY-4.0")

    def test_second_upload_is_verified_and_performs_no_write(self):
        entry = self.manifest()["versions"][0]
        data = sync.verified_bytes(self.root, entry)
        class InMemory(sync.SupabaseClient):
            def __init__(self):
                self.content = None
                self.posts = []
            def download(self, _entry):
                return self.content
            def request(self, method, path, *, data=None, headers=None, **_):
                self.posts.append((method, headers))
                self.content = data
                return b"{}"
        client = InMemory()
        self.assertEqual(client.put_immutable(entry, data), "uploaded")
        self.assertEqual(client.put_immutable(entry, data), "already_present")
        self.assertEqual(len(client.posts), 1)
        self.assertEqual(client.posts[0][1]["x-upsert"], "false")

    def test_remote_hash_conflict_is_not_overwritten(self):
        entry = self.manifest()["versions"][0]
        data = sync.verified_bytes(self.root, entry)
        class Conflict(sync.SupabaseClient):
            def __init__(self): pass
            def download(self, _): return data[:-1] + b"x"
            def request(self, *args, **kwargs): raise AssertionError("Overwrite attempted")
        with self.assertRaisesRegex(ValueError, "remote bytes"):
            Conflict().put_immutable(entry, data)

    def test_failed_remote_verification_never_creates_upload_receipt(self):
        result = self.manifest()
        seen = []
        class Failing:
            def ensure_private_bucket(self): pass
            def insert_if_absent(self, table, rows, conflict): seen.append(table)
            def put_immutable(self, entry, data): raise ValueError("remote bytes mismatch")
        with self.assertRaisesRegex(ValueError, "remote bytes"):
            sync.apply_manifest(self.root, result, Failing())
        self.assertNotIn("storage_receipts", seen)
        self.assertNotIn("version_reviews", seen)

    def test_existing_selection_patch_is_narrow_and_never_publishes(self):
        asset = self.manifest()["assets"][0]
        calls = []
        class Capture(sync.SupabaseClient):
            def __init__(self): pass
            def json_request(self, method, path, value=None, **kwargs):
                calls.append((method, path, value))
        Capture().select_initial_candidate(asset)
        self.assertIn("publication_status=eq.draft", calls[0][1])
        self.assertIn("selected_version_id=is.null", calls[0][1])
        self.assertIn("current_source_id=is.null", calls[0][1])
        self.assertNotIn("publication_status", calls[0][2])

    def test_remote_credentials_and_redirect_handling(self):
        with self.assertRaisesRegex(ValueError, "HTTPS"):
            sync.SupabaseClient("http://example.test", "sb_secret_fixture")
        with self.assertRaisesRegex(ValueError, "server"):
            sync.SupabaseClient("https://example.test", "sb_publishable_fixture")
        client = sync.SupabaseClient("https://example.test", "sb_secret_fixture")
        self.assertNotIn("Authorization", client.headers)  # Modern secrets are not JWTs.
        self.assertIsNone(sync.NoRedirect().redirect_request(None,None,302,"",{},"https://external.test"))


if __name__ == "__main__":
    unittest.main()
