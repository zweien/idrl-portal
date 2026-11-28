import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import Database from 'better-sqlite3'
import { join } from 'node:path'
import { mkdtempSync, readdirSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { removeTempDir } from './helpers/temp-dir'

/**
 * Backup utilities. The filename validation/parsing is pure; the file
 * operations (list/prune/delete) are tested against a temp backups dir by
 * mocking the BACKUP_DIR constant; createBackup/restoreBackup are exercised
 * against a copy of the dev DB in a temp dir (so we don't touch the real one).
 */

// We import AFTER setting up the env so dbPath() resolves to our temp copy.
const tmpDir = mkdtempSync(join(tmpdir(), 'idrl-backup-'))
const tmpDbPath = join(tmpDir, 'db.sqlite')
// Build a minimal but real SQLite DB with a Person table + the
// _prisma_migrations table (so saveUploadedBackup's validation passes). We
// don't copy the dev DB — it's gitignored and absent in CI.
{
  const seed = new Database(tmpDbPath)
  seed.exec(`
    CREATE TABLE _prisma_migrations (id TEXT PRIMARY KEY);
    INSERT INTO _prisma_migrations (id) VALUES ('seed');
    CREATE TABLE Person (
      id TEXT NOT NULL PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      status TEXT NOT NULL
    );
    INSERT INTO Person (id, name, role, status) VALUES
      ('p1', 'Alice', '研究员', 'present'),
      ('p2', 'Bob', '工程师', 'absent');
    CREATE TABLE ApiKey (
      id TEXT NOT NULL PRIMARY KEY,
      keyHash TEXT NOT NULL,
      revokedAt TEXT
    );
    CREATE TABLE User (
      id TEXT NOT NULL PRIMARY KEY,
      role TEXT NOT NULL DEFAULT 'member',
      disabledAt TEXT,
      sessionsValidAfter TEXT,
      personId TEXT REFERENCES Person(id),
      provider TEXT,
      externalId TEXT,
      UNIQUE (provider, externalId)
    );
    CREATE TABLE AuditLog (
      id TEXT NOT NULL PRIMARY KEY,
      action TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    PRAGMA foreign_keys = ON;
    INSERT INTO ApiKey (id, keyHash, revokedAt) VALUES ('k1', 'h1', NULL);
      INSERT INTO User (id, role, disabledAt, personId, provider, externalId) VALUES
        ('u1', 'admin', NULL, NULL, 'authentik', 's1'),
        ('u2', 'member', '2026-09-21T00:00:00.000Z', NULL, 'dingtalk', 'd2'),
        ('u0', 'admin', NULL, NULL, 'authentik', 'x9');
  `)
  seed.close()
}
process.env.DATABASE_URL = `file:${tmpDbPath}`
// Backups are written to a temp dir too. The default (prisma/backups) holds
// the developer's real local backups, and this suite creates, prunes and
// deletes files there — pointed at the default it wiped every backup-* file.
const backupDir = join(tmpDir, 'backups')
process.env.BACKUPS_DIR = backupDir

// Mock @/lib/db: stub prisma (so readKeepCount doesn't hit a real Prisma client)
// while exposing a REAL ensureWalMode bound to the temp DB path, so the
// restore-then-assert WAL path is genuinely exercised end-to-end.
vi.mock('@/lib/db', () => ({
  prisma: {
    setting: { findUnique: vi.fn().mockResolvedValue(null) },
  },
  ensureWalMode: () => {
    const Database = require('better-sqlite3')
    const db = new Database(tmpDbPath)
    try {
      return String(db.pragma('journal_mode=WAL', { simple: true }))
    } finally {
      db.close()
    }
  },
}))

const { isValidBackupName, createBackup, listBackups, pruneBackups, deleteBackup, restoreBackup, saveUploadedBackup } =
  await import('@/lib/backup')

beforeAll(() => {
  // Nothing to arrange: both the DB and the backups dir live under tmpDir.
})

afterAll(() => {
  removeTempDir(tmpDir)
})

describe('backup filename validation', () => {
  it('accepts well-formed backup names', () => {
    expect(isValidBackupName('backup-20260720T030000-auto.sqlite')).toBe(true)
    expect(isValidBackupName('backup-20260720T030000-manual.sqlite')).toBe(true)
    expect(isValidBackupName('backup-20260720T030000-pre-restore.sqlite')).toBe(true)
    expect(isValidBackupName('backup-20260720T030000-upload.sqlite')).toBe(true)
  })

  it('rejects malformed / path-traversal names', () => {
    expect(isValidBackupName('../../etc/passwd')).toBe(false)
    expect(isValidBackupName('backup-20260720T030000-evil.sqlite')).toBe(false)
    expect(isValidBackupName('not-a-backup.sqlite')).toBe(false)
    expect(isValidBackupName('')).toBe(false)
  })
})

describe('backup file operations (against a temp DB copy)', () => {
  it('createBackup produces a readable SQLite file', async () => {
    const info = await createBackup('manual')
    expect(info.filename).toMatch(/^backup-\d{8}T\d{6}-manual\.sqlite$/)
    expect(info.sizeKb).toBeGreaterThan(0)
    // The backup file is a real SQLite DB.
    const dir = backupDir
    const db = new Database(join(dir, info.filename), { readonly: true })
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    db.close()
    expect(tables.map(t => t.name)).toContain('_prisma_migrations')
  })

  it('listBackups includes the created backup (newest first)', async () => {
    const before = await createBackup('manual')
    const all = listBackups()
    expect(all.length).toBeGreaterThanOrEqual(1)
    expect(all.some(b => b.filename === before.filename)).toBe(true)
    // sorted newest first
    for (let i = 1; i < all.length; i++) {
      expect(all[i - 1].createdAt >= all[i].createdAt).toBe(true)
    }
  })

  it('pruneBackups keeps only the newest N', async () => {
    // Create 3 fresh ones.
    await createBackup('manual')
    await createBackup('manual')
    await createBackup('manual')
    const before = listBackups().length
    pruneBackups(2)
    const after = listBackups()
    expect(after.length).toBeLessThanOrEqual(2)
    expect(after.length).toBeLessThanOrEqual(before)
  })

  it('deleteBackup removes a file', async () => {
    const info = await createBackup('manual')
    const dir = backupDir
    expect(existsSync(join(dir, info.filename))).toBe(true)
    deleteBackup(info.filename)
    expect(existsSync(join(dir, info.filename))).toBe(false)
  })

  it('restoreBackup takes a pre-restore snapshot and overwrites the DB', async () => {
    // Snapshot the current Person count, then restore an earlier backup and
    // confirm the file content was replaced (the backup is a valid SQLite).
    const snap = await createBackup('manual')
    // Mutate the temp DB so we can detect restore.
    const live = new Database(tmpDbPath)
    live.exec("UPDATE Person SET name='__MUTATED__' WHERE id=(SELECT id FROM Person LIMIT 1)")
    live.close()
    // Restore from the snapshot (which predates the mutation).
    const { preRestore } = await restoreBackup(snap.filename)
    expect(preRestore.trigger).toBe('pre-restore')
    // After restore, the mutation should be gone.
    const after = new Database(tmpDbPath, { readonly: true })
    const mutated = after.prepare("SELECT COUNT(*) c FROM Person WHERE name='__MUTATED__'").get() as { c: number }
    after.close()
    expect(mutated.c).toBe(0)
  })

  it('restoreBackup re-applies post-backup auth lifecycle (revocations/bans/roles) over the rollback', async () => {
    // Regression (run-1 confirmed finding): restoring an older backup used to
    // resurrect revoked API keys, bans, and demotions recorded after the
    // backup. The pre-restore snapshot holds the latest decisions; they must
    // be carried forward onto the restored rows.
    // 1. Take the "old" backup while lifecycle state is pristine.
    const old = await createBackup('manual')
    // 2. Make the latest live decisions: revoke k1, demote u1, unban u2;
    //    ALSO create u3 after the backup and ban it (codex P1: a user absent
    //    from the backup must not lose its ban — resolveSession keeps the
    //    stale cookie role for a missing row), linking it to a Person that is
    //    likewise created after the backup (codex P1 #2: the dangling FK must
    //    be nulled, not abort the re-insert).
    const live = new Database(tmpDbPath)
    live.exec(`
      UPDATE ApiKey SET revokedAt='2026-09-20T00:00:00.000Z' WHERE id='k1';
      UPDATE User SET role='member', sessionsValidAfter='2026-09-20 12:00:00' WHERE id='u1';
      UPDATE User SET disabledAt=NULL WHERE id='u2';
      INSERT INTO Person (id, name, role, status) VALUES ('p9', 'Carol', '实习生', 'absent');
      INSERT INTO User (id, role, disabledAt, personId)
        VALUES ('u3', 'member', '2026-09-25T00:00:00.000Z', 'p9');
      -- codex P1 #3: account x9 was deleted and recreated after the backup
      -- under a different id, demoted and banned — the restored backup still
      -- holds u0 (admin) for the same (provider, externalId).
      DELETE FROM User WHERE id='u0';
      INSERT INTO User (id, role, disabledAt, personId, provider, externalId)
        VALUES ('u4', 'member', '2026-09-26T00:00:00.000Z', NULL, 'authentik', 'x9');
    `)
    live.close()
    // 3. Restore the old backup — this rolls the whole DB back (u3 vanishes).
    await restoreBackup(old.filename)
    // 4. The lifecycle decisions must survive the rollback.
    const after = new Database(tmpDbPath, { readonly: true })
    const key = after.prepare('SELECT revokedAt FROM ApiKey WHERE id = ?').get('k1') as { revokedAt: string | null }
    const u1 = after.prepare('SELECT role, sessionsValidAfter FROM User WHERE id = ?').get('u1') as { role: string; sessionsValidAfter: string | null }
    const u2 = after.prepare('SELECT disabledAt FROM User WHERE id = ?').get('u2') as { disabledAt: string | null }
    const u3 = after.prepare('SELECT role, disabledAt, personId FROM User WHERE id = ?').get('u3') as { role: string; disabledAt: string | null; personId: string | null }
    const u0 = after.prepare('SELECT role, disabledAt FROM User WHERE provider = ? AND externalId = ?').get('authentik', 'x9') as { role: string; disabledAt: string | null }
    after.close()
    expect(key.revokedAt).toBe('2026-09-20T00:00:00.000Z') // revoked key stays revoked
    expect(u1.role).toBe('member')                          // demotion stays applied…
    expect(u1.sessionsValidAfter).toBe('2026-09-20 12:00:00') // …and so does the session revocation (the backup predates both)
    expect(u2.disabledAt).toBeNull()                        // unban stays applied
    expect(u3).not.toBeNull()                               // post-backup user is re-inserted…
    expect(u3.disabledAt).toBe('2026-09-25T00:00:00.000Z')  // …with its ban intact…
    expect(u3.personId).toBeNull()                          // …and its dangling person link dropped
    // …and the recreated login identity's demotion+ban land on the restored row
    expect(u0.role).toBe('member')
    expect(u0.disabledAt).toBe('2026-09-26T00:00:00.000Z')
  })

  it('restoreBackup neutralises rows that exist ONLY in the restored DB (planted key / planted admin)', async () => {
    // An upload is chosen by whoever uploads it. A DB carrying a key whose
    // plaintext its author knows, or a ready-made admin account for their own
    // login, would otherwise hand out access no admin here approved — and keep
    // doing so after the uploader is banned. The pre-restore snapshot is the
    // record of what this install actually issued; anything else is not trusted.
    const live = new Database(tmpDbPath)
    live.exec(`
      INSERT INTO ApiKey (id, keyHash, revokedAt) VALUES ('k-rogue', 'planted-hash', NULL);
      INSERT INTO User (id, role, disabledAt, personId, provider, externalId) VALUES
        ('u-rogue', 'admin', NULL, NULL, 'dingtalk', 'attacker-unionid'),
        ('u-honest', 'member', NULL, NULL, 'dingtalk', 'someone-else');
    `)
    live.close()
    // …the file an insider would upload, carrying those rows:
    const planted = await createBackup('manual')
    // Live — and so the next pre-restore snapshot — has never heard of them.
    const clean = new Database(tmpDbPath)
    clean.exec("DELETE FROM ApiKey WHERE id='k-rogue'; DELETE FROM User WHERE id IN ('u-rogue', 'u-honest');")
    clean.close()
    await restoreBackup(planted.filename)
    const after = new Database(tmpDbPath, { readonly: true })
    const key = after.prepare('SELECT revokedAt FROM ApiKey WHERE id = ?').get('k-rogue') as { revokedAt: string | null }
    const rogue = after.prepare('SELECT role FROM User WHERE id = ?').get('u-rogue') as { role: string }
    const honest = after.prepare('SELECT role FROM User WHERE id = ?').get('u-honest') as { role: string }
    after.close()
    expect(key.revokedAt).not.toBeNull()   // the planted key is dead on arrival…
    // …stamped in the exact text form Prisma writes (ISO-8601, explicit UTC
    // offset), so it reads back and sorts like every other DATETIME value.
    expect(key.revokedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+00:00$/)
    expect(rogue.role).toBe('member')      // the planted admin is demoted…
    expect(honest.role).toBe('member')     // …while an ordinary member is left alone
  })

  it('restoreBackup carries the audit trail forward instead of rolling it back', async () => {
    // A restore replaces AuditLog with the backup's rows — erasing every
    // record made between the backup and the restore. The pre-restore snapshot
    // still has them; the union must come out intact and unduplicated.
    const early = new Database(tmpDbPath)
    early.exec("INSERT INTO AuditLog (id, action, createdAt) VALUES ('a-early', 'news.create', '2026-09-01 00:00:00')")
    early.close()
    const old = await createBackup('manual')          // knows a-early, not a-late
    const later = new Database(tmpDbPath)
    later.exec("INSERT INTO AuditLog (id, action, createdAt) VALUES ('a-late', 'user.update', '2026-09-20 00:00:00')")
    later.close()
    await restoreBackup(old.filename)
    const after = new Database(tmpDbPath, { readonly: true })
    const ids = (after.prepare('SELECT id FROM AuditLog ORDER BY id').all() as Array<{ id: string }>).map(r => r.id)
    after.close()
    expect(ids).toEqual(['a-early', 'a-late'])
  })
})

describe('uploaded backups', () => {
  const dir = backupDir
  /** Files still under the staging name — must be none once a call has returned. */
  const strays = () => readdirSync(dir).filter(f => f.startsWith('upload-'))
  /** The bytes of a freshly taken backup: a valid upload by construction. */
  const validUploadBytes = async () => {
    const snap = await createBackup('manual')
    return readFileSync(join(dir, snap.filename))
  }

  it('files a valid upload as a listed backup that retention can prune', async () => {
    const info = saveUploadedBackup(await validUploadBytes())
    expect(info.trigger).toBe('upload')
    expect(info.filename).toMatch(/^backup-\d{8}T\d{6}-upload\.sqlite$/)
    expect(isValidBackupName(info.filename)).toBe(true)
    expect(listBackups().map(b => b.filename)).toContain(info.filename)
    expect(strays()).toEqual([])
    // Uploads used to be invisible to pruning and piled up forever.
    pruneBackups(1)
    expect(listBackups().length).toBeLessThanOrEqual(1)
  })

  it('rejects a file that is not a database and leaves nothing behind', () => {
    expect(() => saveUploadedBackup(Buffer.from('definitely not sqlite'))).toThrow(/不是有效的数据库备份/)
    expect(strays()).toEqual([])
  })

  it('two uploads inside one second do not overwrite each other', async () => {
    const bytes = await validUploadBytes()
    const a = saveUploadedBackup(bytes)
    const b = saveUploadedBackup(bytes)
    expect(a.filename).not.toBe(b.filename)
    expect(existsSync(join(dir, a.filename))).toBe(true)
    expect(existsSync(join(dir, b.filename))).toBe(true)
  })
})
