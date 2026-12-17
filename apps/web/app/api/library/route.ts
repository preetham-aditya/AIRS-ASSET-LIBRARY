import { discoverySubjects } from '../../../lib/catalog';
import { discover, loadLibrary, parseMode } from '../../../lib/local-store';
import { assertLocalRequest, errorResponse, HttpError } from '../../../lib/request-security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    assertLocalRequest(request);
    const params = new URL(request.url).searchParams;
    const view = params.get('view');
    const init = { headers: { 'Cache-Control': 'no-store' } };
    if (view === 'discovery') {
      return Response.json(await discover({ segmentId: params.get('segment_id'), subject: params.get('subject') ?? undefined,
        text: (params.get('topic_text') ?? '').slice(0, 2000) }, parseMode(params.get('mode'))), init);
    }
    if (!view || view === 'context') {
      const snapshot = await loadLibrary(undefined, false);
      return Response.json({ context: snapshot.context, subjects: discoverySubjects(snapshot),
        segments: snapshot.segments.map((segment) => ({ ...segment, asset_mappings: [] })) }, init);
    }
    if (view === 'review') return Response.json(await loadLibrary(), init);
    throw new HttpError(400, 'Choose a supported library view.');
  } catch (error) { return errorResponse(error); }
}
