import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

from glb_fixture import triangle_glb

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/ingestion"))
from import_batch import run


class ImportBatchTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        folder = Path(temporary.name)
        self.root = folder / "library"
        self.catalog = self.root / "metadata/curated.json"
        self.catalog.parent.mkdir(parents=True)
        self.pilot = {"asset_id": "AIRS-0008", "title": "Pilot", "scientific_review": "pending",
                      "versions": [{"review": {"status": "rejected"}}]}
        self.write(self.catalog, {"assets": [self.pilot]})
        self.write(self.root / "airs.config.json", {"catalog": "metadata/curated.json"})
        self.batch = folder / "intake"
        self.downloads = self.batch / "downloads"
        self.downloads.mkdir(parents=True)
        self.manifest = self.batch / "AIRS_TRIAL_acquisition_manifest.json"

    @staticmethod
    def write(path, value):
        path.write_text(json.dumps(value), encoding="utf-8")

    @staticmethod
    def record(title, **fields):
        return {"model_title": title, "original_source_page_url": f"https://source.example/{title.lower()}",
                "creator_or_organization": "Source", "license_identifier": "CC-BY-4.0",
                "license_terms_url": "https://creativecommons.org/licenses/by/4.0/",
                "attribution_required": True, "commercial_use_permitted": True, "license_verified": True,
                "concepts": [title], "known_limitations": "Static", "educational_purpose": "Identify parts", **fields}

    def manifest_with(self, *records):
        self.write(self.manifest, {"batch": "TRIAL", "source_verified_candidates": list(records)})

    def test_dry_run_register_retry_and_never_overwrite(self):
        self.manifest_with(self.record("Triangle"))
        raw = triangle_glb()
        (self.downloads / "Triangle.glb").write_bytes(raw)
        before = self.catalog.read_bytes()
        plan = run(self.root, self.batch, dry_run=True)
        self.assertEqual(plan["records"][0]["status"], "would_register")
        self.assertEqual(self.catalog.read_bytes(), before)
        self.assertFalse((self.root / "assets").exists())
        result = run(self.root, self.manifest)
        self.assertEqual(result["records"][0]["status"], "registered")
        original = self.root / result["records"][0]["destination"]
        self.assertEqual(original.read_bytes(), raw)
        pilot, imported = json.loads(self.catalog.read_text(encoding="utf-8"))["assets"]
        self.assertEqual(pilot, self.pilot)
        self.assertEqual(imported["asset_id"], "AIRS-0009")
        self.assertIn("copied unchanged", imported["attribution"])
        self.assertFalse(imported["commercial_use_approved"])
        self.assertFalse(imported["publishable"])
        before = self.catalog.read_bytes()
        self.assertEqual(run(self.root, self.batch)["records"][0]["status"], "already_registered")
        self.assertEqual(self.catalog.read_bytes(), before)
        original.unlink()
        self.write(self.manifest, {"batch": "OTHER", "source_verified_candidates": [self.record("Triangle")]})
        self.assertEqual(run(self.root, self.batch)["records"][0]["duplicate_asset_ids"], ["AIRS-0009"])
        self.manifest_with(self.record("Triangle"))
        self.assertEqual(run(self.root, self.batch)["records"][0]["asset_id"], "AIRS-0009")
        self.assertEqual(original.read_bytes(), raw)
        original.write_bytes(b"Different local file")
        self.assertEqual(run(self.root, self.batch)["records"][0]["status"], "conflicting_existing_original")
        self.assertEqual(original.read_bytes(), b"Different local file")

    def test_ambiguous_and_filename_only_stay_unregistered(self):
        raw = triangle_glb()
        for name in ("one.glb", "two.glb", "other.glb"):
            (self.downloads / name).write_bytes(raw)
        (self.downloads / "README.txt").write_text("sidecar", encoding="utf-8")
        self.manifest_with(self.record("Triangle", sha256=hashlib.sha256(raw).hexdigest()),
                           self.record("Other", input_file_name="other.glb"))
        result = run(self.root, self.batch, dry_run=True)
        self.assertEqual([row["status"] for row in result["records"]], ["ambiguous_match", "no_confident_match"])
        self.assertEqual(result["unexpected_files"], ["README.txt"])

    def test_verified_listing_normalizes_platonic_solids_without_rewriting_source_evidence(self):
        raw = triangle_glb()
        digest = hashlib.sha256(raw).hexdigest()
        download = self.downloads / "platonic-solids.glb"
        download.write_bytes(raw)
        source = "https://grab3d.com/models/props/platonic-solids/"
        self.manifest_with(self.record("Platonic Solids Set", original_source_page_url=source,
                                       expected_filename=download.name),
                           self.record("Deferred"))
        observations = self.batch / "observations.json"
        self.write(observations, {"observations": [
            {"source_url": source, "published_filename": download.name, "local_binary": {"sha256": digest},
             "publisher_binary": {"source_url": source, "exact_match": True,
                                   "publisher_sha256": digest, "local_sha256": digest}},
            {"source_url": "https://source.example/deferred", "disposition": "deferred_by_batch_scope"},
        ]})
        inputs = {path: path.read_bytes() for path in (self.manifest, observations, download)}
        self.assertIn(download.name, run(self.root, self.manifest, dry_run=True)["unmatched_files"])
        plan = lambda: run(self.root, self.manifest, dry_run=True, source_observations=observations)
        self.assertEqual(plan(), plan())
        first = run(self.root, self.manifest, source_observations=observations)
        registered, deferred = first["records"]
        self.assertEqual(registered["match_signals"], ["verified_publisher_sha256"])
        self.assertEqual(registered["status"], "registered")
        self.assertEqual(deferred["status"], "deferred")
        retry = run(self.root, self.manifest, source_observations=observations)
        self.assertEqual(retry["records"][0]["asset_id"], registered["asset_id"])
        self.assertEqual(retry["records"][0]["status"], "already_registered")
        self.assertEqual(len(json.loads(self.catalog.read_text())["assets"]), 2)
        self.assertEqual({path: path.read_bytes() for path in inputs}, inputs)
        download.unlink()
        self.assertEqual(plan()["records"][0]["status"], "no_confident_match")

    def test_keeps_exact_duplicates_out_and_reserves_existing_ids(self):
        existing = self.root / "assets/raw/AIRS-0030/existing.glb"
        existing.parent.mkdir(parents=True)
        existing.write_bytes(triangle_glb())
        (self.downloads / "Triangle.glb").write_bytes(existing.read_bytes())
        (self.downloads / "square.glb").write_bytes(triangle_glb(mutate=lambda model: model["nodes"][0].update(name="Square")))
        (self.downloads / "square-copy.glb").write_bytes((self.downloads / "square.glb").read_bytes())
        self.manifest_with(self.record("Triangle", input_file_name="Triangle.glb"), self.record("Square"),
                           self.record("Square model", input_file_name="square-copy.glb",
                                       original_source_page_url="https://source.example/copy"))
        observations = self.batch / "observations.json"
        self.write(observations, {"observations": [
            {"source_url": "https://source.example/triangle", "published_filename": "square.glb"}
        ]})
        result = run(self.root, self.batch, source_observations=observations)
        duplicate, square, copy = result["records"]
        self.assertEqual(duplicate["duplicate_asset_ids"], ["AIRS-0030"])
        self.assertEqual(square["asset_id"], "AIRS-0031")
        self.assertEqual(copy["duplicate_asset_ids"], ["AIRS-0031"])
