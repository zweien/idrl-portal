/**
 * SQLite backup / restore / prune utilities.
 *
 * Backups are full file copies of the live DB (all 11 tables), created with
 * better-sqlite3's online `.backup()` API (safe to run while the app is
 * serving requests — no need to disconnect Prisma). Stored in a local
 * directory; the admin UI can list/download/restore/upload them.
 *
 * Restore overwrites the live DB file in place (after taking a pre-restore
 * safety snapshot), so the next reads see the restored data.
 */

import Database from 'better-sqlite3'
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { prisma, ensureWalMode } from '@/lib/db'

/**
 * Where backups live. Defaults to <project-root>/prisma/backups; overridable
 * so the test suite can point it at a temp dir — the default location holds
 * real backups, and the tests create/delete/prune files in it.
 */
const BACKUP_DIR = process.env.BACKUPS_DIR || join(process.cwd(), 'prisma', 'backups')

/** Resolve the live DB file path from the same default lib/db uses. */
function dbPath(): string {
  const url = process.env.DATABASE_URL ?? 'file:prisma/db.sqlite'
  // DATABASE_URL is like "file:prisma/db.sqlite" — strip the leading "file:".
  return url.startsWith('file:') ? url.slice('file:'.length) : url
}

/**
 * `new Date()` as the text Prisma stores in SQLite DATETIME columns —
 * ISO-8601 UTC with an explicit offset, e.g. `2026-11-28T02:44:38.211+00:00`
 * (the form its own writes produce). Stamps written here must look exactly
 * like Prisma's so they read back identically and sort consistently with
 * every other value in the column.
 */
function nowAsDateTimeText(): string {
  return new Date().toISOString().replace('Z', '+00:00')
}

export type BackupTrigger = 'auto' | 'manual' | 'pre-restore' | 'upload'

/**
 * Largest backup file accepted over HTTP. The live DB is a few MB; the cap is
 * what keeps an authenticated upload from filling the disk (or memory) — the
 * file is buffered whole before it is written.
 */
export const MAX_UPLOADED_BACKUP_BYTES = 100 * 1024 * 1024

export interface BackupInfo {
  filename: string
  sizeKb: number
  /** ISO timestamp parsed from the filename. */
  createdAt: string
  trigger: BackupTrigger
}

function ensureDir() {
  if (!existsSync(BACKUP_DIR)) mkdirSync(BACKUP_DIR, { recursive: true })
}

function timestamp(date = new Date()): string {
  // YYYYMMDDTHHMMSS, stable for filename sorting.
  const d = date
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

// backup-20260720T030000-auto.sqlite — parse and validate share one pattern so
// they can never disagree about which triggers exist.
const BACKUP_NAME_RE = /^backup-(\d{8}T\d{6})-(auto|manual|pre-restore|upload)\.sqlite$/

/**
 * Filename for a new `trigger` backup. One per second per trigger: when the
 * name is already taken (two requests inside the same second) step forward
 * rather than silently overwrite the earlier file.
 */
function nextBackupFilename(trigger: BackupTrigger): string {
  ensureDir()
  const now = Date.now()
  for (let addSec = 0; ; addSec++) {
    const name = `backup-${timestamp(new Date(now + addSec * 1000))}-${trigger}.sqlite`
    if (!existsSync(join(BACKUP_DIR, name))) return name
  }
}

function parseFilename(filename: string): { createdAt: string; trigger: BackupTrigger } | null {
  const m = filename.match(BACKUP_NAME_RE)
  if (!m) return null
  const ts = m[1]
  // 20260720T030000 → ISO
  const iso = `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(9, 11)}:${ts.slice(11, 13)}:${ts.slice(13, 15)}`
  return { createdAt: iso, trigger: m[2] as BackupTrigger }
}

/** Validate a filename is a real backup name (no path traversal). */
export function isValidBackupName(filename: string): boolean {
  return BACKUP_NAME_RE.test(filename)
}

/**
 * Create a backup of the live DB. Uses better-sqlite3's online backup so the
 * app keeps serving. Returns the new backup's info.
 */
export async function createBackup(trigger: BackupTrigger): Promise<BackupInfo> {
  ensureDir()
  const filename = nextBackupFilename(trigger)
  const dest = join(BACKUP_DIR, filename)
  const src = dbPath()
  if (!existsSync(src)) throw new Error(`DB file not found at ${src}`)

  // Open the source and back it up to the destination file. better-sqlite3's
  // .backup() does an online page-by-page copy (safe under concurrent writes).
  const db = new Database(src)
  try {
    await db.backup(dest)
  } finally {
    db.close()
  }
  const st = statSync(dest)
  return { filename, sizeKb: Math.round(st.size / 1024), createdAt: parseFilename(filename)!.createdAt, trigger }
}

/** List all backups, newest first. */
export function listBackups(): BackupInfo[] {
  ensureDir()
  return readdirSync(BACKUP_DIR)
    .map(name => {
      const parsed = parseFilename(name)
      if (!parsed) return null
      const st = statSync(join(BACKUP_DIR, name))
      return { filename: name, sizeKb: Math.round(st.size / 1024), createdAt: parsed.createdAt, trigger: parsed.trigger } satisfies BackupInfo
    })
    .filter((x): x is BackupInfo => x !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

/** Absolute path for a backup filename (after validating it). */
export function backupPath(filename: string): string {
  if (!isValidBackupName(filename)) throw new Error('invalid backup filename')
  return join(BACKUP_DIR, filename)
}

/** Delete a single backup by filename (and any journal a read left beside it). */
export function deleteBackup(filename: string): void {
  const p = backupPath(filename)
  removeSqliteFile(p)
}

/**
 * Keep only the `keepN` newest backups; delete the rest. Used after each
 * createBackup to bound disk usage.
 */
export function pruneBackups(keepN: number): { deleted: string[] } {
  const all = listBackups() // newest first
  const toDelete = all.slice(keepN)
  for (const b of toDelete) deleteBackup(b.filename)
  return { deleted: toDelete.map(b => b.filename) }
}

/**
 * After overwriting the live DB from a backup, run `prisma migrate deploy` so
 * any migrations that were added after the backup was taken (e.g. AuditLog)
 * get applied. Without this, restoring an older backup leaves the schema
 * missing tables — causing runtime errors in code that expects them.
 */
function migrateAfterRestore(): void {
  try {
    execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      cwd: process.cwd(),
      stdio: 'pipe', // suppress output; errors surface via the thrown exception
      timeout: 30_000,
    })
  } catch (e) {
    // Non-fatal: the restore itself succeeded; migrations may have partially
    // applied. Log so the admin knows to check.
    console.error('post-restore migration failed:', e)
  }
}

/**
 * Carry auth lifecycle decisions (ApiKey.revokedAt, User.disabledAt, User.role)
 * from the pre-restore snapshot into the freshly restored DB.
 *
 * A restore rolls the whole database back to snapshot-of-the-backup time, which
 * silently resurrects revoked API keys, banned users, and demoted roles that
 * were recorded AFTER the backup was taken — exactly the per-request state
 * lib/auth-api.ts re-reads (a leaked key re-authenticates, a banned user's
 * unexpired cookie re-authorizes). The pre-restore snapshot holds the latest
 * live decisions, so replaying its lifecycle columns over the restored rows
 * re-applies them. Rows missing from the restored DB: ApiKey rows need no
 * handling (a vanished keyHash fails the lookup, i.e. stays revoked), but
 * User rows must be re-inserted, or a later SSO login would recreate the
 * account without its ban.
 *
 * The reverse direction is handled here too: a restored row the snapshot has
 * NO counterpart for did not come from this install, so it is neutralised
 * rather than trusted (keys revoked, admins demoted). Tables absent from a
 * very old snapshot (created by later migrations) carry nothing.
 */
function reapplyAuthLifecycle(snapshotPath: string): void {
  try {
    const snap = new Database(snapshotPath, { readonly: true })
    const live = new Database(dbPath())
    try {
      const tableExists = (db: Database.Database, name: string) =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name)

      let keysCarried = 0
      const quarantinedKeys: string[] = []
      const demotedAdmins: string[] = []
      const knownKeyIds = new Set<string>()
      if (tableExists(snap, 'ApiKey') && tableExists(live, 'ApiKey')) {
        const reapplyKey = live.prepare(
          'UPDATE ApiKey SET revokedAt = ? WHERE id = ? AND revokedAt IS NULL',
        )
        const keys = snap.prepare(
          'SELECT id, revokedAt FROM ApiKey WHERE revokedAt IS NOT NULL',
        ).all() as Array<{ id: string; revokedAt: string }>
        for (const k of keys) keysCarried += reapplyKey.run(k.revokedAt, k.id).changes
        for (const k of snap.prepare('SELECT id FROM ApiKey').all() as Array<{ id: string }>) knownKeyIds.add(k.id)
      }
      let usersCarried = 0
      let usersReinserted = 0
      const knownLogins = new Set<string>()
      if (tableExists(snap, 'User') && tableExists(live, 'User')) {
        // sessionsValidAfter rides along with the ban/role: a restore must not
        // bring back cookies that were already revoked (logout / forced
        // logout) when the backup was taken.
        const reapplyUser = live.prepare(
          'UPDATE User SET disabledAt = ?, role = ?, sessionsValidAfter = ? WHERE id = ?',
        )
        const existsInLive = live.prepare('SELECT 1 FROM User WHERE id = ?')
        // Snapshot users missing from the restored DB (account created after
        // the backup) must be re-inserted, not skipped: with no row there is
        // nothing to carry the ban on, and a later SSO login would recreate the
        // account without it. After migrateAfterRestore both schemas are the
        // running code's, so the column sets match; insert the snapshot row
        // verbatim.
        const cols = (live.pragma('table_info(User)') as Array<{ name: string }>).map(c => c.name)
        const personExists = live.prepare('SELECT 1 FROM Person WHERE id = ?')
        // Login identity is what the auth callbacks actually upsert by — the
        // restored DB may hold the same (provider, externalId) under a
        // different id (deleted+recreated account, or a backup from another
        // install), and a verbatim insert would violate the unique key while
        // leaving the snapshot's newer ban/demotion unapplied. Resolve that
        // row and update it instead.
        const byLogin = live.prepare('SELECT id FROM User WHERE provider = ? AND externalId = ?')
        const insertUser = live.prepare(
          `INSERT INTO User (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        )
        const users = snap.prepare(
          `SELECT ${cols.join(', ')} FROM User`,
        ).all() as Array<Record<string, unknown>>
        for (const u of users) {
          if (u.provider != null && u.externalId != null) knownLogins.add(`${u.provider}\u0000${u.externalId}`)
          if (existsInLive.get(u.id)) {
            usersCarried += reapplyUser.run(u.disabledAt, u.role, u.sessionsValidAfter ?? null, u.id).changes
          } else {
            const sameLogin = u.provider != null && u.externalId != null
              ? byLogin.get(u.provider as string, u.externalId as string) as { id: string } | undefined
              : undefined
            if (sameLogin) {
              usersCarried += reapplyUser.run(u.disabledAt, u.role, u.sessionsValidAfter ?? null, sameLogin.id).changes
              continue
            }
            // The snapshot row may reference a Person also created after the
            // backup (absent from the restored DB) — drop the dangling link so
            // the FK holds; the auth record and its ban must still land. Each
            // insert is isolated so one bad row cannot abort the rest.
            try {
              const dangling = u.personId != null && !personExists.get(u.personId as string)
              insertUser.run(...cols.map(c => (c === 'personId' && dangling) ? null : u[c] ?? null))
              usersReinserted++
            } catch (e) {
              console.error(`restore: failed to re-insert user ${String(u.id)} from snapshot:`, e)
            }
          }
        }
      }

      // ── Rows only the restored DB knows ──
      // Everything this install ever issued is in the snapshot (keys are
      // revoked, never deleted; users are never deleted), so a restored row
      // missing from it arrived WITH the backup file — an upload carrying a
      // key its author knows the plaintext of, or a ready-made admin account.
      // Left alone it grants access no admin here approved, and goes on
      // granting it after the uploader is banned. Fail safe: revoke the key,
      // demote the account. Either is one action for a real admin to undo.
      // (Only when the snapshot has the table at all — otherwise "unknown"
      // would mean every key.)
      if (tableExists(snap, 'ApiKey') && tableExists(live, 'ApiKey')) {
        const revoke = live.prepare('UPDATE ApiKey SET revokedAt = ? WHERE id = ? AND revokedAt IS NULL')
        const revokedAt = nowAsDateTimeText()
        for (const k of live.prepare('SELECT id FROM ApiKey').all() as Array<{ id: string }>) {
          if (!knownKeyIds.has(k.id) && revoke.run(revokedAt, k.id).changes) quarantinedKeys.push(k.id)
        }
      }
      if (tableExists(snap, 'User') && tableExists(live, 'User')) {
        const knownToSnapshot = snap.prepare('SELECT 1 FROM User WHERE id = ?')
        const demote = live.prepare("UPDATE User SET role = 'member' WHERE id = ? AND role = 'admin'")
        const restoredUsers = live.prepare('SELECT id, provider, externalId, role FROM User').all() as Array<{
          id: string; provider: string | null; externalId: string | null; role: string
        }>
        for (const u of restoredUsers) {
          // Same id → its role/ban were just re-applied above. Same login
          // under another id → ditto, through byLogin.
          if (knownToSnapshot.get(u.id)) continue
          if (u.provider != null && u.externalId != null && knownLogins.has(`${u.provider}\u0000${u.externalId}`)) continue
          if (demote.run(u.id).changes) demotedAdmins.push(u.id)
        }
      }
      if (keysCarried || usersCarried || usersReinserted) {
        console.warn(
          `restore: re-applied post-backup auth lifecycle (${keysCarried} api-key revocations, ` +
            `${usersCarried} user role/ban rows, ${usersReinserted} re-inserted users) from the pre-restore snapshot`,
        )
      }
      if (quarantinedKeys.length || demotedAdmins.length) {
        // Name the rows so an admin can re-issue the ones that were legitimate.
        console.warn(
          'restore: neutralised access that exists only in the restored DB (unknown to this install\'s ' +
            `pre-restore snapshot) — API keys revoked: [${quarantinedKeys.join(', ')}]; ` +
            `admins demoted to member: [${demotedAdmins.join(', ')}]`,
        )
      }
    } finally {
      snap.close()
      live.close()
    }
  } catch (e) {
    // The restore itself already succeeded; failing the request here would
    // leave the admin without a rollback path. Loud log instead — the admin
    // should re-check revoked keys / banned users named in the snapshot.
    console.error('post-restore auth lifecycle carry-forward failed:', e)
  }
}

/**
 * Restore a backup over the live DB. First takes a 'pre-restore' snapshot so
 * a bad restore can itself be undone. Overwrites the DB file via better-sqlite3
 * online backup (source = backup file, destination = live DB). Then runs
 * `prisma migrate deploy` to apply any migrations the backup predates.
 *
 * NOTE: existing better-sqlite3 connections (the Prisma adapter's) will see
 * the new content on subsequent reads — the backup API writes the same file
 * they're bound to.
 */
export async function restoreBackup(filename: string): Promise<{ preRestore: BackupInfo }> {
  const src = backupPath(filename)
  if (!existsSync(src)) throw new Error(`backup not found: ${filename}`)
  // Safety snapshot of the current state before we overwrite it.
  const preRestore = await createBackup('pre-restore')
  // Overwrite the live DB: open the backup as source, back it up INTO the live
  // path. better-sqlite3 .backup() can copy an existing DB's pages to another
  // DB file (replacing its contents).
  const dest = dbPath()
  const db = new Database(src)
  try {
    await db.backup(dest)
  } finally {
    db.close()
  }
  // Apply any migrations the restored DB is missing (e.g. AuditLog on an old
  // backup). This keeps the schema consistent with the running code.
  migrateAfterRestore()
  // Re-apply revocations/bans/demotions taken after the backup was made (the
  // snapshot tables exist only after migrations, so this must follow migrate).
  reapplyAuthLifecycle(join(BACKUP_DIR, preRestore.filename))
  // Bring back the audit rows recorded since the backup was taken.
  carryForwardAuditLog(join(BACKUP_DIR, preRestore.filename))
  // A restored backup may have been taken in DELETE journal mode (pre-WAL);
  // re-assert WAL so the next write doesn't block readers.
  ensureWalMode()
  return { preRestore }
}

/**
 * Carry the pre-restore audit trail over the rollback. A restore replaces
 * AuditLog with the backup's rows, erasing every record made between the
 * backup and the restore — including the trail of whatever an admin did
 * right before restoring, and of the restore-worthy damage itself. The table
 * is append-only with unique ids, so the union is exact: every snapshot row
 * the restored table lacks is re-inserted. (Rows unique to the restored DB
 * are left in place — they are older history that was pruned since.)
 */
function carryForwardAuditLog(snapshotPath: string): void {
  try {
    const snap = new Database(snapshotPath, { readonly: true })
    const live = new Database(dbPath())
    try {
      const tableExists = (db: Database.Database, name: string) =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name)
      if (!tableExists(snap, 'AuditLog') || !tableExists(live, 'AuditLog')) return
      // After migrateAfterRestore both sides carry the running code's schema;
      // the intersection only guards a column added by a later migration.
      const snapCols = new Set((snap.pragma('table_info(AuditLog)') as Array<{ name: string }>).map(c => c.name))
      const cols = (live.pragma('table_info(AuditLog)') as Array<{ name: string }>).map(c => c.name).filter(c => snapCols.has(c))
      if (!cols.includes('id')) return
      const rows = snap.prepare(`SELECT ${cols.join(', ')} FROM AuditLog`)
      const exists = live.prepare('SELECT 1 FROM AuditLog WHERE id = ?')
      const insert = live.prepare(
        `INSERT INTO AuditLog (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
      )
      let carried = 0
      live.transaction(() => {
        for (const row of rows.iterate() as IterableIterator<Record<string, unknown>>) {
          if (exists.get(row.id as string)) continue
          insert.run(...cols.map(c => row[c] ?? null))
          carried++
        }
      })()
      if (carried) {
        console.warn(`restore: carried ${carried} audit log rows forward from the pre-restore snapshot`)
      }
    } finally {
      snap.close()
      live.close()
    }
  } catch (e) {
    // Same stance as the auth carry-forward: the restore has already
    // succeeded and the snapshot still holds the missing rows — never fail
    // the request here, but say so loudly.
    console.error('post-restore audit log carry-forward failed:', e)
  }
}

/**
 * Is `path` a SQLite file carrying our schema marker (`_prisma_migrations`)?
 * An upload is attacker-chosen by definition and is about to be opened by
 * better-sqlite3 and have its pages copied over the live DB, so it is opened
 * read-only and probed BEFORE anything else happens to it.
 */
function isBackupFile(path: string): boolean {
  let test: Database.Database | undefined
  try {
    test = new Database(path, { readonly: true })
    test.prepare('SELECT 1 FROM _prisma_migrations LIMIT 1').get()
    return true
  } catch {
    return false
  } finally {
    try { test?.close() } catch { /* never opened, or already closed */ }
  }
}

/**
 * Keep an uploaded backup: validate it, then file it under a regular
 * `…-upload.sqlite` name and return its info. The caller restores it with
 * restoreBackup, like any other backup.
 *
 * A listed name is the point. Uploads used to land as `upload-<ms>.sqlite`,
 * which neither listBackups() nor pruneBackups() recognised — so every upload
 * (valid or not, however large) stayed on disk forever, invisible in the UI.
 * Now a bad file is deleted on the spot, and a good one ages out with the rest
 * under the normal retention setting.
 */
export function saveUploadedBackup(buf: Buffer): BackupInfo {
  ensureDir()
  // Stage under a name the listing ignores: a file that fails validation must
  // never appear as a restorable backup, even transiently.
  const staged = join(BACKUP_DIR, `upload-${Date.now()}-${process.pid}.sqlite`)
  writeFileSync(staged, buf)
  if (!isBackupFile(staged)) {
    removeSqliteFile(staged)
    throw new Error('上传的文件不是有效的数据库备份（缺少 _prisma_migrations 表）')
  }
  const filename = nextBackupFilename('upload')
  renameSync(staged, join(BACKUP_DIR, filename))
  // The main file has moved on; drop the journals the validation opened.
  removeSqliteFile(staged)
  const st = statSync(join(BACKUP_DIR, filename))
  return { filename, sizeKb: Math.round(st.size / 1024), createdAt: parseFilename(filename)!.createdAt, trigger: 'upload' }
}

/**
 * Remove a SQLite file together with the sidecar journals a connection may
 * have left next to it. Every backup is a WAL-mode database, and even a
 * read-only connection creates `-wal`/`-shm` on open without removing them on
 * close — so a file that is validated (upload) or read (pre-restore snapshot)
 * leaves two stragglers behind unless they are swept up too.
 */
function removeSqliteFile(base: string): void {
  for (const name of [base, `${base}-journal`, `${base}-wal`, `${base}-shm`]) {
    try {
      if (existsSync(name)) unlinkSync(name)
    } catch {
      // Nothing to do: the file is already gone or still held elsewhere.
    }
  }
}

/** Read the configured backup retention (Setting `backup.keep`, default 7). */
export async function readKeepCount(): Promise<number> {
  const row = await prisma.setting.findUnique({ where: { key: 'backup.keep' } })
  const n = row ? parseInt(row.value, 10) : 7
  return Number.isInteger(n) && n > 0 ? n : 7
}

export { BACKUP_DIR }
