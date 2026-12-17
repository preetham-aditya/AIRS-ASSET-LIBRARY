export interface Delivery {
  asset_id: string; version_id: string; sha256: string; bytes: number;
  storage_bucket: 'airs-models'; storage_path: string; attribution: string; license_code: string;
}
export interface CatalogAsset {
  asset_id: string; title: string; description: string; tags: string[]; concepts: string[];
  educational_limitations: string; version_id: string; sha256: string; bytes: number; total_count: number;
}
export interface Recommendation {
  asset_id: string; title: string; version_id: string; sha256: string;
  relevance: 'primary' | 'supporting'; rationale: string;
}
export function createTeacherAssetClient(options: {
  url: string; publishableKey: string; accessToken: string; fetchImpl?: typeof fetch;
}): {
  list(filters: {segmentId: string; query?: string; tag?: string | null; excludeAssetIds?: string[]; limit?: number; offset?: number}): Promise<CatalogAsset[]>;
  recommend(segmentId: string, limit?: number): Promise<Recommendation[]>;
  signedDelivery(assetId: string, segmentId: string, expiresIn?: number): Promise<Delivery & {signedUrl: string; expiresIn: number}>;
};
