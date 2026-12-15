import { readModel } from '../../../lib/local-store';
import { assertLocalRequest, errorResponse } from '../../../lib/request-security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    assertLocalRequest(request);
    const params = new URL(request.url).searchParams;
    const hash = params.get('sha256') || '';
    const buffer = await readModel(params.get('asset_id') || '', params.get('path') || '', hash);
    return new Response(new Uint8Array(buffer), { headers: { 'Content-Type': 'model/gltf-binary',
      'Content-Length': String(buffer.length), 'Cache-Control': 'no-store', 'X-Model-SHA256': hash,
      'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff' } });
  } catch (error) { return errorResponse(error); }
}
