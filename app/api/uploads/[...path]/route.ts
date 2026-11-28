import { NextRequest, NextResponse } from 'next/server'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import { resolveUploadPath } from '@/lib/uploads'

/**
 * GET /api/uploads/[...path] — serve an uploaded image.
 * Public read: the URL has to work wherever the news that embeds it is shown,
 * and is unguessable (timestamp + 40 random bits). Personnel photos live in the
 * same directory, so the file is private to the browser's own cache — `public`
 * would additionally license shared caches (a CDN, a proxy) to store it.
 * Path traversal outside the uploads dir is rejected by resolveUploadPath.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params
  const resolved = await resolveUploadPath(path)
  if (!resolved) return new NextResponse('not found', { status: 404 })

  const stream = Readable.toWeb(createReadStream(resolved.abs)) as ReadableStream<Uint8Array>
  return new NextResponse(stream, {
    headers: {
      'Content-Type': resolved.mime,
      // Uploaded images are immutable (never rewritten under the same name),
      // so a long cache cuts repeated bandwidth.
      'Cache-Control': 'private, max-age=31536000, immutable',
    },
  })
}
