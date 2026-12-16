import assert from 'node:assert/strict';
import test from 'node:test';
import { baselineFor, candidateFor, explainEmptyRecommendations, filterAssets, isPublished, recommend, reviewLabel } from '../lib/catalog';
import type { Segment } from '../lib/types';
import { asset, version } from './helpers';

test('recommendations follow the active segment, with primary before supporting models', () => {
  const prism = asset('OPT-21', 'Prism'); const lens = asset('OPT-99', 'Lens');
  const segment: Segment = { draft_segment_id: 'refraction', airs_segment_id: null, title: 'Refraction', review_status: 'pending', coverage_note: null,
    asset_mappings: [{ asset_id: lens.asset_id, relevance: 'supporting', rationale: 'Related refracting surface.' },
      { asset_id: prism.asset_id, relevance: 'primary', rationale: 'Direct illustration.' }] };
  assert.deepEqual(recommend([lens, prism], [segment], { segmentId: 'refraction', text: '' }).map((row) => row.asset.asset_id), ['OPT-21', 'OPT-99']);
  assert.equal(recommend([lens, prism], [{ ...segment, draft_segment_id: 'plants', asset_mappings: [], coverage_note: 'Uncovered topic.' }],
    { segmentId: 'plants', text: 'refraction' }).length, 0);
});

test('unrelated or absent text produces no forced recommendation and exact tag matching is explained', () => {
  const prism = asset();
  for (const text of ['', 'How do hormones coordinate animals?', 'A model for this topic']) assert.equal(recommend([prism], [], { segmentId: null, text }).length, 0);
  const [match] = recommend([prism], [], { segmentId: null, text: 'Refraction' });
  assert.equal(match.basis, 'keywords'); assert.match(match.reason, /refraction/);
});

test('empty draft topics distinguish acquisition gaps, suitability and missing links without using keywords', () => {
  const model = asset();
  const segment: Segment = { draft_segment_id: 'draft', airs_segment_id: null, title: 'Prism', review_status: 'pending',
    coverage_note: null, asset_mappings: [] };
  assert.equal(explainEmptyRecommendations([model], segment, '', 'draft').heading, 'Curriculum mapping needed');
  assert.equal(explainEmptyRecommendations([model], { ...segment, coverage_gap: 'no_suitable_asset' }, '', 'draft').heading, 'No suitable model identified');
  const missing = { ...segment, coverage_gap: 'missing_acquisition' as const, coverage_note: 'The selected model awaits delivery.' };
  assert.deepEqual(explainEmptyRecommendations([model], missing, '', 'draft'),
    { heading: 'Acquisition pending', details: ['The selected model awaits delivery.'] });
  assert.equal(recommend([model], [segment], { segmentId: 'draft', text: 'prism' }).length, 0);
  assert.equal(recommend([model], [segment], { segmentId: null, text: 'prism' }).length, 1);
  assert.equal(explainEmptyRecommendations([model], undefined, 'unmatched', 'draft').heading, 'No keyword match');
});

test('mapped empty topics distinguish unavailable, failed, pending and unselected local versions', () => {
  const model = asset();
  const local = model.versions[0];
  const segment: Segment = { draft_segment_id: 'draft', airs_segment_id: null, title: 'Prism', review_status: 'pending',
    coverage_note: null, asset_mappings: [{ asset_id: model.asset_id, relevance: 'primary', rationale: '' }] };
  const heading = (assets = [model]) => explainEmptyRecommendations(assets, segment, '', 'draft').heading;
  assert.equal(heading([]), 'Mapped model unavailable');
  local.file_state = 'missing';
  assert.equal(heading(), 'Mapped model unavailable');
  local.file_state = 'current';
  const passing = local.technical_validation;
  local.technical_validation = { status: 'failed', errors: 1 };
  model.delivery_candidate = null;
  assert.equal(heading(), 'Model validation failed');
  local.technical_validation = { status: 'review', warnings: 1 };
  assert.equal(heading(), 'Technical review needed');
  local.technical_validation = passing;
  assert.equal(heading(), 'Delivery version needs review');
  const published = explainEmptyRecommendations([model], segment, '', 'published');
  assert.equal(published.heading, 'Publication pending');
  assert.equal(published.details.length, 2);
});

test('candidate selection never substitutes smaller rejected or failed variants', () => {
  const model = asset(); const optimized = version('assets/processed/TEST-X/Crystal.optimized.glb', 'optimized');
  optimized.bytes = 1; optimized.curated_review = { visual_review: 'rejected' };
  model.versions.push(optimized);
  assert.equal(candidateFor(model)?.variant, 'raw');
  model.delivery_candidate = { path: optimized.path, variant: optimized.variant, sha256: optimized.sha256 };
  assert.equal(candidateFor(model), undefined);
  model.delivery_candidate = { path: model.versions[0].path, variant: model.versions[0].variant, sha256: model.versions[0].sha256 };
  model.versions[0].technical_validation.status = 'failed';
  assert.equal(candidateFor(model), undefined);
});

test('a matching SHA and pass label cannot make a candidate usable without verified validation evidence', () => {
  const model = asset();
  assert.equal(candidateFor(model)?.path, model.versions[0].path);
  delete model.versions[0].technical_validation.evidence_verified;
  assert.equal(candidateFor(model), undefined);
  assert.equal(recommend([model], [], { segmentId: null, text: 'prism' }).length, 0);
  assert.equal(reviewLabel(model.versions[0]), 'Technical review needed');
  model.versions[0].technical_validation.evidence_verified = false;
  assert.equal(candidateFor(model), undefined);
  model.versions[0].technical_validation.evidence_verified = true;
  assert.equal(candidateFor(model)?.path, model.versions[0].path);
});

test('legacy visual passes are retained visibly but never count as publication', () => {
  const model = asset();
  model.publishable = true; model.status = 'published'; model.commercial_use_approved = true;
  model.license_status = 'verified'; model.scientific_review = 'approved';
  model.eligibility = { ready_for_publication: true, blockers: [], selected_path: model.versions[0].path, selected_sha256: model.versions[0].sha256 };
  model.versions[0].browser_qa = { visual_verdict: 'pass', identity_check: 'path_and_size', load_status: 'rendered' };
  assert.equal(isPublished(model), false);
  assert.match(reviewLabel(model.versions[0]), /Earlier visual pass/);
  model.versions[0].browser_qa = { visual_verdict: 'pending', reported_visual_verdict: 'pass' };
  assert.match(reviewLabel(model.versions[0]), /Earlier visual pass/);
  model.versions[0].browser_qa = { visual_verdict: 'pass', identity_check: 'sha256', sha256: model.versions[0].sha256, load_status: 'rendered' };
  assert.equal(isPublished(model), true);
  model.versions[0].file_state = 'changed'; assert.equal(isPublished(model), false);
});

test('published suggestions require reviewed assets, an AIRS segment ID and an explicitly approved asset mapping', () => {
  const model = asset(); model.publishable = true; model.status = 'published'; model.commercial_use_approved = true;
  model.license_status = 'verified'; model.scientific_review = 'approved';
  model.eligibility = { ready_for_publication: true, blockers: [], selected_path: model.versions[0].path, selected_sha256: model.versions[0].sha256 };
  model.versions[0].browser_qa = { visual_verdict: 'pass', identity_check: 'sha256', sha256: model.versions[0].sha256, load_status: 'rendered' };
  const segment: Segment = { draft_segment_id: 'draft-1', airs_segment_id: 'actual-lesson-segment', title: 'Prism', review_status: 'approved', coverage_note: null,
    asset_mappings: [{ asset_id: model.asset_id, relevance: 'primary', rationale: 'Direct illustration.' }] };
  assert.equal(recommend([model], [segment], { segmentId: segment.airs_segment_id, text: '' }, 'published').length, 0);
  segment.asset_mappings[0].review_status = 'approved';
  assert.equal(recommend([model], [segment], { segmentId: segment.airs_segment_id, text: '' }, 'published').length, 1);
  assert.equal(recommend([model], [segment], { segmentId: null, text: 'prism' }, 'published').length, 0);
});

test('search and filters work with arbitrary IDs and metadata rather than the pilot asset list', () => {
  const one = asset('NEW-314', 'Glass prism'); const two = asset('NEW-159', 'Leaf section');
  two.subject = 'Biology'; two.concepts = ['Photosynthesis']; two.tags = ['Plant']; two.description = 'A leaf section';
  assert.deepEqual(filterAssets([one, two], { search: 'photosynthesis', subject: 'Biology', variant: 'raw' }).map((row) => row.asset_id), ['NEW-159']);
  assert.deepEqual(filterAssets([one, two], { search: 'photo', subject: '', variant: '' }).map((row) => row.asset_id), ['NEW-159']);
  assert.deepEqual(filterAssets([one, two], { search: 'NEW-314', subject: '', variant: '' }).map((row) => row.asset_id), ['NEW-314']);
  assert.equal(filterAssets([one], { search: 'prism', subject: 'Biology', variant: '' }).length, 0);
});

test('publication stays blocked if readiness or scientific-review binding belongs to an older candidate', () => {
  const model = asset(); model.publishable = true; model.status = 'published'; model.commercial_use_approved = true;
  model.license_status = 'verified'; model.scientific_review = 'approved';
  model.versions[0].browser_qa = { visual_verdict: 'pass', identity_check: 'sha256', sha256: model.versions[0].sha256, load_status: 'rendered' };
  assert.equal(isPublished(model), false);
  model.eligibility = { ready_for_publication: true, blockers: [], selected_path: model.versions[0].path, selected_sha256: '0'.repeat(64) };
  assert.equal(isPublished(model), false);
  model.eligibility.selected_sha256 = model.versions[0].sha256;
  assert.equal(isPublished(model), true);
  model.eligibility.blockers = ['scientific_review_required'];
  assert.equal(isPublished(model), false);
});

test('optimized baseline prefers a usable repaired version, while repaired comparison uses original', () => {
  const model = asset(); const repaired = version('assets/processed/TEST-X/Crystal.repaired.glb', 'repaired');
  const optimized = version('assets/processed/TEST-X/Crystal.optimized.glb', 'optimized');
  model.versions.push(repaired, optimized);
  assert.equal(baselineFor(model, optimized)?.path, repaired.path);
  assert.equal(baselineFor(model, repaired)?.variant, 'raw');
});
