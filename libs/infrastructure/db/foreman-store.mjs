/**
 * Foreman event store.
 *
 * The domain Foreman owns the watcher logic but never touches SQLite: it is
 * handed one of these small synchronous stores. `createForemanStore(db)` uses
 * Calvin's database (events survive restarts); `createMemoryForemanStore()` is
 * the fallback when no database path is configured (dev/tests).
 *
 * Shape: get(kind, ref), getById(id), list({ kind, status }), upsert(event),
 * update(id, patch), now().
 */
import { getForemanEvent, getForemanEventById, listForemanEvents, updateForemanEvent, upsertForemanEvent } from './repositories.mjs'

export function createForemanStore(db, { now = () => new Date().toISOString() } = {}) {
  return {
    persistent: true,
    now,
    get: (kind, ref) => getForemanEvent(db, kind, ref),
    getById: (id) => getForemanEventById(db, id),
    list: (filter = {}) => listForemanEvents(db, filter),
    upsert: (event) => upsertForemanEvent(db, { ...event, now: event.now || now() }),
    update: (id, patch = {}) => updateForemanEvent(db, id, patch, { now: now() }),
  }
}

export function createMemoryForemanStore({ now = () => new Date().toISOString() } = {}) {
  const rows = new Map()
  let seq = 0
  const clone = (row) => (row ? { ...row, payload: { ...(row.payload || {}) } } : null)
  const find = (kind, ref) => [...rows.values()].find((r) => r.kind === kind && r.ref === String(ref)) || null
  return {
    persistent: false,
    now,
    get: (kind, ref) => clone(find(kind, ref)),
    getById: (id) => clone(rows.get(id) || null),
    list: (filter = {}) =>
      [...rows.values()]
        .filter((r) => (!filter.kind || r.kind === filter.kind) && (!filter.status || r.status === filter.status))
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
        .map(clone),
    upsert: (event) => {
      const at = event.now || now()
      const existing = find(event.kind, event.ref)
      if (existing) {
        Object.assign(existing, {
          status: event.status ?? existing.status,
          firedAt: event.firedAt !== undefined ? event.firedAt : existing.firedAt,
          snoozedUntil: event.snoozedUntil !== undefined ? event.snoozedUntil : existing.snoozedUntil,
          payload: event.payload !== undefined ? { ...(event.payload || {}) } : existing.payload,
          updatedAt: at,
        })
        return clone(existing)
      }
      const row = {
        id: event.id || `fe-${++seq}`,
        kind: event.kind,
        ref: String(event.ref),
        status: event.status || 'queued',
        firedAt: event.firedAt ?? null,
        snoozedUntil: event.snoozedUntil ?? null,
        payload: { ...(event.payload || {}) },
        createdAt: at,
        updatedAt: at,
      }
      rows.set(row.id, row)
      return clone(row)
    },
    update: (id, patch = {}) => {
      const existing = rows.get(id)
      if (!existing) return null
      Object.assign(existing, {
        status: patch.status ?? existing.status,
        firedAt: patch.firedAt !== undefined ? patch.firedAt : existing.firedAt,
        snoozedUntil: patch.snoozedUntil !== undefined ? patch.snoozedUntil : existing.snoozedUntil,
        payload: patch.payload !== undefined ? { ...(patch.payload || {}) } : existing.payload,
        updatedAt: now(),
      })
      return clone(existing)
    },
  }
}
