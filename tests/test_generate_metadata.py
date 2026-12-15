"""Run: python -m unittest discover -s tests -p test_generate_metadata.py -v"""
import importlib.util
import hashlib
import json
import os
from pathlib import Path
import struct
import tempfile
import unittest

HERE = Path(__file__).resolve()
SCRIPT = HERE.parents[1] / 'scripts/ingestion/generate_metadata.py'
if not SCRIPT.exists():  # allow running alongside the downloaded script
    SCRIPT = HERE.with_name('generate_metadata.py')
spec = importlib.util.spec_from_file_location('generate_metadata', SCRIPT)
gm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gm)


class MetadataTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.catalog = 'metadata/catalog.json'
        self.qa = 'reports/browser-qa-report.json'
        self.write(self.catalog, {'assets': []})
        (self.root / 'assets/raw').mkdir(parents=True)
        (self.root / 'assets/processed').mkdir(parents=True)

    def write(self, rel, obj):
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(obj), encoding='utf-8')

    def glb(self, rel, label='mesh'):
        # Minimal synthetic GLB metadata, not a specification-validated model.
        d = {'asset': {'version': '2.0'}, 'meshes': [{'name': label, 'primitives': [{'attributes': {'POSITION': 0}}]}],
             'accessors': [{'count': 6}], 'nodes': [{'name': label, 'mesh': 0}]}
        data = json.dumps(d).encode('utf-8')
        data += b' ' * ((-len(data)) % 4)
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(struct.pack('<4sIIII', b'glTF', 2, 20+len(data), len(data), 0x4E4F534A) + data)
        os.utime(p, (1000, 1000))
        return p

    def build(self):
        return gm.generate(self.root, self.catalog, self.qa)

    def validation(self, rel, asset_id='X'):
        file = self.root / rel
        binding = {'asset_id': asset_id, 'file': rel, 'sha256': gm.hash_file(file), 'bytes': file.stat().st_size,
                   'validator_version': 'test-validator', 'validation_policy': 'test-policy'}
        directory = 'gltf-validation' if '/raw/' in rel else 'gltf-validation-processed'
        report_rel = f'reports/{directory}/evidence/test.report.json'
        self.write(report_rel, {'_airs': binding, 'issues': {'numErrors': 0, 'numWarnings': 0, 'numInfos': 0,
                   'numHints': 0, 'truncated': False, 'messages': []}})
        row = {**binding, 'report': report_rel, 'report_sha256': gm.hash_file(self.root / report_rel),
               'status': 'passed', 'errors': 0, 'warnings': 0, 'issue_counts': []}
        destination = 'reports/gltf-validation/summary.json' if '/raw/' in rel else 'reports/gltf-validation-processed/summary.json'
        self.write(destination, {'assets': [row]})
        return row

    def test_new_asset_and_missing_reports(self):
        p = self.glb('assets/raw/OTHER-99/volcano.glb')
        r = self.build()
        a = r['assets'][0]
        self.assertEqual(a['asset_id'], 'OTHER-99')
        self.assertEqual(a['versions'][0]['bytes'], p.stat().st_size)
        self.assertEqual(a['versions'][0]['estimated_triangles'], 2)
        self.assertFalse(a['publishable'])
        self.assertEqual(a['versions'][0]['technical_validation']['status'], 'pending')
        self.assertEqual(len(r['report_warnings']), 4)

    def test_version_specific_reports_and_manual_rejection(self):
        raw = 'assets/raw/X/Model.glb'
        optimized = 'assets/processed/X/Model.optimized.glb'
        p = self.glb(raw)
        self.glb(optimized, 'changed')
        self.write(self.catalog, {'assets': [{'asset_id':'X', 'title':'Curated', 'tags':['tag'],
            'source_url':'https://example.com/model', 'publishable':True,
            'delivery_candidate': {'path':raw}, 'other_versions':[{'path':optimized,'visual_review':'rejected','notes':'distorted'}]}]})
        self.write('reports/gltf-validation/summary.json', {'assets':[{'asset_id':'X','file':raw,'errors':0,'warnings':0,'status':'passed'}]})
        self.write('reports/gltf-validation-processed/summary.json', {'assets':[{'asset_id':'X','file':optimized,'errors':0,'warnings':0,'status':'passed', 'issue_counts':[{'code':'UNSUPPORTED_EXTENSION'}]}]})
        self.write(self.qa, {'records':[{'id':'X','path':raw,'fileBytes':p.stat().st_size,'loadStatus':'rendered','visualVerdict':'pass','fps':60}]})
        a = self.build()['assets'][0]
        self.assertEqual(a['title'],'Curated')
        self.assertEqual(a['tags'],['tag'])
        self.assertFalse(a['publishable'])
        self.assertEqual(a['delivery_candidate']['path'],raw)
        versions = {v['path']:v for v in a['versions']}
        self.assertEqual(versions[raw]['browser_qa']['visual_verdict'],'pass')
        self.assertEqual(versions[optimized]['browser_qa']['visual_verdict'],'pending')
        self.assertTrue(versions[optimized]['technical_validation']['extension_validation_limited'])
        self.assertTrue(gm.blocked(versions[optimized]))

    def test_stale_intake_and_wrong_qa_size(self):
        raw='assets/raw/X/Model.glb'
        p=self.glb(raw)
        self.write('reports/intake-report.json', {'assets':[{'asset_id':'X','file':raw,'bytes':p.stat().st_size,'sha256':'wrong'}]})
        self.write('reports/gltf-validation/summary.json', {'assets':[{'asset_id':'X','file':raw,'status':'passed','errors':0,'warnings':0}]})
        self.write(self.qa, {'records':[{'id':'X','path':raw,'fileBytes':p.stat().st_size+1,'visualVerdict':'pass'}]})
        v=self.build()['assets'][0]['versions'][0]
        self.assertEqual(v['intake']['reason'],'hash_mismatch')
        self.assertEqual(v['technical_validation']['reason'],'raw_file_changed_since_intake')
        self.assertEqual(v['browser_qa']['reason'],'size_mismatch')

    def test_duplicate_and_missing_asset(self):
        self.glb('assets/raw/X/M.glb')
        self.glb('assets/raw/Y/M.glb')
        self.write(self.catalog, {'assets':[{'asset_id':'Z','title':'Missing'}]})
        a={x['asset_id']:x for x in self.build()['assets']}
        self.assertEqual(a['X']['versions'][0]['duplicate_asset_ids'],['Y'])
        self.assertIsNone(a['Z']['delivery_candidate']['path'])
        self.assertIn('No local GLB files found',a['Z']['metadata_issues'])

    def test_failed_candidate_not_selected(self):
        raw='assets/raw/X/M.glb'
        self.glb(raw)
        self.write(self.catalog, {'assets':[{'asset_id':'X','delivery_candidate':{'path':raw}}]})
        self.write('reports/gltf-validation/summary.json',{'assets':[{'asset_id':'X','file':raw,'status':'failed','errors':1,'warnings':0}]})
        self.assertIsNone(self.build()['assets'][0]['delivery_candidate']['path'])

    def test_modified_file_is_not_approved_from_old_report(self):
        raw='assets/raw/X/M.glb'
        p=self.glb(raw)
        os.utime(p,(2000,2000))
        self.write('reports/gltf-validation/summary.json',{'generated_at':'1970-01-01T00:16:40Z','assets':[{'asset_id':'X','file':raw,'status':'passed','errors':0,'warnings':0}]})
        self.assertEqual(self.build()['assets'][0]['versions'][0]['technical_validation']['reason'],'file_newer_than_report')

    def test_processed_only_requires_manual_selection(self):
        self.glb('assets/processed/NEW/M.optimized.glb')
        self.assertIsNone(self.build()['assets'][0]['delivery_candidate']['path'])

    def test_malformed_glb_blocked(self):
        p=self.glb('assets/raw/X/M.glb')
        p.write_bytes(b'bad')
        a=self.build()['assets'][0]
        self.assertTrue(a['versions'][0]['inspection_errors'])
        self.assertIsNone(a['delivery_candidate']['path'])

    def test_legacy_visual_pass_does_not_clear_review_requirement(self):
        rel = 'assets/raw/X/M.glb'
        p = self.glb(rel)
        self.validation(rel)
        self.write(self.qa, {'records': [{'id': 'X', 'path': rel, 'fileBytes': p.stat().st_size,
                    'loadStatus': 'rendered', 'visualVerdict': 'pass', 'reviewer': 'Reviewer'}]})
        asset = self.build()['assets'][0]
        self.assertEqual(asset['versions'][0]['browser_qa']['visual_verdict'], 'pass')
        self.assertTrue(asset['versions'][0]['review_requirements']['visual'])
        self.assertIn('visual_review_required', asset['eligibility']['blockers'])

    def test_hash_bound_visual_and_baseline_are_version_specific(self):
        raw = 'assets/raw/X/M.glb'
        processed = 'assets/processed/X/M.optimized.glb'
        baseline = self.glb(raw)
        candidate = self.glb(processed, 'new')
        self.validation(processed)
        self.write(self.catalog, {'assets': [{'asset_id': 'X', 'delivery_candidate': {'path': processed}}]})
        self.write(self.qa, {'records': [{'id': 'X', 'path': processed, 'sha256': gm.hash_file(candidate),
                    'fileBytes': candidate.stat().st_size, 'loadStatus': 'rendered', 'visualVerdict': 'pass',
                    'reviewer': 'Reviewer', 'recordedAt': '2026-12-15T10:00:00Z',
                    'baseline': {'path': raw, 'sha256': gm.hash_file(baseline), 'visualVerdict': 'pass'}}]})
        version = next(v for v in self.build()['assets'][0]['versions'] if v['path'] == processed)
        self.assertEqual(version['baseline_comparison']['status'], 'pass')
        self.assertFalse(version['review_requirements']['technical'])
        self.assertFalse(version['review_requirements']['visual'])
        self.assertFalse(version['review_requirements']['baseline'])
        self.glb(raw, 'modified-baseline')
        version = next(v for v in self.build()['assets'][0]['versions'] if v['path'] == processed)
        self.assertTrue(version['review_requirements']['baseline'])
        self.assertEqual(version['baseline_comparison']['reason'], 'baseline_missing_or_changed')

    def test_tampered_evidence_and_copied_report_are_not_verified(self):
        rel = 'assets/raw/X/M.glb'
        self.glb(rel)
        row = self.validation(rel)
        self.assertTrue(self.build()['assets'][0]['versions'][0]['technical_validation']['evidence_verified'])
        report = json.loads((self.root / row['report']).read_text())
        report['_airs']['asset_id'] = 'OTHER'
        self.write(row['report'], report)
        version = self.build()['assets'][0]['versions'][0]
        self.assertEqual(version['technical_validation']['evidence_issue'], 'evidence_hash_mismatch')
        row['report_sha256'] = gm.hash_file(self.root / row['report'])
        self.write('reports/gltf-validation/summary.json', {'assets': [row]})
        version = self.build()['assets'][0]['versions'][0]
        self.assertEqual(version['technical_validation']['evidence_issue'], 'evidence_binding_mismatch')
        self.assertTrue(version['review_requirements']['technical'])

    def test_hash_bound_review_still_requires_named_reviewer(self):
        rel = 'assets/raw/X/M.glb'
        p = self.glb(rel)
        self.write(self.qa, {'records': [{'id': 'X', 'path': rel, 'sha256': gm.hash_file(p),
                    'fileBytes': p.stat().st_size, 'loadStatus': 'rendered', 'visualVerdict': 'pass'}]})
        self.assertTrue(self.build()['assets'][0]['versions'][0]['review_requirements']['visual'])

    def test_changed_candidate_never_inherits_visual_pass(self):
        rel = 'assets/raw/X/M.glb'
        p = self.glb(rel)
        self.write(self.qa, {'records': [{'id': 'X', 'path': rel, 'sha256': gm.hash_file(p),
                    'fileBytes': p.stat().st_size, 'loadStatus': 'rendered', 'visualVerdict': 'pass', 'reviewer': 'Reviewer'}]})
        self.glb(rel, 'mesh-changed')
        version = self.build()['assets'][0]['versions'][0]
        self.assertEqual(version['browser_qa']['reason'], 'hash_mismatch')
        self.assertEqual(version['browser_qa']['reported_visual_verdict'], 'pass')
        self.assertTrue(version['review_requirements']['visual'])

    def test_explicit_rejection_is_not_cleared_by_later_browser_pass(self):
        rel = 'assets/raw/X/M.glb'
        p = self.glb(rel)
        self.write(self.catalog, {'assets': [{'asset_id': 'X', 'delivery_candidate': {'path': rel, 'visual_review': 'rejected'}}]})
        self.write(self.qa, {'records': [{'id': 'X', 'path': rel, 'sha256': gm.hash_file(p),
                    'fileBytes': p.stat().st_size, 'loadStatus': 'rendered', 'visualVerdict': 'pass', 'reviewer': 'Reviewer'}]})
        self.assertIsNone(self.build()['assets'][0]['delivery_candidate']['path'])

if __name__ == '__main__':
    unittest.main()
