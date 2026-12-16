import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { discover, exportSelection, loadLibrary, readConfig, readModel, readSelectedModel, relativePath, saveReview } from '../lib/local-store';
import { asset, fixture, passRecord, sha, write } from './helpers';

test('catalog derives context only for curated IDs and observes same-size model changes', async () => {
  const f = await fixture();
  try {
    const unknown = asset('UNLISTED-999', 'An unrelated model'); unknown.subject = ''; unknown.grade = '';
    const { grade: _grade, ...withoutPerAssetGrade } = f.row;
    await write(f.root, 'metadata/generated.json', { assets: [withoutPerAssetGrade, unknown] });
    let snapshot = await loadLibrary(f.root);
    assert.equal(snapshot.assets[0].grade, '7'); assert.equal(snapshot.assets[1].grade, '');
    assert.equal(snapshot.assets[1].subject, '');
    const changed = Buffer.from(f.rawBytes); changed[changed.length - 1] ^= 1;
    await fs.writeFile(path.join(f.root, f.raw.path), changed);
    snapshot = await loadLibrary(f.root);
    assert.equal(snapshot.assets[0].versions[0].file_state, 'changed');
    assert.equal(snapshot.assets[0].versions[0].technical_validation.status, 'pending');
    await assert.rejects(readModel(f.row.asset_id, f.raw.path, f.raw.sha256, f.root), /changed/);
  } finally { await f.cleanup(); }
});

test('review save binds current bytes, preserves the original and archives legacy evidence', async () => {
  const f = await fixture();
  try {
    await write(f.root, 'reports/reviews.json', { records: [{ id: f.row.asset_id, path: f.raw.path, fileBytes: f.raw.bytes, visualVerdict: 'pass', loadStatus: 'rendered' }] });
    let snapshot = await loadLibrary(f.root);
    assert.equal(snapshot.assets[0].versions[0].browser_qa.identity_check, 'path_and_size');
    await saveReview(passRecord(f.raw), f.root);
    snapshot = await loadLibrary(f.root);
    assert.equal(snapshot.assets[0].versions[0].browser_qa.identity_check, 'sha256');
    assert.equal(snapshot.assets[0].versions[0].browser_qa.visual_verdict, 'pass');
    assert.equal(snapshot.assets[0].publishable, false);
    assert.equal(sha(await fs.readFile(path.join(f.root, f.raw.path))), f.raw.sha256);
    const archives = await fs.readdir(path.join(f.root, 'reports/browser-qa-history'));
    assert.equal(archives.length, 1);
    const old = JSON.parse(await fs.readFile(path.join(f.root, 'reports/browser-qa-history', archives[0]), 'utf8'));
    assert.equal(old.records[0].sha256, undefined);
  } finally { await f.cleanup(); }
});

test('processed pass requires a distinct same-asset live baseline and invalidates when baseline changes', async () => {
  const f = await fixture({ processed: true });
  try {
    await assert.rejects(saveReview(passRecord(f.processed), f.root), /baseline/);
    await assert.rejects(saveReview({ ...passRecord(f.processed), baseline: { path: f.processed.path, sha256: f.processed.sha256, visualVerdict: 'pass' } }, f.root), /baseline/);
    await saveReview({ ...passRecord(f.processed), baseline: { path: f.raw.path, sha256: f.raw.sha256, visualVerdict: 'pass' } }, f.root);
    let snapshot = await loadLibrary(f.root);
    assert.equal(snapshot.assets[0].versions[1].baseline_comparison?.status, 'pass');
    const changed = Buffer.from(f.rawBytes); changed[changed.length - 1] ^= 1;
    await fs.writeFile(path.join(f.root, f.raw.path), changed);
    snapshot = await loadLibrary(f.root);
    assert.equal(snapshot.assets[0].versions[1].baseline_comparison?.status, 'pending');
  } finally { await f.cleanup(); }
});

test('review API refuses stale hashes, missing reviewer, failed-render passes and rejected variants', async () => {
  const f = await fixture({ processed: true });
  try {
    await assert.rejects(saveReview({ ...passRecord(f.raw), sha256: '0'.repeat(64) }, f.root), /stale/);
    await assert.rejects(saveReview({ ...passRecord(f.raw), reviewer: '' }, f.root), /reviewer/);
    await assert.rejects(saveReview({ ...passRecord(f.raw), loadStatus: 'failed' }, f.root), /did not render/);
    f.row.versions[1].curated_review = { visual_review: 'rejected' };
    await write(f.root, 'metadata/generated.json', { assets: [f.row] });
    await assert.rejects(saveReview({ ...passRecord(f.processed), baseline: { path: f.raw.path, sha256: f.raw.sha256, visualVerdict: 'pass' } }, f.root), /rejection/);
  } finally { await f.cleanup(); }
});

test('only catalog-known self-contained models can be served', async () => {
  const f = await fixture(); const external = await fixture({ external: true });
  try {
    assert.deepEqual(await readModel(f.row.asset_id, f.raw.path, f.raw.sha256, f.root), f.rawBytes);
    await assert.rejects(readModel(f.row.asset_id, '../../.env', f.raw.sha256, f.root), /not in the current catalog/);
    await assert.rejects(readModel(external.row.asset_id, external.raw.path, external.raw.sha256, external.root), /External model resources/);
    for (const value of ['../secret', 'a/../../secret', '/etc/passwd', 'C:/secret', 'assets\\raw\\secret']) assert.throws(() => relativePath(f.root, value), /path/i);
  } finally { await f.cleanup(); await external.cleanup(); }
});

test('a model symlink cannot expose files outside the library', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture(); const other = await fixture();
  try {
    await fs.rm(path.join(f.root, f.raw.path));
    await fs.symlink(path.join(other.root, other.raw.path), path.join(f.root, f.raw.path));
    const snapshot = await loadLibrary(f.root);
    assert.equal(snapshot.assets[0].versions[0].file_state, 'missing');
    await assert.rejects(readModel(f.row.asset_id, f.raw.path, f.raw.sha256, f.root), /outside the library/);
  } finally { await f.cleanup(); await other.cleanup(); }
});

test('lesson export identifies topic, exact version and draft status; rejects publication and stale selection', async () => {
  const f = await fixture();
  try {
    const item = { asset_id: f.row.asset_id, path: f.raw.path, sha256: f.raw.sha256, segment_id: 'test-refraction', topic_text: 'Refraction' };
    const result = await exportSelection({ mode: 'draft', items: [item] }, f.root);
    assert.equal(result.publication_authorized, false);
    const saved = JSON.parse(await fs.readFile(path.join(f.root, 'reports/lesson-selections', `${result.export_id}.json`), 'utf8'));
    assert.equal(saved.items[0].draft_segment_id, 'test-refraction');
    assert.equal(saved.items[0].sha256, f.raw.sha256);
    await assert.rejects(exportSelection({ mode: 'published', items: [item] }, f.root), /unpublished/);
    await assert.rejects(exportSelection({ mode: 'draft', items: [{ ...item, sha256: '0'.repeat(64) }] }, f.root), /stale/);
    await assert.rejects(exportSelection({ mode: 'draft', items: [item, item] }, f.root), /twice/);
  } finally { await f.cleanup(); }
});

test('concurrent review writer lock fails clearly without overwriting an existing report', async () => {
  const f = await fixture();
  try {
    await fs.writeFile(path.join(f.root, 'reports/reviews.json.lock'), 'another-writer');
    await assert.rejects(saveReview(passRecord(f.raw), f.root), /Another review/);
    assert.equal(await fs.readFile(path.join(f.root, 'reports/reviews.json.lock'), 'utf8'), 'another-writer');
  } finally { await f.cleanup(); }
});

test('selected-pointer fault rejects Draft export and preview even when the registered file and requested hash match', async () => {
  const f = await fixture();
  try {
    const item = { asset_id: f.row.asset_id, path: f.raw.path, sha256: f.raw.sha256, segment_id: 'test-refraction' };
    const context = { segmentId: item.segment_id, text: '' };
    assert.deepEqual(await readSelectedModel(item, context, 'draft', f.root), f.rawBytes);
    const good = f.row.delivery_candidate!;
    const faults = [
      { ...good, sha256: '0'.repeat(64) },
      { ...good, sha256: ['tampered'] },
      { ...good, variant: 'optimized' },
      { ...good, path: 'assets/raw/OTHER/Crystal.glb' },
      { ...good, path: 'assets/raw/TEST-X/unknown.glb' },
    ];
    for (const candidate of faults) {
      await write(f.root, 'metadata/generated.json', { assets: [{ ...f.row, delivery_candidate: candidate }] });
      await assert.rejects(exportSelection({ mode: 'draft', items: [item] }, f.root), /checksum|belong|absent/);
      await assert.rejects(readSelectedModel(item, context, 'draft', f.root), /checksum|belong|absent/);
      assert.deepEqual((await discover(context, 'draft', f.root)).suggestions, []);
      assert.deepEqual(await readModel(f.row.asset_id, f.raw.path, f.raw.sha256, f.root), f.rawBytes);
    }
    await assert.rejects(exportSelection({ mode: 'invalid', items: [item] }, f.root), /Draft or Published/);
    await assert.rejects(exportSelection({ mode: 'draft', items: [{ ...item, sha256: [] }] }, f.root), /Malformed/);
  } finally { await f.cleanup(); }
});

test('stale validation, altered binaries and unknown requested versions fail at export and teacher delivery', async () => {
  const f = await fixture();
  try {
    const item = { asset_id: f.row.asset_id, path: f.raw.path, sha256: f.raw.sha256, segment_id: 'test-refraction' };
    const context = { segmentId: item.segment_id, text: '' };
    const verifyRejected = async (row: typeof item, reason: RegExp) => {
      await assert.rejects(exportSelection({ mode: 'draft', items: [row] }, f.root), reason);
      await assert.rejects(readSelectedModel(row, context, 'draft', f.root), reason);
    };
    await verifyRejected({ ...item, path: 'assets/raw/TEST-X/unknown.glb' }, /not in the current catalog/);
    await verifyRejected({ ...item, asset_id: 'OTHER' }, /not in the current catalog/);
    f.raw.technical_validation.sha256 = 'f'.repeat(64);
    await write(f.root, 'metadata/generated.json', { assets: [f.row] });
    await verifyRejected(item, /current passing validation/);
    f.raw.technical_validation.sha256 = f.raw.sha256;
    await write(f.root, 'metadata/generated.json', { assets: [f.row] });
    const changed = Buffer.from(f.rawBytes); changed[changed.length - 1] ^= 1;
    await fs.writeFile(path.join(f.root, f.raw.path), changed);
    await verifyRejected(item, /file changed/);
    assert.deepEqual((await discover(context, 'draft', f.root)).suggestions, []);
  } finally { await f.cleanup(); }
});

test('misconfigured outputs cannot overwrite curated metadata or models; nested report destinations work', async () => {
  const f = await fixture();
  try {
    const originalConfig = JSON.parse(await fs.readFile(path.join(f.root, 'airs.config.json'), 'utf8'));
    const originalCurated = await fs.readFile(path.join(f.root, 'metadata/curated.json'));
    for (const destination of ['metadata/curated.json', f.raw.path, 'airs.config.json', 'reports/qa.txt']) {
      await write(f.root, 'airs.config.json', { ...originalConfig, browser_qa_report: destination });
      await assert.rejects(saveReview(passRecord(f.raw), f.root), /browser_qa_report must/);
      assert.deepEqual(await fs.readFile(path.join(f.root, 'metadata/curated.json')), originalCurated);
      assert.deepEqual(await fs.readFile(path.join(f.root, f.raw.path)), f.rawBytes);
    }
    for (const destination of ['reports/catalog.json', 'metadata/curated.json', 'metadata/mappings.json', 'metadata/generated.txt']) {
      await write(f.root, 'airs.config.json', { ...originalConfig, generated_catalog: destination });
      await assert.rejects(readConfig(f.root), /generated_catalog must/);
    }
    await write(f.root, 'airs.config.json', { ...originalConfig, catalog: 'reports/curated.json', browser_qa_report: 'reports/curated.json' });
    await assert.rejects(readConfig(f.root), /distinct from curated/);
    await write(f.root, 'airs.config.json', { ...originalConfig, browser_qa_report: 'reports/qa/current.json' });
    await saveReview(passRecord(f.raw), f.root);
    const result = JSON.parse(await fs.readFile(path.join(f.root, 'reports/qa/current.json'), 'utf8'));
    assert.equal(result.records[0].sha256, f.raw.sha256);
  } finally { await f.cleanup(); }
});

test('a reports directory link cannot redirect a review write into curated metadata', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture();
  try {
    const config = JSON.parse(await fs.readFile(path.join(f.root, 'airs.config.json'), 'utf8'));
    const original = await fs.readFile(path.join(f.root, 'metadata/curated.json'));
    await fs.symlink(path.join(f.root, 'metadata'), path.join(f.root, 'reports/linked'), 'dir');
    await write(f.root, 'airs.config.json', { ...config, browser_qa_report: 'reports/linked/curated.json' });
    await assert.rejects(saveReview(passRecord(f.raw), f.root), /resolve to a file inside reports/);
    assert.deepEqual(await fs.readFile(path.join(f.root, 'metadata/curated.json')), original);
  } finally { await f.cleanup(); }
});
