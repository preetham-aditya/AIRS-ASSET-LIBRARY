import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { allowsPublishedInsertion, candidateFor, explainEmptyRecommendations, isPublished, isRejected,
  modelPath, recommend, resolveCandidate, resolveSubjectScope, SHA256 } from './catalog';
import { HttpError } from './request-security';
import type { Asset, AssetVersion, BrowserReview, DiscoveryContext, DiscoveryResult, LibraryMode, LibrarySnapshot, Segment } from './types';

type Json = Record<string, unknown>;
const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const text = (value: unknown, fallback = ''): string => typeof value === 'string' ? value : fallback;
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
const textOrNull = (value: unknown): string | null => typeof value === 'string' && value ? value : null;
const rows = (value: unknown): Json[] => Array.isArray(value) ? value.map(object) : [];

export function libraryRoot(): string {
  if (process.env.AIRS_LIBRARY_ROOT) return path.resolve(process.env.AIRS_LIBRARY_ROOT);
  let current = process.cwd();
  for (let i = 0; i < 5; i++) {
    // The server is normally started in apps/web. The explicit environment path also
    // supports an AIRS host application without copying or relocating the library.
    if (path.basename(current) === 'web' && path.basename(path.dirname(current)) === 'apps') {
      return path.resolve(current, '../..');
    }
    current = path.dirname(current);
  }
  return process.cwd();
}

export function relativePath(root: string, value: string): string {
  if (!value || value.includes('\\') || value.includes('\0') || value.startsWith('/') ||
      value.split('/').some((part) => !part || part === '.' || part === '..') || /^[a-zA-Z]:/.test(value)) {
    throw new HttpError(400, 'Invalid library-relative path.');
  }
  const resolved = path.resolve(root, ...value.split('/'));
  const rel = path.relative(path.resolve(root), resolved);
  if (rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || rel === '..') throw new HttpError(400, 'Path is outside the library.');
  return resolved;
}

async function existingPath(root: string, value: string): Promise<string> {
  const filename = relativePath(root, value);
  const [actualRoot, actual] = await Promise.all([fs.realpath(root), fs.realpath(filename)]);
  const rel = path.relative(actualRoot, actual);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new HttpError(400, 'Linked file is outside the library.');
  return actual;
}

async function jsonFile(root: string, name: string, optional = false): Promise<Json> {
  try {
    const filename = await existingPath(root, name);
    const value: unknown = JSON.parse(await fs.readFile(filename, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object');
    return value as Json;
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, `Could not read ${name}. Run the ingestion command and check this JSON file.`);
  }
}

async function configuredDestination(root: string, value: string): Promise<string> {
  // Resolve an existing ancestor as well as the leaf: outputs may not exist yet,
  // and a directory link must not redirect a reports write into curated metadata.
  let current = relativePath(root, value);
  const missing: string[] = [];
  for (;;) {
    try { return path.resolve(await fs.realpath(current), ...missing); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(current) === current) throw error;
      missing.unshift(path.basename(current)); current = path.dirname(current);
    }
  }
}

export async function readConfig(root = libraryRoot()): Promise<{ generated_catalog: string; catalog: string; curriculum_mappings: string; browser_qa_report: string }> {
  const data = await jsonFile(root, 'airs.config.json', true);
  const config = {
    generated_catalog: text(data.generated_catalog, 'metadata/catalog.generated.json'),
    catalog: text(data.catalog, 'metadata/catalog.json'),
    curriculum_mappings: text(data.curriculum_mappings, 'metadata/curriculum-mappings.json'),
    browser_qa_report: text(data.browser_qa_report, 'reports/browser-qa-report.json')
  };
  const actualRoot = await fs.realpath(root);
  const protectedNames = [config.catalog, config.curriculum_mappings, 'airs.config.json'];
  const protectedPaths = new Set((await Promise.all(protectedNames.map((name) => configuredDestination(root, name))))
    .map((filename) => filename.toLowerCase()));
  for (const [key, folder] of [['generated_catalog', 'metadata'], ['browser_qa_report', 'reports']] as const) {
    const value = config[key];
    relativePath(root, value);
    if (!value.startsWith(`${folder}/`) || !value.toLowerCase().endsWith('.json')) {
      throw new HttpError(400, `${key} must be a JSON file inside ${folder}/.`);
    }
    const actual = await configuredDestination(root, value);
    const actualRelative = path.relative(actualRoot, actual);
    if (path.isAbsolute(actualRelative) || actualRelative.split(path.sep)[0].toLowerCase() !== folder) {
      throw new HttpError(400, `${key} must resolve to a file inside ${folder}/.`);
    }
    if (protectedPaths.has(actual.toLowerCase())) {
      throw new HttpError(400, `${key} must be distinct from curated metadata and the configuration file.`);
    }
    protectedPaths.add(actual.toLowerCase());
  }
  return config;
}

export async function hashFile(filename: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(filename)) digest.update(chunk);
  return digest.digest('hex');
}

async function normalizeVersion(root: string, assetId: string, input: Json, verifyFiles: boolean): Promise<AssetVersion> {
  const technical = object(input.technical_validation);
  const browser = object(input.browser_qa);
  const version: AssetVersion = {
    path: text(input.path), variant: text(input.variant, 'unknown'), bytes: Number(input.bytes) || 0,
    sha256: text(input.sha256), mesh_count: Number(input.mesh_count) || 0,
    node_count: Number(input.node_count) || 0, estimated_triangles: Number(input.estimated_triangles) || 0,
    animation_count: Number(input.animation_count) || 0,
    required_extensions: strings(input.required_extensions), external_resource_uris: strings(input.external_resource_uris),
    inspection_errors: strings(input.inspection_errors),
    technical_validation: { ...technical, status: text(technical.status, 'pending') },
    browser_qa: { ...browser, visual_verdict: text(browser.visual_verdict, 'pending') },
    curated_review: object(input.curated_review),
    baseline_comparison: { ...object(input.baseline_comparison), status: text(object(input.baseline_comparison).status, 'pending') },
    review_requirements: object(input.review_requirements), file_state: 'current'
  };
  // Earlier generated catalogs include the detailed evidence path instead of a digest field.
  if (technical.evidence_verified === true && technical.sha256 === undefined) {
    const report = text(technical.report);
    try {
      if (/^reports\/gltf-validation(?:-processed)?\/evidence\//.test(report)) {
        const evidence = object((await jsonFile(root, report))._airs);
        if (evidence.asset_id === assetId && evidence.file === version.path && evidence.bytes === version.bytes) {
          version.technical_validation.sha256 = text(evidence.sha256);
        }
      }
    } catch { /* Missing evidence leaves the selected version ineligible. */ }
  }
  if (browser.identity_check === 'sha256' && browser.sha256 !== version.sha256) {
    version.browser_qa = { visual_verdict: 'pending', reason: 'hash_mismatch' };
  }
  if (verifyFiles) await checkModelFile(root, assetId, version);
  return version;
}

async function checkModelFile(root: string, assetId: string, version: AssetVersion): Promise<void> {
  try {
    if (!modelPath(assetId, version.path)) throw new HttpError(400, 'Version path does not belong to this asset.');
    const filename = await existingPath(root, version.path);
    const [info, digest] = await Promise.all([fs.stat(filename), hashFile(filename)]);
    if (!info.isFile()) throw new Error('Not a model file');
    if (!SHA256.test(version.sha256) || digest !== version.sha256 || info.size !== version.bytes) {
      version.file_state = 'changed';
      version.file_error = 'The file changed after metadata generation. Run ingestion again before selecting or reviewing it.';
      version.technical_validation = { status: 'pending', reason: 'file_changed' };
      version.browser_qa = { visual_verdict: 'pending', reason: 'file_changed' };
    }
  } catch (error) {
    version.file_state = 'missing';
    version.file_error = error instanceof HttpError ? error.message : 'The model file is missing or cannot be read.';
    version.technical_validation = { status: 'pending', reason: 'file_unavailable' };
  }
}

function matchingReview(version: AssetVersion, record: Json): BrowserReview {
  if (version.file_state !== 'current') return { visual_verdict: 'pending', reason: 'file_changed' };
  if (record.sha256 && record.sha256 !== version.sha256) return { visual_verdict: 'pending', reason: 'hash_mismatch' };
  if (record.fileBytes !== undefined && record.fileBytes !== version.bytes) return { visual_verdict: 'pending', reason: 'size_mismatch' };
  const identity = record.sha256 === version.sha256 ? 'sha256' : record.fileBytes === version.bytes ? 'path_and_size' : 'path_only';
  let verdict = text(record.visualVerdict, 'pending');
  if (verdict === 'pass' && (record.loadStatus !== 'rendered' || (identity === 'sha256' && !text(record.reviewer).trim()))) verdict = 'pending';
  return { visual_verdict: verdict, identity_check: identity, load_status: text(record.loadStatus),
    ...(identity === 'sha256' ? { sha256: version.sha256 } : {}),
    reviewer: text(record.reviewer), notes: text(record.notes), recorded_at: text(record.recordedAt),
    ...(identity !== 'sha256' ? { reason: 'legacy_review_not_bound_to_file_hash' } : {}) };
}

export async function loadLibrary(root = libraryRoot(), verifyFiles = true): Promise<LibrarySnapshot> {
  const config = await readConfig(root);
  const [catalog, seed, mappings, reviews] = await Promise.all([
    jsonFile(root, config.generated_catalog), jsonFile(root, config.catalog, true),
    jsonFile(root, config.curriculum_mappings, true), jsonFile(root, config.browser_qa_report, true)
  ]);
  if (!Array.isArray(catalog.assets)) throw new HttpError(503, 'Generated catalog needs an assets array. Run ingestion first.');
  const originalIds = new Set(rows(seed.assets).map((row) => text(row.asset_id)));
  const ids = new Set<string>();
  const assets: Asset[] = [];
  for (const input of rows(catalog.assets)) {
    const id = text(input.asset_id);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(id) || ids.has(id)) throw new HttpError(503, 'Catalog contains a duplicate or invalid asset ID.');
    if (!Array.isArray(input.versions)) throw new HttpError(503, `Catalog versions must be an array for ${id}. Run ingestion again.`);
    ids.add(id);
    const paths = new Set<string>();
    const versions: AssetVersion[] = [];
    for (const row of rows(input.versions)) {
      if (paths.has(text(row.path))) throw new HttpError(503, `Duplicate version path for ${id}.`);
      paths.add(text(row.path));
      versions.push(await normalizeVersion(root, id, row, verifyFiles));
    }
    const context = originalIds.has(id) ? seed : {};
    const candidate = object(input.delivery_candidate);
    const science = object(input.scientific_review);
    const asset: Asset = {
      asset_id: id, title: text(input.title, id), description: text(input.description),
      tags: strings(input.tags), concepts: strings(input.concepts), educational_limitations: text(input.educational_limitations),
      subject: text(input.subject, text(context.subject)), curriculum: text(input.curriculum, text(context.curriculum)),
      grade: String(input.grade ?? context.grade ?? ''), chapter: text(input.chapter, text(context.chapter)),
      source_url: textOrNull(input.source_url), creator: textOrNull(input.creator), license_url: textOrNull(input.license_url),
      reported_source: textOrNull(input.reported_source), reported_license: textOrNull(input.reported_license),
      attribution: textOrNull(input.attribution), license_status: text(input.license_status, 'pending_verification'),
      scientific_review: typeof input.scientific_review === 'string' ? input.scientific_review :
        science.sha256 === candidate.sha256 ? text(science.status, 'pending') : 'pending',
      commercial_use_approved: input.commercial_use_approved === true, publishable: input.publishable === true,
      status: text(input.status, 'draft_pending_approval'), versions,
      delivery_candidate: typeof candidate.path === 'string' ? { path: candidate.path, variant: text(candidate.variant), sha256: text(candidate.sha256) } : null,
      eligibility: { ready_for_publication: object(input.eligibility).ready_for_publication === true,
        blockers: strings(object(input.eligibility).blockers),
        selected_path: text(object(input.eligibility).selected_path),
        selected_sha256: text(object(input.eligibility).selected_sha256) }, metadata_issues: strings(input.metadata_issues)
    };
    for (const version of versions) {
      const matching = rows(reviews.records).filter((row) => row.id === id && row.path === version.path);
      if (matching.length > 1) throw new HttpError(503, `Duplicate active browser reviews for ${version.path}.`);
      const record = matching[0];
      if (!record) continue;
      version.browser_qa = matchingReview(version, record);
      const baseline = object(record.baseline);
      const baselineVersion = versions.find((v) => v.path === baseline.path && v.path !== version.path && ['raw', 'repaired'].includes(v.variant));
      version.baseline_comparison = version.variant === 'raw' ? { status: 'not_applicable' } :
        version.browser_qa.identity_check === 'sha256' && version.browser_qa.visual_verdict === 'pass' &&
        baseline.visualVerdict === 'pass' && baselineVersion?.file_state === 'current' &&
        baseline.sha256 === baselineVersion.sha256 && !isRejected(baselineVersion) ?
          { status: 'pass', identity_check: 'sha256', path: baselineVersion.path, sha256: baselineVersion.sha256 } :
          { status: 'pending', reason: 'current_baseline_comparison_required' };
    }
    assets.push(asset);
  }
  const segmentIds = new Set<string>();
  const context = { curriculum: text(mappings.curriculum), subject: text(mappings.subject),
    grade: String(mappings.grade ?? ''), chapter: text(mappings.chapter) };
  const segments: Segment[] = rows(mappings.segments).map((input) => {
    const draftId = text(input.draft_segment_id, text(input.segment_id));
    const airsId = textOrNull(input.airs_segment_id);
    const key = airsId || draftId;
    const aliases = [...new Set([draftId, airsId].filter((id): id is string => Boolean(id)))];
    if (!key || aliases.some((id) => segmentIds.has(id))) throw new HttpError(503, 'Curriculum mappings contain a missing or duplicate segment ID.');
    aliases.forEach((id) => segmentIds.add(id));
    const segmentContext = ('curriculum' in input || 'subject' in input || 'grade' in input || 'chapter' in input)
      ? { curriculum: text(input.curriculum, context.curriculum), subject: text(input.subject, context.subject),
          grade: typeof input.grade === 'number' ? String(input.grade) : text(input.grade, context.grade),
          chapter: text(input.chapter, context.chapter) }
      : undefined;
    return { draft_segment_id: draftId, airs_segment_id: airsId, title: text(input.title, key),
      review_status: text(input.review_status, 'pending'), coverage_note: textOrNull(input.coverage_note),
      ...(input.coverage_gap === 'missing_acquisition' || input.coverage_gap === 'no_suitable_asset'
        ? { coverage_gap: input.coverage_gap } : {}),
      ...(segmentContext ? { context: segmentContext } : {}),
      asset_mappings: rows(input.asset_mappings).map((row) => ({ asset_id: text(row.asset_id),
        relevance: text(row.relevance, 'supporting'), rationale: text(row.rationale),
        ...(typeof row.review_status === 'string' ? { review_status: row.review_status } : {}) })) };
  });
  return { schema_version: 1, generated_at: textOrNull(catalog.generated_at), loaded_at: new Date().toISOString(), assets, segments,
    context, warnings: strings(catalog.report_warnings) };
}

export function lookupVersion(snapshot: LibrarySnapshot, assetId: string, versionPath: string): { asset: Asset; version: AssetVersion } {
  const asset = snapshot.assets.find((row) => row.asset_id === assetId);
  const version = asset?.versions.find((row) => row.path === versionPath);
  if (!asset || !version) throw new HttpError(404, 'This model version is not in the current catalog.');
  if (version.file_state !== 'current') throw new HttpError(409, version.file_error || 'Model is unavailable. Run ingestion again.');
  return { asset, version };
}

function assertSelfContained(buffer: Buffer): void {
  try {
    if (buffer.length < 20 || buffer.toString('ascii', 0, 4) !== 'glTF' || buffer.readUInt32LE(4) !== 2 ||
        buffer.readUInt32LE(8) !== buffer.length || buffer.readUInt32LE(16) !== 0x4e4f534a) throw new Error('Invalid GLB');
    const length = buffer.readUInt32LE(12);
    if (length > 64 * 1024 * 1024 || 20 + length > buffer.length || length % 4) throw new Error('Invalid GLB JSON');
    const gltf = object(JSON.parse(buffer.toString('utf8', 20, 20 + length)));
    for (const row of [...rows(gltf.buffers), ...rows(gltf.images)]) {
      if (typeof row.uri === 'string' && !row.uri.startsWith('data:')) {
        throw new HttpError(422, 'External model resources are blocked. Ingest a self-contained GLB.');
      }
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(422, 'This file is not a readable GLB 2 model. Check the technical validation report.');
  }
}

export async function readModel(assetId: string, versionPath: string, expectedHash: string, root = libraryRoot()): Promise<Buffer> {
  if (!SHA256.test(expectedHash)) throw new HttpError(400, 'A model SHA-256 is required.');
  const snapshot = await loadLibrary(root, false);
  const { version } = lookupVersion(snapshot, assetId, versionPath);
  return readVerifiedModel(root, assetId, version, expectedHash);
}

export function parseMode(value: unknown): LibraryMode {
  if (value === 'published' || value === 'draft') return value;
  throw new HttpError(400, 'Choose the Draft or Published workspace.');
}

async function verifyBaseline(root: string, asset: Asset, version: AssetVersion): Promise<void> {
  const baseline = asset.versions.find((row) => row.path === version.baseline_comparison?.path);
  if (version.variant !== 'raw' && baseline) await checkModelFile(root, asset.asset_id, baseline);
}

export async function discover(context: DiscoveryContext, mode: LibraryMode, root = libraryRoot()): Promise<DiscoveryResult> {
  const snapshot = await loadLibrary(root, false);
  const scope = resolveSubjectScope(snapshot, context, mode);
  if (!scope) return { subject: null, suggestions: [], remaining: [],
    empty: { heading: 'Choose a valid subject', details: ['Select a curriculum topic or a subject for your custom topic.'] } };
  const scoped = snapshot.assets.filter((asset) => scope.assetIds.has(asset.asset_id));
  // Bound open streams for large subjects. Check the original only when explaining a hold.
  const concurrentFiles = 8;
  for (let offset = 0; offset < scoped.length; offset += concurrentFiles) {
    await Promise.all(scoped.slice(offset, offset + concurrentFiles).map(async (asset) => {
      const version = asset.versions.find((row) => row.path === asset.delivery_candidate?.path) ??
        asset.versions.find((row) => row.variant === 'raw');
      if (!version) return;
      await checkModelFile(root, asset.asset_id, version);
      if (asset.status === 'published') await verifyBaseline(root, asset, version);
    }));
  }
  const eligible = scoped.filter((asset) => candidateFor(asset) && (mode === 'draft' || isPublished(asset)));
  const suggestions = recommend(eligible, snapshot.segments, context, mode);
  const suggestedIds = new Set(suggestions.map(({ asset }) => asset.asset_id));
  const teacherAsset = (asset: Asset): Asset => ({ ...asset, publishable: isPublished(asset), versions: [candidateFor(asset)!] });
  // Held records can inform the empty state, but are not returned as teacher cards.
  const diagnostics = mode === 'published' && scope.segment
    ? snapshot.assets.filter((asset) => scope.segment?.asset_mappings.some((mapping) => mapping.asset_id === asset.asset_id))
    : scoped;
  return { subject: scope.subject,
    suggestions: suggestions.map((item) => ({ ...item, asset: teacherAsset(item.asset) })),
    remaining: eligible.filter((asset) => !suggestedIds.has(asset.asset_id))
      .sort((a, b) => a.title.localeCompare(b.title) || a.asset_id.localeCompare(b.asset_id)).map(teacherAsset),
    empty: suggestions.length ? null : explainEmptyRecommendations(diagnostics, scope.segment, context.text, mode) };
}

async function selectedForLesson(snapshot: LibrarySnapshot, row: Json, context: DiscoveryContext, mode: LibraryMode, root: string) {
  const { asset, version } = lookupVersion(snapshot, text(row.asset_id), text(row.path));
  const { version: selected, error } = resolveCandidate(asset);
  if (error) throw new HttpError(409, error);
  if (row.sha256 !== version.sha256 || selected !== version) {
    throw new HttpError(409, 'The requested version is stale or is no longer selected. Refresh the library.');
  }
  if (mode === 'published') {
    await verifyBaseline(root, asset, version);
    if (!isPublished(asset)) throw new HttpError(409, 'An unpublished asset is unavailable in Published mode.');
  }
  const scope = resolveSubjectScope(snapshot, context, mode);
  if (!scope) throw new HttpError(400, 'Choose a valid lesson subject or curriculum topic.');
  if (!scope.assetIds.has(asset.asset_id)) throw new HttpError(409, 'This model has no eligible mapping to the lesson subject.');
  return { asset, version, scope };
}

export async function readSelectedModel(input: Json, context: DiscoveryContext, mode: LibraryMode, root = libraryRoot()) {
  const snapshot = await loadLibrary(root, false);
  const { asset, version } = await selectedForLesson(snapshot, input, context, mode, root);
  return readVerifiedModel(root, asset.asset_id, version, version.sha256);
}

async function readVerifiedModel(root: string, assetId: string, version: AssetVersion, expectedHash: string): Promise<Buffer> {
  if (!modelPath(assetId, version.path)) throw new HttpError(400, 'Version path does not belong to this asset.');
  if (version.sha256 !== expectedHash) throw new HttpError(409, 'Model selection is stale. Refresh the library.');
  let buffer: Buffer;
  try {
    buffer = await fs.readFile(await existingPath(root, version.path));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(409, 'The model file is unavailable. Restore it or run ingestion again.');
  }
  if (buffer.length !== version.bytes || createHash('sha256').update(buffer).digest('hex') !== expectedHash) {
    throw new HttpError(409, 'The model file changed. Run ingestion again.');
  }
  assertSelfContained(buffer);
  return buffer;
}

async function ensureWriteParent(root: string, relative: string): Promise<string> {
  const filename = relativePath(root, relative);
  await fs.mkdir(path.dirname(filename), { recursive: true });
  // Check the real parent after mkdir so a directory symlink cannot redirect a write.
  const actualRoot = await fs.realpath(root);
  const actualParent = await fs.realpath(path.dirname(filename));
  const rel = path.relative(actualRoot, actualParent);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new HttpError(400, 'Write directory is outside the library.');
  return filename;
}

async function atomicJson(filename: string, data: unknown): Promise<void> {
  const temp = `${filename}.${randomUUID()}.tmp`;
  try { await fs.writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx' }); await fs.rename(temp, filename); }
  finally { await fs.rm(temp, { force: true }); }
}

export async function saveReview(input: Json, root = libraryRoot()): Promise<Json> {
  const config = await readConfig(root);
  const snapshot = await loadLibrary(root);
  const { asset, version } = lookupVersion(snapshot, text(input.id), text(input.path));
  if (input.sha256 !== version.sha256 || input.fileBytes !== version.bytes) throw new HttpError(409, 'The displayed model is stale. Reload it before reviewing.');
  if (!['pass', 'review', 'fail'].includes(text(input.visualVerdict))) throw new HttpError(400, 'Choose a visual review result.');
  const reviewer = text(input.reviewer).trim();
  const notes = text(input.notes).trim();
  if (!reviewer || reviewer.length > 160 || notes.length > 4000) throw new HttpError(400, 'Enter a reviewer name (up to 160 characters) and notes up to 4,000 characters.');
  if (!['rendered', 'failed'].includes(text(input.loadStatus))) throw new HttpError(400, 'Load the model before reviewing it.');
  if (input.visualVerdict === 'pass' && input.loadStatus !== 'rendered') throw new HttpError(400, 'A model that did not render cannot pass visual review.');
  if (input.visualVerdict === 'pass' && isRejected(version)) throw new HttpError(409, 'This version has a recorded rejection. Preserve it and review a corrected version; do not overwrite its rejection.');
  let baseline: Json | undefined;
  if (input.visualVerdict === 'pass' && version.variant !== 'raw') {
    const requested = object(input.baseline);
    const baselineVersion = asset.versions.find((v) => v.path === requested.path && v.path !== version.path && ['raw', 'repaired'].includes(v.variant));
    if (!baselineVersion || baselineVersion.file_state !== 'current' || isRejected(baselineVersion) ||
        requested.sha256 !== baselineVersion.sha256 || requested.visualVerdict !== 'pass') {
      throw new HttpError(400, 'Compare this processed version with a current original or repaired baseline and confirm the comparison.');
    }
    baseline = { path: baselineVersion.path, sha256: baselineVersion.sha256, visualVerdict: 'pass' };
  }
  const record: Json = { id: asset.asset_id, title: asset.title, variant: version.variant, path: version.path,
    sha256: version.sha256, fileBytes: version.bytes, loadStatus: input.loadStatus, visualVerdict: input.visualVerdict,
    reviewer, notes, recordedAt: new Date().toISOString(), ...(baseline ? { baseline } : {}) };
  for (const key of ['loadAndFirstRenderMs', 'drawCalls', 'renderedTriangles']) {
    if (typeof input[key] === 'number' && Number.isFinite(input[key]) && input[key] >= 0) record[key] = input[key];
  }
  if (typeof input.threeRevision === 'string') record.threeRevision = input.threeRevision.slice(0, 30);
  if (typeof input.userAgent === 'string') record.userAgent = input.userAgent.slice(0, 500);
  const report = await ensureWriteParent(root, config.browser_qa_report);
  let lock;
  try { lock = await fs.open(`${report}.lock`, 'wx'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new HttpError(409, 'Another review is being saved. Try again.');
    throw error;
  }
  try {
    // Recheck exact bytes immediately before persisting an approval.
    if (await hashFile(await existingPath(root, version.path)) !== version.sha256) throw new HttpError(409, 'The model changed while the review was being saved.');
    if (baseline && await hashFile(await existingPath(root, text(baseline.path))) !== baseline.sha256) throw new HttpError(409, 'The baseline changed while the review was being saved.');
    const previous = await jsonFile(root, config.browser_qa_report, true);
    if (Object.keys(previous).length) {
      const folder = `${path.posix.dirname(config.browser_qa_report)}/browser-qa-history`;
      const archived = await ensureWriteParent(root, `${folder}/${Date.now()}-${randomUUID()}.json`);
      await atomicJson(archived, previous);
    }
    const records = rows(previous.records).filter((row) => row.path !== version.path);
    records.push(record);
    await atomicJson(report, { ...previous, schema_version: 2, generatedAt: new Date().toISOString(),
      scope: 'Human visual reviews of exact local GLB bytes. Scientific, license and publication approvals are separate.', records });
    return { saved: true, record, report_path: config.browser_qa_report };
  } finally { await lock.close(); await fs.rm(`${report}.lock`, { force: true }); }
}

export async function exportSelection(input: Json, root = libraryRoot()): Promise<Json> {
  const mode = parseMode(input.mode ?? 'draft');
  if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > 100) throw new HttpError(400, 'Select between 1 and 100 lesson models.');
  const snapshot = await loadLibrary(root, false);
  const seen = new Set<string>();
  const items = [];
  for (const row of rows(input.items)) {
    if (typeof row.asset_id !== 'string' || typeof row.path !== 'string' || !SHA256.test(text(row.sha256)) ||
        (row.segment_id !== null && typeof row.segment_id !== 'string') ||
        (row.subject !== undefined && typeof row.subject !== 'string')) throw new HttpError(400, 'Malformed lesson model selection.');
    const segmentId = textOrNull(row.segment_id);
    const topicText = text(row.topic_text).trim();
    if ((!segmentId && !topicText) || topicText.length > 2000) throw new HttpError(400, 'Choose an existing topic segment or describe the lesson topic.');
    const { asset, version, scope } = await selectedForLesson(snapshot, row, { segmentId, subject: text(row.subject), text: topicText }, mode, root);
    const { segment, subject } = scope;
    if (mode === 'published' && !allowsPublishedInsertion(segment, asset.asset_id)) {
      throw new HttpError(409, 'This model needs an approved mapping to the selected topic before production insertion.');
    }
    const key = JSON.stringify([asset.asset_id, segment?.draft_segment_id || segment?.airs_segment_id || null, subject, segment ? '' : topicText]);
    if (seen.has(key)) throw new HttpError(400, 'A model was selected twice for the same topic.');
    seen.add(key);
    await readVerifiedModel(root, asset.asset_id, version, version.sha256);
    items.push({ asset_id: asset.asset_id, title: asset.title, local_path: version.path, variant: version.variant,
      sha256: version.sha256, bytes: version.bytes, airs_segment_id: segment?.airs_segment_id ?? null,
      draft_segment_id: segment?.draft_segment_id ?? null, topic_text: segment?.title ?? topicText, subject,
      license_status: asset.license_status, scientific_review: asset.scientific_review,
      attribution: asset.attribution, publication_status: asset.status });
  }
  const exportId = randomUUID();
  const result = { schema_version: 1, export_id: exportId, exported_at: new Date().toISOString(), mode,
    purpose: mode === 'draft' ? 'Local lesson planning with unpublished assets; not authorized for student delivery.' : 'Published asset selection for AIRS integration.',
    publication_authorized: mode === 'published', items };
  const filename = await ensureWriteParent(root, `reports/lesson-selections/${exportId}.json`);
  await atomicJson(filename, result);
  return result;
}
