import { NextResponse } from 'next/server'

/**
 * Reject an oversized request body BEFORE it is parsed.
 *
 * Route handlers buffer the whole body in memory — req.formData() reads it to
 * the end before any per-field validation runs — so a byte check on the
 * resulting File is too late to bound memory: a multi-GB POST is already
 * resident by then. Content-Length is the only size signal available up front.
 * It is caller-controlled, but only harmlessly: understating it changes
 * nothing here (the per-field limits still apply after parsing), and
 * overstating it just gets the request refused.
 *
 * A request without Content-Length (chunked) is let through — nginx buffers
 * and sizes bodies in front of the app, and the parser's own limits still hold.
 *
 * Returns a 413 response to send back, or null when the body is within budget.
 */
export function rejectOversizedBody(req: Request, maxBytes: number): NextResponse | null {
  const declared = Number(req.headers.get('content-length'))
  if (!Number.isFinite(declared) || declared <= maxBytes) return null
  return NextResponse.json(
    { error: `请求体超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限` },
    { status: 413 },
  )
}
