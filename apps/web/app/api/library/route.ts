import { loadLibrary } from '../../../lib/local-store';
import { assertLocalRequest, errorResponse } from '../../../lib/request-security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    assertLocalRequest(request);
    return Response.json(await loadLibrary(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return errorResponse(error); }
}
