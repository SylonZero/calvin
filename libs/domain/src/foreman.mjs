/**
 * Proactive foreman — Calvin notices events and offers to act. It never acts
 * on its own: every event becomes a yes/no offer through the same pending
 * offer mechanism as the rest of the assistant, and a "yes" runs the stored
 * intent + args.
 *
 * Three watchers, all driven by `tick(now)` (and `start()`/`stop()` for the
 * timer):
 *   1. Harness finished — a Claude Code session Calvin handed work to has
 *      completed (uses the harness connector's list_sessions + changes).
 *   2. Review became blocking — polls get_review_queue and compares the
 *      blocking subject ids against the previous poll (and the event table).
 *   3. Scheduled ritual — morning triage at the local time set in Settings.
 *
 * Quiet rules: an event is always recorded (status `queued`), but it is only
 * surfaced (`claim`/`peekPending`) when `canSurface()` says the session is
 * quiet — never during a running turn, a pending confirmation, an awaiting
 * note or another pending offer. Events are deduped by (kind, ref) in the
 * store so a restart never fires them again; snoozing re-queues the same row
 * when the snooze expires. One Settings switch (`foreman.enabled`) turns the
 * whole foreman off.
 *
 * Pure domain: clock, connectors/client, settings and the event store are all
 * injected, so tests run on a fake clock with fake connectors.
 */

export const DEFAULT_FOREMAN = { enabled: false, morningTriageAt: '08:30' }
export const FOREMAN_KINDS = {
  HANDOFF: 'handoff',
  HARNESS_FINISHED: 'harness_finished',
  BLOCKING_REVIEW: 'blocking_review',
  SCHEDULED_RITUAL: 'scheduled_ritual',
}
export const FOREMAN_STATUSES = ['watching', 'queued', 'offered', 'accepted', 'declined', 'snoozed', 'done']
export const SNOOZE_DEFAULT_MINUTES = 30
export const SNOOZE_MAX_MINUTES = 24 * 60
export const FOREMAN_POLL_INTERVAL_MS = 15_000
export const FOREMAN_REVIEW_INTERVAL_MS = 180_000 // review queue every few minutes

const DEFAULT_MORNING_TRIAGE_AT = '08:30'

function pad2(n) {
  return String(n).padStart(2, '0')
}

/** "HH:MM" → minutes since midnight (falls back to 08:30). */
export function parseClockTime(value) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim())
  if (!m) return 8 * 60 + 30
  return Number(m[1]) * 60 + Number(m[2])
}

function localDateKey(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function clampMinutes(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return SNOOZE_DEFAULT_MINUTES
  return Math.min(SNOOZE_MAX_MINUTES, Math.round(n))
}

/** Public shape of a stored event: the offer the orchestrator presents. */
export function toForemanOffer(row) {
  if (!row) return null
  const p = row.payload || {}
  return {
    id: row.id,
    kind: row.kind,
    ref: row.ref,
    status: row.status,
    question: p.question || '',
    speak: p.speak || p.question || '',
    say: p.say || 'yes',
    intent: p.intent || 'affirm',
    args: p.args || {},
    title: p.title || 'Calvin',
    meta: p.meta || '',
    body: p.body || p.question || '',
    kindLabel: p.kindLabel || 'Engineering assistant',
    firedAt: row.firedAt || null,
    snoozedUntil: row.snoozedUntil || null,
  }
}

export class Foreman {
  /**
   * @param {object} deps
   * @param {object} deps.store          foreman event store (createForemanStore / createMemoryForemanStore)
   * @param {() => number} [deps.now]    injectable clock (ms)
   * @param {() => {enabled?: boolean, morningTriageAt?: string}} [deps.settings]
   * @param {object|null} [deps.harness] Claude Code harness connector (or getter)
   * @param {(name: string, args: object) => Promise<any>} [deps.callTool] registry callTool (get_review_queue)
   * @param {() => boolean} [deps.canSurface] quiet gate from the orchestrator/session
   * @param {(msg: object) => void} [deps.onEvent] event sink (fired/offered/resolved)
   * @param {number} [deps.pollMs]
   * @param {number} [deps.reviewIntervalMs]
   * @param {Function} [deps.setIntervalImpl]
   * @param {Function} [deps.clearIntervalImpl]
   * @param {{warn?: Function}|null} [deps.logger]
   */
  constructor({
    store,
    now = () => Date.now(),
    settings = () => DEFAULT_FOREMAN,
    harness = null,
    callTool = null,
    canSurface = () => true,
    onEvent = null,
    pollMs = FOREMAN_POLL_INTERVAL_MS,
    reviewIntervalMs = FOREMAN_REVIEW_INTERVAL_MS,
    setIntervalImpl = setInterval,
    clearIntervalImpl = clearInterval,
    logger = null,
  } = {}) {
    if (!store) throw new Error('Foreman requires an event store')
    this.store = store
    this.now = now
    this.settings = settings
    this.harness = harness
    this.callTool = callTool
    this.canSurface = canSurface
    this.onEvent = onEvent
    this.pollMs = pollMs
    this.reviewIntervalMs = reviewIntervalMs
    this.setIntervalImpl = setIntervalImpl
    this.clearIntervalImpl = clearIntervalImpl
    this.logger = logger
    this.timer = null
    this.ticking = false
    this.lastReviewPollAt = null
    this.lastBlocking = null // null = not polled yet (baseline, no firing)
    this.seenRunning = new Set()
  }

  #warn(where, err) {
    try {
      this.logger?.warn?.(`[foreman] ${where}: ${err?.message || err}`)
    } catch {
      /* logging must never break a tick */
    }
  }

  #emit(type, event, extra = {}) {
    try {
      this.onEvent?.({ type, event, ...extra })
    } catch {
      /* the event sink is best effort */
    }
  }

  /** One Settings switch turns every watcher off (default on). */
  enabled() {
    const s = typeof this.settings === 'function' ? this.settings() : this.settings
    // Offers are experimental and off unless explicitly turned on.
    return Boolean(s && s.enabled === true)
  }

  // ---------- lifecycle ----------

  start() {
    if (this.timer) return
    const run = () => {
      this.tick().catch((err) => this.#warn('tick', err))
    }
    this.timer = this.setIntervalImpl(run, this.pollMs)
    this.timer?.unref?.()
    run()
  }

  stop() {
    if (this.timer) this.clearIntervalImpl(this.timer)
    this.timer = null
  }

  /**
   * Remember a Claude Code session Calvin handed work to, so the harness
   * watcher can tell when it finishes. Persisted in the event table
   * (kind "handoff", status "watching") so a restart keeps watching.
   */
  noteHandoff({ sessionId, task = null, title = null, prompt = null, at = null } = {}) {
    const id = sessionId == null ? '' : String(sessionId).trim()
    if (!id || id === 'pending') return null
    const when = at ?? this.now()
    const label = String(task || title || (prompt ? String(prompt).slice(0, 80) : '') || 'the task').trim()
    return this.store.upsert({
      kind: FOREMAN_KINDS.HANDOFF,
      ref: id,
      status: 'watching',
      firedAt: null,
      snoozedUntil: null,
      payload: { task: label, title: title || null, prompt: prompt || null, handedOffAt: new Date(when).toISOString() },
      now: new Date(when).toISOString(),
    })
  }

  // ---------- watchers ----------

  /**
   * Run all three watchers once. Each candidate is recorded in the store as
   * `queued` (or re-queued if its snooze expired); duplicates are skipped.
   * Returns the events that fired this tick.
   */
  async tick(at = null) {
    const t = at ?? this.now()
    if (!this.enabled()) return []
    if (this.ticking) return []
    this.ticking = true
    const fired = []
    try {
      this.#promoteDueSnoozed(t)
      const candidates = []
      const harness = typeof this.harness === 'function' ? this.harness() : this.harness
      try {
        candidates.push(...(await this.#checkHarness(harness, t)))
      } catch (err) {
        this.#warn('harness', err)
      }
      try {
        candidates.push(...(await this.#checkBlocking(t)))
      } catch (err) {
        this.#warn('reviews', err)
      }
      try {
        candidates.push(...this.#checkScheduled(t))
      } catch (err) {
        this.#warn('scheduled', err)
      }
      for (const candidate of candidates) {
        const event = this.#fire(candidate, t)
        if (event) fired.push(event)
      }
      return fired
    } finally {
      this.ticking = false
    }
  }

  #fullPayload(candidate) {
    return {
      ...(candidate.payload || {}),
      question: candidate.question,
      speak: candidate.speak || candidate.question,
      say: candidate.say || 'yes',
      intent: candidate.intent,
      args: candidate.args || {},
      title: candidate.title || 'Calvin',
      meta: candidate.meta || '',
      body: candidate.body || candidate.question || '',
      kindLabel: candidate.kindLabel || 'Engineering assistant',
    }
  }

  /** Record a candidate as queued unless it already fired; re-queue a due snooze. */
  #fire(candidate, t) {
    if (!candidate || !candidate.kind || !candidate.ref) return null
    const atIso = new Date(t).toISOString()
    const existing = this.store.get(candidate.kind, candidate.ref)
    let row = null
    if (existing) {
      if (existing.status !== 'snoozed') return null // dedupe: already queued/offered/accepted/declined/done
      const until = existing.snoozedUntil ? Date.parse(existing.snoozedUntil) : 0
      if (Number.isFinite(until) && until > t) return null // still snoozed
      row = this.store.upsert({
        kind: candidate.kind,
        ref: candidate.ref,
        status: 'queued',
        firedAt: atIso,
        snoozedUntil: null,
        payload: this.#fullPayload(candidate),
        now: atIso,
      })
    } else {
      row = this.store.upsert({
        kind: candidate.kind,
        ref: candidate.ref,
        status: 'queued',
        firedAt: atIso,
        snoozedUntil: null,
        payload: this.#fullPayload(candidate),
        now: atIso,
      })
    }
    const event = toForemanOffer(row)
    this.#emit('fired', event)
    return event
  }

  async #checkHarness(harness, t) {
    if (!harness || typeof harness.callTool !== 'function') return []
    if (typeof harness.hasCapability === 'function' && !harness.hasCapability('observe')) return []
    const handoffs = this.store.list({ kind: FOREMAN_KINDS.HANDOFF, status: 'watching' })
    if (!handoffs.length) return []
    let sessions = []
    try {
      sessions = (await harness.callTool('list_sessions', {})) || []
    } catch {
      return []
    }
    if (!Array.isArray(sessions) || !sessions.length) return []
    const byId = new Map(sessions.map((s) => [String(s.sessionId), s]))
    const candidates = []
    for (const handoff of handoffs) {
      const ref = String(handoff.ref)
      const session = byId.get(ref)
      if (!session) continue
      const status = String(session.status || '').toLowerCase()
      if (status === 'running') {
        this.seenRunning.add(ref)
        continue
      }
      // "done"/"completed" are terminal. "idle" only counts once we have seen
      // the session running (a freshly created session can be idle briefly).
      const finished = status === 'done' || status === 'completed' || status === 'error' || (status === 'idle' && this.seenRunning.has(ref))
      if (!finished) continue
      this.seenRunning.delete(ref)
      let changes = null
      try {
        changes = await harness.callTool('get_session_changes', { sessionId: ref })
      } catch {
        changes = null
      }
      const files = Array.isArray(changes?.filesTouched) ? changes.filesTouched : []
      const task = handoff.payload?.task || handoff.payload?.title || 'the task'
      const filePhrase = files.length ? `, ${files.length} file${files.length === 1 ? '' : 's'} changed` : ''
      const failed = status === 'error'
      const question = failed
        ? `Claude Code hit an error on ${task}${filePhrase}. Want the summary?`
        : `Claude Code finished ${task}${filePhrase}. Want the summary?`
      const body =
        files.length > 0
          ? `Files touched: ${files.slice(0, 6).join(', ')}${files.length > 6 ? '…' : ''}`
          : String(changes?.lastMessage || session.lastMessage || 'The session finished.')
      candidates.push({
        kind: FOREMAN_KINDS.HARNESS_FINISHED,
        ref,
        question,
        speak: question,
        say: 'show the summary',
        intent: 'harness_status',
        args: { sessionId: ref },
        title: `Claude Code · ${task}`,
        meta: `${files.length} file${files.length === 1 ? '' : 's'} changed`,
        body,
        kindLabel: 'Harness finished',
        payload: {
          sessionId: ref,
          task,
          status,
          filesChanged: files.length,
          files: files.slice(0, 20),
          lastMessage: String(changes?.lastMessage || session.lastMessage || '').slice(0, 300),
        },
      })
      // The handoff is done watching; the finished event (kind, ref) now owns dedupe.
      this.store.update(handoff.id, { status: 'done' })
    }
    return candidates
  }

  async #checkBlocking(t) {
    if (typeof this.callTool !== 'function') return []
    if (this.lastReviewPollAt !== null && t - this.lastReviewPollAt < this.reviewIntervalMs) return []
    this.lastReviewPollAt = t
    const summary = await this.callTool('get_review_queue', {})
    let rows = [...(summary?.next || []), ...(summary?.items || [])].filter((r) => r && (r.section === 'blocking' || r.blocking === true))
    const section = (summary?.sections || []).find((s) => s.section === 'blocking')
    const count = Number(section?.count ?? rows.length) || 0
    if (count > rows.length) {
      try {
        const sec = await this.callTool('get_review_queue', { section: 'blocking', limit: 25 })
        if (Array.isArray(sec?.items)) rows = sec.items
      } catch {
        /* keep whatever the summary gave us */
      }
    }
    const refOf = (r) => String(r.subjectId || r.reviewId || r.key || r.title || '')
    const current = new Set(rows.map(refOf).filter(Boolean))
    // First poll baselines the set: only items that *become* blocking fire.
    if (this.lastBlocking === null) {
      this.lastBlocking = current
      return []
    }
    const fresh = [...current].filter((ref) => !this.lastBlocking.has(ref))
    this.lastBlocking = current
    const candidates = []
    for (const ref of fresh) {
      const row = rows.find((r) => refOf(r) === ref)
      if (!row) continue
      const title = row.title || 'a review'
      const question = `"${title}" now needs your decision. Want to see what needs your decision?`
      candidates.push({
        kind: FOREMAN_KINDS.BLOCKING_REVIEW,
        ref,
        question,
        speak: question,
        say: 'show what needs my decision',
        intent: 'review_section',
        args: { section: 'blocking' },
        title: `Blocking · ${title}`,
        meta: `${row.subjectType === 'code_plan' ? 'Code plan' : 'Spec'} · needs your decision`,
        body: Array.isArray(row.why) && row.why.length ? row.why.join('; ') : 'This review now needs your decision.',
        kindLabel: 'Blocking review',
        payload: { subjectType: row.subjectType || null, subjectId: row.subjectId || null, reviewId: row.reviewId || null, title },
      })
    }
    return candidates
  }

  #checkScheduled(t) {
    const cfg = (typeof this.settings === 'function' ? this.settings() : this.settings) || {}
    const at = parseClockTime(cfg.morningTriageAt || DEFAULT_MORNING_TRIAGE_AT)
    const d = new Date(t)
    const nowMinutes = d.getHours() * 60 + d.getMinutes()
    if (nowMinutes < at) return []
    const date = localDateKey(t)
    const ref = `morning-triage:${date}`
    const question = 'Morning check-in is due — want to run it?'
    return [
      {
        kind: FOREMAN_KINDS.SCHEDULED_RITUAL,
        ref,
        question,
        speak: question,
        say: 'run it',
        intent: 'start_ritual',
        args: { query: 'morning triage' },
        title: 'Morning check-in',
        meta: `Scheduled · ${cfg.morningTriageAt || DEFAULT_MORNING_TRIAGE_AT}`,
        body: 'Your scheduled morning triage is due.',
        kindLabel: 'Scheduled ritual',
        payload: { ritualId: 'morning-triage', date, time: cfg.morningTriageAt || DEFAULT_MORNING_TRIAGE_AT },
      },
    ]
  }

  // ---------- queue / quiet gate ----------

  #promoteDueSnoozed(t) {
    const snoozed = this.store.list({ status: 'snoozed' })
    const atIso = new Date(t).toISOString()
    for (const row of snoozed) {
      const until = row.snoozedUntil ? Date.parse(row.snoozedUntil) : 0
      if (!Number.isFinite(until) || until <= t) {
        this.store.update(row.id, { status: 'queued', firedAt: atIso, snoozedUntil: null })
      }
    }
  }

  #nextQueued() {
    const queued = this.store.list({ status: 'queued' })
    queued.sort((a, b) => String(a.firedAt || a.createdAt).localeCompare(String(b.firedAt || b.createdAt)) || String(a.createdAt).localeCompare(String(b.createdAt)))
    return queued[0] || null
  }

  /**
   * The next event the UI/desktop may surface right now, without claiming it.
   * Null while disabled, while the session is not quiet, or when nothing is
   * queued.
   */
  peekPending(at = null) {
    const t = at ?? this.now()
    if (!this.enabled()) return null
    if (!this.canSurface()) return null
    this.#promoteDueSnoozed(t)
    return toForemanOffer(this.#nextQueued())
  }

  /**
   * Surface the next queued event: marks it `offered` and returns the offer
   * the orchestrator turns into a pending offer + card. Null when the session
   * is not quiet (the event stays queued for later).
   */
  claim(at = null) {
    const t = at ?? this.now()
    if (!this.enabled()) return null
    if (!this.canSurface()) return null
    this.#promoteDueSnoozed(t)
    const row = this.#nextQueued()
    if (!row) return null
    const updated = this.store.update(row.id, {
      status: 'offered',
      payload: { ...(row.payload || {}), offeredAt: new Date(t).toISOString() },
    })
    const event = toForemanOffer(updated || row)
    this.#emit('offered', event)
    return event
  }

  /** Put an offered event back in the queue (e.g. the session was busy when claimed). */
  requeue(id, { now = null } = {}) {
    if (!id) return null
    const row = this.store.getById(id)
    if (!row) return null
    const updated = this.store.update(id, {
      status: 'queued',
      snoozedUntil: null,
      payload: { ...(row.payload || {}), offeredAt: null },
      now: now ? new Date(now).toISOString() : undefined,
    })
    return toForemanOffer(updated || row)
  }

  /** Mark an offered event accepted or declined. */
  resolve(id, status, { now = null } = {}) {
    if (!id || !['accepted', 'declined', 'done'].includes(status)) return null
    const t = now ?? this.now()
    const row = this.store.getById(id)
    if (!row) return null
    const updated = this.store.update(id, {
      status,
      snoozedUntil: null,
      payload: { ...(row.payload || {}), resolvedAt: new Date(t).toISOString() },
    })
    const event = toForemanOffer(updated || row)
    this.#emit('resolved', event, { status })
    return event
  }

  /** Snooze an offered event: it re-queues when the snooze expires. */
  snooze(id, minutes = SNOOZE_DEFAULT_MINUTES, { now = null } = {}) {
    if (!id) return null
    const t = now ?? this.now()
    const mins = clampMinutes(minutes)
    const snoozedUntil = new Date(t + mins * 60_000).toISOString()
    const row = this.store.getById(id)
    if (!row) return null
    const updated = this.store.update(id, {
      status: 'snoozed',
      snoozedUntil,
      payload: { ...(row.payload || {}), snoozedAt: new Date(t).toISOString() },
    })
    const event = toForemanOffer(updated || row)
    this.#emit('snoozed', event, { minutes: mins })
    return { ...event, minutes: mins }
  }
}

export function createForeman(options) {
  return new Foreman(options)
}
