/**
 * Memory repository — temporal facts Calvin remembers about the user and
 * their projects, in the style of Graphiti's model: facts are never deleted.
 * A fact that is forgotten or contradicted is closed by setting validTo (and
 * supersededBy when a newer fact replaces it).
 *
 * Caps keep memory small: at most 30 user facts and 50 facts per project in
 * force at once.
 */
import crypto from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { memories } from './schema.mjs'

export const MEMORY_CAPS = Object.freeze({ user: 30, project: 50 })
export const MEMORY_SCOPES = Object.freeze(['user', 'project'])

const STOPWORDS = new Set([
  'i', 'me', 'my', 'mine', 'you', 'your', 'we', 'our', 'us', 'the', 'a', 'an', 'that', 'this', 'these', 'those',
  'is', 'are', 'am', 'was', 'were', 'be', 'been', 'being', 'to', 'for', 'of', 'in', 'on', 'at', 'with', 'and', 'or',
  'but', 'it', 'its', 'do', 'does', 'did', 'dont', 'doesnt', 'not', 'no', 'yes', 'please', 'remember', 'forget',
  'always', 'never', 'really', 'just', 'so', 'than', 'then', 'as', 'by', 'from', 'about', 'into', 'over', 'should',
  'would', 'could', 'can', 'will', 'have', 'has', 'had', 'like', 'want', 'need',
])

const nowIso = () => new Date().toISOString()
const newId = () => crypto.randomUUID()

/** Trim, collapse whitespace and drop a trailing period. */
export function normalizeFactText(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]+$/, '')
    .trim()
}

/** Content tokens for overlap / contradiction detection. */
export function factTokens(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w))
}

function overlapCoefficient(a, b) {
  if (!a.length || !b.length) return 0
  const setB = new Set(b)
  const shared = new Set(a.filter((t) => setB.has(t))).size
  return shared / Math.min(a.length, b.length)
}

/** The in-force fact most likely contradicted by `text`, or null. */
export function findOverlapFact(facts, text) {
  const tokens = factTokens(text)
  if (!tokens.length) return null
  let best = null
  let bestScore = 0
  for (const fact of facts) {
    const score = overlapCoefficient(tokens, factTokens(fact.text))
    if (score >= 0.5 && score >= bestScore) {
      best = fact
      bestScore = score
    }
  }
  return best
}

function inForce(row, now) {
  return !row.validTo || String(row.validTo) > String(now)
}

/** Rows matching the scope/project filter (closed rows included unless asked). */
export function listMemories(db, { scope = null, projectId = null, includeClosed = false, now = nowIso() } = {}) {
  const rows = scope
    ? db.select().from(memories).where(eq(memories.scope, scope)).all()
    : db.select().from(memories).all()
  return rows
    .filter((r) => {
      if (scope === 'project' && projectId !== null && projectId !== undefined) return r.projectId === projectId
      if (scope === 'user') return true
      return true
    })
    .filter((r) => includeClosed || inForce(r, now))
    .sort((a, b) => String(a.validFrom).localeCompare(String(b.validFrom)) || String(a.createdAt).localeCompare(String(b.createdAt)))
}

export function getMemory(db, id) {
  return db.select().from(memories).where(eq(memories.id, id)).get() || null
}

/** Facts in force for a scope (and project when scope is 'project'). */
export function factsInForce(db, { scope = 'user', projectId = null, now = nowIso() } = {}) {
  if (scope === 'project') {
    return listMemories(db, { scope: 'project', projectId, now }).filter((r) => (projectId ? r.projectId === projectId : true))
  }
  return listMemories(db, { scope: 'user', now })
}

export function countFactsInForce(db, { scope = 'user', projectId = null, now = nowIso() } = {}) {
  return factsInForce(db, { scope, projectId, now }).length
}

export function addMemory(db, { scope = 'user', projectId = null, text, sourceKind = 'turn', sourceRef = null, now = nowIso() }) {
  const clean = normalizeFactText(text)
  if (!clean) throw new Error('A remembered fact needs some text')
  const row = {
    id: newId(),
    scope: MEMORY_SCOPES.includes(scope) ? scope : 'user',
    projectId: scope === 'project' ? projectId || null : null,
    text: clean,
    sourceKind: ['turn', 'ritual', 'decision'].includes(sourceKind) ? sourceKind : 'turn',
    sourceRef: sourceRef || null,
    validFrom: now,
    validTo: null,
    supersededBy: null,
    createdAt: now,
  }
  db.insert(memories).values(row).run()
  return row
}

/** Close a fact because a newer one replaces it. Nothing is deleted. */
export function supersedeMemory(db, id, byId, now = nowIso()) {
  const existing = getMemory(db, id)
  if (!existing) return null
  const next = { validTo: existing.validTo || now, supersededBy: byId || existing.supersededBy || null }
  db.update(memories).set(next).where(eq(memories.id, id)).run()
  return { ...existing, ...next }
}

/** Close a fact the user asked to forget. The row stays for history. */
export function forgetMemory(db, id, now = nowIso()) {
  const existing = getMemory(db, id)
  if (!existing) return null
  const next = { validTo: existing.validTo || now }
  db.update(memories).set(next).where(eq(memories.id, id)).run()
  return { ...existing, ...next }
}

/** Explicit user edit from Settings: the fact's text changes in place. */
export function editMemory(db, id, text) {
  const existing = getMemory(db, id)
  if (!existing) return null
  const clean = normalizeFactText(text)
  if (!clean) throw new Error('A remembered fact needs some text')
  db.update(memories).set({ text: clean }).where(eq(memories.id, id)).run()
  return { ...existing, text: clean }
}

/**
 * Store wrapper used by the orchestrator and HTTP server. All writes go through
 * the caps and contradiction rules here so every caller behaves the same.
 */
export function createMemoryStore(db, { now = nowIso } = {}) {
  return {
    caps: MEMORY_CAPS,
    list({ scope = null, projectId = null, includeClosed = false } = {}) {
      return listMemories(db, { scope, projectId, includeClosed, now: now() })
    },
    factsInForce({ scope = 'user', projectId = null } = {}) {
      return factsInForce(db, { scope, projectId, now: now() })
    },
    /** All facts in force that belong in a model conversation: user + this project. */
    factsForContext({ projectId = null } = {}) {
      const at = now()
      return [
        ...factsInForce(db, { scope: 'user', now: at }).map((f) => ({ ...f, scope: 'user' })),
        ...(projectId ? factsInForce(db, { scope: 'project', projectId, now: at }).map((f) => ({ ...f, scope: 'project' })) : []),
      ]
    },
    count({ scope = 'user', projectId = null } = {}) {
      return countFactsInForce(db, { scope, projectId, now: now() })
    },
    findOverlap({ scope = 'user', projectId = null, text }) {
      return findOverlapFact(factsInForce(db, { scope, projectId, now: now() }), text)
    },
    /**
     * Remember a fact. Refuses at the cap unless it supersedes an existing fact.
     * When `supersedesId` is not given, a contradicting fact is found and closed.
     */
    remember({ scope = 'user', projectId = null, text, sourceKind = 'turn', sourceRef = null, supersedesId = null } = {}) {
      const clean = normalizeFactText(text)
      if (!clean) return { ok: false, reason: 'empty', error: 'There is nothing to remember.' }
      const at = now()
      const normScope = MEMORY_SCOPES.includes(scope) ? scope : 'user'
      const inForceNow = factsInForce(db, { scope: normScope, projectId: normScope === 'project' ? projectId : null, now: at })
      const cap = MEMORY_CAPS[normScope] || MEMORY_CAPS.user
      let supersedes = supersedesId ? inForceNow.find((f) => f.id === supersedesId) || null : findOverlapFact(inForceNow, clean)
      if (!supersedes && inForceNow.length >= cap) {
        return {
          ok: false,
          reason: 'cap',
          cap,
          count: inForceNow.length,
          error: `I already remember ${cap} ${normScope === 'project' ? 'project' : 'user'} facts — that is the limit. Forget or edit one in Settings first.`,
        }
      }
      const fact = addMemory(db, { scope: normScope, projectId: normScope === 'project' ? projectId : null, text: clean, sourceKind, sourceRef, now: at })
      let superseded = null
      if (supersedes) superseded = supersedeMemory(db, supersedes.id, fact.id, at)
      return { ok: true, fact, superseded: superseded || null }
    },
    forget({ id } = {}) {
      const at = now()
      const closed = forgetMemory(db, id, at)
      return closed ? { ok: true, fact: closed } : { ok: false, reason: 'not_found' }
    },
    forgetMany({ ids = [] } = {}) {
      const at = now()
      const closed = []
      for (const id of ids) {
        const row = forgetMemory(db, id, at)
        if (row) closed.push(row)
      }
      return { ok: closed.length > 0, facts: closed }
    },
    edit({ id, text } = {}) {
      try {
        const fact = editMemory(db, id, text)
        return fact ? { ok: true, fact } : { ok: false, reason: 'not_found' }
      } catch (err) {
        return { ok: false, reason: 'invalid', error: err?.message || String(err) }
      }
    },
  }
}
