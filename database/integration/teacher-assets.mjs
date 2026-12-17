/**
 * Server-side adapter for a Next.js Route Handler/Server Action.
 * Pass the VERIFIED current Supabase user's access token from AIRS auth.
 * No service credential, arbitrary storage path, or client-supplied user ID.
 * Dependencies: Node 22+ built-in fetch. Never log returned signed URLs.
 */
function jwtClaims(token) {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()); }
  catch { return {}; }
}

function requireSegment(segmentId) {
  if (typeof segmentId !== 'string' || !segmentId.trim()) {
    throw new Error('An exact AIRS segment ID from the authorized lesson is required');
  }
}

export function createTeacherAssetClient({ url, publishableKey, accessToken, fetchImpl = fetch }) {
  if (typeof window !== 'undefined') throw new Error('Use this adapter on the server');
  const origin = new URL(url);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') {
    throw new Error('Expected an HTTPS Supabase project origin');
  }
  const publicKey = typeof publishableKey === 'string' &&
    (publishableKey.startsWith('sb_publishable_') || jwtClaims(publishableKey).role === 'anon');
  if (!publicKey) throw new Error('Teacher retrieval requires a publishable key, never a server secret');
  // This only catches accidental use of a service key. Supabase verifies the JWT.
  if (typeof accessToken !== 'string' || jwtClaims(accessToken).role !== 'authenticated') {
    throw new Error('A current authenticated user access token is required');
  }
  const base = origin.origin;
  const headers = { apikey: publishableKey, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
  async function request(path, body, extraHeaders = {}) {
    const response = await fetchImpl(base + path, {
      method: 'POST', headers: { ...headers, ...extraHeaders }, body: JSON.stringify(body),
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Asset service request failed (${response.status})`);
    return response.json();
  }
  async function rpc(name, body) {
    const result = await request(`/rest/v1/rpc/${name}`, body, { 'Content-Profile': 'airs_asset_library' });
    if (!Array.isArray(result)) throw new Error('Unexpected asset service response');
    return result;
  }
  return {
    list({ segmentId, query = '', tag = null, excludeAssetIds = [], limit = 24, offset = 0 } = {}) {
      requireSegment(segmentId);
      if (typeof query !== 'string' || (tag !== null && typeof tag !== 'string') ||
          !Array.isArray(excludeAssetIds) || excludeAssetIds.length > 100 ||
          excludeAssetIds.some((id) => typeof id !== 'string') ||
          !Number.isInteger(limit) || !Number.isInteger(offset) || limit < 1 || limit > 100 || offset < 0) {
        throw new Error('Invalid catalog filter or pagination');
      }
      return rpc('list_lesson_models', { p_airs_segment_id: segmentId, p_query: query, p_tag: tag,
        p_exclude_asset_ids: excludeAssetIds, p_limit: limit, p_offset: offset });
    },
    recommend(segmentId, limit = 12) {
      requireSegment(segmentId);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error('A valid recommendation limit is required');
      }
      return rpc('recommend_lesson_models', { p_airs_segment_id: segmentId, p_limit: limit });
    },
    async signedDelivery(assetId, segmentId, expiresIn = 60) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(assetId) || !Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 300) {
        throw new Error('Invalid asset ID or expiry (1–300 seconds)');
      }
      requireSegment(segmentId);
      const matches = await rpc('get_lesson_delivery', { p_airs_segment_id: segmentId, p_asset_id: assetId });
      if (matches.length !== 1) throw new Error('Model unavailable or not approved for this user');
      const delivery = matches[0];
      if (delivery.asset_id !== assetId || !/^[0-9a-f]{64}$/.test(delivery.sha256) ||
          delivery.storage_bucket !== 'airs-models' ||
          delivery.storage_path !== `${assetId}/${delivery.sha256}/model.glb`) {
        throw new Error('Unexpected delivery identity');
      }
      const result = await request(`/storage/v1/object/sign/airs-models/${delivery.storage_path}`, { expiresIn });
      const value = result.signedURL || result.signedUrl;
      if (typeof value !== 'string') throw new Error('Storage did not return a signed URL');
      const signed = new URL(value.startsWith('/object/sign/') ? `/storage/v1${value}` : value, base);
      if (signed.origin !== base || signed.pathname !== `/storage/v1/object/sign/airs-models/${delivery.storage_path}`) {
        throw new Error('Unexpected signed URL destination');
      }
      return { ...delivery, signedUrl: signed.href, expiresIn };
    },
  };
}
