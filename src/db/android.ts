import { CompiledQuery, Kysely } from 'kysely'
import { fromKysely } from 'sqlite-remote-sync'
import type { SqliteAdapter } from 'sqlite-remote-sync'
import type { SQLiteDBConnection } from '@capacitor-community/sqlite'
import { CapacitorCommunitySqliteDialect } from './capacitor-dialect'
import { DDL_STATEMENTS, type DB, type Boot } from './db'

// Android keeps native Capacitor SQLite storage. The Kysely dialect wraps the
// connection; the sync engine runs through the same Kysely instance.
let conn: SQLiteDBConnection | null = null

const PROJECTS_DDL = `CREATE TABLE IF NOT EXISTS projects (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  unit       TEXT,
  emoji      TEXT NOT NULL,
  color      TEXT NOT NULL,
  sort       REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted    INTEGER NOT NULL DEFAULT 0,
  archived   INTEGER NOT NULL DEFAULT 0
)`

/** Rebuild the legacy 0.1.x `projects` table (extra remote_path/remote_etag). */
async function migrateLegacyProjects(c: SQLiteDBConnection): Promise<void> {
  const rows = (await c.query('PRAGMA table_info("projects")')).values ?? []
  if (!rows.length) return
  const existing = new Set(rows.map((r) => String((r as { name: unknown }).name)))
  if (!existing.has('remote_path') && !existing.has('remote_etag')) return

  const pick = (name: string, fallback: string) => (existing.has(name) ? name : fallback)
  await c.beginTransaction()
  try {
    await c.run('DROP TABLE IF EXISTS "projects__new"', [], false)
    await c.run(PROJECTS_DDL.replace('projects', 'projects__new'), [], false)
    await c.run(
      `INSERT INTO "projects__new" (id, name, description, unit, emoji, color, sort, created_at, updated_at, deleted, archived)
       SELECT ${pick('id', "''")}, ${pick('name', "''")},
              COALESCE(${pick('description', 'NULL')}, ''), ${pick('unit', 'NULL')},
              ${pick('emoji', "'📌'")}, ${pick('color', "'#22c55e'")},
              COALESCE(${pick('sort', 'NULL')}, 0),
              COALESCE(${pick('created_at', 'NULL')}, 0),
              COALESCE(${pick('updated_at', 'NULL')}, 0),
              COALESCE(${pick('deleted', 'NULL')}, 0),
              COALESCE(${pick('archived', 'NULL')}, 0)
       FROM "projects"`,
      [],
      false,
    )
    await c.run('DROP TABLE "projects"', [], false)
    await c.run('ALTER TABLE "projects__new" RENAME TO "projects"', [], false)
    await c.commitTransaction()
  } catch (e) {
    await c.rollbackTransaction().catch(() => {})
    throw e
  }
}

export async function initAndroidDB(): Promise<Boot> {
  const { SQLiteConnection, CapacitorSQLite } = await import('@capacitor-community/sqlite')
  const sqlite = new SQLiteConnection(CapacitorSQLite as unknown as Record<string, unknown>)
  const dbName = 'daily-habit'
  const cons = await sqlite.checkConnectionsConsistency()
  if (!cons.result) {
    await sqlite.createConnection(dbName, false, 'no-encryption', 1, false)
  }
  const c = await sqlite.retrieveConnection(dbName, false)
  await c.open()
  conn = c

  await migrateLegacyProjects(c)

  const db = new Kysely<DB>({
    dialect: new CapacitorCommunitySqliteDialect(c),
  })
  for (const stmt of DDL_STATEMENTS) {
    await db.executeQuery(CompiledQuery.raw(stmt))
  }

  const adapter = fromKysely(db, {
    compiledQuery: (sql, params) => CompiledQuery.raw(sql, params),
  })

  return { db, adapter }
}

export { conn }