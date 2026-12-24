import type { Kysely } from 'kysely'
import type { DB, ProjectsRow, CheckinsRow } from './db'

const MIGRATED_KEY = 'daily-habit.nativeMigrated'

/** Copy rows from the legacy native Capacitor SQLite database into the web DB. */
async function copyNativeRows(db: Kysely<DB>): Promise<boolean> {
  const { SQLiteConnection, CapacitorSQLite } = await import('@capacitor-community/sqlite')
  const sqlite = new SQLiteConnection(CapacitorSQLite as unknown as Record<string, unknown>)
  const dbName = 'daily-habit'

  const exists = await sqlite.isDatabase(dbName)
  if (!exists.result) return true

  const cons = await sqlite.checkConnectionsConsistency()
  if (!cons.result) {
    await sqlite.createConnection(dbName, false, 'no-encryption', 1, false)
  }
  const c = await sqlite.retrieveConnection(dbName, false)
  await c.open()

  try {
    const existing = await db.selectFrom('projects').select('id').limit(1).execute()
    if (existing.length) return true

    const projectRows = ((await c.query('SELECT * FROM projects')).values ?? []) as ProjectsRow[]
    const checkinRows = ((await c.query('SELECT * FROM checkins')).values ?? []) as CheckinsRow[]

    if (projectRows.length) {
      await db.insertInto('projects').values(
        projectRows.map((r) => ({
          id: String(r.id),
          name: String(r.name ?? ''),
          description: String(r.description ?? ''),
          unit: r.unit ?? null,
          emoji: String(r.emoji ?? '📌'),
          color: String(r.color ?? '#22c55e'),
          sort: Number(r.sort ?? 0),
          created_at: Number(r.created_at ?? 0),
          updated_at: Number(r.updated_at ?? 0),
          deleted: Number(r.deleted ?? 0),
          archived: Number(r.archived ?? 0),
        })),
      ).execute()
    }
    if (checkinRows.length) {
      await db.insertInto('checkins').values(
        checkinRows.map((r) => ({
          project_id: String(r.project_id),
          date: String(r.date),
          status: String(r.status ?? 'done'),
          value: r.value ?? null,
          note: r.note ?? null,
          updated_at: Number(r.updated_at ?? 0),
        })),
      ).execute()
    }
    return true
  } finally {
    await c.close().catch(() => {})
  }
}

/** One-time migration of native SQLite data on Android. Never blocks app boot. */
export async function migrateNativeData(db: Kysely<DB>): Promise<void> {
  if (localStorage.getItem(MIGRATED_KEY)) return
  try {
    const done = await copyNativeRows(db)
    if (done) localStorage.setItem(MIGRATED_KEY, '1')
  } catch (e) {
    console.warn('native data migration failed', e)
  }
}
