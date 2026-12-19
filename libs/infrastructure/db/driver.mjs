/**
 * The one module that touches the SQLite driver.
 *
 * Stable Drizzle ORM + better-sqlite3 (the pairing CodePlans runs on SQLite),
 * wrapped here so callers never import the driver and it can be swapped later.
 * Migrations are generated with drizzle-kit (libs/infrastructure/db/migrations)
 * and applied on open; tests run against ':memory:'.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from './schema.mjs'

export const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'migrations')

/**
 * Open a database (file path or ':memory:'), apply migrations and return
 * { db, sqlite, file, close }.
 */
export function openDatabase({ file = ':memory:', migrationsFolder = MIGRATIONS_DIR, migrateOnOpen = true } = {}) {
  const memory = file === ':memory:'
  if (!memory) fs.mkdirSync(path.dirname(file), { recursive: true })
  const sqlite = new Database(file)
  if (!memory) sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('foreign_keys = ON')
  const db = drizzle(sqlite, { schema })
  if (migrateOnOpen && fs.existsSync(migrationsFolder)) {
    migrate(db, { migrationsFolder })
  }
  return { db, sqlite, file, close: () => sqlite.close() }
}

export { schema }
