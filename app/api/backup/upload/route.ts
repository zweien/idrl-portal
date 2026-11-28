import { assertSameOrigin } from '@/lib/csrf'
import { safeErrorResponse } from '@/lib/safe-error'
import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth-api'
import { rejectOversizedBody } from '@/lib/body-limit'
import { logAction, actorFromAuth } from '@/lib/audit'
import {
  MAX_UPLOADED_BACKUP_BYTES,
  pruneBackups,
  readKeepCount,
  restoreBackup,
  saveUploadedBackup,
  type BackupInfo,
} from '@/lib/backup'

/**
 * POST /api/backup/upload — upload a .sqlite backup file and restore from it.
 * Accepts multipart FormData with a `file` field. The file is kept as a regular
 * `…-upload.sqlite` backup (listed, and pruned like the others) and restored
 * through the same path as POST /api/backup/restore: validate → pre-restore
 * snapshot → overwrite → re-apply the auth decisions the snapshot holds →
 * carry the audit log forward. Admin-only.
 */
export async function POST(req: NextRequest) {
  const __csrf = assertSameOrigin(req)
  if (__csrf) return __csrf
  const auth = await requireAdmin()
  if (auth instanceof NextResponse) return auth

  // Before formData() buffers the whole file in memory.
  const tooLarge = rejectOversizedBody(req, MAX_UPLOADED_BACKUP_BYTES)
  if (tooLarge) return tooLarge

  const formData = await req.formData()
  const file = formData.get('file')
  if (!file || !(file instanceof File)) {
    return NextResponse.json({ error: '文件未上传' }, { status: 400 })
  }

  let saved: BackupInfo
  try {
    saved = saveUploadedBackup(Buffer.from(await file.arrayBuffer()))
  } catch (e) {
    // Not a database backup (or unwritable backups dir): nothing was restored.
    console.error('upload: rejected:', e)
    return safeErrorResponse(e, 400)
  }

  try {
    const { preRestore } = await restoreBackup(saved.filename)
    const keep = await readKeepCount()
    pruneBackups(keep)
    void logAction({
      ...actorFromAuth(auth),
      action: 'backup.upload', targetType: 'backup', targetId: saved.filename,
      summary: `上传文件恢复：${saved.filename}（${saved.sizeKb} KB，恢复前快照 ${preRestore.filename}）`,
    })
    return NextResponse.json({
      success: true,
      data: { restored: saved.filename, preRestoreSnapshot: preRestore.filename },
    })
  } catch (e) {
    console.error('upload: restore failed:', e)
    return safeErrorResponse(e, 500)
  }
}
