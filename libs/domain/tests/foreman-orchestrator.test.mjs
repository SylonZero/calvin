import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../src/orchestrator.mjs'
import { Foreman, FOREMAN_KINDS } from '../src/foreman.mjs'
import { createMemoryForemanStore } from '../../infrastructure/db/foreman-store.mjs'
import { ConnectorRegistry } from '../../infrastructure/connectors/contracts.mjs'
import { createCodePlansRegistryConnector } from '../../infrastructure/connectors/codeplans.mjs'
import { createClaudeCodeHarnessConnector } from '../../infrastructure/connectors/claude-code.mjs'
import { loadRitualsFromDir } from '../../infrastructure/rituals.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const RITUALS = loadRitualsFromDir(path.join(ROOT, 'rituals'))
const USER = { name: 'Alex Chen' }

const RQ_ROW = {
  key: 'review:r1', subjectType: 'spec', subjectId: 's1', title: 'API Gateway v2 contract', productId: 'p-api', product: 'Codeplans API',
  section: 'blocking', verb: 'Review', reason: 'architect', why: ['last required reviewer'], effort: 'small',
  reviewId: 'r1', reviewState: 'open', version: 2, deliveryState: 'in_flight', canDecide: true, canRatify: true, rank: 1,
}
const RQ_SUMMARY = {
  total: 1, totals: { spec: 1, code_plan: 0 },
  sections: [{ section: 'blocking', label: 'Blocking others', count: 1, top: RQ_ROW.title }],
  next: [RQ_ROW],
  suggestedPass: [{ section: 'blocking', count: 1 }],
}
const MY_WORK = {
  lenses: ['developer', 'architect'], defaultLens: 'architect', needsYou: [], inFlight: { taskGroups: [], plans: [], specs: [] }, watching: [], panels: {},
}

function makeClient() {
  const calls = []
  return {
    calls,
    async callTool(name, args = {}) {
      calls.push({ name, args })
      switch (name) {
        case 'get_session_changes':
          return { sessionId: args.sessionId, status: 'done', filesTouched: ['src/login.js', 'src/auth.js', 'test/login.test.js'], lastMessage: 'Fixed the login redirect.' }
        case 'get_my_work':
          return MY_WORK
        case 'get_review_queue':
          if (args.section) return { items: [RQ_ROW], total: 1 }
          return RQ_SUMMARY
        case 'get_spec':
          return { id: 's1', title: RQ_ROW.title, body: '## Versioning\n\nAll routes move under /v2.', version: 2, status: 'in_review', specType: 'api', productName: 'Codeplans API' }
        case 'get_review':
          return { current: { id: 'r1', subjectVersion: 2, state: 'open', requestedByName: 'Sarah Kim' }, viewer: { canDecide: true, canRatify: true } }
        case 'decide_review':
          return { state: args.decision, decision: args.decision }
        default:
          throw new Error(`Unexpected tool in fake client: ${name}`)
      }
    },
  }
}

function fakeHarness() {
  const sessions = new Map()
  const changes = new Map()
  return {
    sessions,
    changes,
    hasCapability: (c) => c === 'observe' || c === 'hand-off',
    async callTool(name, args = {}) {
      if (name === 'list_sessions') return [...sessions.values()]
      if (name === 'get_session_changes') {
        const s = sessions.get(args.sessionId)
        return { sessionId: args.sessionId, status: s?.status || 'idle', filesTouched: changes.get(args.sessionId) || [], lastMessage: s?.lastMessage || '' }
      }
      throw new Error(`unexpected harness tool: ${name}`)
    },
  }
}

function connectorsFor(client, harness) {
  const adapter = {
    detect: () => ({ available: true, detail: 'fixture' }),
    listSessions: () => [...harness.sessions.values()],
    getSession: (cwd, id) => ({ sessionId: id, ...(harness.sessions.get(id) || {}), filesTouched: harness.changes.get(id) || [] }),
    startSession: async () => ({ sessionId: 'sess-new', status: 'running' }),
    resumeSession: async () => ({}),
    stopSession: async () => ({ stopped: true }),
  }
  return new ConnectorRegistry({
    connectors: [createCodePlansRegistryConnector({ client }), createClaudeCodeHarnessConnector({ adapter, cwd: '/repo/app' })],
  })
}

/** Orchestrator + Foreman wired the same way the HTTP server wires them. */
function wire({ client = makeClient(), harness = fakeHarness(), store = createMemoryForemanStore(), now = () => Date.now(), settings = { enabled: true, morningTriageAt: '23:59' }, connectors = null } = {}) {
  const o = new Orchestrator({ client, user: USER, connectors, rituals: RITUALS })
  const foreman = new Foreman({
    store,
    now,
    settings: () => settings,
    harness,
    canSurface: () => !o.ctx.pendingConfirmation && !o.ctx.awaitingNote && !o.ctx.foremanOffer,
  })
  o.foreman = foreman
  return { o, foreman, store, client, harness }
}

function finishedLoginEvent(harness, foreman, t) {
  harness.sessions.set('sess-login', { sessionId: 'sess-login', status: 'done', lastMessage: 'Fixed the login redirect.' })
  harness.changes.set('sess-login', ['src/login.js', 'src/auth.js', 'test/login.test.js'])
  foreman.noteHandoff({ sessionId: 'sess-login', task: 'the login task', at: t })
  return foreman.tick(t)
}

test('foreman offer: presenting shows a card and "yes" runs the stored intent and accepts the event', async () => {
  const t0 = new Date(2026, 11, 20, 7, 0).getTime()
  const client = makeClient()
  const harness = fakeHarness()
  const { o, foreman, store } = wire({ client, harness, now: () => t0, connectors: connectorsFor(client, harness) })
  const fired = await finishedLoginEvent(harness, foreman, t0)
  assert.equal(fired.length, 1)

  const event = foreman.claim(t0)
  const presented = o.presentForemanOffer(event)
  assert.equal(presented.card.type, 'foreman')
  assert.equal(presented.card.question, 'Claude Code finished the login task, 3 files changed. Want the summary?')
  assert.equal(o.ctx.pendingOffer.intent, 'harness_status')
  assert.deepEqual(o.ctx.pendingOffer.args, { sessionId: 'sess-login' })
  assert.equal(o.ctx.foremanOffer.id, event.id)

  const res = await o.handle('Yes')
  assert.equal(res.intent, 'harness_status')
  assert.match(res.speech, /Claude Code session sess-log/)
  assert.match(res.speech, /touched 3 files/)
  assert.equal(res.state.foremanOffer, null)
  assert.notEqual(res.state.pendingOffer?.intent, 'harness_status', 'the foreman offer is consumed, not re-offered')
  assert.equal(store.getById(event.id).status, 'accepted')
  assert.equal(store.getById(event.id).payload.resolvedAt, new Date(t0).toISOString())
  // The stored intent really ran: it read the session changes through the connector.
  assert.equal(res.actions.some((a) => a.type === 'tool' && a.name === 'get_session_changes' && a.ok), true)
})

test('foreman offer: "no" declines the event and runs nothing', async () => {
  const t0 = new Date(2026, 11, 20, 7, 0).getTime()
  const { o, foreman, store, client, harness } = wire({ now: () => t0 })
  await finishedLoginEvent(harness, foreman, t0)
  const event = foreman.claim(t0)
  o.presentForemanOffer(event)
  const before = client.calls.length

  const res = await o.handle('No')
  assert.equal(res.intent, 'decline_offer')
  assert.match(res.speech, /leave it/)
  assert.equal(store.getById(event.id).status, 'declined')
  assert.equal(o.ctx.foremanOffer, null)
  assert.notEqual(o.ctx.pendingOffer?.intent, 'harness_status')
  assert.equal(client.calls.length, before, 'no tool ran for a declined offer')
})

test('foreman offer: snooze re-queues the event and honors "snooze for N minutes"', async () => {
  // Start from the real clock: the offer TTL is checked against Date.now().
  const clock = { t: Date.now() }
  const { o, foreman, store, harness } = wire({ now: () => clock.t })
  await finishedLoginEvent(harness, foreman, clock.t)
  const event = foreman.claim(clock.t)
  o.presentForemanOffer(event, { now: clock.t })

  const res = await o.handle('Snooze')
  assert.equal(res.intent, 'foreman_snooze')
  assert.match(res.speech, /30 minutes/)
  const row = store.getById(event.id)
  assert.equal(row.status, 'snoozed')
  assert.equal(row.snoozedUntil, new Date(clock.t + 30 * 60_000).toISOString())
  assert.equal(o.ctx.pendingOffer, null)

  // Expire the snooze: the same event is offered again, and a specific
  // duration is honored.
  clock.t += 31 * 60_000
  const later = clock.t
  const again = foreman.claim(later)
  assert.equal(again.id, event.id)
  o.presentForemanOffer(again, { now: later })
  const res2 = await o.handle('snooze for 10 minutes')
  assert.equal(res2.intent, 'foreman_snooze')
  assert.match(res2.speech, /10 minutes/)
  assert.equal(store.getById(event.id).snoozedUntil, new Date(later + 10 * 60_000).toISOString())
})

test('nothing surfaces during a pending confirmation; the queued event waits for the quiet moment', async () => {
  const t0 = new Date(2026, 11, 20, 7, 0).getTime()
  const { o, foreman, store, harness } = wire({ now: () => t0 })

  // Put a real decision read-back on the session: review queue → blocking → read → approve.
  await o.handle('Review queue')
  await o.handle("What's blocking?")
  await o.handle('Tell me about the first one')
  const approve = await o.handle('Approve it')
  assert.equal(approve.pending, true)
  assert.ok(o.ctx.pendingConfirmation)

  // The harness finishes while the confirmation is waiting: it queues, never surfaces.
  const fired = await finishedLoginEvent(harness, foreman, t0)
  assert.equal(fired.length, 1)
  assert.equal(store.getById(fired[0].id).status, 'queued')
  assert.equal(foreman.peekPending(t0), null)
  assert.equal(foreman.claim(t0), null)
  assert.equal(o.presentForemanOffer(fired[0]), null, 'the orchestrator refuses to surface over a confirmation')
  assert.ok(o.ctx.pendingConfirmation, 'the confirmation is untouched')

  // Resolve the confirmation (cancel): the event now surfaces.
  await o.handle('No')
  assert.equal(o.ctx.pendingConfirmation, null)
  const pending = foreman.peekPending(t0)
  assert.equal(pending.ref, 'sess-login')
  const claimed = foreman.claim(t0)
  const presented = o.presentForemanOffer(claimed)
  assert.equal(presented.card.type, 'foreman')
})

test('a confirmed hand-off is remembered and the finished session becomes a foreman offer', async () => {
  const t0 = new Date(2026, 11, 20, 7, 0).getTime()
  const client = makeClient()
  const harness = fakeHarness()
  const adapter = {
    detect: () => ({ available: true, detail: 'fixture' }),
    listSessions: () => [...harness.sessions.values()],
    getSession: (cwd, id) => ({ sessionId: id, ...(harness.sessions.get(id) || {}), filesTouched: harness.changes.get(id) || [] }),
    startSession: async () => {
      harness.sessions.set('sess-new', { sessionId: 'sess-new', status: 'running', lastMessage: '' })
      return { sessionId: 'sess-new', status: 'running' }
    },
    resumeSession: async () => ({}),
    stopSession: async () => ({ stopped: true }),
  }
  const connectors = new ConnectorRegistry({
    connectors: [createCodePlansRegistryConnector({ client }), createClaudeCodeHarnessConnector({ adapter, cwd: '/repo/app' })],
  })
  const store = createMemoryForemanStore()
  const { o, foreman } = wire({ client, harness, store, now: () => t0, connectors })
  o.ctx.focusReview = { subjectType: 'spec', subjectId: 's1', title: 'Login task', version: 1, canDecide: true, canRatify: true }

  // Start the hand-off ritual and advance to the hand-off step: it stages a
  // read-back, and only an explicit yes starts the session.
  await o.handle('Start the hand-off-to-harness ritual')
  const staged = await o.handle('next step')
  assert.equal(staged.pending, true)
  assert.equal(o.ctx.pendingConfirmation.proposal.tool, 'start_session')

  const yes = await o.handle('Yes')
  assert.match(yes.speech, /^Handed off\. Claude Code is working on Login task\./)
  assert.match(yes.confirmationDone, /^Handed off to Claude Code at \d{2}:\d{2}\.$/)
  const handoff = store.get(FOREMAN_KINDS.HANDOFF, 'sess-new')
  assert.equal(handoff.status, 'watching')
  assert.equal(handoff.payload.task, 'Login task')

  // The session finishes with 2 files changed: one foreman event, once.
  harness.sessions.set('sess-new', { sessionId: 'sess-new', status: 'done', lastMessage: 'Done.' })
  harness.changes.set('sess-new', ['src/login.js', 'src/auth.js'])
  const fired = await foreman.tick(t0 + 1000)
  assert.equal(fired.length, 1)
  assert.equal(fired[0].question, 'Claude Code finished Login task, 2 files changed. Want the summary?')
  assert.deepEqual(await foreman.tick(t0 + 2000), [])
})

test('scheduled morning triage offer runs the morning triage ritual on "yes"', async () => {
  const t0 = new Date(2026, 11, 20, 8, 30).getTime()
  const { o, foreman } = wire({ now: () => t0, settings: { enabled: true, morningTriageAt: '08:30' } })
  const fired = await foreman.tick(t0)
  assert.equal(fired.length, 1)
  assert.equal(fired[0].intent, 'start_ritual')
  const event = foreman.claim(t0)
  o.presentForemanOffer(event)
  const res = await o.handle('Yes')
  assert.equal(res.intent, 'start_ritual')
  assert.match(res.speech, /Starting Morning check-in/)
  assert.ok(o.ctx.ritual)
  assert.equal(o.ctx.ritual.id, 'morning-triage')
})
