/**
 * Repository functions over the Calvin database. Everything else in Calvin
 * calls these; only this folder imports the driver/schema.
 */
import crypto from 'node:crypto'
import { and, desc, eq } from 'drizzle-orm'
import { connectorConfigs, decisions, foremanEvents, harnessSessions, projects, ritualRuns, settings } from './schema.mjs'

const nowIso = () => new Date().toISOString()
const newId = () => crypto.randomUUID()

/** A keychain reference stored in the database instead of a secret value. */
export function secretRef(name) {
  return `secret:${name}`
}

export function isSecretRef(value) {
  return typeof value === 'string' && value.startsWith('secret:')
}

// ---------- projects ----------

export function upsertProject(db, project) {
  const now = nowIso()
  const existing = project.id ? db.select().from(projects).where(eq(projects.id, project.id)).get() : null
  const row = {
    id: project.id || newId(),
    name: project.name,
    repoPath: project.repoPath,
    registryConnectorId: project.registryConnectorId ?? existing?.registryConnectorId ?? null,
    registryProductId: project.registryProductId ?? existing?.registryProductId ?? null,
    codeHostConnectorId: project.codeHostConnectorId ?? existing?.codeHostConnectorId ?? null,
    codeHostRepo: project.codeHostRepo ?? existing?.codeHostRepo ?? null,
    active: project.active === undefined ? existing?.active ?? false : Boolean(project.active),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  }
  if (existing) db.update(projects).set(row).where(eq(projects.id, row.id)).run()
  else db.insert(projects).values(row).run()
  return getProject(db, row.id)
}

export function getProject(db, id) {
  return db.select().from(projects).where(eq(projects.id, id)).get() || null
}

export function listProjects(db) {
  return db.select().from(projects).orderBy(desc(projects.updatedAt)).all()
}

export function setActiveProject(db, id) {
  db.update(projects).set({ active: false, updatedAt: nowIso() }).run()
  if (id) db.update(projects).set({ active: true, updatedAt: nowIso() }).where(eq(projects.id, id)).run()
  return getActiveProject(db)
}

export function getActiveProject(db) {
  return db.select().from(projects).where(eq(projects.active, true)).get() || null
}

// ---------- harness sessions ----------

export function upsertHarnessSession(db, session) {
  const now = nowIso()
  const existing = db.select().from(harnessSessions).where(eq(harnessSessions.id, session.id)).get()
  const row = {
    id: session.id || newId(),
    projectId: session.projectId ?? existing?.projectId ?? null,
    harness: session.harness || 'claude-code',
    sessionId: session.sessionId,
    cwd: session.cwd ?? existing?.cwd ?? null,
    status: session.status || existing?.status || 'idle',
    startedAt: existing?.startedAt || session.startedAt || now,
    lastSeenAt: now,
    summary: session.summary ?? existing?.summary ?? null,
  }
  if (existing) db.update(harnessSessions).set(row).where(eq(harnessSessions.id, row.id)).run()
  else db.insert(harnessSessions).values(row).run()
  return row
}

export function listHarnessSessions(db, projectId = null) {
  const q = projectId ? db.select().from(harnessSessions).where(eq(harnessSessions.projectId, projectId)) : db.select().from(harnessSessions)
  return q.orderBy(desc(harnessSessions.lastSeenAt)).all()
}

// ---------- connector configs (no secrets) ----------

export function upsertConnectorConfig(db, config) {
  const now = nowIso()
  const existing = db.select().from(connectorConfigs).where(eq(connectorConfigs.id, config.id)).get()
  const row = {
    id: config.id || newId(),
    kind: config.kind,
    provider: config.provider,
    projectId: config.projectId ?? existing?.projectId ?? null,
    configJson: JSON.stringify(config.config || {}),
    enabled: config.enabled === undefined ? existing?.enabled ?? true : Boolean(config.enabled),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  }
  if (existing) db.update(connectorConfigs).set(row).where(eq(connectorConfigs.id, row.id)).run()
  else db.insert(connectorConfigs).values(row).run()
  return { ...row, config: JSON.parse(row.configJson) }
}

export function listConnectorConfigs(db, { kind = null, projectId = null } = {}) {
  const rows = db.select().from(connectorConfigs).all()
  return rows
    .filter((r) => (!kind || r.kind === kind) && (!projectId || r.projectId === projectId || r.projectId === null))
    .map((r) => ({ ...r, config: JSON.parse(r.configJson || '{}') }))
}

// ---------- settings ----------

export function getSetting(db, key) {
  const row = db.select().from(settings).where(eq(settings.key, key)).get()
  if (!row) return undefined
  try {
    return JSON.parse(row.valueJson)
  } catch {
    return undefined
  }
}

export function setSetting(db, key, value) {
  const now = nowIso()
  const valueJson = JSON.stringify(value ?? null)
  const existing = db.select().from(settings).where(eq(settings.key, key)).get()
  if (existing) db.update(settings).set({ valueJson, updatedAt: now }).where(eq(settings.key, key)).run()
  else db.insert(settings).values({ key, valueJson, updatedAt: now }).run()
  return value
}

export function getAllSettings(db) {
  const out = {}
  for (const row of db.select().from(settings).all()) {
    try {
      out[row.key] = JSON.parse(row.valueJson)
    } catch {
      /* skip unreadable rows */
    }
  }
  return out
}

// ---------- ritual runs ----------

export function startRitualRun(db, { id = null, projectId = null, ritualId, title, modality = null, startedAt = null }) {
  const row = {
    id: id || newId(),
    projectId,
    ritualId,
    title,
    stepIndex: 0,
    status: 'running',
    startedAt: startedAt || nowIso(),
    completedAt: null,
    modalityLast: modality,
  }
  db.insert(ritualRuns).values(row).run()
  return row
}

export function updateRitualRun(db, id, patch = {}) {
  const existing = db.select().from(ritualRuns).where(eq(ritualRuns.id, id)).get()
  if (!existing) return null
  const next = {
    stepIndex: patch.stepIndex ?? existing.stepIndex,
    status: patch.status ?? existing.status,
    completedAt: patch.status && patch.status !== 'running' ? patch.completedAt || nowIso() : existing.completedAt,
    modalityLast: patch.modality ?? existing.modalityLast,
  }
  db.update(ritualRuns).set(next).where(eq(ritualRuns.id, id)).run()
  return { ...existing, ...next }
}

export function getRitualRun(db, id) {
  return db.select().from(ritualRuns).where(eq(ritualRuns.id, id)).get() || null
}

export function listRitualRuns(db, { projectId = null, limit = 50 } = {}) {
  const rows = projectId ? db.select().from(ritualRuns).where(eq(ritualRuns.projectId, projectId)).all() : db.select().from(ritualRuns).all()
  return rows.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0, limit)
}

// ---------- decisions ----------

export function recordDecision(db, { id = null, projectId = null, kind = 'review_decision', summary, targetRef = null, modality = 'text', confirmedAt = null, readback = null }) {
  const row = {
    id: id || newId(),
    projectId,
    kind,
    summary: String(summary || ''),
    targetRef,
    modality: ['voice', 'text', 'card'].includes(modality) ? modality : 'text',
    confirmedAt: confirmedAt || nowIso(),
    readback,
  }
  db.insert(decisions).values(row).run()
  return row
}

export function listDecisions(db, { projectId = null, limit = 50 } = {}) {
  const rows = projectId ? db.select().from(decisions).where(eq(decisions.projectId, projectId)).all() : db.select().from(decisions).all()
  return rows.sort((a, b) => String(b.confirmedAt).localeCompare(String(a.confirmedAt))).slice(0, limit)
}

// ---------- foreman events ----------

function decodeForemanEvent(row) {
  if (!row) return null
  let payload = {}
  try {
    payload = JSON.parse(row.payloadJson || '{}')
  } catch {
    payload = {}
  }
  const { payloadJson: _ignored, ...rest } = row
  return { ...rest, payload }
}

/** Find the foreman event for a (kind, ref) pair — the dedupe key. */
export function getForemanEvent(db, kind, ref) {
  const row = db
    .select()
    .from(foremanEvents)
    .where(and(eq(foremanEvents.kind, kind), eq(foremanEvents.ref, String(ref))))
    .get()
  return decodeForemanEvent(row)
}

export function getForemanEventById(db, id) {
  return decodeForemanEvent(db.select().from(foremanEvents).where(eq(foremanEvents.id, id)).get())
}

export function listForemanEvents(db, { kind = null, status = null } = {}) {
  const rows = db.select().from(foremanEvents).all()
  return rows
    .filter((r) => (!kind || r.kind === kind) && (!status || r.status === status))
    .map(decodeForemanEvent)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
}

/**
 * Insert or update the event for (kind, ref). `now` is an ISO timestamp
 * (injectable so tests can pin it).
 */
export function upsertForemanEvent(db, { id = null, kind, ref, status = 'queued', firedAt = null, snoozedUntil = null, payload = {}, now = null }) {
  const at = now || nowIso()
  const key = String(ref)
  const existing = db
    .select()
    .from(foremanEvents)
    .where(and(eq(foremanEvents.kind, kind), eq(foremanEvents.ref, key)))
    .get()
  if (existing) {
    const next = {
      status: status ?? existing.status,
      firedAt: firedAt !== undefined ? firedAt : existing.firedAt,
      snoozedUntil: snoozedUntil !== undefined ? snoozedUntil : existing.snoozedUntil,
      payloadJson: payload !== undefined ? JSON.stringify(payload || {}) : existing.payloadJson,
      updatedAt: at,
    }
    db.update(foremanEvents).set(next).where(eq(foremanEvents.id, existing.id)).run()
    return getForemanEventById(db, existing.id)
  }
  const row = {
    id: id || newId(),
    kind,
    ref: key,
    status,
    firedAt,
    snoozedUntil,
    payloadJson: JSON.stringify(payload || {}),
    createdAt: at,
    updatedAt: at,
  }
  db.insert(foremanEvents).values(row).run()
  return getForemanEventById(db, row.id)
}

export function updateForemanEvent(db, id, patch = {}, { now = null } = {}) {
  const existing = db.select().from(foremanEvents).where(eq(foremanEvents.id, id)).get()
  if (!existing) return null
  const next = {
    status: patch.status ?? existing.status,
    firedAt: patch.firedAt !== undefined ? patch.firedAt : existing.firedAt,
    snoozedUntil: patch.snoozedUntil !== undefined ? patch.snoozedUntil : existing.snoozedUntil,
    payloadJson: patch.payload !== undefined ? JSON.stringify(patch.payload || {}) : existing.payloadJson,
    updatedAt: now || nowIso(),
  }
  db.update(foremanEvents).set(next).where(eq(foremanEvents.id, id)).run()
  return getForemanEventById(db, id)
}
