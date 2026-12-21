import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAppServer } from '../../../libs/infrastructure/server/http-server.mjs'
import { buildDesk } from '../../../libs/infrastructure/server/desk.mjs'
import { Orchestrator } from '../../../libs/domain/src/orchestrator.mjs'
import { lensLabel } from '../../../libs/domain/src/skills/my-work.mjs'
import { openDatabase, recordDecision, upsertForemanEvent, upsertProject, listProjects } from '../../../libs/infrastructure/db/index.mjs'

const ROWS = {
  blocking: [{ key: 'code_plan:p1', subjectType: 'code_plan', subjectId: 'p1', title: 'Fix invoice PDF totals', product: 'Tally', section: 'blocking', verb: 'Review', why: ['Claude Code is already working on it'], effort: 'small', reviewId: 'r-p1', version: 1, canDecide: true, canRatify: false, rank: 1, headline: 'Fix invoice PDF totals plan needs your review.' }],
  look_again: [{ key: 'spec:s2', subjectType: 'spec', subjectId: 's2', title: 'Auth sessions', product: 'Tally', section: 'look_again', verb: 'Look again', why: ['changed twice since you approved'], effort: 'small', reviewId: 'r-s2', version: 5, canDecide: true, canRatify: false, rank: 2, headline: 'Auth sessions changed since you approved.' }],
  requested: [{ key: 'spec:s3', subjectType: 'spec', subjectId: 's3', title: 'Onboarding emails', product: 'Tally', section: 'requested', verb: 'Review', why: ['asked by someone'], effort: 'small', reviewId: 'r-s3', version: 1, canDecide: true, canRatify: false, rank: 3, headline: 'Onboarding emails spec needs your review.' }],
}
const SUMMARY = {
  total: 3,
  totals: { spec: 2, code_plan: 1 },
  sections: [
    { section: 'blocking', label: 'Blocking', count: 1, top: ROWS.blocking[0].title },
    { section: 'look_again', label: 'Look again', count: 1, top: ROWS.look_again[0].title },
    { section: 'requested', label: 'Requested', count: 1, top: ROWS.requested[0].title },
  ],
  suggestedPass: [{ section: 'blocking', count: 1 }, { section: 'look_again', count: 1 }, { section: 'requested', count: 1 }],
  next: [...ROWS.blocking, ...ROWS.look_again, ...ROWS.requested],
}

function startFakeMcp() {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const msg = JSON.parse(body || '{}')
      let result
      if (msg.method === 'tools/list') result = { tools: [] }
      else if (msg.method === 'tools/call' && msg.params.name === 'list_products') {
        result = { content: [{ type: 'text', text: JSON.stringify([{ id: 'prod-tally', name: 'Tally', slug: 'tally' }, { id: 'prod-fieldkit', name: 'Fieldkit', slug: 'fieldkit' }]) }] }
      } else if (msg.method === 'tools/call' && msg.params.name === 'get_review_queue') {
        const payload = msg.params.arguments?.section ? { items: ROWS[msg.params.arguments.section] || [], total: (ROWS[msg.params.arguments.section] || []).length } : SUMMARY
        result = { content: [{ type: 'text', text: JSON.stringify(payload) }] }
      } else if (msg.method === 'tools/call' && msg.params.name === 'get_code_plan') {
        result = {
          content: [{
            type: 'text',
            text: JSON.stringify({
              id: 'p1',
              title: 'Fix invoice PDF totals',
              status: 'draft',
              revision: 1,
              description: 'Round once, one tax line per rate.',
              tasks: [
                { title: 'Round once at the end', status: 'done' },
                { title: 'One tax line per rate', status: 'done' },
                { title: 'Format tests', status: 'done' },
                { title: 'Currency formatting', status: 'in_progress' },
                { title: 'Update the docs', status: 'not_started' },
              ],
            }),
          }],
        }
      } else result = { content: [{ type: 'text', text: '[]' }] }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`)
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

function fakeHarnessAdapter() {
  const sessions = [
    { sessionId: 'sess-run', status: 'running', lastMessage: 'Working on the PDF fix.', lastTimestamp: '2026-12-20T08:10:00.000Z', filesTouched: ['a.js'] },
    { sessionId: 'sess-done', status: 'done', lastMessage: 'Finished the auth sessions changes.', lastTimestamp: '2026-12-20T07:40:00.000Z', filesTouched: ['b.js', 'c.js'] },
    { sessionId: 'sess-idle', status: 'idle', lastMessage: 'Waiting for instructions.', lastTimestamp: '2026-12-19T18:00:00.000Z', filesTouched: [] },
  ]
  return {
    detect: () => ({ available: true, detail: 'fixture harness' }),
    listSessions: () => sessions,
    getSession: (_cwd, id) => ({ ...(sessions.find((s) => s.sessionId === id) || {}), filesTouched: sessions.find((s) => s.sessionId === id)?.filesTouched || [], tools: [] }),
  }
}

async function jsonReq(url, method, body) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, data: await res.json() }
}

async function startApp(t, { db = null, env = {} } = {}) {
  const mcp = await startFakeMcp()
  const app = createAppServer({
    appId: 'calvin',
    appName: 'Calvin',
    publicDirs: [],
    ritualsDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'rituals'),
    demoKeysFile: null,
    settingsFile: null,
    settings: null,
    db,
    env: { CODEPLANS_MCP_URL: `http://127.0.0.1:${mcp.address().port}/api/mcp/voice/mcp`, CODEPLANS_API_KEY: 'cpk_test', VOICE_HTTP_URL: 'http://127.0.0.1:1', ...env },
    Orchestrator,
    sectionLabel: lensLabel,
    harnessAdapter: fakeHarnessAdapter(),
  })
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    app.server.close()
    mcp.close()
  })
  return { base: `http://127.0.0.1:${app.server.address().port}`, app }
}

async function startSession(base) {
  const res = await jsonReq(`${base}/api/session`, 'POST', { userId: 'api-key' })
  assert.equal(res.status, 200)
  return res.data.sessionId
}

test('/api/desk returns the queue with plain labels and running flags, sessions, records and connections', async (t) => {
  const db = openDatabase()
  t.after(() => db.close())
  const now = new Date()
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000)
  upsertProject(db.db, { name: 'Tally', repoPath: '/repo/tally', active: true })
  // The hand-off event names the task for the running session.
  upsertForemanEvent(db.db, { kind: 'harness_finished', ref: 'sess-run', payload: { task: 'Fix invoice PDF totals' } })
  // Today: a design note for the finished Auth sessions session, plus a decision.
  recordDecision(db.db, { kind: 'design_note', summary: 'Recorded a design note on Auth sessions.', targetRef: 'What changed: Auth sessions', confirmedAt: now.toISOString() })
  recordDecision(db.db, { kind: 'review_decision', summary: 'Recorded. "Auth sessions" (version 5) is now approved.', targetRef: 'Auth sessions', confirmedAt: now.toISOString() })
  // Yesterday: not part of Recorded today.
  recordDecision(db.db, { kind: 'design_note', summary: 'Old note', targetRef: 'Old work', confirmedAt: yesterday.toISOString() })

  const { base } = await startApp(t, { db })
  const sessionId = await startSession(base)
  const desk = await jsonReq(`${base}/api/desk?sessionId=${sessionId}`, 'GET')
  assert.equal(desk.status, 200)
  const d = desk.data

  // Queue: plain section labels (never raw ids), rows from every section.
  const blocking = d.queue.rows.find((r) => r.subjectId === 'p1')
  assert.equal(blocking.sectionLabel, 'Needs your decision')
  assert.equal(blocking.subjectType, 'code_plan')
  assert.equal(blocking.canDecide, true)
  assert.equal(d.queue.rows.find((r) => r.subjectId === 's2').sectionLabel, 'Changed since you approved')
  assert.equal(d.queue.rows.find((r) => r.subjectId === 's3').sectionLabel, 'Asked by someone')
  assert.deepEqual(d.queue.sections.map((s) => s.label), ['Needs your decision', 'Changed since you approved', 'Asked by someone'])
  assert.equal(d.queue.total, 3)
  // Item 6: one plain line per row from the data — never the raw CodePlans headline.
  assert.equal(blocking.line, "Can't go live until you decide")
  assert.equal(d.queue.rows.find((r) => r.subjectId === 's2').line, 'Changed since you approved it')
  assert.equal(d.queue.rows.find((r) => r.subjectId === 's3').line, 'Waiting for your review')
  for (const row of d.queue.rows) {
    assert.equal(/headline|request review|ratify|last required reviewer/i.test(row.line), false, `plain line for ${row.title}: ${row.line}`)
  }

  // Story fix 2: the code plan Claude Code is still building is marked running; others are not.
  assert.equal(blocking.running, true)
  assert.equal(d.queue.rows.find((r) => r.subjectId === 's2').running, false)

  // Sessions: the running one carries task progress; the walked-through finished one is gone.
  const run = d.sessions.find((s) => s.id === 'sess-run')
  assert.ok(run, 'running session listed')
  assert.equal(run.title, 'Fix invoice PDF totals')
  assert.equal(run.status, 'running')
  assert.equal(run.total, 5)
  assert.equal(run.done, 3)
  assert.equal(run.filesChanged, 1)
  assert.equal(d.sessions.some((s) => s.id === 'sess-done'), false, 'story fix 1: walked-through session leaves Running')
  assert.equal(d.sessions.find((s) => s.id === 'sess-idle').status, 'idle')

  // Recorded today: today's decisions only, with plain kinds; the design note is there.
  assert.equal(d.records.some((r) => r.title === 'Old work'), false, 'yesterday is excluded')
  const note = d.records.find((r) => r.kind === 'Design note')
  assert.ok(note, 'design note shows under Recorded today')
  assert.equal(note.title, 'What changed: Auth sessions')
  assert.equal(d.records.find((r) => r.kind === 'Decision').title, 'Auth sessions')

  // Connections, offers, projects.
  assert.deepEqual(d.connections, { codeplans: 'ok', agent: true, voice: false })
  assert.equal(d.offers.enabled, true)
  assert.equal(d.offers.pending, null)
  assert.equal(d.projects.active.name, 'Tally')
  assert.equal(d.projects.list.length, 1)

  // Unknown session is a clear 404.
  const missing = await jsonReq(`${base}/api/desk?sessionId=nope`, 'GET')
  assert.equal(missing.status, 404)
})

test('story fix 2 end to end: the review pass refuses to approve a subject Claude Code is still building', async (t) => {
  const db = openDatabase()
  t.after(() => db.close())
  upsertForemanEvent(db.db, { kind: 'harness_finished', ref: 'sess-run', payload: { task: 'Fix invoice PDF totals' } })
  const { base } = await startApp(t, { db })
  const sessionId = await startSession(base)
  const turn = (text) => jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text })

  // Starting a review pass goes straight to item 1 with the item in focus.
  const start = await turn('Start a review pass')
  assert.equal(start.data.intent, 'start_ritual')
  assert.equal(start.data.state.ritual.id, 'queue-walkthrough')
  assert.equal(start.data.state.walkthrough.phase, 'item')
  assert.equal(start.data.state.focus.title, 'Fix invoice PDF totals')
  assert.equal(start.data.state.focus.running, true, 'the agenda row is marked running from the harness session')
  assert.equal(start.data.card.type, 'review_item')
  assert.equal(start.data.card.index, 0)
  assert.equal(start.data.card.total, 3, 'the suggested pass covers the three queued items')
  assert.equal(start.data.card.running, true)
  assert.deepEqual(start.data.card.why, ['Claude Code is already working on it'])

  const approve = await turn('Approve it')
  assert.equal(approve.data.pending, false, 'no read-back is staged for a running subject')
  assert.match(approve.data.spoken, /Claude Code is still working on "Fix invoice PDF totals" — I can't record an approval for it until the session finishes\./)
})

test('/api/desk reports CodePlans down when the queue call fails', async (t) => {
  const { base, app } = await startApp(t)
  const sessionId = await startSession(base)
  // Break the session's client so the queue call fails.
  app.sessions.get(sessionId).orchestrator.client.callTool = async () => {
    throw new Error('connect ECONNREFUSED')
  }
  const desk = await jsonReq(`${base}/api/desk?sessionId=${sessionId}`, 'GET')
  assert.equal(desk.status, 200)
  assert.equal(desk.data.connections.codeplans, 'down')
  assert.deepEqual(desk.data.queue.rows, [])
  assert.match(desk.data.queue.error, /ECONNREFUSED/)
})

test('/api/history searches past sessions and decisions with dates', async (t) => {
  const db = openDatabase()
  t.after(() => db.close())
  const { base, app } = await startApp(t, { db })
  app.sessionSearch.index({ kind: 'turn', text: 'We chose signed cookies for sessions so logout is instant.', at: '2026-12-14T11:00:00.000Z' })
  app.sessionSearch.index({ kind: 'decision', text: 'Decision: Approved the Auth sessions spec v3.', at: '2026-12-12T09:00:00.000Z' })
  app.sessionSearch.index({ kind: 'ritual', text: 'Ritual completed: Queue walkthrough', at: '2026-12-15T16:00:00.000Z' })

  const res = await jsonReq(`${base}/api/history?q=auth%20sessions&limit=5`, 'GET')
  assert.equal(res.status, 200)
  assert.equal(res.data.ok, true)
  assert.ok(res.data.matches.length >= 2)
  const decision = res.data.matches.find((m) => m.kindId === 'decision')
  assert.ok(decision)
  assert.equal(decision.kind, 'Decision')
  assert.equal(decision.date, '2026-12-12')
  assert.ok(res.data.matches.every((m) => typeof m.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(m.date)))

  const empty = await jsonReq(`${base}/api/history?q=`, 'GET')
  assert.ok(empty.data.matches.length >= 3, 'an empty query returns the latest items, newest first')
  assert.equal(empty.data.matches[0].text, 'Ritual completed: Queue walkthrough')
  assert.ok(empty.data.matches.some((m) => m.kindId === 'decision'), 'the recorded decision is visible without a query')

  const ritual = await jsonReq(`${base}/api/history?q=walkthrough`, 'GET')
  assert.equal(ritual.data.matches[0].kind, 'Ritual')
})

test('/api/memory returns closed facts as history for "What we believed before"', async (t) => {
  const db = openDatabase()
  t.after(() => db.close())
  const { base } = await startApp(t, { db })
  const first = await jsonReq(`${base}/api/memory`, 'POST', { text: 'I use pnpm workspaces', scope: 'user' })
  assert.equal(first.status, 200)
  const second = await jsonReq(`${base}/api/memory`, 'POST', { text: 'I use pnpm workspaces and TypeScript strict mode', scope: 'user' })
  assert.equal(second.status, 200)
  const list = await jsonReq(`${base}/api/memory`, 'GET')
  assert.equal(list.data.facts.length, 1, 'only the in-force fact is listed as a fact')
  assert.equal(list.data.facts[0].text, 'I use pnpm workspaces and TypeScript strict mode')
  assert.equal(list.data.history.length, 1, 'the superseded fact is kept as history')
  assert.equal(list.data.history[0].text, 'I use pnpm workspaces')
  assert.ok(list.data.history[0].validTo)
  assert.equal(list.data.history[0].supersededBy, list.data.facts[0].id)
})

test('desk rows: a blocking item the user cannot decide reads "Waiting on your comment" with plain why lines', async () => {
  const row = {
    key: 'spec:s1', subjectType: 'spec', subjectId: 's1', title: 'API Gateway v2 contract', section: 'blocking',
    version: 2, canDecide: false, canRatify: false, why: ['last required reviewer', 'overdue', 'work in flight'],
    effort: 'small', verb: 'Review', headline: 'API Gateway v2 contract needs your review; it is blocking.',
  }
  const summary = { total: 1, sections: [{ section: 'blocking', count: 1 }], suggestedPass: [{ section: 'blocking', count: 1 }], next: [row] }
  const client = {
    async callTool(name, args = {}) {
      if (name === 'get_review_queue') return args.section ? { items: [row], total: 1 } : summary
      return {}
    },
  }
  const desk = await buildDesk({ session: { orchestrator: { client } }, configured: true, fetchImpl: async () => ({ ok: false }) })
  const r = desk.queue.rows[0]
  assert.equal(r.sectionLabel, 'Waiting on your comment', 'never "Needs your decision" for a row the user can only comment on')
  assert.equal(r.line, 'Waiting on your comment')
  assert.equal(r.canDecide, false)
  assert.deepEqual(r.whyPlain, ['Your decision is the last one it needs', "It's past its review date", 'Code is already being built against it'])
  for (const raw of ['last required reviewer', 'overdue', 'work in flight']) {
    assert.equal(r.whyPlain.includes(raw), false, `no raw tag "${raw}" in the why lines`)
  }
})

test('review pass pauses for a plan request: /api/turn returns pausedWalkthrough and a DRAFT spec card', async (t) => {
  const { base } = await startApp(t)
  const sessionId = await startSession(base)
  const turn = (text) => jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text })
  let res = await turn('Start a review pass')
  assert.equal(res.data.state.walkthrough.phase, 'item')
  assert.equal(res.data.state.pausedWalkthrough, null)
  res = await turn('plan a feature for Tally: let customers export their invoices as CSV')
  assert.equal(res.data.intent, 'start_ritual')
  assert.equal(res.data.pending, true)
  assert.equal(res.data.card.draft, 'spec')
  assert.equal(res.data.card.actions.includes('Edit'), true)
  assert.equal(res.data.state.ritual.id, 'plan-a-feature')
  assert.equal(res.data.state.pausedWalkthrough.label, 'Review pass paused · item 1 of 3')
  assert.equal(res.data.offers.length, 0, 'the paused pass never appends its question to a reply about something else')
  assert.ok(res.data.suggestions.includes('Resume review pass'))
  // Nothing is pending after Not now, and the pass is still paused.
  res = await turn('Not now')
  assert.equal(res.data.pending, false)
  assert.equal(res.data.state.pausedWalkthrough.label, 'Review pass paused · item 1 of 3')
  res = await turn('Resume review pass')
  assert.equal(res.data.intent, 'walkthrough_resume')
  assert.equal(res.data.state.walkthrough.phase, 'item')
  assert.equal(res.data.state.walkthrough.cursor, 0)
  assert.equal(res.data.state.pausedWalkthrough, null)
})

test('SHOW_INCOMPLETE_FEATURES flag: off unless set, exposed on /api/config as flags.showIncompleteFeatures', async (t) => {
  const off = await startApp(t)
  const offCfg = await jsonReq(`${off.base}/api/config`, 'GET')
  assert.equal(offCfg.data.flags.showIncompleteFeatures, false, 'unset → incomplete features hidden')

  const on = await startApp(t, { env: { SHOW_INCOMPLETE_FEATURES: 'true' } })
  const onCfg = await jsonReq(`${on.base}/api/config`, 'GET')
  assert.equal(onCfg.data.flags.showIncompleteFeatures, true)

  const no = await startApp(t, { env: { SHOW_INCOMPLETE_FEATURES: 'false' } })
  const noCfg = await jsonReq(`${no.base}/api/config`, 'GET')
  assert.equal(noCfg.data.flags.showIncompleteFeatures, false)
})

test('setup name: PUT /api/settings/user-name is what the session greeting uses', async (t) => {
  const { base } = await startApp(t)
  const saved = await jsonReq(`${base}/api/settings/user-name`, 'PUT', { name: '  Priya  ' })
  assert.equal(saved.status, 200)
  assert.equal(saved.data.ok, true)
  assert.equal(saved.data.userName, 'Priya')
  assert.equal(saved.data.settings.userName, 'Priya')

  const cfg = await jsonReq(`${base}/api/settings`, 'GET')
  assert.equal(cfg.data.userName, 'Priya')

  const session = await jsonReq(`${base}/api/session`, 'POST', { userId: 'api-key' })
  assert.equal(session.status, 200)
  assert.match(session.data.greeting, /^Good (morning|afternoon|evening), Priya\./)
  assert.equal(session.data.user.name, 'Priya', 'the conversation addresses the user by the local name')
})

test('product is the only level: local projects attach by name; the product comes from the registry, never the project', async (t) => {
  const db = openDatabase()
  t.after(() => db.close())
  // A project named like a registry product, and an unrelated local project that is active.
  upsertProject(db.db, { name: 'Tally', repoPath: '/repo/tally', active: false })
  upsertProject(db.db, { name: 'Wonderworks Task Manager', repoPath: '/repo/wonderworks', active: true })
  const { base } = await startApp(t, { db })
  const res = await jsonReq(`${base}/api/session`, 'POST', { userId: 'api-key' })
  assert.equal(res.status, 200)
  // The product on screen is the registry product — not "Wonderworks Task Manager".
  assert.equal(res.data.state.product.name, 'Tally')
  assert.equal(res.data.state.product.id, 'prod-tally')
  // Tally's folder attached to the Tally product; the unrelated project stays unattached.
  const projects = listProjects(db.db)
  const tally = projects.find((p) => p.name === 'Tally')
  assert.equal(tally.registryProductId, 'prod-tally')
  assert.equal(tally.repoPath, '/repo/tally')
  const other = projects.find((p) => p.name === 'Wonderworks Task Manager')
  assert.equal(other.registryProductId, null)
  assert.equal(other.repoPath, '/repo/wonderworks')
})

test('/api/turn accepts the direct stop_ritual action without a text', async (t) => {
  const { base } = await startApp(t)
  const sessionId = await startSession(base)
  const res = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, direct: 'stop_ritual', modality: 'card' })
  assert.equal(res.status, 200)
  assert.equal(res.data.intent, 'stop_ritual')
  assert.match(res.data.spoken, /No ritual is running/)
  const plain = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text' })
  assert.equal(plain.status, 400, 'text is still required for a normal turn')
})

test('/api/desk returns the live greeting line for My Desk (same builder as the session greeting)', async (t) => {
  const { base } = await startApp(t)
  await jsonReq(`${base}/api/settings/user-name`, 'PUT', { name: 'Priya' })
  const sessionId = await startSession(base)
  const res = await jsonReq(`${base}/api/desk?sessionId=${sessionId}&timeZone=UTC`, 'GET')
  assert.equal(res.status, 200)
  assert.match(res.data.greeting, /^Good (morning|afternoon|evening), Priya\. /)
  assert.match(res.data.greeting, /(Nothing needs your decision|thing needs your decision)/)
  assert.match(res.data.greeting, /and 3 things are waiting for review\.$/)
})
