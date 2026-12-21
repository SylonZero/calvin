/**
 * Desk + history builders for the v3 UI.
 *
 * The desk endpoint returns real state for the whole first screen: what is
 * waiting on the builder (the review queue with plain section labels), coding
 * agent sessions that are running or finished, what was recorded today, the
 * pending proactive offer, connection health and the project registry.
 *
 * Story fix 1: a finished coding session the builder has already walked
 * through (a design note was recorded for it today) is not listed under
 * Running — it shows under Recorded today via its design note.
 *
 * Story fix 2: a queue row is marked `running: true` while a harness session
 * is still working on it, so the UI (and the engine) never approves a subject
 * that is still being built.
 *
 * Infrastructure only: the plain section labels are injected by the app (from
 * libs/domain/src/skills/my-work.mjs lensLabel) so this module never imports
 * the domain layer.
 */

import { getActiveProject, listDecisions, listForemanEvents, listProjects } from '../db/repositories.mjs'
import { plainRowLine, plainSectionLabel, plainSectionLabelFor, plainWhy } from '../plain.mjs'

const FALLBACK_SECTION_LABELS = Object.freeze({
  blocking: 'Needs your decision',
  look_again: 'Changed since you approved',
  catch_up: 'New since you last looked',
  requested: 'Asked by someone',
  unrequested: 'No review yet',
  optional: 'Optional',
})

export function defaultSectionLabel(section) {
  const key = String(section || '')
  if (FALLBACK_SECTION_LABELS[key]) return FALLBACK_SECTION_LABELS[key]
  return plainSectionLabel(key)
}

/** Plain one-line description for a queue row (never the raw CodePlans headline). */
export function plainRow(row) {
  return plainRowLine(row)
}

const SECTION_ORDER = ['blocking', 'look_again', 'catch_up', 'requested', 'unrequested', 'optional']

/** Plain words for a recorded decision kind (matches the History labels). */
export const DECISION_KIND_LABELS = Object.freeze({
  design_note: 'Design note',
  harness_handoff: 'Hand-off',
  review_decision: 'Decision',
  registry_write: 'Recorded',
  feature_spec: 'Spec',
  feature_plan: 'Code plan',
  memory_write: 'Memory',
  memory_forget: 'Memory',
  ritual_write: 'Ritual',
})

export const HISTORY_KIND_LABELS = Object.freeze({
  turn: 'Conversation',
  decision: 'Decision',
  ritual: 'Ritual',
})

const TITLE_STOP = new Set([
  'the', 'a', 'an', 'and', 'or', 'for', 'of', 'to', 'in', 'on', 'with', 'what', 'changed', 'change', 'about', 'from',
  'this', 'that', 'it', 'is', 'are', 'was', 'were', 'by', 'at', 'as', 'be', 'has', 'have', 'had', 'will', 'can', 'do',
  'does', 'did', 'not', 'no', 'yes', 'new', 'add', 'added', 'update', 'updated', 'session', 'claude', 'code', 'summary',
])

/** Normalise a title / task / last message for loose comparison. */
export function normalizeTitle(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/^\s*(?:what changed|what we changed|hand off|hand-off|design note)\s*:\s*/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function titleTokens(text) {
  return normalizeTitle(text)
    .split(' ')
    .filter((w) => w.length > 2 && !TITLE_STOP.has(w))
}

/**
 * Loose title match: one contains the other, or they share most of the
 * significant words (so "What changed: Fix invoice PDF totals" matches the
 * session that "Fixed the invoice PDF totals and tests pass").
 */
export function titlesOverlap(a, b) {
  const na = normalizeTitle(a)
  const nb = normalizeTitle(b)
  if (!na || !nb) return false
  if (na === nb || na.includes(nb) || nb.includes(na)) return true
  const ta = new Set(titleTokens(a))
  const tb = new Set(titleTokens(b))
  if (!ta.size || !tb.size) return false
  const shared = [...ta].filter((t) => tb.has(t)).length
  return shared >= 2 && shared / Math.min(ta.size, tb.size) >= 0.6
}

/** Map harness session statuses onto the desk's four states. */
export function mapSessionStatus(status) {
  const s = String(status || '').toLowerCase()
  if (/run|progress|active|working|building/.test(s)) return 'running'
  if (/done|complet|finish|success|pass/.test(s)) return 'finished'
  if (/err|fail/.test(s)) return 'error'
  return 'idle'
}

function localDayKey(date) {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return null
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function firstLine(text, max = 72) {
  const line = String(text || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || ''
  if (line.length <= max) return line
  return `${line.slice(0, max - 1).trimEnd()}…`
}

function decisionTitle(decision) {
  const ref = String(decision?.targetRef || '').trim()
  if (ref) return ref
  const summary = String(decision?.summary || '')
    .replace(/^(?:Done|Recorded|Deferred|Cancelled)\.\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  return summary.length > 80 ? `${summary.slice(0, 77)}…` : summary || 'Decision'
}

function decisionText(decision) {
  // The target ref is the subject the decision was about ("What changed: Auth
  // sessions"); fall back to the summary only when there is no ref.
  return String(decision?.targetRef || decision?.summary || '').trim()
}

function mapQueueRow(row, section, label) {
  const subjectType = row.subjectType === 'code_plan' ? 'code_plan' : 'spec'
  const sec = row.section || section
  const base = {
    key: row.key || `${subjectType}:${row.subjectId}`,
    subjectType,
    subjectId: row.subjectId || null,
    title: row.title || 'Untitled',
    section: sec,
    sectionLabel: label(sec),
    verb: row.verb || 'Review',
    version: row.version ?? null,
    why: Array.isArray(row.why) ? row.why : [],
    whyPlain: plainWhy(row),
    headline: row.headline || null,
    effort: row.effort ?? null,
    canDecide: Boolean(row.canDecide || row.canRatify),
    canRatify: Boolean(row.canRatify),
    required: row.required === undefined ? null : Boolean(row.required),
    versionsBehind: row.versionsBehind ?? null,
    deliveryState: row.deliveryState || null,
    requestedByName: row.requestedByName || null,
    reviewId: row.reviewId || null,
    product: row.product || row.productName || null,
    running: false,
  }
  // A blocking row the user cannot decide is "Waiting on your comment", never
  // "Needs your decision" (the left rail and chips follow the same rule).
  base.sectionLabel = plainSectionLabelFor(base)
  base.line = plainRowLine(base)
  return base
}

async function probeVoice(voiceUrl, fetchImpl) {
  if (!voiceUrl) return false
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 400)
  try {
    const res = await fetchImpl(`${String(voiceUrl).replace(/\/$/, '')}/health`, { signal: controller.signal })
    return Boolean(res?.ok)
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Build the desk snapshot.
 * @param {object} opts
 * @param {object|null} [opts.session]   the app session ({ orchestrator, harnessConnector, foreman, ... })
 * @param {object|null} [opts.database]  openDatabase() result ({ db })
 * @param {object|null} [opts.store]     SettingsStore (for foreman settings)
 * @param {boolean} [opts.configured]    whether a CodePlans account is configured (or demo mode)
 * @param {string|null} [opts.voiceUrl]  speech service HTTP base URL
 * @param {(section:string)=>string} [opts.sectionLabel]
 * @param {()=>Date} [opts.now]
 * @param {typeof fetch} [opts.fetchImpl]
 */
export async function buildDesk({
  session = null,
  database = null,
  store = null,
  configured = true,
  voiceUrl = null,
  sectionLabel = defaultSectionLabel,
  now = () => new Date(),
  fetchImpl = fetch,
} = {}) {
  const label = (section) => sectionLabel(section)
  const today = localDayKey(now())

  // --- recorded today (confirmed decisions from the local database) ---
  const decisions = database ? listDecisions(database.db, { limit: 200 }) : []
  const todays = decisions.filter((d) => localDayKey(d.confirmedAt) === today)
  const designNotes = todays.filter((d) => d.kind === 'design_note')
  const records = todays.map((d) => ({
    id: d.id,
    kind: DECISION_KIND_LABELS[d.kind] || String(d.kind || 'Decision').replace(/_/g, ' '),
    kindId: d.kind,
    title: decisionTitle(d),
    at: d.confirmedAt,
  }))

  // --- projects ---
  const projectList = database ? listProjects(database.db) : []
  const activeProject = database ? getActiveProject(database.db) : null
  const projects = {
    active: activeProject ? { id: activeProject.id, name: activeProject.name } : null,
    list: projectList.map((p) => ({ id: p.id, name: p.name, active: Boolean(p.active) })),
  }

  // --- coding agent sessions ---
  const harness = session?.harnessConnector || null
  let rawSessions = []
  let agentAvailable = false
  if (harness) {
    try {
      const detected = await harness.callTool('detect', {})
      agentAvailable = Boolean(detected?.available)
    } catch {
      agentAvailable = false
    }
    try {
      rawSessions = (await harness.callTool('list_sessions', {})) || []
      if (!Array.isArray(rawSessions)) rawSessions = []
    } catch {
      rawSessions = []
    }
  }
  // Task labels from foreman events (a hand-off names the task for its session).
  const taskBySession = new Map()
  if (database) {
    try {
      for (const ev of listForemanEvents(database.db)) {
        const task = ev?.payload?.task || ev?.payload?.title
        if (ev?.ref && task && (ev.kind === 'harness_finished' || ev.kind === 'handoff')) taskBySession.set(String(ev.ref), String(task))
      }
    } catch {
      /* best effort */
    }
  }
  const sessionEntries = rawSessions.map((s, i) => {
    const id = String(s.sessionId || s.id || `session-${i + 1}`)
    const lastMessage = String(s.lastMessage || '').trim()
    const task = taskBySession.get(id) || (s.title ? String(s.title) : null)
    const title = task || firstLine(lastMessage) || `Claude Code session ${id.slice(0, 8)}`
    return {
      id,
      title,
      task,
      lastMessage: lastMessage.slice(0, 300),
      rawStatus: s.status || null,
      status: mapSessionStatus(s.status),
      done: 0,
      total: 0,
      filesChanged: Array.isArray(s.filesTouched) ? s.filesTouched.length : 0,
      updatedAt: s.lastTimestamp || s.updatedAt || null,
    }
  })

  // --- review queue (CodePlans) ---
  let codeplans = configured ? 'ok' : 'missing'
  let queueError = null
  const queue = { rows: [], sections: [], total: 0, suggestedPass: [] }
  const client = session?.orchestrator?.client || null
  if (client) {
    try {
      const summary = (await client.callTool('get_review_queue', {})) || {}
      queue.total = Number(summary.total || 0)
      queue.suggestedPass = Array.isArray(summary.suggestedPass) ? summary.suggestedPass : []
      const summarySections = Array.isArray(summary.sections) ? summary.sections : []
      queue.sections = summarySections
        .filter((s) => s && Number(s.count) > 0)
        .map((s) => ({ section: s.section, label: label(s.section), count: Number(s.count) || 0, top: s.top || null }))
      // Rows per section (the summary only carries the top rows in `next`).
      const seen = new Set()
      const addRows = (items, section) => {
        for (const r of items || []) {
          if (!r || !r.subjectId) continue
          const mapped = mapQueueRow(r, section, label)
          if (seen.has(mapped.key)) continue
          seen.add(mapped.key)
          queue.rows.push(mapped)
        }
      }
      for (const s of summarySections.filter((x) => x && Number(x.count) > 0)) {
        try {
          const res = (await client.callTool('get_review_queue', { section: s.section, limit: 25 })) || {}
          addRows(res.items, s.section)
        } catch {
          /* fall back to summary.next below */
        }
      }
      if (summary.next?.length) {
        for (const r of summary.next) {
          if (r && r.subjectId && !queue.rows.some((row) => row.key === (r.key || `${r.subjectType}:${r.subjectId}`))) addRows([r], r.section || 'requested')
        }
      }
      // Keep the plain section order on the rows too.
      const order = (sec) => {
        const i = SECTION_ORDER.indexOf(sec)
        return i < 0 ? SECTION_ORDER.length : i
      }
      queue.rows.sort((a, b) => order(a.section) - order(b.section))
    } catch (err) {
      codeplans = 'down'
      queueError = err?.message || String(err)
    }
  }

  // --- running flags (story fix 2): match queue rows to running sessions ---
  const matchSession = (row) =>
    sessionEntries.find(
      (s) =>
        titlesOverlap(s.title, row.title) ||
        titlesOverlap(s.task, row.title) ||
        titlesOverlap(s.lastMessage, row.title) ||
        titlesOverlap(s.title, row.headline),
    ) || null
  const progressFetched = new Set()
  for (const row of queue.rows) {
    const hit = matchSession(row)
    row.running = Boolean(hit && hit.status === 'running')
    row.line = plainRowLine(row)
    if (hit) {
      row.sessionId = hit.id
      // Progress for the desk: tasks done / total from the plan itself.
      if (client && row.subjectType === 'code_plan' && row.subjectId && !progressFetched.has(row.subjectId)) {
        progressFetched.add(row.subjectId)
        try {
          const plan = await client.callTool('get_code_plan', { id: row.subjectId })
          const tasks = Array.isArray(plan?.tasks) ? plan.tasks : []
          if (tasks.length) {
            hit.total = tasks.length
            hit.done = tasks.filter((t) => t.status === 'done').length
          }
        } catch {
          /* progress is best effort */
        }
      }
    }
  }

  // --- files changed for the sessions shown (best effort, a few calls) ---
  if (harness) {
    for (const s of sessionEntries.slice(0, 8)) {
      try {
        const changes = (await harness.callTool('get_session_changes', { sessionId: s.id })) || {}
        if (Array.isArray(changes.filesTouched)) s.filesChanged = changes.filesTouched.length
        if (changes.lastMessage && !s.lastMessage) s.lastMessage = String(changes.lastMessage).slice(0, 300)
      } catch {
        /* best effort */
      }
    }
  }

  // --- story fix 1: a walked-through finished session leaves Running ---
  const walkedThrough = (s) =>
    designNotes.some((d) => {
      const text = decisionText(d)
      return titlesOverlap(text, s.title) || titlesOverlap(text, s.task) || titlesOverlap(text, s.lastMessage)
    })
  const sessions = sessionEntries
    .filter((s) => !walkedThrough(s))
    .map(({ task: _task, rawStatus: _raw, ...s }) => s)

  // --- pending proactive offer (peek only; the UI claims it via /api/foreman/claim) ---
  const offers = { enabled: store?.foreman?.enabled !== false, pending: null }
  if (session?.foreman && offers.enabled) {
    try {
      const p = session.foreman.peekPending()
      if (p) {
        offers.pending = {
          id: p.id,
          kind: p.kind,
          ref: p.ref,
          question: p.question,
          speak: p.speak,
          say: p.say,
          title: p.title,
          meta: p.meta,
          body: p.body,
        }
      }
    } catch {
      offers.pending = null
    }
  }

  const voice = await probeVoice(voiceUrl, fetchImpl)

  return {
    queue: { ...queue, error: queueError },
    sessions,
    records,
    offers,
    connections: { codeplans, agent: agentAvailable, voice },
    projects,
    foreman: store?.foreman || null,
    generatedAt: now().toISOString(),
  }
}

/**
 * Running-session labels (cached briefly): the task title and last message of
 * every Claude Code session that is running right now. Used to mark review
 * queue rows `running: true` before the engine sees them, so the review pass
 * never approves a subject that is still being built.
 */
export function createRunningLabels({ harnessConnector = null, taskBySession = () => new Map(), ttlMs = 5000, now = () => Date.now() } = {}) {
  let cache = { at: 0, labels: [] }
  return async function runningLabels() {
    if (!harnessConnector) return []
    const t = now()
    if (t - cache.at < ttlMs) return cache.labels
    const labels = []
    try {
      const sessions = (await harnessConnector.callTool('list_sessions', {})) || []
      const tasks = taskBySession() || new Map()
      for (const s of Array.isArray(sessions) ? sessions : []) {
        if (mapSessionStatus(s?.status) !== 'running') continue
        const id = String(s.sessionId || s.id || '')
        const task = tasks.get(id) || s.title || null
        if (task) labels.push(String(task))
        if (s.lastMessage) labels.push(String(s.lastMessage))
      }
    } catch {
      /* best effort: no labels means nothing is marked running */
    }
    cache = { at: t, labels }
    return labels
  }
}

/** Mark the rows of a get_review_queue result that a running session is working on. */
export function annotateQueueRows(queue, labels = []) {
  if (!queue || typeof queue !== 'object' || !labels.length) return queue
  const rows = [...(Array.isArray(queue.items) ? queue.items : []), ...(Array.isArray(queue.next) ? queue.next : [])]
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (labels.some((l) => titlesOverlap(l, row.title) || titlesOverlap(l, row.headline))) row.running = true
  }
  return queue
}

/** Past-session search for the History tab (read-only HTTP twin of search_past_sessions). */
export function buildHistory({ sessionSearch = null, query = '', limit = 10 } = {}) {
  const q = String(query || '').trim()
  if (!sessionSearch) return { query: q, matches: [] }
  let res = { matches: [] }
  try {
    // With no query, History opens on the latest items (decisions included),
    // so something recorded today is visible without typing.
    res = q ? sessionSearch.search(q, { limit }) : sessionSearch.recent({ limit })
  } catch {
    res = { matches: [] }
  }
  const matches = (res?.matches || []).map((m) => ({
    at: m.at || null,
    date: m.at ? String(m.at).slice(0, 10) : null,
    kind: HISTORY_KIND_LABELS[m.kind] || String(m.kind || 'Conversation').replace(/_/g, ' '),
    kindId: m.kind || 'turn',
    text: String(m.text || '').slice(0, 400),
    ref: m.ref || null,
  }))
  return { query: q, matches }
}
