import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { filterAssets } from '../lib/catalog';
import { discover, exportSelection, loadLibrary, readSelectedModel } from '../lib/local-store';
import type { Asset, DiscoveryContext } from '../lib/types';
import { asset, fixture, glb, version, write } from './helpers';

const custom = (subject: string, text = ''): DiscoveryContext => ({ segmentId: null, subject, text });
const topic = (segmentId: string): DiscoveryContext => ({ segmentId, text: '' });
const ids = (models: Asset[]) => models.map((model) => model.asset_id);

async function library() {
  const f = await fixture();
  const models = [
    asset('BRAIN', 'Brain'), asset('NEURON', 'Neuron'), asset('HELD', 'Held brain'),
    asset('SOLIDS', 'Platonic Solids'), asset('EARTH', 'Earth Layers'),
    asset('STATUE', 'Historical Statue'), asset('BOARD', 'Motherboard'),
  ];
  for (const model of models) {
    const bytes = glb({ extras: { fixture: model.asset_id } });
    const raw = version(model.versions[0].path, 'raw', bytes);
    model.versions = [raw];
    model.delivery_candidate = { path: raw.path, sha256: raw.sha256, variant: raw.variant };
    // The classification field is deliberately misleading. Only curriculum links establish scope.
    model.subject = 'Mathematics';
    await fs.mkdir(path.dirname(path.join(f.root, raw.path)), { recursive: true });
    await fs.writeFile(path.join(f.root, raw.path), bytes);
  }
  const [brain, neuron, held, solids, earth, statue, board] = models;
  for (const model of [brain, solids]) {
    const raw = model.versions[0];
    Object.assign(model, { publishable: true, status: 'published', license_status: 'verified',
      commercial_use_approved: true, scientific_review: 'approved',
      eligibility: { ready_for_publication: true, blockers: [], selected_path: raw.path, selected_sha256: raw.sha256 } });
    raw.browser_qa = { visual_verdict: 'pass', identity_check: 'sha256', sha256: raw.sha256, load_status: 'rendered' };
  }
  held.versions[0].technical_validation.warnings = 1;
  const segment = (id: string, subject: string, linked: Asset[], approved = false, grade = '8') => ({
    draft_segment_id: id, airs_segment_id: approved ? `airs-${id}` : null, title: id, subject, grade,
    review_status: approved ? 'approved' : 'pending',
    asset_mappings: linked.map((model, index) => ({ asset_id: model.asset_id, relevance: index === 0 ? 'primary' : 'supporting',
      review_status: approved ? 'approved' : 'pending' })),
  });
  await write(f.root, 'metadata/generated.json', { assets: models });
  await write(f.root, 'metadata/mappings.json', { curriculum: 'NCERT', segments: [
    segment('nerves', 'Science', [brain, neuron, held], true),
    segment('gap', 'Science', [], false, '10'),
    segment('biology', 'Biology', [brain], false, '11'),
    segment('shapes', 'Mathematics', [solids], true),
    segment('geography', 'Geography', [earth]),
    segment('history', 'History', [statue]),
    segment('art', 'Fine Arts', [statue]),
    segment('computers', 'Computer Science', [board]),
    segment('chemistry', 'Chemistry', []),
    segment('publication-gap', 'Science', [], true),
    { ...segment('different-board', 'Science', [board], true), curriculum: 'CBSE' },
  ] });
  return { ...f, models, brain, held, solids };
}

test('discovery scopes explicit ranking, cross-grade browsing, search, filters and page ordering to verified links', async () => {
  const f = await library();
  try {
    const lesson = await discover(topic('nerves'), 'draft', f.root);
    assert.deepEqual(ids(lesson.suggestions.map((row) => row.asset)), ['BRAIN', 'NEURON']);
    assert.deepEqual(lesson.suggestions.map((row) => row.score), [100, 60]);
    assert.deepEqual(lesson.remaining, []);
    const gap = await discover(topic('gap'), 'draft', f.root);
    assert.equal(gap.empty?.heading, 'Curriculum mapping needed');
    assert.deepEqual(ids(gap.remaining), ['BRAIN', 'NEURON']);
    assert.deepEqual(ids(filterAssets(gap.remaining, { search: 'brain', subject: '', variant: 'raw' }).slice(0, 1)), ['BRAIN']);
    assert.deepEqual(filterAssets(gap.remaining, { search: 'solids', subject: '', variant: '' }), []);
    assert.deepEqual(ids((await discover(custom('Biology', 'Brain'), 'draft', f.root)).suggestions.map((row) => row.asset)), ['BRAIN']);
    assert.deepEqual((await discover(custom('Biology', 'Platonic Solids'), 'draft', f.root)).suggestions, []);
    assert.deepEqual(ids((await discover(topic('shapes'), 'draft', f.root)).suggestions.map((row) => row.asset)), ['SOLIDS']);
    assert.deepEqual(ids((await discover(topic('geography'), 'draft', f.root)).suggestions.map((row) => row.asset)), ['EARTH']);
    for (const context of ['history', 'art']) assert.deepEqual(ids((await discover(topic(context), 'draft', f.root)).suggestions.map((row) => row.asset)), ['STATUE']);
    const snapshot = await loadLibrary(f.root);
    assert.equal(snapshot.assets.length, f.models.length);
    assert.equal(snapshot.assets.find((model) => model.asset_id === 'BRAIN')?.versions.length, 1);
    assert(snapshot.assets.some((model) => model.asset_id === 'HELD'));
  } finally { await f.cleanup(); }
});

test('missing, unknown, ambiguous and conflicting scope safely return empty results', async () => {
  const f = await library();
  try {
    for (const context of [custom(''), custom('Unmapped'), custom('Science'), topic('bogus'),
      { ...topic('nerves'), subject: 'Mathematics' }]) {
      const result = await discover(context, 'draft', f.root);
      assert.equal(result.subject, null);
      assert.deepEqual(result.suggestions, []);
      assert.deepEqual(result.remaining, []);
      assert.equal(result.empty?.heading, 'Choose a valid subject');
    }
    const chemistry = await discover(topic('chemistry'), 'draft', f.root);
    assert.equal(chemistry.subject, 'Chemistry');
    assert.deepEqual(chemistry.remaining, []);
  } finally { await f.cleanup(); }
});

test('Published discovery, preview and insertion enforce subject and exact approved topic requirements', async () => {
  const f = await library();
  try {
    const published = await discover(topic('nerves'), 'published', f.root);
    assert.deepEqual(ids(published.suggestions.map((row) => row.asset)), ['BRAIN']);
    assert.deepEqual(ids((await discover(topic('publication-gap'), 'published', f.root)).remaining), ['BRAIN']);
    const item = (model: Asset, segment_id: string) => {
      const raw = model.versions[0];
      return { asset_id: model.asset_id, path: raw.path, sha256: raw.sha256, segment_id };
    };
    assert.equal((await exportSelection({ mode: 'published', items: [item(f.brain, 'nerves')] }, f.root)).publication_authorized, true);
    await assert.rejects(exportSelection({ mode: 'published', items: [item(f.brain, 'publication-gap')] }, f.root), /approved mapping/);
    await assert.rejects(exportSelection({ mode: 'draft', items: [item(f.solids, 'nerves')] }, f.root), /lesson subject/);
    await assert.rejects(readSelectedModel(item(f.solids, 'nerves'), topic('nerves'), 'published', f.root), /lesson subject/);
    await assert.rejects(readSelectedModel(item(f.held, 'nerves'), topic('nerves'), 'draft', f.root), /held by review/);
    assert((await readSelectedModel(item(f.brain, 'nerves'), topic('nerves'), 'published', f.root)).length > 0);
  } finally { await f.cleanup(); }
});
