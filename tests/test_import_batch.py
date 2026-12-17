from contextlib import redirect_stderr, redirect_stdout
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from glb_fixture import triangle_glb

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/ingestion"))
import import_batch
from import_batch import main, run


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

    def cli(self, *args):
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            code = main([str(self.batch), "--root", str(self.root), *args])
        report = json.loads(stdout.getvalue()) if stdout.getvalue() else None
        if report is not None:
            self.assertEqual(report["exit_code"], code)
        return code, report, stderr.getvalue()

    def test_cli_clean_apply_and_reimport_with_sidecars(self):
        self.manifest_with(self.record("Triangle"))
        (self.downloads / "Triangle.glb").write_bytes(triangle_glb())
        code, first, stderr = self.cli()
        self.assertEqual((code, first["outcome"], stderr), (0, "ok", ""))
        self.assertFalse(first["dry_run"])
        self.assertEqual(first["status_counts"], {"registered": 1})
        catalog = self.catalog.read_bytes()
        original = self.root / first["records"][0]["destination"]
        original_bytes = original.read_bytes()
        (self.downloads / "incomplete.crdownload").write_bytes(b"sidecar")
        code, retry, _ = self.cli()
        self.assertEqual((code, retry["outcome"]), (2, "intake_warnings"))
        self.assertEqual(retry["status_counts"], {"already_registered": 1})
        self.assertEqual(retry["unexpected_files"], ["incomplete.crdownload"])
        self.assertEqual(retry["records"][0]["asset_id"], first["records"][0]["asset_id"])
        self.assertEqual(self.catalog.read_bytes(), catalog)
        self.assertEqual(original.read_bytes(), original_bytes)

    def test_cli_copy_failure_takes_precedence_and_keeps_successful_rows(self):
        self.manifest_with(self.record("Triangle"), self.record("Square"))
        (self.downloads / "Triangle.glb").write_bytes(triangle_glb())
        (self.downloads / "Square.glb").write_bytes(
            triangle_glb(mutate=lambda model: model["nodes"][0].update(name="Square")))
        copy_original = import_batch.copy_original

        def fail_square(source, destination, digest):
            if source.name == "Square.glb":
                raise OSError("fixture copy failure")
            copy_original(source, destination, digest)

        for sidecar in (False, True):
            with self.subTest(sidecar=sidecar):
                if sidecar:
                    (self.downloads / "notes.txt").write_bytes(b"sidecar")
                with patch.object(import_batch, "copy_original", side_effect=fail_square):
                    code, result, _ = self.cli()
                succeeded, failed = result["records"]
                self.assertEqual((code, result["outcome"]), (3, "apply_failed"))
                self.assertEqual(result["status_counts"], {succeeded["status"]: 1, "copy_failed": 1})
                self.assertEqual(succeeded["status"], "already_registered" if sidecar else "registered")
                self.assertTrue((self.root / succeeded["destination"]).is_file())
                self.assertFalse((self.root / failed["destination"]).exists())
                self.assertEqual(failed["error"], "fixture copy failure")
                self.assertEqual(result["unexpected_files"], ["notes.txt"] if sidecar else [])
        code, retry, _ = self.cli()
        self.assertEqual(code, 2)
        self.assertEqual(retry["status_counts"], {"already_registered": 1, "registered": 1})
        self.assertEqual(retry["records"][1]["asset_id"], failed["asset_id"])
        self.assertEqual(len(json.loads(self.catalog.read_bytes())["assets"]), 3)

    def test_cli_prior_registration_conflict_is_an_integrity_failure(self):
        self.manifest_with(self.record("Triangle"))
        download = self.downloads / "Triangle.glb"
        download.write_bytes(triangle_glb())
        code, first, _ = self.cli()
        self.assertEqual(code, 0)
        original = self.root / first["records"][0]["destination"]
        catalog, original_bytes = self.catalog.read_bytes(), original.read_bytes()
        download.write_bytes(triangle_glb(mutate=lambda model: model["asset"].update(extras={"revision": 2})))
        for args in ((), ("--dry-run",)):
            with self.subTest(args=args):
                code, result, _ = self.cli(*args)
                self.assertEqual((code, result["outcome"]), (3, "apply_failed"))
                self.assertEqual(result["status_counts"], {"conflicting_prior_registration": 1})
        self.assertEqual(self.catalog.read_bytes(), catalog)
        self.assertEqual(original.read_bytes(), original_bytes)

    def test_cli_reports_invalid_and_unmatched_glbs_separately_from_sidecars(self):
        self.manifest_with(self.record("Triangle"))
        (self.downloads / "Triangle.glb").write_bytes(triangle_glb())
        (self.downloads / "Broken.glb").write_bytes(b"invalid GLB")
        (self.downloads / "Unlisted.glb").write_bytes(
            triangle_glb(mutate=lambda model: model["nodes"][0].update(name="Unlisted")))
        code, result, _ = self.cli()
        self.assertEqual((code, result["outcome"]), (2, "intake_warnings"))
        self.assertEqual(result["status_counts"], {"registered": 1})
        self.assertIn("Broken.glb", result["invalid_files"])
        self.assertEqual(result["unmatched_files"], ["Unlisted.glb"])
        self.assertEqual(result["unexpected_files"], [])

    def test_cli_catalog_write_failure_reports_no_new_copies(self):
        self.manifest_with(self.record("Triangle"))
        (self.downloads / "Triangle.glb").write_bytes(triangle_glb())
        before = self.catalog.read_bytes()
        for error in (OSError("fixture write failure"), ValueError("fixture serialization failure")):
            with self.subTest(error=error):
                with patch.object(import_batch.audit_tool, "write_atomic", side_effect=error):
                    code, result, _ = self.cli()
                self.assertEqual((code, result["outcome"]), (3, "apply_failed"))
                self.assertEqual(result["catalog_persistence_error"], str(error))
                self.assertEqual(result["status_counts"], {"not_applied": 1})
                self.assertEqual(self.catalog.read_bytes(), before)
                self.assertFalse((self.root / "assets").exists())

    def test_cli_fatal_initialization_and_invalid_configuration(self):
        code, result, stderr = self.cli()
        self.assertEqual((code, result), (1, None))
        self.assertIn("manifest", stderr)
        self.manifest_with(self.record("Triangle"))
        self.write(self.root / "airs.config.json", {"catalog": "not-metadata/invalid.json"})
        code, result, stderr = self.cli()
        self.assertEqual((code, result), (1, None))
        self.assertIn("curated catalog", stderr)
        code, result, stderr = self.cli("--unknown-option")
        self.assertEqual((code, result), (1, None))
        self.assertIn("unrecognized arguments", stderr)

    def test_cli_duplicate_catalog_id_blocks_reconciliation(self):
        self.manifest_with(self.record("Triangle"))
        self.write(self.catalog, {"assets": [self.pilot, self.pilot]})
        code, result, stderr = self.cli()
        self.assertEqual((code, result), (3, None))
        self.assertIn("Duplicate catalog asset ID", stderr)

    def test_dry_run_register_retry_and_never_overwrite(self):
        self.manifest_with(self.record("Triangle"))
        raw = triangle_glb()
        (self.downloads / "Triangle.glb").write_bytes(raw)
        before = self.catalog.read_bytes()
        code, plan, _ = self.cli("--dry-run")
        self.assertEqual(code, 0)
        self.assertTrue(plan["dry_run"])
        self.assertEqual(plan["status_counts"], {"would_register": 1})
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
        code, duplicate, _ = self.cli()
        self.assertEqual(code, 2)
        self.assertEqual(duplicate["status_counts"], {"exact_duplicate": 1})
        self.assertEqual(duplicate["records"][0]["duplicate_asset_ids"], ["AIRS-0009"])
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
