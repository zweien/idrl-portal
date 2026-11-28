import Database from 'better-sqlite3'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/**
 * Default every test to throwaway storage.
 *
 * lib/db, lib/backup and lib/uploads fall back to the developer's REAL dev
 * database, prisma/backups/ and uploads/ whenever DATABASE_URL / BACKUPS_DIR /
 * UPLOADS_DIR are unset. A test that merely exercises a job then reads the real
 * DB and leaves files beside real backups — the scheduler suite's backup job
 * did exactly that on every `pnpm test`, unnoticed because another suite's
 * cleanup happened to wipe the directory afterwards.
 *
 * Tests that need their own location keep assigning these variables themselves
 * (their top-level code runs after this file), which overrides what is set here.
 * The values are assigned unconditionally on purpose: a DATABASE_URL exported
 * in some shell must not be able to point the suite at a real database either.
 */

const root = join(tmpdir(), 'idrl-vitest', String(process.pid))

const dbPath = join(root, 'db.sqlite')
process.env.DATABASE_URL = `file:${dbPath}`
process.env.BACKUPS_DIR = join(root, 'backups')
process.env.UPLOADS_DIR = join(root, 'uploads')

// Code paths that only need "a SQLite file to copy" (the backup job) get a
// minimal valid one, so they exercise their real success path. Several worker
// processes may share one root, so creation must tolerate a lost race.
if (!existsSync(dbPath)) {
  mkdirSync(root, { recursive: true })
  try {
    const db = new Database(dbPath)
    try {
      db.exec('CREATE TABLE IF NOT EXISTS _prisma_migrations (id TEXT PRIMARY KEY)')
    } finally {
      db.close()
    }
  } catch {
    // Another worker created it in the meantime.
  }
}
