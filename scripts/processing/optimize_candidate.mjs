/** Conservative compression candidates. No quantization, simplification or automatic selection. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression } from '@gltf-transform/extensions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { compareFiles } from '../validation/compare_glb_geometry.mjs';

const require = createRequire(import.meta.url);
const validator = require('../validation/node_modules/gltf-validator');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const relative = (root, file) => path.relative(root, file).split(path.sep).join('/');
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])])) : value;

function glbJson(bytes) {
  if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'glTF' || bytes.readUInt32LE(4) !== 2 ||
      bytes.readUInt32LE(8) !== bytes.length || bytes.readUInt32LE(16) !== 0x4e4f534a ||
      bytes.readUInt32LE(12) > bytes.length - 20) throw new Error('Not a GLB 2 container');
  return JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)));
}

function accessorFingerprint(accessor) {
  const array = accessor.getArray();
  return { name: accessor.getName(), type: accessor.getType(), normalized: accessor.getNormalized(),
    componentType: accessor.getComponentType(), count: accessor.getCount(), extras: accessor.getExtras(),
    sha256: hash(Buffer.from(array.buffer, array.byteOffset, array.byteLength)) };
}

function indicesFingerprint(accessor, mode) {
  if (!accessor) return null;
  const values = Array.from(accessor.getArray());
  // Meshopt may rotate an oriented triangle's starting index. This changes
  // bytes, but not the same triangle's winding, vertices or draw order.
  if (mode === 4) {
    for (let i = 0; i < values.length; i += 3) {
      const tri = values.slice(i, i + 3);
      const first = tri.indexOf(Math.min(...tri));
      for (let j = 0; j < 3; j++) values[i + j] = tri[(first + j) % 3];
    }
  }
  const typed = Uint32Array.from(values);
  return { count: values.length, sha256: hash(Buffer.from(typed.buffer)) };
}

export function geometryFingerprint(document) {
  const root = document.getRoot(), nodes = root.listNodes(), meshes = root.listMeshes(), materials = root.listMaterials();
  const view = {
    extras: root.getExtras(),
    defaultScene: root.listScenes().indexOf(root.getDefaultScene()),
    scenes: root.listScenes().map(scene => ({ name: scene.getName(), children: scene.listChildren().map(n => nodes.indexOf(n)), extras: scene.getExtras() })),
    nodes: nodes.map(node => ({ name: node.getName(), matrix: node.getMatrix().map(n => Number(n.toPrecision(14))),
      mesh: meshes.indexOf(node.getMesh()), children: node.listChildren().map(n => nodes.indexOf(n)),
      weights: node.getWeights(), extras: node.getExtras() })),
    meshes: meshes.map(mesh => ({ name: mesh.getName(), weights: mesh.getWeights(), extras: mesh.getExtras(),
      primitives: mesh.listPrimitives().map(primitive => ({ mode: primitive.getMode(), material: materials.indexOf(primitive.getMaterial()),
        attributes: Object.fromEntries(primitive.listSemantics().sort().map(semantic => [semantic, accessorFingerprint(primitive.getAttribute(semantic))])),
        indices: indicesFingerprint(primitive.getIndices(), primitive.getMode()), extras: primitive.getExtras() })) })),
    materials: materials.map(material => ({ name: material.getName(), extras: material.getExtras(),
      baseColor: material.getBaseColorFactor(), metallic: material.getMetallicFactor(), roughness: material.getRoughnessFactor(),
      emissive: material.getEmissiveFactor(), alphaMode: material.getAlphaMode(), alphaCutoff: material.getAlphaCutoff(), doubleSided: material.getDoubleSided() })),
  };
  return hash(JSON.stringify(stable(view)));
}

async function conformance(bytes) {
  const report = await validator.validateBytes(new Uint8Array(bytes), {
    maxIssues: 0, externalResourceFunction: async () => { throw new Error('External resources are not permitted'); }
  });
  return { validator_version: validator.version(), errors: report.issues.numErrors, warnings: report.issues.numWarnings,
    infos: report.issues.numInfos, hints: report.issues.numHints, truncated: Boolean(report.issues.truncated) };
}

export async function optimizeCandidate({ root = ROOT, input, minBytes = 5_000_000, minSavings = 0.01, compare = compareFiles }) {
  if (!Number.isFinite(minBytes) || minBytes < 0 || !Number.isFinite(minSavings) || minSavings < 0 || minSavings >= 1) {
    throw new Error('minBytes must be nonnegative and minSavings must be between 0 and 1');
  }
  root = await fs.realpath(root);
  const source = await fs.realpath(path.resolve(root, input));
  const rel = relative(root, source), parts = rel.split('/');
  if (parts.length < 4 || parts[0] !== 'assets' || !['raw', 'processed'].includes(parts[1]) || !/\.glb$/i.test(source)) {
    throw new Error('Input must be a local GLB under assets/raw/<asset-id> or assets/processed/<asset-id>');
  }
  const bytes = await fs.readFile(source), json = glbJson(bytes), sourceHash = hash(bytes), assetId = parts[2];
  const report = { schema_version: 1, generated_at: new Date().toISOString(), asset_id: assetId,
    source: rel, source_sha256: sourceHash, source_bytes: bytes.length,
    policy: 'meshopt-compression-only-v1:no-quantize;no-reorder;no-simplify;no-flatten',
    min_bytes: minBytes, minimum_savings_ratio: minSavings, visual_review_required: true,
    selection_changed: false, published: false };
  const directory = path.join(root, 'reports/optimization', assetId);
  await fs.mkdir(directory, { recursive: true });
  if (!relative(root, await fs.realpath(directory)).startsWith('reports/')) throw new Error('External report directory is not allowed');
  const reportFile = path.join(directory, `${sourceHash.slice(0, 12)}-${randomUUID()}.json`);
  async function finish(status, fields = {}) {
    Object.assign(report, { status }, fields);
    await fs.writeFile(reportFile, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    return { ...report, report: relative(root, reportFile) };
  }
  if (bytes.length < minBytes) return finish('skipped_below_threshold');
  if (json.extensionsUsed?.includes('EXT_meshopt_compression')) return finish('skipped_already_compressed');
  for (const resource of [...(json.buffers ?? []), ...(json.images ?? [])]) {
    if (resource.uri && !resource.uri.startsWith('data:')) return finish('manual_review', { reason: 'external_resources' });
  }
  if (json.animations?.length || json.skins?.length || json.images?.length ||
      json.meshes?.some(mesh => mesh.primitives.some(primitive => primitive.targets?.length))) {
    return finish('manual_review', { reason: 'This conservative automatic gate supports static untextured models; review other models with a dedicated processing workflow.' });
  }
  const supported = new Set(ALL_EXTENSIONS.map(extension => extension.EXTENSION_NAME));
  const unsupported = [...(json.extensionsUsed ?? []), ...(json.extensionsRequired ?? [])].filter(name => !supported.has(name));
  if (unsupported.length) return finish('manual_review', { reason: 'unsupported_extensions', unsupported });
  const sourceValidation = await conformance(bytes);
  if (sourceValidation.errors || sourceValidation.warnings || sourceValidation.truncated) {
    return finish('manual_review', { reason: 'source_requires_technical_review', source_validation: sourceValidation });
  }
  await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready]);
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
    'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder
  });
  const document = await io.readBinary(new Uint8Array(bytes));
  const before = geometryFingerprint(document);
  // QUANTIZE here names the extension's encoder mode. No quantize() transform
  // is applied: the existing accessor values go straight to the lossless codec.
  document.createExtension(EXTMeshoptCompression).setRequired(true)
    .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });
  const output = Buffer.from(await io.writeBinary(document));
  const after = geometryFingerprint(await io.readBinary(new Uint8Array(output)));
  if (before !== after) return finish('rejected_preservation_check', { reason: 'Decoded geometry or scene properties changed', before_sha256: before, after_sha256: after });
  const validation = await conformance(output);
  if (validation.errors || validation.warnings || validation.truncated) return finish('rejected_technical_check', { candidate_validation: validation });
  const savings = 1 - output.length / bytes.length;
  if (savings < minSavings) return finish('skipped_insufficient_savings', { candidate_bytes: output.length, savings_ratio: savings });
  const stem = path.basename(source, path.extname(source));
  const outputDir = path.join(root, 'assets/processed', assetId);
  await fs.mkdir(outputDir, { recursive: true });
  if (!relative(root, await fs.realpath(outputDir)).startsWith('assets/processed/')) throw new Error('External output directory is not allowed');
  const candidate = path.join(outputDir, `${stem}.meshopt-${sourceHash.slice(0, 12)}.optimized.glb`);
  let created = false;
  try {
    await fs.writeFile(candidate, output, { flag: 'wx' }); created = true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (hash(await fs.readFile(candidate)) !== hash(output)) throw new Error('Existing candidate differs; it was not overwritten');
  }
  let geometry;
  try {
    geometry = await compare({ root, baseline: rel, candidate: relative(root, candidate) });
  } catch (error) {
    if (created) await fs.unlink(candidate);
    return finish('manual_review', { reason: `Geometry comparison could not complete: ${error.message}` });
  }
  if (geometry.automatic_gate !== 'passed') {
    if (created) await fs.unlink(candidate);
    return finish('rejected_geometry_gate', { geometry_comparison: geometry });
  }
  if (hash(await fs.readFile(source)) !== sourceHash) {
    if (created) await fs.unlink(candidate);
    throw new Error('Source changed while processing. Run ingestion again.');
  }
  return finish(created ? 'candidate_created' : 'candidate_reused', {
    candidate: relative(root, candidate), candidate_sha256: hash(output), candidate_bytes: output.length,
    savings_ratio: savings, decoded_geometry_fingerprint: before,
    source_validation: sourceValidation, candidate_validation: validation, geometry_comparison: geometry,
    note: 'Automatic checks detect selected regressions. Compare all views and materials before selecting this version; scientific and license reviews remain separate.'
  });
}

async function main() {
  const args = process.argv.slice(2), options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--root', '--input', '--min-bytes', '--min-savings'].includes(args[i]) || !args[i + 1]) {
      throw new Error('Usage: node scripts/processing/optimize_candidate.mjs --input assets/...glb [--root DIR] [--min-bytes 5000000] [--min-savings 0.01]');
    }
    options[args[i].slice(2)] = args[i + 1];
  }
  if (!options.input) throw new Error('--input is required');
  const report = await optimizeCandidate({ root: options.root || ROOT, input: options.input,
    minBytes: options['min-bytes'] == null ? 5_000_000 : Number(options['min-bytes']),
    minSavings: options['min-savings'] == null ? 0.01 : Number(options['min-savings']) });
  console.log(JSON.stringify({ status: report.status, report: report.report, candidate: report.candidate,
    savings_ratio: report.savings_ratio, selection_changed: false, visual_review_required: true }, null, 2));
  if (report.status.startsWith('rejected')) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
