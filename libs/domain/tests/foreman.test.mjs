import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Foreman, FOREMAN_KINDS, parseClockTime } from '../src/foreman.mjs'
import { parseIntent, parseSnooze } from '../src/intent-router.mjs'
import { createContext, createPendingOffer } from '../src/context.mjs'
import { createMemoryForemanStore } from '../../infrastructure/db/foreman-store.mjs'

const local = (h, m, day = 20) => new Date(2026, 11, day, h, m, 0).getTime()

function fakeHarness() {
  const sessions = new Map()
  const changes = new Map()
  return {
    sessions,
    changes,
    hasCapability: (c) => c === 'observe',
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

function fakeRegistry({ summary = null, blocking = null } = {}) {
  const state = { summary, blocking, calls: [] }
  state.callTool = async (name, args = {}) => {
    state.calls.push({ name, args })
    if (name !== 'get_review_queue') throw new Error(`unexpected registry tool: ${name}`)
    if (args.section === 'blocking') return state.blocking || { items: [] }
    return state.summary || { total: 0, sections: [], next: [] }
  }
  return state
}

function makeForeman({ store = createMemoryForemanStore(), now, settings = { enabled: true, morningTriageAt: '23:59' }, harness = null, registry = null, canSurface = () => true, onEvent = null, reviewIntervalMs = 60_000 } = {}) {
  return new Foreman({
    store,
    now: now || (() => local(7, 0)),
    settings: () => settings,
    harness,
    callTool: registry ? registry.callTool : null,
    canSurface,
    onEvent,
    reviewIntervalMs,
  })
}

function blockingSummary(rows) {
  return {
    total: rows.length,
    sections: [{ section: 'blocking', label: 'Blocking others', count: rows.length, top: rows[0]?.title || null }],
    next: rows,
  }
}

test('harness finished: a handed-off session fires exactly once with files changed', async () => {
  const t0 = local(7, 0)
  const store = createMemoryForemanStore()
  const harness = fakeHarness()
  const events = []
  const f = makeForeman({ store, harness, now: () => t0, onEvent: (e) => events.push(e) })

  assert.equal(f.noteHandoff({ sessionId: 'sess-login', task: 'the login task', at: t0 }).status, 'watching')
  assert.equal(f.noteHandoff({ sessionId: 'pending', task: 'ignored' }), null, 'a pending session id is not tracked')

  // Still running: nothing fires.
  harness.sessions.set('sess-login', { sessionId: 'sess-login', status: 'running', lastMessage: 'Working on it.' })
  assert.deepEqual(await f.tick(t0), [])

  // Finished with 3 files changed: one event.
  harness.sessions.set('sess-login', { sessionId: 'sess-login', status: 'done', lastMessage: 'Done: login fixed.' })
  harness.changes.set('sess-login', ['src/login.js', 'src/auth.js', 'test/login.test.js'])
  const fired = await f.tick(t0 + 1000)
  assert.equal(fired.length, 1)
  assert.equal(fired[0].kind, FOREMAN_KINDS.HARNESS_FINISHED)
  assert.equal(fired[0].ref, 'sess-login')
  assert.equal(fired[0].question, 'Claude Code finished the login task, 3 files changed. Want the summary?')
  assert.equal(fired[0].intent, 'harness_status')
  assert.deepEqual(fired[0].args, { sessionId: 'sess-login' })
  assert.equal(fired[0].say, 'show the summary')

  // Ticking again never fires it twice.
  assert.deepEqual(await f.tick(t0 + 2000), [])
  assert.deepEqual(await f.tick(t0 + 3000), [])
  assert.equal(store.list({ kind: FOREMAN_KINDS.HARNESS_FINISHED }).length, 1)
  assert.equal(store.get(FOREMAN_KINDS.HANDOFF, 'sess-login').status, 'done')
  assert.equal(events.filter((e) => e.type === 'fired').length, 1)
})

test('harness finished: done fires directly; idle only after the session was seen running', async () => {
  const t0 = local(7, 0)
  const store = createMemoryForemanStore()
  const harness = fakeHarness()
  const f = makeForeman({ store, harness, now: () => t0 })

  // An idle session that never ran does not fire yet.
  f.noteHandoff({ sessionId: 'sess-idle', task: 'the docs task', at: t0 })
  harness.sessions.set('sess-idle', { sessionId: 'sess-idle', status: 'idle' })
  assert.deepEqual(await f.tick(t0), [])
  // It runs, then goes idle: now it fires.
  harness.sessions.set('sess-idle', { sessionId: 'sess-idle', status: 'running' })
  assert.deepEqual(await f.tick(t0 + 1000), [])
  harness.sessions.set('sess-idle', { sessionId: 'sess-idle', status: 'idle' })
  const fired = await f.tick(t0 + 2000)
  assert.equal(fired.length, 1)
  assert.equal(fired[0].ref, 'sess-idle')
  assert.equal(fired[0].question, 'Claude Code finished the docs task. Want the summary?')

  // A session already "done" fires without being seen running first.
  f.noteHandoff({ sessionId: 'sess-done', task: 'the billing task', at: t0 })
  harness.sessions.set('sess-done', { sessionId: 'sess-done', status: 'done' })
  harness.changes.set('sess-done', ['billing.js'])
  const second = await f.tick(t0 + 3000)
  assert.equal(second.length, 1)
  assert.equal(second[0].question, 'Claude Code finished the billing task, 1 file changed. Want the summary?')
})

test('harness finished: an error fires a distinct offer', async () => {
  const t0 = local(7, 0)
  const store = createMemoryForemanStore()
  const harness = fakeHarness()
  const f = makeForeman({ store, harness, now: () => t0 })
  f.noteHandoff({ sessionId: 'sess-err', task: 'the login task', at: t0 })
  harness.sessions.set('sess-err', { sessionId: 'sess-err', status: 'error', lastMessage: 'Claude Code failed to start' })
  const fired = await f.tick(t0)
  assert.equal(fired.length, 1)
  assert.equal(fired[0].question, 'Claude Code hit an error on the login task. Want the summary?')
})

test('blocking reviews: baseline first, then only newly blocking items fire once', async () => {
  const t0 = local(7, 0)
  const store = createMemoryForemanStore()
  const registry = fakeRegistry()
  const f = makeForemanBlocking({ store, registry })

  // First poll baselines an empty blocking set: nothing fires.
  assert.deepEqual(await f.tick(t0), [])
  assert.equal(registry.calls.length, 1)

  // A review becomes blocking: a tick inside the poll interval is throttled,
  // then the next poll fires it once.
  const row1 = { subjectType: 'spec', subjectId: 's1', title: 'API Gateway v2 contract', section: 'blocking', why: ['last required reviewer'] }
  registry.summary = blockingSummary([row1])
  assert.deepEqual(await f.tick(t0 + 30_000), [], 'throttled tick inside the interval does not poll')
  assert.equal(registry.calls.length, 1)
  const fired = await f.tick(t0 + 60_000)
  assert.equal(fired.length, 1)
  assert.equal(fired[0].kind, FOREMAN_KINDS.BLOCKING_REVIEW)
  assert.equal(fired[0].ref, 's1')
  assert.equal(fired[0].question, '"API Gateway v2 contract" now needs your decision. Want to see what needs your decision?')
  assert.equal(fired[0].intent, 'review_section')
  assert.deepEqual(fired[0].args, { section: 'blocking' })

  // Same set on the next poll: no duplicate.
  assert.deepEqual(await f.tick(t0 + 180_000), [])

  // A second review becomes blocking: only the new one fires.
  const row2 = { subjectType: 'code_plan', subjectId: 'p2', title: 'Billing rewrite', section: 'blocking' }
  registry.summary = blockingSummary([row1, row2])
  const fired2 = await f.tick(t0 + 240_000)
  assert.equal(fired2.length, 1)
  assert.equal(fired2[0].ref, 'p2')
  assert.equal(fired2[0].question, '"Billing rewrite" now needs your decision. Want to see what needs your decision?')
  assert.equal(store.list({ kind: FOREMAN_KINDS.BLOCKING_REVIEW }).length, 2)
})

test('blocking reviews: falls back to the blocking section when the summary only has a count', async () => {
  const t0 = local(7, 0)
  const store = createMemoryForemanStore()
  const row = { subjectType: 'spec', subjectId: 's9', title: 'Auth v2', section: 'blocking' }
  const registry = fakeRegistry({
    summary: { total: 1, sections: [{ section: 'blocking', count: 1, top: 'Auth v2' }], next: [] },
    blocking: { items: [row], total: 1 },
  })
  const f = makeForeman({ store, registry, now: () => t0 })
  // Baseline poll: summary has count 1 > 0 rows, so it fetches the section and baselines s9.
  assert.deepEqual(await f.tick(t0), [])
  assert.equal(registry.calls.some((c) => c.args.section === 'blocking'), true)
  // A new item appears in the section.
  registry.blocking = { items: [row, { subjectType: 'spec', subjectId: 's10', title: 'Search v2', section: 'blocking' }], total: 2 }
  const fired = await f.tick(t0 + 60_000)
  assert.equal(fired.length, 1)
  assert.equal(fired[0].ref, 's10')
})

function makeForemanBlocking({ store, registry, settings = { enabled: true, morningTriageAt: '23:59' } }) {
  return new Foreman({ store, now: () => local(7, 0), settings: () => settings, callTool: registry.callTool, reviewIntervalMs: 60_000 })
}

test('scheduled ritual: fires once per day at the configured local time', async () => {
  const store = createMemoryForemanStore()
  const settings = { enabled: true, morningTriageAt: '08:30' }
  const f = makeForeman({ store, settings })

  // Before 08:30: nothing.
  assert.deepEqual(await f.tick(local(8, 29)), [])

  // At 08:30: morning triage offer.
  const fired = await f.tick(local(8, 30))
  assert.equal(fired.length, 1)
  assert.equal(fired[0].kind, FOREMAN_KINDS.SCHEDULED_RITUAL)
  assert.equal(fired[0].ref, 'morning-triage:2026-12-20')
  assert.equal(fired[0].question, 'Morning check-in is due — want to run it?')
  assert.equal(fired[0].intent, 'start_ritual')
  assert.deepEqual(fired[0].args, { query: 'morning triage' })

  // Same day: never again.
  assert.deepEqual(await f.tick(local(8, 31)), [])
  assert.deepEqual(await f.tick(local(17, 0)), [])

  // Next day at 08:30: fires again under a new ref.
  const nextDay = await f.tick(local(8, 30, 21))
  assert.equal(nextDay.length, 1)
  assert.equal(nextDay[0].ref, 'morning-triage:2026-12-21')
  assert.equal(store.list({ kind: FOREMAN_KINDS.SCHEDULED_RITUAL }).length, 2)
  assert.equal(parseClockTime('bogus'), 8 * 60 + 30)
  assert.equal(parseClockTime('09:15'), 9 * 60 + 15)
})

test('the Settings switch turns every watcher off: nothing fires, nothing surfaces', async () => {
  const t0 = local(8, 30)
  const store = createMemoryForemanStore()
  const harness = fakeHarness()
  const registry = fakeRegistry({ summary: blockingSummary([{ subjectId: 's1', title: 'X', section: 'blocking' }]) })
  const f = makeForeman({ store, harness, registry, settings: { enabled: false, morningTriageAt: '08:30' }, now: () => t0 })
  f.noteHandoff({ sessionId: 'sess-1', task: 'the login task', at: t0 })
  harness.sessions.set('sess-1', { sessionId: 'sess-1', status: 'done' })
  assert.deepEqual(await f.tick(t0), [])
  assert.equal(store.list({ kind: FOREMAN_KINDS.HARNESS_FINISHED }).length, 0)
  assert.equal(store.list({ kind: FOREMAN_KINDS.SCHEDULED_RITUAL }).length, 0)
  assert.equal(f.peekPending(t0), null)
  assert.equal(f.claim(t0), null)
})

test('quiet rules: events queue while busy and surface only when the session is quiet', async () => {
  const t0 = local(7, 0)
  const store = createMemoryForemanStore()
  const harness = fakeHarness()
  let quiet = false
  const f = makeForeman({ store, harness, canSurface: () => quiet, now: () => t0 })
  f.noteHandoff({ sessionId: 'sess-1', task: 'the login task', at: t0 })
  harness.sessions.set('sess-1', { sessionId: 'sess-1', status: 'done' })
  harness.changes.set('sess-1', ['a.js'])

  // Busy (pending confirmation / running turn): the event is recorded but not surfaced.
  const fired = await f.tick(t0)
  assert.equal(fired.length, 1)
  assert.equal(store.get(FOREMAN_KINDS.HARNESS_FINISHED, 'sess-1').status, 'queued')
  assert.equal(f.peekPending(t0), null)
  assert.equal(f.claim(t0), null)

  // Quiet again: peek shows it without claiming; claim marks it offered once.
  quiet = true
  const peeked = f.peekPending(t0)
  assert.equal(peeked.ref, 'sess-1')
  assert.equal(store.get(FOREMAN_KINDS.HARNESS_FINISHED, 'sess-1').status, 'queued', 'peek does not change status')
  const claimed = f.claim(t0)
  assert.equal(claimed.id, peeked.id)
  assert.equal(store.getById(claimed.id).status, 'offered')
  assert.equal(f.claim(t0), null, 'only one event is claimed at a time')
})

test('snooze re-queues the same event when the snooze expires', async () => {
  const t0 = local(7, 0)
  const store = createMemoryForemanStore()
  const harness = fakeHarness()
  const f = makeForeman({ store, harness, now: () => t0 })
  f.noteHandoff({ sessionId: 'sess-1', task: 'the login task', at: t0 })
  harness.sessions.set('sess-1', { sessionId: 'sess-1', status: 'done' })
  await f.tick(t0)
  const claimed = f.claim(t0)
  const snoozed = f.snooze(claimed.id, 30, { now: t0 })
  assert.equal(snoozed.status, 'snoozed')
  assert.equal(store.getById(claimed.id).snoozedUntil, new Date(t0 + 30 * 60_000).toISOString())

  // Still snoozed: nothing surfaces.
  assert.equal(f.peekPending(t0 + 10 * 60_000), null)
  await f.tick(t0 + 10 * 60_000)
  assert.equal(store.getById(claimed.id).status, 'snoozed')

  // Snooze expires: the same row is queued and can be claimed again.
  const later = t0 + 31 * 60_000
  assert.deepEqual(await f.tick(later), [], 'the harness event is not re-created; the snoozed row is promoted')
  assert.equal(store.getById(claimed.id).status, 'queued')
  const again = f.claim(later)
  assert.equal(again.id, claimed.id)
  assert.equal(again.question, 'Claude Code finished the login task. Want the summary?')
  assert.equal(store.list({ kind: FOREMAN_KINDS.HARNESS_FINISHED }).length, 1)
})

test('resolve: accepted and declined events never fire again', async () => {
  const t0 = local(7, 0)
  const store = createMemoryForemanStore()
  const harness = fakeHarness()
  const f = makeForeman({ store, harness, now: () => t0 })
  f.noteHandoff({ sessionId: 'sess-a', task: 'task a', at: t0 })
  f.noteHandoff({ sessionId: 'sess-b', task: 'task b', at: t0 })
  harness.sessions.set('sess-a', { sessionId: 'sess-a', status: 'done' })
  harness.sessions.set('sess-b', { sessionId: 'sess-b', status: 'done' })
  await f.tick(t0)

  const a = f.claim(t0)
  assert.equal(f.resolve(a.id, 'accepted').status, 'accepted')
  const b = f.claim(t0)
  assert.equal(f.resolve(b.id, 'declined').status, 'declined')
  assert.equal(f.resolve(a.id, 'bogus'), null)

  // Neither re-fires, even though the harness still reports them finished.
  assert.deepEqual(await f.tick(t0 + 1000), [])
  assert.equal(f.peekPending(t0 + 1000), null)
})

test('restart: a new Foreman over the same store does not re-fire and still surfaces queued events', async () => {
  const t0 = local(7, 0)
  const store = createMemoryForemanStore()
  const harness = fakeHarness()
  const first = makeForeman({ store, harness, now: () => t0 })
  first.noteHandoff({ sessionId: 'sess-1', task: 'the login task', at: t0 })
  harness.sessions.set('sess-1', { sessionId: 'sess-1', status: 'done' })
  harness.changes.set('sess-1', ['a.js'])
  assert.equal((await first.tick(t0)).length, 1)
  first.stop()

  // "Restart": a fresh instance over the same persisted store, with no memory.
  const second = makeForeman({ store, harness, now: () => t0 + 5000 })
  assert.deepEqual(await second.tick(t0 + 5000), [], 'already-fired events are not fired again after restart')
  assert.equal(store.list({ kind: FOREMAN_KINDS.HARNESS_FINISHED }).length, 1)
  const queued = second.peekPending(t0 + 5000)
  assert.equal(queued.ref, 'sess-1', 'an event queued before the restart is still surfaced')
  assert.equal(second.claim(t0 + 5000).id, queued.id)
})

test('snooze phrases and foreman offer routing in the intent router', () => {
  assert.equal(parseSnooze('snooze'), 30)
  assert.equal(parseSnooze('remind me later'), 30)
  assert.equal(parseSnooze('not now'), 30)
  assert.equal(parseSnooze('snooze for 10 minutes'), 10)
  assert.equal(parseSnooze('snooze 1 hour'), 60)
  assert.equal(parseSnooze('approve it'), null)

  const ctx = createContext({ user: { name: 'Alex' } })
  ctx.pendingOffer = createPendingOffer({ intent: 'harness_status', args: { sessionId: 's1' }, say: 'show the summary', question: 'Want the summary?' })
  ctx.foremanOffer = { id: 'e1', kind: 'harness_finished', ref: 's1' }
  assert.deepEqual(parseIntent('Snooze', ctx), { intent: 'foreman_snooze', args: { minutes: 30 } })
  assert.deepEqual(parseIntent('snooze for 10 minutes', ctx), { intent: 'foreman_snooze', args: { minutes: 10 } })
  assert.deepEqual(parseIntent('remind me later', ctx), { intent: 'foreman_snooze', args: { minutes: 30 } })
  const yes = parseIntent('Yes', ctx)
  assert.equal(yes.intent, 'harness_status')
  assert.equal(yes.viaOffer, true)
  assert.deepEqual(yes.args, { sessionId: 's1' })
  assert.equal(parseIntent('No', ctx).intent, 'decline_offer')

  // Without a foreman offer, "snooze" is not a foreman snooze.
  const plain = createContext({ user: { name: 'Alex' } })
  plain.pendingOffer = createPendingOffer({ intent: 'read_item', args: { index: 0 }, say: 'tell me about the first one', question: 'Go?' })
  assert.notEqual(parseIntent('Snooze', plain).intent, 'foreman_snooze')
})
