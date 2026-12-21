/**
 * Past-session search — an SQLite FTS5 table over turn text, ritual-run
 * summaries and confirmed decisions. Read-only from the model's point of view:
 * the local tool `search_past_sessions(query)` returns the top matches with
 * their dates; nothing here mutates anything but the index itself.
 */
import { sql } from 'drizzle-orm'

const nowIso = () => new Date().toISOString()

/** Turn free text into a safe FTS5 MATCH expression (quoted tokens, OR'd). */
export function ftsQuery(query) {
  const tokens = String(query || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1)
  if (!tokens.length) return null
  return [...new Set(tokens)].slice(0, 12).map((t) => `"${t}"`).join(' OR ')
}

/** Plain words for a recorded decision's kind, so search results read naturally. */
export const DECISION_KIND_LABELS = Object.freeze({
  review_decision: 'Decision',
  registry_write: 'Recorded write',
  harness_handoff: 'Hand-off',
  design_note: 'Design note',
  memory_write: 'Memory',
  memory_forget: 'Memory',
  ritual_write: 'Ritual',
})

export function decisionSearchText(entry = {}) {
  const label = DECISION_KIND_LABELS[entry.kind] || String(entry.kind || 'decision').replace(/_/g, ' ')
  return `${label}: ${entry.summary || ''}${entry.targetRef ? ` (${entry.targetRef})` : ''}`
}

export function indexSessionText(db, { text, kind = 'turn', ref = null, at = nowIso() } = {}) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 4000)
  if (!clean) return null
  db.run(sql`INSERT INTO session_search (text, kind, ref, at) VALUES (${clean}, ${kind}, ${ref}, ${at})`)
  return { text: clean, kind, ref, at }
}

export function searchSessionText(db, query, { limit = 5 } = {}) {
  const match = ftsQuery(query)
  if (!match) return { matches: [] }
  const n = Math.max(1, Math.min(20, Number(limit) || 5))
  let rows = []
  try {
    rows = db.all(sql`SELECT text, kind, ref, at, bm25(session_search) AS score FROM session_search WHERE session_search MATCH ${match} ORDER BY score LIMIT ${n}`)
  } catch {
    rows = []
  }
  return {
    matches: rows.map((r) => ({
      at: r.at || null,
      kind: r.kind || 'turn',
      text: r.text || '',
      ref: r.ref || null,
      ...(typeof r.score === 'number' ? { score: r.score } : {}),
    })),
  }
}

/** The most recent indexed items, newest first (History opens on this). */
export function recentSessionText(db, { limit = 10 } = {}) {
  const n = Math.max(1, Math.min(50, Number(limit) || 10))
  let rows = []
  try {
    rows = db.all(sql`SELECT text, kind, ref, at FROM session_search ORDER BY at DESC LIMIT ${n}`)
  } catch {
    rows = []
  }
  return {
    matches: rows.map((r) => ({
      at: r.at || null,
      kind: r.kind || 'turn',
      text: r.text || '',
      ref: r.ref || null,
    })),
  }
}

/** Store wrapper the orchestrator's local tool calls. */
export function createSessionSearch(db, { now = nowIso } = {}) {
  return {
    index({ text, kind = 'turn', ref = null, at = null } = {}) {
      return indexSessionText(db, { text, kind, ref, at: at || now() })
    },
    search(query, opts = {}) {
      return searchSessionText(db, query, opts)
    },
    recent(opts = {}) {
      return recentSessionText(db, opts)
    },
  }
}
