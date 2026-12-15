"""Run: python -m unittest discover -s tests -p test_audit_glb_v2.py -v"""
import importlib.util
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve()
SCRIPT = HERE.parents[1] / 'scripts/audit_glb_v2.py'
if not SCRIPT.exists():
    SCRIPT = HERE.with_name('audit_glb_v2.py')
spec = importlib.util.spec_from_file_location('audit_glb_v2', SCRIPT)
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


class AuditTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        (self.root / 'assets/raw').mkdir(parents=True)
        (self.root / 'assets/processed').mkdir(parents=True)

    def glb(self, rel, name='triangle', external=False):
        # A minimal GLB with one triangle, embedded vertex data and scene.
        binary = struct.pack('<9f', 0, 0, 0, 1, 0, 0, 0, 1, 0)
        model = {'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}],
                 'nodes': [{'name': name, 'mesh': 0}],
                 'meshes': [{'name': name, 'primitives': [{'attributes': {'POSITION': 0}}]}],
                 'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': 3,
                                'type': 'VEC3', 'min': [0, 0, 0], 'max': [1, 1, 0]}],
                 'bufferViews': [{'buffer': 0, 'byteLength': len(binary), 'target': 34962}],
                 'buffers': [{'byteLength': len(binary)}]}
        if external:
            model['images'] = [{'uri': 'external.png'}]
        data = json.dumps(model).encode('utf-8')
        data += b' ' * ((-len(data)) % 4)
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(struct.pack('<4sIIII', b'glTF', 2, 28 + len(data) + len(binary), len(data), 0x4E4F534A)
                         + data + struct.pack('<II', len(binary), 0x004E4942) + binary)
        return path

    def test_discovery_without_catalog(self):
        p = self.glb('assets/raw/NEW-ID/nested/Heart.GLB')
        self.glb('assets/processed/NEW-ID/Heart.optimized.glb')
        report = audit.audit(self.root)
        self.assertEqual(report['file_count'], 1)
        row = report['assets'][0]
        self.assertEqual(row['asset_id'], 'NEW-ID')
        self.assertEqual(row['file'], 'assets/raw/NEW-ID/nested/Heart.GLB')
        self.assertEqual(row['bytes'], p.stat().st_size)
        self.assertEqual(row['estimated_mesh_triangles'], 1)
        self.assertEqual(row['status'], 'basic_checks_passed')
        self.assertTrue(row['revalidation_required'])

    def test_optional_catalog_does_not_limit_discovery(self):
        self.glb('assets/raw/X/model.glb')
        self.glb('assets/raw/Y/model.glb', 'other')
        p = self.root / 'catalog.json'
        p.write_text(json.dumps({'assets': [{'asset_id': 'X', 'title': 'Curated'},
                                            {'asset_id': 'Z', 'title': 'Missing'}]}))
        rows = {x['asset_id']: x for x in audit.audit(self.root, 'catalog.json')['assets']}
        self.assertEqual(rows['X']['title'], 'Curated')
        self.assertEqual(rows['Y']['status'], 'basic_checks_passed')
        self.assertEqual(rows['Z']['status'], 'missing_file')

    def test_duplicate_hashes_flag_both_assets(self):
        self.glb('assets/raw/X/model.glb')
        self.glb('assets/raw/Y/model.glb')
        rows = audit.audit(self.root)['assets']
        self.assertEqual([r['status'] for r in rows], ['review', 'review'])
        self.assertEqual(rows[0]['duplicate_asset_ids'], ['Y'])
        self.assertEqual(rows[1]['duplicate_asset_ids'], ['X'])

    def test_multiple_originals(self):
        self.glb('assets/raw/X/first.glb')
        self.glb('assets/raw/X/second.glb', 'other')
        report = audit.audit(self.root)
        self.assertEqual(report['asset_count'], 1)
        self.assertEqual(report['summary']['multiple_files'], 2)
        self.assertEqual(len({x['file'] for x in report['assets']}), 2)

    def test_bad_container_and_unorganized_file(self):
        p = self.glb('assets/raw/X/model.glb')
        p.write_bytes(b'broken')
        self.glb('assets/raw/loose.glb')
        r = audit.audit(self.root)
        self.assertEqual(r['summary']['failed'], 1)
        self.assertEqual(len(r['discovery_issues']), 1)

    def test_threshold_and_external_resource(self):
        self.glb('assets/raw/X/model.glb', external=True)
        row = audit.audit(self.root, size_target=1)['assets'][0]
        self.assertEqual(row['status'], 'review')
        self.assertEqual(row['external_resource_uris'], ['external.png'])
        self.assertIn('file_size_above_target', row['optimization_review']['reasons'])

    def test_prior_hash_changes_and_pending_flag(self):
        p = self.glb('assets/raw/X/model.glb')
        old = audit.audit(self.root)
        # Emulate existing legacy report, with no new/changed flag.
        del old['assets'][0]['revalidation_required']
        unchanged = audit.audit(self.root, previous=old)
        self.assertEqual(unchanged['assets'][0]['previous_intake'], 'unchanged')
        self.assertFalse(unchanged['assets'][0]['revalidation_required'])
        self.glb('assets/raw/X/model.glb', name='changed')
        changed = audit.audit(self.root, previous=old)
        self.assertEqual(changed['assets'][0]['previous_intake'], 'changed')
        self.assertTrue(audit.audit(self.root, previous=changed)['assets'][0]['revalidation_required'])
        p.unlink()
        missing = audit.audit(self.root, previous=changed)
        self.assertEqual(audit.audit(self.root, previous=missing)['summary']['missing_file'], 1)

    def test_cli_preserves_previous_report(self):
        self.glb('assets/raw/X/model.glb')
        cmd = [sys.executable, str(SCRIPT), '--root', str(self.root)]
        subprocess.run(cmd, check=True, capture_output=True)
        out = self.root / 'reports/intake-report.json'
        old = json.loads(out.read_text())
        subprocess.run(cmd, check=True, capture_output=True)
        backups = list((self.root / 'reports/intake-history').glob('*.json'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(json.loads(backups[0].read_text()), old)


if __name__ == '__main__':
    unittest.main()
