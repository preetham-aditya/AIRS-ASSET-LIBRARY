"""Run: python -m unittest discover -s tests -p test_generate_metadata.py -v"""
import importlib.util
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

if __name__ == '__main__':
    unittest.main()
