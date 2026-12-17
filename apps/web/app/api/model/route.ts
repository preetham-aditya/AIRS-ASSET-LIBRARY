import { parseMode, readModel, readSelectedModel } from '../../../lib/local-store';
import { assertLocalRequest, errorResponse } from '../../../lib/request-security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    assertLocalRequest(request);
    const params = new URL(request.url).searchParams;
    const hash = params.get('sha256') || '';
    const assetId = params.get('asset_id') || '';
    const path = params.get('path') || '';
    const buffer = params.get('view') === 'review'
      ? await readModel(assetId, path, hash)
      : await readSelectedModel({ asset_id: assetId, path, sha256: hash },
        { segmentId: params.get('segment_id'), subject: params.get('subject') ?? undefined, text: '' },
        parseMode(params.get('mode')));
    return new Response(new Uint8Array(buffer), { headers: { 'Content-Type': 'model/gltf-binary',
      'Content-Length': String(buffer.length), 'Cache-Control': 'no-store', 'X-Model-SHA256': hash,
      'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff' } });
  } catch (error) { return errorResponse(error); }
}
