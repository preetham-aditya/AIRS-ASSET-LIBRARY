import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import project


class StartupTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        settings = patch.dict(os.environ, {"AIRS_LIBRARY_ROOT": str(self.root)})
        settings.start()
        self.addCleanup(settings.stop)
        (self.root / "metadata").mkdir()
        self.write("airs.config.json", {"schema_version": 1, "catalog": "metadata/catalog.json",
                                       "generated_catalog": "metadata/generated.json",
                                       "curriculum_mappings": "metadata/mappings.json"})
        self.write("metadata/mappings.json", {"segments": []})

    def write(self, name, data):
        (self.root / name).write_text(json.dumps(data), encoding="utf-8")

    def test_valid_catalog_with_or_without_asset_holds_starts(self):
        for selected, status in (({"path": "raw.glb"}, "published"), ({"path": "raw.glb"}, "draft"),
                                 (None, "draft")):
            with self.subTest(selected=selected, status=status):
                rows = [{"asset_id": "TEST-1", "status": status, "delivery_candidate": selected,
                         "versions": [{"technical_validation": {"status": "review" if selected is None else "passed"}}]}]
                with patch.object(project, "run", side_effect=lambda _: self.write("metadata/generated.json", {"assets": rows})) as ingest:
                    with patch.object(project, "npm") as web:
                        project.launch()
                self.assertIn("--allow-asset-holds", ingest.call_args.args[0])
                web.assert_called_once_with("run", "dev", "--prefix", "apps/web")

    def test_missing_or_invalid_catalog_blocks_startup(self):
        for invalid in (None, {"assets": {}}, {"assets": [{"asset_id": "TEST-1"}]}):
            with self.subTest(invalid=invalid):
                if invalid is not None:
                    self.write("metadata/generated.json", invalid)
                with patch.object(project, "run"), patch.object(project, "npm") as web:
                    with self.assertRaisesRegex(SystemExit, "Startup catalog failed"):
                        project.launch()
                web.assert_not_called()

    def test_missing_configuration_and_fatal_ingestion_stop_startup(self):
        with patch.object(project, "run", side_effect=SystemExit(3)), patch.object(project, "npm") as web:
            with self.assertRaises(SystemExit) as error:
                project.launch()
            self.assertEqual(error.exception.code, 3)
            web.assert_not_called()
        (self.root / "airs.config.json").unlink()
        with patch.object(project, "run") as ingest, patch.object(project, "npm") as web:
            with self.assertRaisesRegex(SystemExit, "Startup configuration failed"):
                project.launch()
            ingest.assert_not_called()
            web.assert_not_called()
