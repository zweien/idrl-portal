import { assertSameOrigin } from '@/lib/csrf'
import { NextRequest, NextResponse } from 'next/server'
import { writeFile } from 'node:fs/promises'
import { mkdir } from 'node:fs'
import { join } from 'node:path'
import { requireScope } from '@/lib/auth-api'
import { rejectOversizedBody } from '@/lib/body-limit'
import { logAction, actorFromAuth } from '@/lib/audit'
import { uploadsDir, validateImage, randomSuffix, IMAGE_TYPES, UploadValidationError } from '@/lib/uploads'

/** Multipart envelope around a 5 MB image — anything larger is not a valid upload. */
const MAX_REQUEST_BYTES = 6 * 1024 * 1024

/**
 * POST /api/uploads — 上传图片（动态正文插图或人员照片）。
 * Accepts multipart FormData with a `file` field (image/*). Validates the file
 * kind by extension, then checks the magic bytes so a renamed non-image is
 * rejected. Stores under <uploads>/<timestamp>-<random>.<ext> and returns the
 * public URL (served by GET /api/uploads/[...path]).
 *
 * Scope: news:publish 或 admin（API key）；admin session 亦可。
 */
export async function POST(req: NextRequest) {
  const __csrf = assertSameOrigin(req)
  if (__csrf) return __csrf
  const auth = await requireScope(req, ['news:publish', 'admin'])
  if (auth instanceof NextResponse) return auth

  // Before formData() buffers the body (validateImage's 5 MB check only runs after).
  const tooLarge = rejectOversizedBody(req, MAX_REQUEST_BYTES)
  if (tooLarge) return tooLarge

  const formData = await req.formData()
  const file = formData.get('file')
  if (!file || !(file instanceof File)) {
    return NextResponse.json({ error: '文件未上传' }, { status: 400 })
  }

  const ext = (file.name.split('.').pop() ?? '').toLowerCase()
  const kind = (Object.keys(IMAGE_TYPES).find(k => k === ext || IMAGE_TYPES[k as keyof typeof IMAGE_TYPES].ext === ext)) as
    | keyof typeof IMAGE_TYPES
    | undefined
  if (!kind) {
    return NextResponse.json({ error: `仅支持 ${Object.values(new Set(Object.values(IMAGE_TYPES).map(t => t.ext))).join('/')}` }, { status: 400 })
  }

  const buf = Buffer.from(await file.arrayBuffer())
  let mime: string
  try {
    ({ mime } = validateImage(buf, kind))
  } catch (e) {
    const msg = e instanceof UploadValidationError ? e.message : '校验失败'
    return NextResponse.json({ error: msg }, { status: e instanceof UploadValidationError ? e.status : 400 })
  }

  const dir = uploadsDir()
  mkdir(dir, { recursive: true }, () => {})
  const filename = `${Date.now()}-${randomSuffix()}.${IMAGE_TYPES[kind].ext}`
  await writeFile(join(dir, filename), buf)

  void logAction({
    ...actorFromAuth(auth),
    action: 'news.uploadImage', targetType: 'upload', targetId: filename,
    summary: `上传图片 ${filename} (${buf.length} bytes)`,
  })
  return NextResponse.json({ url: `/api/uploads/${filename}`, filename, mime }, { status: 201 })
}
