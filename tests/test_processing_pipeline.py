import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import struct
import tempfile
import unittest
from unittest.mock import patch

from glb_fixture import triangle_glb

PROJECT = Path(__file__).resolve().parents[1]


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, PROJECT / relative)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


repair = load('test_normal_repair', 'scripts/processing/repair_glb_normals.py')
ingest = load('test_ingest', 'scripts/ingestion/ingest.py')


class RepairTests(unittest.TestCase):
    def test_only_zero_normal_bytes_change(self):
        source = triangle_glb(zero_normals=True)
        output, details = repair.repair(source)
        before, binary, json_bytes = repair.read_glb(source)
        after, repaired, new_json = repair.read_glb(output)
        self.assertEqual(json_bytes, new_json)
        self.assertEqual(binary[:36], repaired[:36])
        self.assertEqual(binary[72:], repaired[72:])
        self.assertEqual(struct.unpack('<9f', repaired[36:72]), (0., 0., 1.) * 3)
        self.assertEqual(sum(d['repaired'] for d in details), 3)
        self.assertEqual(source, triangle_glb(zero_normals=True))

    def test_degenerate_and_ambiguous_faces_need_manual_review(self):
        for options in ({'degenerate': True}, {'opposing_faces': True}):
            with self.subTest(options=options), self.assertRaisesRegex(ValueError, 'degenerate or ambiguous'):
                repair.repair(triangle_glb(zero_normals=True, **options))

    def test_no_repair_for_already_valid_model(self):
        with self.assertRaisesRegex(ValueError, 'No zero-length'):
            repair.repair(triangle_glb())

    def test_unsupported_extension_is_not_silently_dropped(self):
        def add_extension(model):
            model['extensionsUsed'] = ['KHR_mesh_quantization']
        with self.assertRaisesRegex(ValueError, 'Extensions'):
            repair.repair(triangle_glb(zero_normals=True, mutate=add_extension))

    def test_aliased_normal_and_position_storage_is_refused(self):
        def alias(model):
            model['accessors'][1]['bufferView'] = 0
        with self.assertRaisesRegex(ValueError, 'alias another accessor'):
            repair.repair(triangle_glb(zero_normals=True, mutate=alias))


class PipelineTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.path = 'assets/raw/TEST-SCIENCE/triangle.glb'
        file = self.root / self.path
        file.parent.mkdir(parents=True)
        file.write_bytes(triangle_glb())
        self.write('metadata/curated.json', {'assets': [{'asset_id': 'TEST-SCIENCE', 'title': 'A different curriculum asset'}]})
        self.write('airs.config.json', {'catalog': 'metadata/curated.json', 'generated_catalog': 'metadata/generated.json',
                                       'processing': {'size_warning_mb': 1, 'triangle_warning': 5000}})

    def write(self, relative, value):
        destination = self.root / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(json.dumps(value), encoding='utf8')

    def summary(self):
        raw = (self.root / self.path).read_bytes()
        return {'assets': [{'asset_id': 'TEST-SCIENCE', 'file': self.path, 'sha256': hashlib.sha256(raw).hexdigest(),
                            'status': 'failed', 'issue_counts': [{'severity': 0, 'code': 'ACCESSOR_VECTOR3_NON_UNIT'}]}]}

    def test_configuration_drives_paths_and_thresholds(self):
        settings = ingest.settings(self.root)
        self.assertEqual(settings['catalog'], 'metadata/curated.json')
        self.assertEqual(settings['generated_catalog'], 'metadata/generated.json')
        self.assertEqual(settings['size_target'], 1_000_000)
        with self.assertRaisesRegex(ValueError, 'cannot replace'):
            ingest.settings(self.root, catalog='metadata/generated.json')

    def test_generated_output_cannot_overwrite_original_or_non_metadata_files(self):
        original = (self.root / self.path).read_bytes()
        for output in (self.path, 'scripts/output.json', 'metadata/output.glb'):
            with self.subTest(output=output):
                self.write('airs.config.json', {'catalog': 'metadata/curated.json', 'generated_catalog': output})
                with self.assertRaisesRegex(ValueError, 'JSON file under metadata/'):
                    ingest.settings(self.root)
                with self.assertRaisesRegex(ValueError, 'JSON file under metadata/'):
                    ingest.run(self.root)
                self.assertEqual((self.root / self.path).read_bytes(), original)
                self.assertFalse((self.root / 'reports').exists())

    def test_generated_output_cannot_share_any_curated_or_qa_path(self):
        curated = (self.root / 'metadata/curated.json').read_bytes()
        for output, extra in (('metadata/curated.json', {}),
                              ('reports/browser-qa-report.json', {}),
                              ('metadata/mappings.json', {'curriculum_mappings': 'metadata/mappings.json'}),
                              ('airs.config.json', {})):
            with self.subTest(output=output):
                self.write('airs.config.json', {'catalog': 'metadata/curated.json', 'generated_catalog': output, **extra})
                with self.assertRaisesRegex(ValueError, 'cannot replace'):
                    ingest.run(self.root)
                self.assertEqual((self.root / 'metadata/curated.json').read_bytes(), curated)
                self.assertFalse((self.root / 'reports').exists())

    def test_qa_input_must_be_report_json(self):
        original = (self.root / self.path).read_bytes()
        for qa in ('metadata/curated.json', self.path, 'reports/review.glb'):
            with self.subTest(qa=qa), self.assertRaisesRegex(ValueError, 'JSON file under reports/'):
                ingest.run(self.root, qa=qa)
        self.assertEqual((self.root / self.path).read_bytes(), original)
        self.assertFalse((self.root / 'reports').exists())

    def test_supported_repair_creates_once_without_changing_raw(self):
        source = triangle_glb(zero_normals=True)
        (self.root / self.path).write_bytes(source)
        first = ingest.repair_candidates(self.root, self.summary())
        self.assertEqual(first[0]['status'], 'pending_gltf_validation_and_visual_review')
        self.assertEqual((self.root / self.path).read_bytes(), source)
        self.assertTrue((self.root / first[0]['output']).is_file())
        second = ingest.repair_candidates(self.root, self.summary())
        self.assertEqual(second[0]['status'], 'existing_candidate')
        self.assertEqual(first[0]['output'], second[0]['output'])

    def test_unrelated_validation_failure_is_never_auto_repaired(self):
        summary = self.summary()
        summary['assets'][0]['issue_counts'] = [{'severity': 0, 'code': 'MESH_PRIMITIVE_POSITION_ACCESSOR_WITHOUT_BOUNDS'}]
        result = ingest.repair_candidates(self.root, summary)
        self.assertEqual(result[0]['reason'], 'unsupported_validation_errors')
        self.assertFalse((self.root / 'assets/processed').exists())

    @unittest.skipUnless(shutil.which('node') and (PROJECT / 'scripts/validation/node_modules/gltf-validator').is_dir(), 'Install validation dependencies for integration test')
    def test_real_khronos_pipeline_then_incremental_reuse(self):
        source = (self.root / self.path).read_bytes()
        first = ingest.run(self.root)
        second = ingest.run(self.root)
        self.assertEqual(first['status'], 'complete_with_review')
        self.assertEqual(first['validation']['raw']['validated'], 1)
        self.assertEqual(first['validation']['raw']['failed'], 0)
        self.assertEqual(second['validation']['raw']['cached'], 1)
        generated = json.loads((self.root / 'metadata/generated.json').read_text())
        asset = generated['assets'][0]
        self.assertEqual(asset['title'], 'A different curriculum asset')
        self.assertTrue(asset['versions'][0]['technical_validation']['evidence_verified'])
        self.assertFalse(asset['publishable'])
        self.assertEqual((self.root / self.path).read_bytes(), source)

    def test_missing_validation_run_cannot_reuse_old_summary(self):
        self.write('reports/gltf-validation/summary.json', {'run_id': 'old', 'assets': [], 'execution_errors': 0})
        with patch.object(ingest.subprocess, 'run') as runner:
            runner.return_value.returncode = 1
            with self.assertRaisesRegex(RuntimeError, 'did not finish'):
                ingest.validate(self.root, 'raw')


if __name__ == '__main__':
    unittest.main()
