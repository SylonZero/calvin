import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createAppServer } from '../../../libs/infrastructure/server/http-server.mjs'
import { Orchestrator } from '../../../libs/domain/src/orchestrator.mjs'
import { createForeman, FOREMAN_KINDS } from '../../../libs/domain/src/foreman.mjs'
import { openDatabase, listForemanEvents } from '../../../libs/infrastructure/db/index.mjs'

const local = (h, m, day = 20) => new Date(2026, 11, day, h, m, 0).getTime()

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

function startFakeMcp() {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const msg = JSON.parse(body || '{}')
      let result
      if (msg.method === 'tools/list') result = { tools: [] }
      else if (msg.method === 'tools/call' && msg.params.name === 'get_my_work') {
        result = { content: [{ type: 'text', text: JSON.stringify({ user: { name: 'Alex Chen', email: 'alex@example.com' }, lenses: ['developer', 'architect'], defaultLens: 'developer', needsYou: [], inFlight: { taskGroups: [], plans: [], specs: [] }, watching: [], panels: {} }) }] }
      } else if (msg.method === 'tools/call' && msg.params.name === 'get_review_queue') {
        const payload = msg.params.arguments?.section ? { items: [RQ_ROW], total: 1 } : RQ_SUMMARY
        result = { content: [{ type: 'text', text: JSON.stringify(payload) }] }
      } else if (msg.method === 'tools/call' && msg.params.name === 'get_spec') {
        result = { content: [{ type: 'text', text: JSON.stringify({ id: 's1', title: RQ_ROW.title, body: '## Versioning\n\nAll routes move under /v2.', version: 2, status: 'in_review', specType: 'api', productName: 'Codeplans API' }) }] }
      } else if (msg.method === 'tools/call' && msg.params.name === 'get_review') {
        result = { content: [{ type: 'text', text: JSON.stringify({ current: { id: 'r1', subjectVersion: 2, state: 'open' }, viewer: { canDecide: true, canRatify: true } }) }] }
      } else if (msg.method === 'tools/call' && msg.params.name === 'decide_review') {
        result = { content: [{ type: 'text', text: JSON.stringify({ state: msg.params.arguments?.decision, decision: msg.params.arguments?.decision }) }] }
      } else result = { content: [{ type: 'text', text: '[]' }] }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`)
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

async function jsonReq(url, method, body) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, data: await res.json() }
}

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

function fakeRegistry() {
  const state = { summary: { total: 0, sections: [], next: [] }, blocking: { items: [] }, calls: [] }
  state.callTool = async (name, args = {}) => {
    state.calls.push({ name, args })
    if (name !== 'get_review_queue') throw new Error(`unexpected registry tool: ${name}`)
    if (args.section === 'blocking') return state.blocking
    return state.summary
  }
  return state
}

function blockingSummary(rows) {
  return { total: rows.length, sections: [{ section: 'blocking', label: 'Blocking others', count: rows.length, top: rows[0]?.title || null }], next: rows }
}

async function startApp(t, { db = null, settingsFile = null, clock, harness = fakeHarness(), registry = fakeRegistry() } = {}) {
  const mcp = await startFakeMcp()
  const foremanOptions = { autoStart: false, now: () => clock.t, harness, callTool: registry.callTool, reviewIntervalMs: 1000 }
  const app = createAppServer({
    appId: 'calvin',
    appName: 'Calvin',
    publicDirs: [],
    demoKeysFile: null,
    settingsFile,
    settings: null,
    db,
    env: { CODEPLANS_MCP_URL: `http://127.0.0.1:${mcp.address().port}/api/mcp/voice/mcp`, CODEPLANS_API_KEY: 'cpk_test' },
    Orchestrator,
    createForeman,
    foremanOptions,
  })
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    app.server.close()
    mcp.close()
  })
  return { base: `http://127.0.0.1:${app.server.address().port}`, app, harness, registry }
}

async function startSession(base) {
  const res = await jsonReq(`${base}/api/session`, 'POST', { userId: 'api-key' })
  assert.equal(res.status, 200)
  return res.data.sessionId
}

test('/api/config and /api/settings expose the offers switch (Offers (experimental): default off, 08:30)', async (t) => {
  const clock = { t: local(7, 0) }
  const { base } = await startApp(t, { clock })
  const config = await jsonReq(`${base}/api/config`, 'GET')
  assert.deepEqual(config.data.foreman, { enabled: false, morningTriageAt: '08:30' }, 'offers are off by default')
  const settings = await jsonReq(`${base}/api/settings`, 'GET')
  assert.deepEqual(settings.data.foreman, { enabled: false, morningTriageAt: '08:30' })
})

test('foreman offer end to end: queued during a pending confirmation, claimed when quiet, "yes" runs the stored intent', async (t) => {
  const clock = { t: local(7, 0) }
  const { base, app, harness } = await startApp(t, { clock })
  // Offers are experimental and off by default: turn them on for this test.
  await jsonReq(`${base}/api/settings/foreman`, 'PUT', { enabled: true, morningTriageAt: '08:30' })
  const sessionId = await startSession(base)
  const session = app.sessions.get(sessionId)
  const foreman = session.foreman
  assert.ok(foreman, 'the session has a foreman')

  // Claude Code finishes a handed-off task.
  foreman.noteHandoff({ sessionId: 'sess-login', task: 'the login task', at: clock.t })
  harness.sessions.set('sess-login', { sessionId: 'sess-login', status: 'done', lastMessage: 'Fixed it.' })
  harness.changes.set('sess-login', ['a.js', 'b.js', 'c.js'])
  const fired = await foreman.tick(clock.t)
  assert.equal(fired.length, 1)

  // Put a real decision read-back on the session.
  await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text: 'Review queue' })
  await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text: "What's blocking?" })
  await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text: 'Tell me about the first one' })
  const approve = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text: 'Approve it' })
  assert.equal(approve.data.pending, true)

  // Nothing surfaces during the pending confirmation; the event stays queued.
  const duringPending = await jsonReq(`${base}/api/foreman/pending?sessionId=${sessionId}`, 'GET')
  assert.equal(duringPending.data.pending, null)
  const claimPending = await jsonReq(`${base}/api/foreman/claim`, 'POST', { sessionId })
  assert.equal(claimPending.data.offer, null)
  assert.equal(app.foremanEvents.list({ kind: FOREMAN_KINDS.HARNESS_FINISHED })[0].status, 'queued')

  // Cancel the confirmation: now the event is pending and can be claimed.
  const cancel = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text: 'No' })
  assert.equal(cancel.data.intent, 'cancel')
  const pending = await jsonReq(`${base}/api/foreman/pending?sessionId=${sessionId}`, 'GET')
  assert.equal(pending.data.pending.ref, 'sess-login')
  assert.equal(pending.data.pending.question, 'Claude Code finished the login task, 3 files changed. Want the summary?')

  const claimed = await jsonReq(`${base}/api/foreman/claim`, 'POST', { sessionId })
  assert.equal(claimed.data.card.type, 'foreman')
  assert.equal(claimed.data.offer.intent, 'harness_status')
  assert.deepEqual(claimed.data.offer.args, { sessionId: 'sess-login' })
  assert.equal(session.orchestrator.ctx.pendingOffer.intent, 'harness_status')
  assert.equal(session.orchestrator.ctx.foremanOffer.id, claimed.data.offer.id)
  // Claiming twice returns nothing: the event is offered, not queued.
  assert.equal((await jsonReq(`${base}/api/foreman/claim`, 'POST', { sessionId })).data.offer, null)

  // "Yes" runs the stored intent and marks the event accepted.
  const yes = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'card', text: 'Yes', actionId: 'foreman:yes' })
  assert.equal(yes.data.intent, 'harness_status')
  assert.match(yes.data.spoken, /Claude Code session sess-log/)
  assert.equal(yes.data.state.foremanOffer, null)
  assert.equal(app.foremanEvents.list({ kind: FOREMAN_KINDS.HARNESS_FINISHED })[0].status, 'accepted')
})

test('foreman offer: "no" declines it; "snooze" re-queues it for later', async (t) => {
  const clock = { t: local(7, 0) }
  const { base, app, harness, registry } = await startApp(t, { clock })
  await jsonReq(`${base}/api/settings/foreman`, 'PUT', { enabled: true, morningTriageAt: '08:30' })
  const sessionId = await startSession(base)
  const foreman = app.sessions.get(sessionId).foreman

  // First: a blocking review appears and is declined with "no".
  await foreman.tick(clock.t) // baseline the empty blocking set
  const row1 = { subjectType: 'spec', subjectId: 's1', title: 'API Gateway v2 contract', section: 'blocking' }
  registry.summary = blockingSummary([row1])
  clock.t += 1000
  assert.equal((await foreman.tick(clock.t)).length, 1)
  const claim1 = await jsonReq(`${base}/api/foreman/claim`, 'POST', { sessionId })
  assert.equal(claim1.data.offer.intent, 'review_section')
  assert.deepEqual(claim1.data.offer.args, { section: 'blocking' })
  const no = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text: 'No' })
  assert.equal(no.data.intent, 'decline_offer')
  const declined = app.foremanEvents.list({ kind: FOREMAN_KINDS.BLOCKING_REVIEW }).find((e) => e.ref === 's1')
  assert.equal(declined.status, 'declined')

  // Second: another review becomes blocking and is snoozed.
  const row2 = { subjectType: 'code_plan', subjectId: 'p2', title: 'Billing rewrite', section: 'blocking' }
  registry.summary = blockingSummary([row1, row2])
  clock.t += 1000
  assert.equal((await foreman.tick(clock.t)).length, 1)
  const claim2 = await jsonReq(`${base}/api/foreman/claim`, 'POST', { sessionId })
  assert.equal(claim2.data.offer.ref, 'p2')
  const snooze = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'card', text: 'Snooze', actionId: 'foreman:snooze' })
  assert.equal(snooze.data.intent, 'foreman_snooze')
  assert.match(snooze.data.spoken, /30 minutes/)
  const snoozed = app.foremanEvents.list({ kind: FOREMAN_KINDS.BLOCKING_REVIEW }).find((e) => e.ref === 'p2')
  assert.equal(snoozed.status, 'snoozed')
  assert.equal(snoozed.snoozedUntil, new Date(clock.t + 30 * 60_000).toISOString())

  // Still snoozed: nothing pending. Past the snooze: the same event is offered again.
  assert.equal((await jsonReq(`${base}/api/foreman/pending?sessionId=${sessionId}`, 'GET')).data.pending, null)
  clock.t += 31 * 60_000
  const due = await jsonReq(`${base}/api/foreman/pending?sessionId=${sessionId}`, 'GET')
  assert.equal(due.data.pending.ref, 'p2')
  const reclaim = await jsonReq(`${base}/api/foreman/claim`, 'POST', { sessionId })
  assert.equal(reclaim.data.offer.id, snoozed.id)
})

test('the Settings switch turns the foreman off and on; morning triage time is validated and saved', async (t) => {
  const clock = { t: local(7, 0) }
  const { base, app, harness } = await startApp(t, { clock })
  const sessionId = await startSession(base)
  const foreman = app.sessions.get(sessionId).foreman
  foreman.noteHandoff({ sessionId: 'sess-1', task: 'the login task', at: clock.t })
  harness.sessions.set('sess-1', { sessionId: 'sess-1', status: 'done' })

  // Off: nothing fires, nothing surfaces.
  const off = await jsonReq(`${base}/api/settings/foreman`, 'PUT', { enabled: false, morningTriageAt: '09:15' })
  assert.equal(off.status, 200)
  assert.deepEqual(off.data.foreman, { enabled: false, morningTriageAt: '09:15' })
  assert.deepEqual(await foreman.tick(clock.t), [])
  assert.equal((await jsonReq(`${base}/api/foreman/pending?sessionId=${sessionId}`, 'GET')).data.pending, null)
  assert.equal((await jsonReq(`${base}/api/foreman/claim`, 'POST', { sessionId })).data.offer, null)
  assert.equal(app.foremanEvents.list({ kind: FOREMAN_KINDS.HARNESS_FINISHED }).length, 0)

  // Bad time is rejected without changing the saved settings.
  const bad = await jsonReq(`${base}/api/settings/foreman`, 'PUT', { enabled: true, morningTriageAt: '25:99' })
  assert.equal(bad.status, 400)
  assert.equal(bad.data.error.code, 'invalid_time')

  // On again: the watcher runs and the event surfaces.
  const on = await jsonReq(`${base}/api/settings/foreman`, 'PUT', { enabled: true, morningTriageAt: '09:15' })
  assert.deepEqual(on.data.foreman, { enabled: true, morningTriageAt: '09:15' })
  assert.equal((await foreman.tick(clock.t)).length, 1)
  const pending = await jsonReq(`${base}/api/foreman/pending?sessionId=${sessionId}`, 'GET')
  assert.equal(pending.data.pending.ref, 'sess-1')
})

test('scheduled morning triage fires at the configured time from the session foreman', async (t) => {
  const clock = { t: local(8, 29) }
  const { base, app } = await startApp(t, { clock })
  await jsonReq(`${base}/api/settings/foreman`, 'PUT', { enabled: true, morningTriageAt: '08:30' })
  const sessionId = await startSession(base)
  const foreman = app.sessions.get(sessionId).foreman
  assert.deepEqual(await foreman.tick(clock.t), [])
  clock.t = local(8, 30)
  const fired = await foreman.tick(clock.t)
  assert.equal(fired.length, 1)
  assert.equal(fired[0].kind, FOREMAN_KINDS.SCHEDULED_RITUAL)
  const claim = await jsonReq(`${base}/api/foreman/claim`, 'POST', { sessionId })
  assert.equal(claim.data.offer.intent, 'start_ritual')
  assert.deepEqual(claim.data.offer.args, { query: 'morning triage' })
})

test('a restart over the same database neither re-fires a finished event nor loses a queued one', async (t) => {
  const clock = { t: local(7, 0) }
  const db = openDatabase()
  t.after(() => db.close())
  const harness = fakeHarness()
  harness.sessions.set('sess-1', { sessionId: 'sess-1', status: 'done' })
  harness.changes.set('sess-1', ['a.js'])

  // First run: the hand-off finishes and the event is queued (never claimed).
  const first = await startApp(t, { db, clock, harness })
  await jsonReq(`${first.base}/api/settings/foreman`, 'PUT', { enabled: true, morningTriageAt: '08:30' })
  const firstSession = await startSession(first.base)
  const firstForeman = first.app.sessions.get(firstSession).foreman
  firstForeman.noteHandoff({ sessionId: 'sess-1', task: 'the login task', at: clock.t })
  assert.equal((await firstForeman.tick(clock.t)).length, 1)
  firstForeman.stop()

  // "Restart": a new app + session over the same database and harness state.
  const second = await startApp(t, { db, clock, harness })
  await jsonReq(`${second.base}/api/settings/foreman`, 'PUT', { enabled: true, morningTriageAt: '08:30' })
  const secondSession = await startSession(second.base)
  const secondForeman = second.app.sessions.get(secondSession).foreman
  assert.deepEqual(await secondForeman.tick(clock.t), [], 'the finished event is not fired again after restart')
  assert.equal(listForemanEvents(db.db, { kind: FOREMAN_KINDS.HARNESS_FINISHED }).length, 1)
  const pending = await jsonReq(`${second.base}/api/foreman/pending?sessionId=${secondSession}`, 'GET')
  assert.equal(pending.data.pending.ref, 'sess-1', 'the queued event from before the restart still surfaces')
})
