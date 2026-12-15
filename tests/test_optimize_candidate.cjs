'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const processingInstalled = existsSync(path.join(__dirname, '../scripts/processing/node_modules/@gltf-transform/core'));
const { Document, NodeIO } = processingInstalled ? require('../scripts/processing/node_modules/@gltf-transform/core') : {};
const optional = { skip: processingInstalled ? false : 'Install optional processing dependencies to exercise optimizer tests' };

async function fixture(t, { named = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'airs-opt-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const document = new Document();
  const buffer = document.createBuffer();
  const positions = [], normals = [], indices = [];
  // Repeated planar triangles compress well without changing numeric precision.
  for (let i = 0; i < 300; i++) {
    positions.push(i, 0, 0, i + 1, 0, 0, i, 1, 0);
    normals.push(0, 0, 1, 0, 0, 1, 0, 0, 1);
    indices.push(3 * i, 3 * i + 1, 3 * i + 2);
  }
  const primitive = document.createPrimitive()
    .setAttribute('POSITION', document.createAccessor().setBuffer(buffer).setType('VEC3').setArray(new Float32Array(positions)))
    .setAttribute('NORMAL', document.createAccessor().setBuffer(buffer).setType('VEC3').setArray(new Float32Array(normals)))
    .setIndices(document.createAccessor().setBuffer(buffer).setType('SCALAR').setArray(new Uint16Array(indices)));
  const mesh = document.createMesh('Geometry').addPrimitive(primitive);
  const node = document.createNode(named ? 'NamedTriangleStrip' : '').setMesh(mesh).setTranslation([2, 3, 4]);
  document.createScene('Main').addChild(node);
  const relative = 'assets/raw/DYNAMIC-ASSET/model.glb';
  const file = path.join(root, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const original = Buffer.from(await new NodeIO().writeBinary(document));
  await fs.writeFile(file, original);
  return { root, relative, file, original };
}

test('compression candidate preserves decoded geometry, originals and repeat runs', optional, async t => {
  const { optimizeCandidate } = await import('../scripts/processing/optimize_candidate.mjs');
  const source = await fixture(t);
  const result = await optimizeCandidate({ root: source.root, input: source.relative, minBytes: 0 });
  assert.equal(result.status, 'candidate_created');
  assert.equal(result.source_validation.errors, 0);
  assert.equal(result.candidate_validation.errors, 0);
  assert.equal(result.candidate_validation.warnings, 0);
  assert.equal(result.geometry_comparison.automatic_gate, 'passed');
  assert.equal(result.geometry_comparison.global_bound_deviation, 0);
  assert.equal(result.selection_changed, false);
  assert.equal(result.visual_review_required, true);
  assert.ok(result.candidate_bytes < source.original.length);
  assert.deepEqual(await fs.readFile(source.file), source.original);
  assert.equal(result.candidate_sha256, createHash('sha256').update(await fs.readFile(path.join(source.root, result.candidate))).digest('hex'));
  const second = await optimizeCandidate({ root: source.root, input: source.relative, minBytes: 0 });
  assert.equal(second.status, 'candidate_reused');
  assert.equal(second.candidate, result.candidate);
  const recompress = await optimizeCandidate({ root: source.root, input: result.candidate, minBytes: 0 });
  assert.equal(recompress.status, 'skipped_already_compressed');
});

test('small models stay unchanged below a configurable threshold', optional, async t => {
  const { optimizeCandidate } = await import('../scripts/processing/optimize_candidate.mjs');
  const source = await fixture(t);
  const result = await optimizeCandidate({ root: source.root, input: source.relative, minBytes: 100_000_000 });
  assert.equal(result.status, 'skipped_below_threshold');
  assert.equal(result.candidate, undefined);
  await assert.rejects(fs.access(path.join(source.root, 'assets/processed')));
});

test('a failed geometry gate removes only the newly created candidate', optional, async t => {
  const { optimizeCandidate } = await import('../scripts/processing/optimize_candidate.mjs');
  const source = await fixture(t);
  const compare = async () => ({ automatic_gate: 'failed', issues: ['injected regression'], visual_review_required: true });
  const result = await optimizeCandidate({ root: source.root, input: source.relative, minBytes: 0, compare });
  assert.equal(result.status, 'rejected_geometry_gate');
  assert.deepEqual(await fs.readFile(source.file), source.original);
  assert.deepEqual(await fs.readdir(path.join(source.root, 'assets/processed/DYNAMIC-ASSET')), []);
});

test('invalid thresholds and external input fail before processing', optional, async t => {
  const { optimizeCandidate } = await import('../scripts/processing/optimize_candidate.mjs');
  const source = await fixture(t);
  await assert.rejects(optimizeCandidate({ root: source.root, input: source.relative, minBytes: -1 }), /nonnegative/);
  const outside = path.join(source.root, 'outside.glb');
  await fs.writeFile(outside, source.original);
  await assert.rejects(optimizeCandidate({ root: source.root, input: 'outside.glb', minBytes: 0 }), /under assets/);
});
