import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAppServer } from '../../../libs/infrastructure/server/http-server.mjs'
import { Orchestrator } from '../../../libs/domain/src/orchestrator.mjs'
import { openDatabase, getActiveProject, listProjects } from '../../../libs/infrastructure/db/index.mjs'

const RITUALS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'rituals')

const ROWS = {
  blocking: [{ key: 'spec:s1', subjectType: 'spec', subjectId: 's1', title: 'API Gateway v2 contract', product: 'Tally', section: 'blocking', verb: 'Review', why: ['required'], effort: 'small', reviewId: 'r1', version: 2, canDecide: true, rank: 1, headline: 'API Gateway v2 contract spec needs your review; it is blocking.' }],
  look_again: [{ key: 'spec:s2', subjectType: 'spec', subjectId: 's2', title: 'Auth sessions', product: 'Tally', section: 'look_again', verb: 'Look again', why: ['changed'], effort: 'small', reviewId: 'r2', version: 5, canDecide: true, rank: 2, headline: 'Auth sessions changed since you approved.' }],
  catch_up: [{ key: 'code_plan:p1', subjectType: 'code_plan', subjectId: 'p1', title: 'Billing plan', product: 'Tally', section: 'catch_up', verb: 'Ratify', why: ['required'], effort: 'medium', reviewId: 'r3', version: 2, canDecide: true, rank: 3, headline: 'plan, version 2 is in flight or delivered with no approval; request review' }],
  requested: [
    { key: 'spec:s3', subjectType: 'spec', subjectId: 's3', title: 'Onboarding emails', product: 'Tally', section: 'requested', verb: 'Review', why: ['required'], effort: 'small', reviewId: 'r4', version: 1, canDecide: true, rank: 4, headline: 'Onboarding emails spec needs your review.' },
    { key: 'spec:s4', subjectType: 'spec', subjectId: 's4', title: 'Payouts', product: 'Tally', section: 'requested', verb: 'Review', why: ['required'], effort: 'small', reviewId: 'r5', version: 1, canDecide: true, rank: 5, headline: 'Payouts spec needs your review.' },
  ],
  unrequested: [{ key: 'spec:s5', subjectType: 'spec', subjectId: 's5', title: 'Tax notes', product: 'Tally', section: 'unrequested', verb: 'Review', why: [], effort: 'small', reviewId: 'r6', version: 1, canDecide: true, rank: 6, headline: 'ratify' }],
  optional: [{ key: 'spec:s6', subjectType: 'spec', subjectId: 's6', title: 'Dunning', product: 'Tally', section: 'optional', verb: 'Review', why: [], effort: 'small', reviewId: 'r7', version: 1, canDecide: true, rank: 7, headline: 'Dunning is optional.' }],
}
const SUMMARY = {
  total: 7,
  totals: { spec: 6, code_plan: 1 },
  sections: Object.entries(ROWS).map(([section, items]) => ({ section, count: items.length, top: items[0].title })),
  suggestedPass: Object.entries(ROWS).map(([section, items]) => ({ section, count: items.length })),
  next: Object.values(ROWS).flat(),
}

function startFakeMcp() {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const msg = JSON.parse(body || '{}')
      let result
      if (msg.method === 'tools/list') result = { tools: [] }
      else if (msg.method === 'tools/call' && msg.params.name === 'get_review_queue') {
        const sec = msg.params.arguments?.section
        result = { content: [{ type: 'text', text: JSON.stringify(sec ? { items: ROWS[sec] || [], total: (ROWS[sec] || []).length } : SUMMARY) }] }
      } else if (msg.method === 'tools/call' && msg.params.name === 'list_products') {
        result = { content: [{ type: 'text', text: JSON.stringify([{ id: 'prod-1', name: 'Tally', slug: 'tally', description: 'Invoicing' }]) }] }
      } else if (msg.method === 'tools/call' && msg.params.name === 'get_my_work') {
        result = { content: [{ type: 'text', text: JSON.stringify({ needsYou: [], inFlight: { taskGroups: [], plans: [], specs: [] }, watching: [], panels: {} }) }] }
      } else result = { content: [{ type: 'text', text: '[]' }] }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`)
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

const noHarness = { detect: () => ({ available: false }), listSessions: () => [], getSession: () => null }

async function startApp(t, { env }) {
  const mcp = await startFakeMcp()
  const db = openDatabase()
  const app = createAppServer({
    appId: 'calvin',
    appName: 'Calvin',
    publicDirs: [],
    ritualsDir: RITUALS_DIR,
    demoKeysFile: null,
    settingsFile: null,
    db,
    env: { CODEPLANS_MCP_URL: `http://127.0.0.1:${mcp.address().port}/api/mcp/voice/mcp`, VOICE_HTTP_URL: 'http://127.0.0.1:1', ...env },
    Orchestrator,
    harnessAdapter: noHarness,
  })
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    app.server.close()
    mcp.close()
    db.close()
  })
  return { base: `http://127.0.0.1:${app.server.address().port}`, db }
}

async function jsonReq(url, method, body) {
  const res = await fetch(url, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, data: await res.json() }
}

test('review item 7 + 9: session opens the product/project and greets with the situation + Since you last looked card (no clock time)', async (t) => {
  const { base, db } = await startApp(t, { env: { CODEPLANS_API_KEY: 'cpk_test', CODEPLANS_USER_NAME: 'Alex Chen' } })
  const res = await jsonReq(`${base}/api/session`, 'POST', { userId: 'api-key', timeZone: 'UTC' })
  assert.equal(res.status, 200)
  const d = res.data

  // Greeting: part-of-day hello (kept), no clock time, one situation sentence.
  assert.match(d.greeting, /^Good (morning|afternoon|evening), Alex\. One thing needs your decision: API Gateway v2 contract\. Nothing is running, and 7 things are waiting for review\.$/)
  assert.equal(/\d{1,2}:\d{2}\s*(am|pm)/i.test(d.greeting), false, 'no clock time in the greeting')
  assert.equal(/\bon \w+day \d+ \w+/i.test(d.greeting), false, 'no date in the greeting')

  // Since you last looked card.
  assert.equal(d.greetingCard.type, 'digest')
  assert.equal(d.greetingCard.kindLabel, 'Since you last looked')
  assert.deepEqual(d.greetingCard.rows.map((r) => r.label), ['Waiting on you', 'Running', 'Changed since you approved', 'Asked by someone'])
  assert.equal(d.greetingCard.rows[0].count, 1)
  assert.equal(d.greetingCard.rows[1].count, 0)
  assert.equal(d.greetingCard.rows[2].count, 2, 'look_again + catch_up')
  assert.equal(d.greetingCard.rows[3].count, 2)

  // The user's product/project is open after CodePlans connects.
  assert.equal(d.state.product?.name, 'Tally')
  const active = getActiveProject(db.db)
  assert.equal(active?.name, 'Tally')
  assert.equal(listProjects(db.db).length, 1)

  // The desk shows the plain rows (no raw CodePlans headlines) and the open project.
  const desk = await jsonReq(`${base}/api/desk?sessionId=${d.sessionId}`, 'GET')
  assert.equal(desk.data.projects.active.name, 'Tally')
  assert.equal(desk.data.queue.rows.find((r) => r.subjectId === 'p1').line, 'Code plan v2 is in flight but nobody has approved it')
  assert.equal(desk.data.queue.rows.find((r) => r.subjectId === 's5').line, 'Spec v1 has no review yet')
  assert.equal(desk.data.queue.rows.find((r) => r.subjectId === 's5').sectionLabel, 'No review yet')
})

test('review item 9: a clean install needs setup (the in-conversation card), not a wizard modal', async (t) => {
  const { base } = await startApp(t, { env: {} })
  const cfg = await jsonReq(`${base}/api/config`, 'GET')
  assert.equal(cfg.data.needsSetup, true)
  assert.deepEqual(cfg.data.users, [])
  // Rituals in the config carry the user-facing titles/descriptions.
  const titles = cfg.data.rituals.map((r) => r.title)
  for (const title of ['Morning check-in', 'Build a feature', 'Hand off to Claude Code', 'Review pass', 'Record a design note', 'Release check', 'Start a project']) {
    assert.ok(titles.includes(title), `ritual title ${title} in /api/config`)
  }
  assert.equal(cfg.data.rituals.some((r) => /harness/i.test(`${r.title} ${r.description}`)), false)
  assert.equal(cfg.data.inference.enabled, false)
  assert.equal(cfg.data.inference.modelLabel, 'Qwen2.5 3B Instruct')
  assert.equal(cfg.data.inference.where, 'on this Mac')
})
