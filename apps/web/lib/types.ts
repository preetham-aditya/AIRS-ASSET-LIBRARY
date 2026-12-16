export type LibraryMode = 'draft' | 'published';
export type Verdict = 'pass' | 'review' | 'fail' | 'pending';

export interface TechnicalValidation {
  status: string;
  sha256?: string;
  identity_check?: string;
  evidence_verified?: boolean;
  errors?: number;
  warnings?: number;
  infos?: number;
  hints?: number;
  truncated?: boolean;
  reason?: string;
  extension_validation_limited?: boolean;
}

export interface BrowserReview {
  visual_verdict: string;
  sha256?: string;
  reported_visual_verdict?: string;
  identity_check?: string;
  load_status?: string;
  recorded_at?: string;
  reviewer?: string;
  notes?: string;
  reason?: string;
}

export interface BaselineComparison {
  status: string;
  identity_check?: string;
  path?: string;
  sha256?: string;
  reason?: string;
}

export interface AssetVersion {
  path: string;
  variant: string;
  bytes: number;
  sha256: string;
  mesh_count?: number;
  node_count?: number;
  estimated_triangles?: number;
  animation_count?: number;
  required_extensions: string[];
  external_resource_uris: string[];
  inspection_errors: string[];
  technical_validation: TechnicalValidation;
  browser_qa: BrowserReview;
  baseline_comparison?: BaselineComparison;
  curated_review?: { visual_review?: string | { status?: string }; notes?: string };
  review_requirements?: { technical?: boolean; visual?: boolean; baseline?: boolean };
  file_state: 'current' | 'changed' | 'missing';
  file_error?: string;
}

export interface Asset {
  asset_id: string;
  title: string;
  description: string;
  tags: string[];
  concepts: string[];
  educational_limitations: string;
  subject: string;
  curriculum: string;
  grade: string;
  chapter: string;
  source_url: string | null;
  creator: string | null;
  license_url: string | null;
  reported_source: string | null;
  reported_license: string | null;
  attribution: string | null;
  license_status: string;
  scientific_review: string;
  commercial_use_approved: boolean;
  publishable: boolean;
  status: string;
  versions: AssetVersion[];
  delivery_candidate: { path: string; variant?: string; sha256?: string } | null;
  eligibility?: { ready_for_publication: boolean; blockers: string[]; selected_path?: string; selected_sha256?: string };
  metadata_issues: string[];
}

export interface AssetMapping {
  asset_id: string;
  relevance: string;
  rationale: string;
  review_status?: string;
}

export interface Segment {
  draft_segment_id: string;
  airs_segment_id: string | null;
  title: string;
  review_status: string;
  asset_mappings: AssetMapping[];
  coverage_note: string | null;
  coverage_gap?: 'missing_acquisition' | 'no_suitable_asset';
  context?: LibrarySnapshot['context'];
}

export interface LibrarySnapshot {
  schema_version: 1;
  generated_at: string | null;
  loaded_at: string;
  assets: Asset[];
  segments: Segment[];
  context: { curriculum: string; subject: string; grade: string; chapter: string };
  warnings: string[];
}

export interface Recommendation {
  asset: Asset;
  version: AssetVersion;
  score: number;
  reason: string;
  basis: 'mapping' | 'keywords';
  mappingStatus?: string;
}

export interface DiscoveryContext {
  segmentId: string | null;
  subject?: string;
  text: string;
}

export interface DiscoveryResult {
  subject: string | null;
  suggestions: Recommendation[];
  remaining: Asset[];
  empty: { heading: string; details: string[] } | null;
}

export interface ModelEvidence {
  path: string;
  sha256: string;
  fileBytes: number;
  loadStatus: 'rendered' | 'failed';
  loadAndFirstRenderMs?: number;
  drawCalls?: number;
  renderedTriangles?: number;
  geometry?: { meshes: number; meshNodes: number; declaredTriangles: number; animations: number };
  viewport?: { width: number; height: number; pixelRatio: number };
  threeRevision?: string;
  error?: string;
}

export interface LessonItem {
  asset_id: string;
  path: string;
  sha256: string;
  segment_id: string | null;
  topic_text: string;
  subject?: string;
}
