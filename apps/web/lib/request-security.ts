export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); this.name = 'HttpError'; }
}

export function assertLocalRequest(request: Request, mutation = false): void {
  const url = new URL(request.url);
  const host = request.headers.get('host') || url.host;
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)) {
    throw new HttpError(403, 'This review workspace is available on localhost only.');
  }
  if (request.headers.get('sec-fetch-site') === 'cross-site') {
    throw new HttpError(403, 'Cross-site access to the local library is blocked.');
  }
  if (mutation) {
    const origin = request.headers.get('origin');
    if (!origin || origin !== `${url.protocol}//${host}`) {
      throw new HttpError(403, 'Save this change from the local asset library page.');
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
      throw new HttpError(415, 'Expected application/json.');
    }
  }
}

export async function readSmallJson(request: Request): Promise<Record<string, unknown>> {
  const limit = 64 * 1024;
  if (Number(request.headers.get('content-length') || 0) > limit) throw new HttpError(413, 'Request is too large.');
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, 'A JSON request body is required.');
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) { await reader.cancel(); throw new HttpError(413, 'Request is too large.'); }
    chunks.push(value);
  }
  try {
    const buffer = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { buffer.set(chunk, offset); offset += chunk.length; }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(buffer));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object');
    return parsed as Record<string, unknown>;
  } catch { throw new HttpError(400, 'Invalid JSON object.'); }
}

export function errorResponse(error: unknown): Response {
  const status = error instanceof HttpError ? error.status : 500;
  return Response.json({ error: error instanceof Error ? error.message : 'The request could not be completed.' },
    { status, headers: { 'Cache-Control': 'no-store' } });
}
