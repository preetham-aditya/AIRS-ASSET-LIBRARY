import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Asset, AssetVersion } from '../lib/types';

export const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export function glb(extra: Record<string, unknown> = {}): Buffer {
  const binary = Buffer.alloc(36);
  [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((value, index) => binary.writeFloatLE(value, index * 4));
  const document = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: binary.length }], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: binary.length, target: 34962 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }], ...extra };
  const encoded = Buffer.from(JSON.stringify(document));
  const json = Buffer.alloc(Math.ceil(encoded.length / 4) * 4, 0x20); encoded.copy(json);
  const total = 12 + 8 + json.length + 8 + binary.length;
  const header = Buffer.alloc(20); header.write('glTF'); header.writeUInt32LE(2, 4); header.writeUInt32LE(total, 8);
  header.writeUInt32LE(json.length, 12); header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8); binHeader.writeUInt32LE(binary.length); binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, json, binHeader, binary]);
}

export function version(file = 'assets/raw/TEST-X/Crystal.glb', variant = 'raw', buffer = glb()): AssetVersion {
  return { path: file, variant, bytes: buffer.length, sha256: sha(buffer), mesh_count: 1,
    node_count: 1, estimated_triangles: 1, required_extensions: [], external_resource_uris: [], inspection_errors: [],
    technical_validation: { status: 'passed', identity_check: 'sha256', sha256: sha(buffer), evidence_verified: true, errors: 0, warnings: 0, truncated: false },
    browser_qa: { visual_verdict: 'pending' }, file_state: 'current' };
}

export function asset(id = 'TEST-X', title = 'Crystal prism'): Asset {
  const raw = version(`assets/raw/${id}/Crystal.glb`);
  return { asset_id: id, title, description: 'An optical prism for studying refraction.', concepts: ['Refraction', 'Prism'],
    tags: ['optics'], educational_limitations: '', subject: 'Physics', curriculum: '', grade: '', chapter: '',
    source_url: null, creator: null, license_url: null, reported_source: null, reported_license: null, attribution: null,
    license_status: 'pending_verification', scientific_review: 'pending', commercial_use_approved: false,
    publishable: false, status: 'draft_pending_approval', versions: [raw],
    delivery_candidate: { path: raw.path, variant: raw.variant, sha256: raw.sha256 }, metadata_issues: [] };
}

export async function fixture(options: { processed?: boolean; external?: boolean } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'airs-web-test-'));
  const rawBytes = glb(options.external ? { images: [{ uri: 'https://example.invalid/image.png' }] } : {});
  const row = asset();
  row.versions[0] = version(row.versions[0].path, 'raw', rawBytes);
  const raw = row.versions[0];
  row.delivery_candidate = { path: raw.path, variant: raw.variant, sha256: raw.sha256 };
  const processedBytes = glb({ extras: { testProcessedVariant: true } });
  const processed = version('assets/processed/TEST-X/Crystal.optimized.glb', 'optimized', processedBytes);
  if (options.processed) row.versions.push(processed);
  for (const [filename, bytes] of [[raw.path, rawBytes], ...(options.processed ? [[processed.path, processedBytes]] : [])] as [string, Buffer][]) {
    await fs.mkdir(path.dirname(path.join(root, filename)), { recursive: true });
    await fs.writeFile(path.join(root, filename), bytes);
  }
  await fs.mkdir(path.join(root, 'metadata'), { recursive: true });
  await fs.mkdir(path.join(root, 'reports'), { recursive: true });
  await write(root, 'airs.config.json', { schema_version: 1, catalog: 'metadata/curated.json',
    generated_catalog: 'metadata/generated.json', curriculum_mappings: 'metadata/mappings.json', browser_qa_report: 'reports/reviews.json' });
  await write(root, 'metadata/curated.json', { subject: 'Physics', grade: 7, curriculum: 'Example curriculum', chapter: 'Light', assets: [{ asset_id: row.asset_id }] });
  await write(root, 'metadata/generated.json', { assets: [row], generated_at: '2026-12-15T06:00:00Z' });
  await write(root, 'metadata/mappings.json', { subject: 'Physics', curriculum: 'Example curriculum', segments: [{ draft_segment_id: 'test-refraction', airs_segment_id: null,
    title: 'Refraction through a prism', review_status: 'pending', asset_mappings: [{ asset_id: row.asset_id, relevance: 'primary', rationale: 'Direct prism model.' }] }] });
  return { root, raw, processed, row, rawBytes, processedBytes, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

export async function write(root: string, name: string, value: unknown) { await fs.writeFile(path.join(root, name), JSON.stringify(value)); }

export function passRecord(row: AssetVersion) {
  return { id: 'TEST-X', path: row.path, sha256: row.sha256, fileBytes: row.bytes,
    visualVerdict: 'pass', loadStatus: 'rendered', reviewer: 'Synthetic test reviewer', notes: 'Synthetic fixture only.' };
}
