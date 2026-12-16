import type { Asset, AssetVersion, LibraryMode, Recommendation, Segment } from './types';

const rejectedStatuses = new Set(['rejected', 'fail', 'failed']);

export function isRejected(version: AssetVersion): boolean {
  const curated = version.curated_review?.visual_review;
  const verdict = typeof curated === 'string' ? curated : curated?.status;
  return rejectedStatuses.has(verdict ?? '') || rejectedStatuses.has(version.browser_qa.visual_verdict);
}

export function isTechnicallyUsable(version: AssetVersion): boolean {
  return version.file_state === 'current' && version.inspection_errors.length === 0 &&
    version.external_resource_uris.length === 0 && !isRejected(version) &&
    version.technical_validation.status === 'passed' &&
    version.technical_validation.identity_check === 'sha256' &&
    version.technical_validation.evidence_verified === true &&
    version.technical_validation.errors === 0 &&
    !version.technical_validation.truncated && (version.technical_validation.warnings ?? 0) === 0;
}

export function candidateFor(asset: Asset): AssetVersion | undefined {
  // A smaller file is never an implicit replacement for a reviewed selection.
  const version = asset.versions.find((v) => v.path === asset.delivery_candidate?.path);
  return version && isTechnicallyUsable(version) ? version : undefined;
}

export function isPublished(asset: Asset): boolean {
  const v = candidateFor(asset);
  return Boolean(asset.status === 'published' && asset.publishable === true &&
    asset.eligibility?.ready_for_publication === true && asset.eligibility.blockers.length === 0 &&
    asset.eligibility.selected_path === v?.path && asset.eligibility.selected_sha256 === v?.sha256 &&
    asset.commercial_use_approved === true && asset.license_status === 'verified' &&
    asset.scientific_review === 'approved' && v && v.browser_qa.visual_verdict === 'pass' &&
    v.browser_qa.identity_check === 'sha256' && v.browser_qa.load_status === 'rendered' &&
    (v.variant === 'raw' || (v.baseline_comparison?.status === 'pass' &&
      v.baseline_comparison.identity_check === 'sha256')));
}

export function eligibleAssets(assets: Asset[], mode: LibraryMode): Asset[] {
  return assets.filter((a) => candidateFor(a) && (mode === 'draft' || isPublished(a)));
}

export function segmentKey(segment: Segment): string {
  return segment.airs_segment_id || segment.draft_segment_id;
}

export function findSegment(segments: Segment[], key: string | null): Segment | undefined {
  return key ? segments.find((s) => segmentKey(s) === key || s.draft_segment_id === key) : undefined;
}

const stopWords = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'for', 'from', 'how', 'in', 'into',
  'is', 'it', 'its', 'of', 'on', 'or', 'that', 'the', 'their', 'this', 'to', 'with', 'what',
  'model', 'models', 'topic', 'segment', 'chapter', 'show', 'showing', 'explain', 'study', '3d']);

export function tokens(value: string): string[] {
  return [...new Set(value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])]
    .filter((word) => word.length > 2 && !stopWords.has(word));
}

function keywordScore(asset: Asset, query: string): { score: number; matches: string[] } {
  const words = tokens(query);
  const title = new Set(tokens(asset.title));
  const concepts = new Set(tokens([...asset.tags, ...asset.concepts].join(' ')));
  const description = new Set(tokens(asset.description));
  const matches = words.filter((word) => title.has(word) || concepts.has(word));
  if (!matches.length) return { score: 0, matches: [] };
  const score = words.reduce((total, word) => total +
    (title.has(word) ? 8 : concepts.has(word) ? 4 : description.has(word) ? 1 : 0), 0);
  return { score, matches };
}

export function recommend(assets: Asset[], segments: Segment[], context: {
  segmentId: string | null; text: string;
}, mode: LibraryMode = 'draft'): Recommendation[] {
  const candidates = eligibleAssets(assets, mode);
  const selected = findSegment(segments, context.segmentId);
  if (selected) {
    if (mode === 'published' && (selected.review_status !== 'approved' || !selected.airs_segment_id)) return [];
    // An explicitly unmapped segment is a curriculum gap, never a reason to force a nearby model.
    return candidates.flatMap((asset) => {
      const mappings = selected.asset_mappings.filter((mapping) => mapping.asset_id === asset.asset_id &&
        (mode === 'draft' || mapping.review_status === 'approved'));
      if (!mappings.length) return [];
      const mapping = mappings.sort((a, b) =>
        (b.relevance === 'primary' ? 100 : 60) - (a.relevance === 'primary' ? 100 : 60))[0];
      return [{ asset, version: candidateFor(asset)!, score: mapping.relevance === 'primary' ? 100 : 60,
        reason: mapping.rationale || `${mapping.relevance} model for ${selected.title}`,
        basis: 'mapping' as const, mappingStatus: selected.review_status }];
    }).sort((a, b) => b.score - a.score || a.asset.title.localeCompare(b.asset.title));
  }
  if (mode === 'published') return []; // Published suggestions require an approved lesson mapping.
  return candidates.flatMap((asset) => {
    const result = keywordScore(asset, context.text);
    return result.score ? [{ asset, version: candidateFor(asset)!, score: result.score,
      reason: `Matches ${result.matches.map((word) => `“${word}”`).join(', ')} in the title or concept tags.`,
      basis: 'keywords' as const }] : [];
  }).sort((a, b) => b.score - a.score || a.asset.title.localeCompare(b.asset.title));
}

const reviewReasons = {
  unavailable: { heading: 'Mapped model unavailable', detail: 'A linked catalog record or local model file is unavailable.' },
  failed: { heading: 'Model validation failed', detail: 'A mapped local model failed validation. Inspect the original and any corrective versions in Visual review.' },
  technical: { heading: 'Technical review needed', detail: 'A mapped local model needs current passing validation evidence. Inspect its version in Visual review.' },
  selection: { heading: 'Delivery version needs review', detail: 'A mapped local model needs an eligible delivery version. Inspect the available versions in Visual review.' },
};

function draftHold(asset: Asset | undefined): keyof typeof reviewReasons {
  if (!asset) return 'unavailable';
  const version = asset.versions.find((row) => row.path === asset.delivery_candidate?.path) ??
    asset.versions.find((row) => row.variant === 'raw' && row.file_state !== 'missing') ??
    asset.versions.find((row) => row.file_state !== 'missing');
  if (!version || version.file_state === 'missing') return 'unavailable';
  if (isRejected(version)) return 'selection';
  if (version.technical_validation.status === 'failed' || version.technical_validation.status === 'validation_failed' ||
      (version.technical_validation.errors ?? 0) > 0) return 'failed';
  return isTechnicallyUsable(version) ? 'selection' : 'technical';
}

export function explainEmptyRecommendations(assets: Asset[], segment: Segment | undefined, text: string, mode: LibraryMode) {
  const note = segment?.coverage_note ? [segment.coverage_note] : [];
  if (!segment) {
    if (mode === 'published') return { heading: 'Choose a curriculum topic', details: ['Published suggestions require an approved curriculum mapping.'] };
    return text.trim() ? { heading: 'No keyword match', details: ['No eligible model matched the title or concept tags in this search.'] } :
      { heading: 'Describe a topic', details: ['Enter a topic description to search model titles and concept tags.'] };
  }
  if (!segment.asset_mappings.length) {
    if (segment.coverage_gap === 'missing_acquisition') return { heading: 'Acquisition pending', details: note.length ? note : ['A model identified for this topic still needs to be acquired.'] };
    if (segment.coverage_gap === 'no_suitable_asset') return { heading: 'No suitable model identified', details: note.length ? note : ['This topic has no suitable model for its learning objective.'] };
    return { heading: 'Curriculum mapping needed', details: ['This topic has no explicit model link.', ...note] };
  }
  const byId = new Map(assets.map((asset) => [asset.asset_id, asset]));
  const mapped = segment.asset_mappings.map((mapping) => ({ mapping, asset: byId.get(mapping.asset_id) }));
  if (mode === 'published') {
    const publishedLinks = mapped.filter(({ asset }) => asset && isPublished(asset));
    const mappingPending = !segment.airs_segment_id || segment.review_status !== 'approved' ||
      !publishedLinks.some(({ mapping }) => mapping.review_status === 'approved');
    return { heading: 'Publication pending', details: [
      ...(!publishedLinks.length ? ['A mapped model still needs production approval.'] : []),
      ...(mappingPending ? ['This topic needs an approved curriculum link to a published model.'] : []),
    ] };
  }
  const holds = [...new Set(mapped.map(({ asset }) => draftHold(asset)))];
  return { heading: holds.length === 1 ? reviewReasons[holds[0]].heading : 'Mapped models need review',
    details: [...holds.map((hold) => reviewReasons[hold].detail), ...note] };
}

export function filterAssets(assets: Asset[], filters: { search: string; subject: string; variant: string }): Asset[] {
  const query = tokens(filters.search);
  return assets.filter((asset) => {
    if (filters.subject && asset.subject !== filters.subject) return false;
    if (filters.variant && candidateFor(asset)?.variant !== filters.variant) return false;
    const haystack = new Set(tokens([asset.asset_id, asset.title, asset.description,
      ...asset.tags, ...asset.concepts].join(' ')));
    return query.every((word) => [...haystack].some((entry) => entry.startsWith(word))) || (filters.search.trim().length > 0 &&
      asset.asset_id.toLowerCase().includes(filters.search.trim().toLowerCase()));
  });
}

export function baselineFor(asset: Asset, version: AssetVersion): AssetVersion | undefined {
  const choices = asset.versions.filter((v) => v.path !== version.path && v.file_state === 'current' &&
    !isRejected(v) && ['raw', 'repaired'].includes(v.variant));
  if (version.variant !== 'repaired') {
    const repaired = choices.find((v) => v.variant === 'repaired' && isTechnicallyUsable(v));
    if (repaired) return repaired;
  }
  return choices.find((v) => v.variant === 'raw') ?? choices[0];
}

export function reviewLabel(version: AssetVersion): string {
  if (isRejected(version)) return 'Rejected';
  if (version.file_state !== 'current') return version.file_state === 'changed' ? 'File changed' : 'File missing';
  if (version.technical_validation.status !== 'passed' || version.technical_validation.evidence_verified !== true) return 'Technical review needed';
  if (version.browser_qa.visual_verdict === 'pass' && version.browser_qa.identity_check === 'sha256') return 'Visual pass';
  if (version.browser_qa.visual_verdict === 'pass' || version.browser_qa.reported_visual_verdict === 'pass') return 'Earlier visual pass · recheck';
  if (version.browser_qa.visual_verdict === 'review') return 'Needs visual review';
  return 'Visual review pending';
}
