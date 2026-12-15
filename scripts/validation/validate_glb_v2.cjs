'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const validator = require('gltf-validator');

const root = path.resolve(__dirname, '..', '..');
const mode = process.argv[2] || 'raw';
if (!['raw', 'processed'].includes(mode)) { console.error('Usage: node validate_glb_v2.cjs [raw|processed]'); process.exit(2); }
const raw = path.join(root, 'assets', mode);
const reportDir = path.join(root, 'reports', mode === 'raw' ? 'gltf-validation' : 'gltf-validation-processed');
const relative = p => path.relative(root, p).split(path.sep).join('/');
const writeJson = (file, data) => fs.writeFile(file, JSON.stringify(data, null, 2) + '\n', 'utf8');

async function walk(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walk(full));
    else if (entry.isFile() && /\.glb$/i.test(entry.name)) files.push(full);
  }
  return files.sort();
}

async function main() {
  const files = await walk(raw);
  if (!files.length) throw new Error(`No GLB files found in assets/${mode}/.`);
  await fs.mkdir(reportDir, { recursive: true });
  const results = [];
  for (const file of files) {
    const assetId = path.relative(raw, file).split(path.sep)[0];
    const row = { asset_id: assetId, file: relative(file) };
    try {
      const data = await fs.readFile(file);
      const report = await validator.validateBytes(new Uint8Array(data), {
        uri: relative(file),
        maxIssues: 0,
        externalResourceFunction: async uri => {
          throw new Error(`External resource not permitted for self-contained AIRS GLB: ${uri}`);
        }
      });
      const issues = report.issues;
      const reportFile = path.join(reportDir, path.relative(raw, file) + '.report.json');
      await fs.mkdir(path.dirname(reportFile), { recursive: true });
      await writeJson(reportFile, report);
      Object.assign(row, {
        errors: issues.numErrors,
        warnings: issues.numWarnings,
        infos: issues.numInfos,
        hints: issues.numHints,
        truncated: issues.truncated,
        status: issues.numErrors > 0 ? 'failed' : issues.numWarnings > 0 || issues.truncated ? 'review' : 'passed',
        report: relative(reportFile),
        issue_counts: Object.entries(issues.messages.reduce((counts, issue) => {
          const key = `${issue.severity}:${issue.code}`;
          counts[key] = (counts[key] || 0) + 1;
          return counts;
        }, Object.create(null))).map(([key, count]) => ({ severity: Number(key.split(':')[0]), code: key.slice(key.indexOf(':') + 1), count }))
      });
      console.log(`${assetId} | ${path.basename(file)} | ${row.status} | errors: ${row.errors} | warnings: ${row.warnings}`);
    } catch (error) {
      row.status = 'validation_failed';
      row.reason = String(error.message || error);
      console.error(`${assetId} | ${path.basename(file)} | validation_failed | ${row.reason}`);
    }
    results.push(row);
  }
  const summary = {
    validator_version: validator.version(),
    generated_at: new Date().toISOString(),
    scope: `glTF technical validation of local ${mode} files; scientific accuracy, licenses, performance and visual review remain separate.`,
    total: results.length,
    passed: results.filter(r => r.status === 'passed').length,
    review: results.filter(r => r.status === 'review').length,
    failed: results.filter(r => ['failed', 'validation_failed'].includes(r.status)).length,
    assets: results
  };
  const summaryFile = path.join(reportDir, 'summary.json');
  await writeJson(summaryFile, summary);
  console.log(`\nTotal: ${summary.total} | Passed: ${summary.passed} | Review: ${summary.review} | Failed: ${summary.failed}`);
  console.log(`Summary: ${summaryFile}`);
  if (summary.failed) process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message || error);
  process.exitCode = 1;
});
