import { exportSelection } from '../../../lib/local-store';
import { assertLocalRequest, errorResponse, readSmallJson } from '../../../lib/request-security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    assertLocalRequest(request, true);
    return Response.json(await exportSelection(await readSmallJson(request)), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return errorResponse(error); }
}
