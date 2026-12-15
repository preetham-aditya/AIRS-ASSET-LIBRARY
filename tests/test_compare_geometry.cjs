const { test } = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../scripts/validation/compare_glb_geometry.mjs');
const fixture = () => ({ mesh_nodes: 1, triangles: 12, vertices: 24, scenes: 1, animations: 0, dynamic_meshes: 0,
  bounds: [0, 0, 0, 1, 2, 1], named_bounds: { Bone: [0, 0, 0, 1, 2, 1] } });

test('geometry equality is a limited technical check, never visual approval', async () => {
  const { compareSummaries } = await load();
  const result = compareSummaries(fixture(), fixture());
  assert.equal(result.automatic_gate, 'passed');
  assert.equal(result.visual_review_required, true);
});
test('large world-scale or translation drift fails even when mesh/triangle counts match', async () => {
  const { compareSummaries } = await load();
  for (const box of [[0, 0, 0, 1000, 2000, 1000], [200, 0, 0, 201, 2, 1]]) {
    const after = fixture(); after.bounds = box;
    assert.equal(compareSummaries(fixture(), after).automatic_gate, 'failed');
  }
});
test('changed mesh-level positions fail even if whole-scene bounds match', async () => {
  const { compareSummaries } = await load();
  const after = fixture(); after.named_bounds.Bone = [0.5, 0, 0, 1, 2, 1];
  assert.equal(compareSummaries(fixture(), after).automatic_gate, 'failed');
});
test('missing scene contents and topology differences are detected', async () => {
  const { compareSummaries } = await load();
  const after = fixture(); after.triangles = 6;
  assert.equal(compareSummaries(fixture(), after).automatic_gate, 'failed');
});
test('animation and incomplete name coverage require a dedicated comparison', async () => {
  const { compareSummaries } = await load();
  const before = fixture(), after = fixture(); before.animations = after.animations = 1;
  assert.equal(compareSummaries(before, after).automatic_gate, 'inconclusive');
  const unnamed = fixture(); unnamed.named_bounds = {};
  assert.equal(compareSummaries(fixture(), unnamed).automatic_gate, 'inconclusive');
});
test('small quantization differences tolerate roundoff, invalid tolerance rejected', async () => {
  const { compareSummaries } = await load();
  const after = fixture(); after.bounds[3] += 0.00001;
  assert.equal(compareSummaries(fixture(), after).automatic_gate, 'passed');
  assert.throws(() => compareSummaries(fixture(), after, 10));
});
