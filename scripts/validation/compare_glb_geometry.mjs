/** Decode static scenes and compare world-space geometry. Never a visual/scientific approval. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { Box3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const inFolder = (folder, file) => {
  const rel = path.relative(folder, file);
  return rel && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
};

export function summarizeScene(gltf) {
  if (!gltf.scene) throw new Error('No default scene is available for comparison');
  gltf.scene.updateMatrixWorld(true);
  let meshNodes = 0, triangles = 0, vertices = 0, dynamicMeshes = 0;
  const namedBounds = {}, duplicates = new Set();
  gltf.scene.traverse(node => {
    if (!node.isMesh) return;
    meshNodes++;
    const position = node.geometry?.getAttribute('position');
    if (!position) throw new Error('Mesh has no decoded positions');
    vertices += position.count;
    triangles += (node.geometry.index?.count ?? position.count) / 3;
    if (node.isSkinnedMesh || node.morphTargetInfluences?.length) dynamicMeshes++;
    if (node.name) {
      if (Object.hasOwn(namedBounds, node.name)) duplicates.add(node.name);
      const bounds = new Box3().setFromObject(node, true);
      namedBounds[node.name] = [...bounds.min.toArray(), ...bounds.max.toArray()];
    }
  });
  for (const name of duplicates) delete namedBounds[name];
  const bounds = new Box3().setFromObject(gltf.scene, true);
  const coordinates = [...bounds.min.toArray(), ...bounds.max.toArray()];
  if (!meshNodes || !coordinates.every(Number.isFinite)) throw new Error('Empty or non-finite decoded geometry');
  return { mesh_nodes: meshNodes, triangles, vertices, bounds: coordinates,
    named_bounds: namedBounds, scenes: gltf.scenes.length,
    animations: gltf.animations.length, dynamic_meshes: dynamicMeshes };
}

export function compareSummaries(baseline, candidate, tolerance = 0.01) {
  if (!Number.isFinite(tolerance) || tolerance <= 0 || tolerance > 0.1) {
    throw new Error('Tolerance must be greater than 0 and at most 0.1');
  }
  const issues = [], limitations = [];
  const diagonal = Math.hypot(...[0, 1, 2].map(i => baseline.bounds[i + 3] - baseline.bounds[i]));
  if (!Number.isFinite(diagonal) || diagonal <= 0) throw new Error('Baseline has no usable spatial extent');
  for (const key of ['mesh_nodes', 'triangles', 'scenes', 'animations']) {
    if (baseline[key] !== candidate[key]) issues.push(`${key} changed: ${baseline[key]} -> ${candidate[key]}`);
  }
  const delta = (a, b) => Math.max(...a.map((value, i) => Math.abs(value - b[i]))) / diagonal;
  const globalDeviation = delta(baseline.bounds, candidate.bounds);
  if (!Number.isFinite(globalDeviation) || globalDeviation > tolerance) issues.push('World-space bounds changed beyond tolerance');
  let compared = 0, perNodeDeviation = 0;
  for (const [name, box] of Object.entries(baseline.named_bounds)) {
    if (Object.hasOwn(candidate.named_bounds, name)) {
      compared++;
      perNodeDeviation = Math.max(perNodeDeviation, delta(box, candidate.named_bounds[name]));
    }
  }
  if (!Number.isFinite(perNodeDeviation) || perNodeDeviation > tolerance) issues.push('Named mesh world-space bounds changed beyond tolerance');
  if (compared !== baseline.mesh_nodes || compared !== candidate.mesh_nodes) limitations.push('Some mesh names were missing, duplicated, or changed; not every mesh could be compared individually');
  if (baseline.animations || candidate.animations || baseline.dynamic_meshes || candidate.dynamic_meshes) {
    limitations.push('Animations, skinning and morph targets require a dedicated motion comparison');
  }
  if (baseline.scenes > 1 || candidate.scenes > 1) limitations.push('Only the default scene was compared');
  return {
    automatic_gate: issues.length ? 'failed' : limitations.length ? 'inconclusive' : 'passed',
    status: issues.length ? 'regression_detected' : 'no_gross_regression_detected',
    relative_tolerance: tolerance, global_bound_deviation: globalDeviation,
    max_named_mesh_bound_deviation: perNodeDeviation, compared_named_meshes: compared,
    issues, limitations,
    visual_review_required: true,
    scope: 'Static decoded counts and world-space bounds only. Shape, labels, materials, lighting and scientific correctness still require human review.'
  };
}

async function decode(root, relative) {
  const resolved = await fs.realpath(path.resolve(root, relative));
  if (!inFolder(await fs.realpath(path.join(root, 'assets')), resolved) || !/\.glb$/i.test(resolved)) {
    throw new Error('Only local GLBs within assets/ may be compared');
  }
  const bytes = await fs.readFile(resolved);
  if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'glTF' || bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length || bytes.readUInt32LE(16) !== 0x4e4f534a) {
    throw new Error('Not a valid GLB 2 container');
  }
  const size = bytes.readUInt32LE(12);
  if (size > bytes.length - 20) throw new Error('Invalid GLB JSON chunk');
  const json = JSON.parse(bytes.toString('utf8', 20, 20 + size));
  for (const resource of [...(json.buffers ?? []), ...(json.images ?? [])]) {
    if (resource.uri && !resource.uri.startsWith('data:')) throw new Error('External resources are not permitted in this comparison');
  }
  if (json.images?.length) throw new Error('Textured models need browser comparison; this Node geometry check does not load images');
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const gltf = await loader.parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  try {
    return { path: path.relative(root, resolved).split(path.sep).join('/'), sha256: hash(bytes), bytes: bytes.length, ...summarizeScene(gltf) };
  } finally {
    gltf.scene.traverse(node => {
      if (!node.isMesh) return;
      node.geometry.dispose();
      for (const material of Array.isArray(node.material) ? node.material : [node.material]) material.dispose();
    });
  }
}

export async function compareFiles({ root = ROOT, baseline, candidate, tolerance = 0.01 }) {
  root = path.resolve(root);
  const before = await decode(root, baseline);
  const after = await decode(root, candidate);
  return { schema_version: 1, generated_at: new Date().toISOString(), decoder: 'three-0.180.0-meshopt',
    baseline: before, candidate: after, ...compareSummaries(before, after, tolerance) };
}

async function main() {
  const args = process.argv.slice(2), options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--root', '--baseline', '--candidate', '--output', '--tolerance'].includes(args[i]) || !args[i + 1]) {
      throw new Error('Usage: node scripts/validation/compare_glb_geometry.mjs --baseline assets/...glb --candidate assets/...glb [--output reports/...json] [--tolerance 0.01]');
    }
    options[args[i].slice(2)] = args[i + 1];
  }
  if (!options.baseline || !options.candidate) throw new Error('Both --baseline and --candidate are required');
  const root = path.resolve(options.root || ROOT);
  const report = await compareFiles({ root, baseline: options.baseline, candidate: options.candidate, tolerance: options.tolerance ? Number(options.tolerance) : 0.01 });
  if (options.output) {
    const file = path.resolve(root, options.output);
    if (!inFolder(path.join(root, 'reports'), file) || path.extname(file) !== '.json') throw new Error('Comparison reports must be JSON files under reports/');
    await fs.mkdir(path.dirname(file), { recursive: true });
    if (!inFolder(await fs.realpath(root), await fs.realpath(path.dirname(file)))) throw new Error('External report paths are not permitted');
    const temporary = `${file}.${randomUUID()}.tmp`;
    try { await fs.writeFile(temporary, JSON.stringify(report, null, 2) + '\n'); await fs.rename(temporary, file); }
    finally { await fs.rm(temporary, { force: true }); }
  }
  console.log(JSON.stringify({ baseline: report.baseline.path, candidate: report.candidate.path,
    automatic_gate: report.automatic_gate, global_bound_deviation: report.global_bound_deviation,
    compared_named_meshes: report.compared_named_meshes, issues: report.issues, limitations: report.limitations,
    visual_review_required: true }, null, 2));
  process.exitCode = report.automatic_gate === 'failed' ? 1 : report.automatic_gate === 'inconclusive' ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 2; });
}
