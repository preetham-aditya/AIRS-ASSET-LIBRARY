'use strict';
// AIRS local incremental glTF validation. No GLB is modified.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const POLICY = 'airs-self-contained-glb-v1:maxIssues=0;externalResources=denied';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const relative = (root, file) => path.relative(root, file).split(path.sep).join('/');
const inside = (root, file) => { const rel = path.relative(root, file); return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel); };
const jsonBytes = obj => Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8');
const parse = bytes => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));

async function atomicWrite(file, bytes) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.tmp-${randomUUID()}`);
  try { await fs.writeFile(tmp, bytes, { flag: 'wx' }); await fs.rename(tmp, file); }
  finally { await fs.rm(tmp, { force: true }); }
}

async function walk(dir) {
  const files = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walk(full));
    else if (entry.isFile() && /\.glb$/i.test(entry.name)) files.push(full);
  }
  return files.sort();
}

function issueFields(report) {
  const issues = report?.issues;
  const keys = ['numErrors', 'numWarnings', 'numInfos', 'numHints'];
  if (!issues || !keys.every(k => Number.isSafeInteger(issues[k]) && issues[k] >= 0) || !Array.isArray(issues.messages)) {
    throw new Error('Validator did not return a recognized issues object');
  }
  const counts = new Map();
  for (const issue of issues.messages) {
    if (!Number.isInteger(issue.severity) || issue.severity < 0 || issue.severity > 3 || typeof issue.code !== 'string') throw new Error('Malformed validator issue');
    const key = `${issue.severity}:${issue.code}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return {
    errors: issues.numErrors, warnings: issues.numWarnings, infos: issues.numInfos, hints: issues.numHints,
    truncated: Boolean(issues.truncated),
    status: issues.numErrors > 0 ? 'failed' : issues.numWarnings > 0 || issues.truncated ? 'review' : 'passed',
    issue_counts: [...counts.entries()].map(([key, count]) => ({ severity: Number(key.split(':')[0]), code: key.slice(key.indexOf(':') + 1), count }))
  };
}

async function reuse(root, reportDir, old, row, version) {
  if (!old || old.asset_id !== row.asset_id || old.file !== row.file || old.sha256 !== row.sha256 ||
      old.bytes !== row.bytes || old.validator_version !== version || old.validation_policy !== POLICY ||
      !['passed', 'failed', 'review'].includes(old.status) || typeof old.report !== 'string' ||
      !/^[a-f0-9]{64}$/.test(old.report_sha256 || '') || typeof old.recordedAt !== 'string' ||
      !Number.isFinite(Date.parse(old.recordedAt))) return null;
  try {
    const file = path.resolve(root, old.report);
    if (!inside(path.join(reportDir, 'evidence'), file)) return null;
    const real = await fs.realpath(file);
    if (!inside(await fs.realpath(path.join(reportDir, 'evidence')), real)) return null;
    const bytes = await fs.readFile(real);
    if (sha256(bytes) !== old.report_sha256) return null;
    const report = parse(bytes);
    // Bind the detailed evidence itself to the byte snapshot. A copied report
    // for a different file must never become a cache hit through a summary edit.
    const binding = report._airs;
    if (!binding || !['asset_id', 'file', 'sha256', 'bytes', 'validator_version', 'validation_policy']
      .every(key => binding[key] === row[key])) return null;
    // Recompute status from the cached detailed report, not just the old summary status.
    return { ...row, ...issueFields(report), report: old.report, report_sha256: old.report_sha256,
      recordedAt: old.recordedAt, execution: 'cached' };
  } catch { return null; }
}

async function run({ root, mode = 'raw', validator, force = false, logger = console }) {
  if (!['raw', 'processed'].includes(mode)) throw new Error('Mode must be raw or processed');
  root = path.resolve(root);
  const assetDir = path.join(root, 'assets', mode);
  const reportDir = path.join(root, 'reports', mode === 'raw' ? 'gltf-validation' : 'gltf-validation-processed');
  const summaryFile = path.join(reportDir, 'summary.json');
  const version = validator.version();
  if (typeof version !== 'string' || !version) throw new Error('Validator version unavailable');
  let files;
  try {
    const realAssetDir = await fs.realpath(assetDir);
    if (!inside(await fs.realpath(root), realAssetDir)) throw new Error('Asset directory resolves outside the project');
    files = await walk(assetDir);
  }
  catch (error) { if (error.code === 'ENOENT' && mode === 'processed') files = []; else throw error; }
  const ignored = files.filter(f => path.relative(assetDir, f).split(path.sep).length < 2);
  if (ignored.length) throw new Error('GLBs must be organized under asset ID folders: ' + ignored.map(f => relative(root, f)).join(', '));
  if (!files.length && mode === 'raw') throw new Error('No raw GLB files discovered');
  await fs.mkdir(reportDir, { recursive: true });
  let previousBytes, previous;
  try { previousBytes = await fs.readFile(summaryFile); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (previousBytes) {
    try { previous = parse(previousBytes); }
    catch { logger.warn('Previous summary is unreadable; rebuilding without cache.'); }
  }
  const cache = new Map();
  const duplicate = new Set();
  if (!force && previous?.schema_version === 3 && Array.isArray(previous.assets)) {
    for (const row of previous.assets) {
      if (!row || typeof row.file !== 'string') continue;
      if (cache.has(row.file)) duplicate.add(row.file);
      cache.set(row.file, row);
    }
    for (const key of duplicate) cache.delete(key);
  }
  const results = [];
  for (const file of files) {
    const row = { asset_id: path.relative(assetDir, file).split(path.sep)[0], file: relative(root, file),
      validator_version: version, validation_policy: POLICY };
    let result;
    try {
      // Hash and validate the same in-memory byte snapshot.
      const data = await fs.readFile(file);
      row.bytes = data.length;
      row.sha256 = sha256(data);
      result = await reuse(root, reportDir, cache.get(row.file), row, version);
      if (!result) {
        const report = await validator.validateBytes(new Uint8Array(data), {
          uri: row.file, maxIssues: 0,
          externalResourceFunction: async uri => { throw new Error(`External resource not permitted: ${uri}`); }
        });
        const fields = issueFields(report);
        const reportFile = path.join(reportDir, 'evidence', `${randomUUID()}.report.json`);
        const bytes = jsonBytes({ ...report, _airs: { ...row } });
        await atomicWrite(reportFile, bytes);
        result = { ...row, ...fields, report: relative(root, reportFile), report_sha256: sha256(bytes),
          recordedAt: new Date().toISOString(), execution: 'validated' };
      }
    } catch (error) {
      result = { ...row, status: 'validation_failed', reason: String(error.message || error),
        recordedAt: new Date().toISOString(), execution: 'error' };
    }
    results.push(result);
    logger.log(`${row.asset_id} | ${path.basename(file)} | ${result.status} | ${result.execution} | errors: ${result.errors ?? 'n/a'} | warnings: ${result.warnings ?? 'n/a'}`);
    if (result.reason) logger.warn(`  ${result.reason}`);
  }
  const summary = {
    schema_version: 3, run_id: randomUUID(), validator_version: version, validation_policy: POLICY,
    generated_at: new Date().toISOString(),
    scope: `Local ${mode} technical validation; checksum binds tested bytes, not visual, scientific or licensing approval. Unsupported extensions may limit coverage.`,
    total: results.length, passed: results.filter(r => r.status === 'passed').length,
    review: results.filter(r => r.status === 'review').length,
    failed: results.filter(r => ['failed', 'validation_failed'].includes(r.status)).length,
    validated: results.filter(r => r.execution === 'validated').length,
    cached: results.filter(r => r.execution === 'cached').length,
    execution_errors: results.filter(r => r.execution === 'error').length,
    assets: results
  };
  // Preserve previous summary bytes and existing detailed reports. New evidence has unique paths.
  if (previousBytes) {
    const archive = path.join(reportDir, 'history', `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.json`);
    await atomicWrite(archive, previousBytes);
  }
  await atomicWrite(summaryFile, jsonBytes(summary));
  logger.log(`\nTotal: ${summary.total} | Passed: ${summary.passed} | Review: ${summary.review} | Failed: ${summary.failed}`);
  logger.log(`Validated: ${summary.validated} | Cached: ${summary.cached} | Execution errors: ${summary.execution_errors}`);
  logger.log(`Summary: ${summaryFile}`);
  return summary;
}

module.exports = { run, POLICY };
if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    let mode = 'raw', modeSet = false, force = false, root = path.resolve(__dirname, '..', '..');
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--force') force = true;
      else if (args[i] === '--root' && args[i + 1] && !args[i + 1].startsWith('-')) root = path.resolve(args[++i]);
      else if (['raw', 'processed'].includes(args[i]) && !modeSet) { mode = args[i]; modeSet = true; }
      else { console.error('Usage: node validate_glb_v3.cjs [raw|processed] [--force] [--root DIRECTORY]'); process.exitCode = 2; return; }
    }
    const validator = require('gltf-validator');
    const result = await run({ root, mode, validator, force });
    if (result.failed) process.exitCode = 1;
  })().catch(error => { console.error(error.message || error); process.exitCode = 1; });
}
