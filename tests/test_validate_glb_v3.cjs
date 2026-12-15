'use strict';
// These tests use a mock validator. They test orchestration and cache integrity, not glTF conformance.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const installed = path.join(__dirname, '..', 'scripts', 'validation', 'validate_glb_v3.cjs');
const { run } = require(existsSync(installed) ? installed : './validate_glb_v3.cjs');
const logger = { log() {}, warn() {} };
async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'airs-val-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let calls = 0, ver = 'mock-1', throwNext = false;
  const validator = { version: () => ver, async validateBytes(data, opts) {
    calls++;
    assert.equal(opts.maxIssues, 0);
    await assert.rejects(opts.externalResourceFunction('https://example.invalid'), /External resource not permitted/);
    if (throwNext) { throwNext = false; throw new Error('transient error'); }
    const errors = data[0] === 88 ? 1 : 0;
    const warnings = data[0] === 87 ? 1 : 0;
    return { issues: { numErrors: errors, numWarnings: warnings, numInfos: 0, numHints: 0, truncated: false,
      messages: errors ? [{ severity: 0, code: 'TEST_ERROR' }] : warnings ? [{ severity: 1, code: 'TEST_WARNING' }] : [] } };
  } };
  async function put(rel, data) { const f = path.join(root, rel); await fs.mkdir(path.dirname(f), {recursive:true}); await fs.writeFile(f, data); return f; }
  const validate = (extra = {}) => run({ root, validator, logger, ...extra });
  const summaryPath = 'reports/gltf-validation/summary.json';
  return { root, put, validate, calls: () => calls, changeVersion: () => { ver = 'mock-2'; }, throwNext: () => { throwNext = true; }, summaryPath };
}
const raw = 'assets/raw/NEW-1/model.glb';

test('new discovery, checksum matches validated bytes, compatible fields', async t => {
  const s = await setup(t); await s.put(raw, 'abc'); await s.put('assets/raw/NEW-2/sub/other.GLB', 'xyz');
  const r = await s.validate(); assert.equal(r.total, 2); assert.equal(r.validated, 2);
  assert.equal(r.assets[0].file, raw); assert.equal(r.assets[0].sha256, createHash('sha256').update('abc').digest('hex'));
  assert.equal(r.assets[0].bytes, 3); assert.equal(r.assets[0].errors, 0);
  assert.equal(r.assets[0].status, 'passed'); assert.equal(r.assets[0].asset_id, 'NEW-1');
});
test('unchanged byte snapshot reuses completed report and original timestamp', async t => {
  const s = await setup(t); await s.put(raw, 'abc'); const first = await s.validate(); const second = await s.validate();
  assert.equal(s.calls(), 1); assert.equal(second.cached, 1); assert.equal(second.assets[0].recordedAt, first.assets[0].recordedAt);
  assert.equal(second.assets[0].report, first.assets[0].report);
});
test('same filename and same size but changed bytes revalidate', async t => {
  const s = await setup(t); await s.put(raw, 'abc'); await s.validate(); await s.put(raw, 'Xbc');
  const r = await s.validate(); assert.equal(r.validated, 1); assert.equal(r.failed, 1); assert.equal(s.calls(), 2);
});
test('legacy path-only summary is not trusted', async t => {
  const s = await setup(t); await s.put(raw, 'abc'); const old = JSON.stringify({assets:[{file:raw,status:'passed'}]}); await s.put(s.summaryPath, old);
  const r = await s.validate(); assert.equal(r.validated, 1); const history = path.join(s.root, 'reports/gltf-validation/history');
  const files = await fs.readdir(history); assert.equal(await fs.readFile(path.join(history, files[0]),'utf8'),old);
});
test('changed validator version and force both invalidate cache', async t => {
  const s = await setup(t); await s.put(raw, 'abc'); await s.validate(); s.changeVersion(); assert.equal((await s.validate()).validated, 1);
  assert.equal((await s.validate({force:true})).validated,1); assert.equal(s.calls(),3);
});
test('tampered or missing detailed report triggers revalidation', async t => {
  const s = await setup(t); await s.put(raw,'abc'); const a=await s.validate(); await s.put(a.assets[0].report,'{}');
  const b=await s.validate(); assert.equal(b.validated,1); await fs.rm(path.join(s.root,b.assets[0].report)); assert.equal((await s.validate()).validated,1);
});
test('deterministic failed and warning results are cached without upgrading status', async t => {
  const s=await setup(t); await s.put(raw,'Xbc'); await s.put('assets/raw/NEW-2/m.glb','Wbc'); await s.validate(); const r=await s.validate();
  assert.equal(r.failed,1); assert.equal(r.review,1); assert.equal(r.cached,2);
});
test('execution failures are not cached; next run retries', async t => {
  const s=await setup(t); await s.put(raw,'abc'); s.throwNext(); assert.equal((await s.validate()).execution_errors,1); assert.equal((await s.validate()).passed,1);
});
test('raw and processed are independent, empty processed is safe', async t => {
  const s=await setup(t); await s.put(raw,'abc'); await s.validate(); assert.equal((await s.validate({mode:'processed'})).total,0);
  await s.put('assets/processed/NEW-1/m.optimized.glb','abc'); const r=await s.validate({mode:'processed'}); assert.equal(r.validated,1); assert.equal(r.assets[0].file,'assets/processed/NEW-1/m.optimized.glb');
});
test('asset added or removed updates the summary without revalidating unchanged files', async t => {
  const s=await setup(t); await s.put(raw,'abc'); await s.validate(); const newFile=await s.put('assets/raw/NEW-2/m.glb','xyz'); const r=await s.validate();
  assert.equal(r.cached,1); assert.equal(r.validated,1); await fs.rm(newFile); const r2=await s.validate(); assert.equal(r2.total,1); assert.equal(r2.cached,1);
});
test('policy change and duplicate cache rows force new validation', async t => {
  const s=await setup(t); await s.put(raw,'abc'); const a=await s.validate(); a.assets[0].validation_policy='old'; await s.put(s.summaryPath, JSON.stringify(a));
  const b=await s.validate(); assert.equal(b.validated,1); b.assets.push(b.assets[0]); await s.put(s.summaryPath,JSON.stringify(b)); assert.equal((await s.validate()).validated,1);
});

test('copied detailed report cannot validate a different model', async t => {
  const s = await setup(t);
  await s.put(raw, 'Xbc'); await s.put('assets/raw/NEW-2/pass.glb', 'abc');
  const first = await s.validate();
  first.assets[0].report = first.assets[1].report;
  first.assets[0].report_sha256 = first.assets[1].report_sha256;
  first.assets[0].status = 'passed';
  await s.put(s.summaryPath, JSON.stringify(first));
  const second = await s.validate();
  assert.equal(second.failed, 1);
  assert.equal(second.validated, 1);
  assert.equal(second.cached, 1);
});

test('summary status changes cannot hide a detailed failure', async t => {
  const s = await setup(t); await s.put(raw, 'Xbc');
  const first = await s.validate();
  first.assets[0].status = 'passed'; first.assets[0].errors = 0;
  await s.put(s.summaryPath, JSON.stringify(first));
  const second = await s.validate();
  assert.equal(second.cached, 1);
  assert.equal(second.failed, 1);
  assert.equal(second.assets[0].errors, 1);
});
