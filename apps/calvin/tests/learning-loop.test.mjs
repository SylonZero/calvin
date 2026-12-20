import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAppServer } from '../../../libs/infrastructure/server/http-server.mjs'
import { Orchestrator } from '../../../libs/domain/src/orchestrator.mjs'
import { openDatabase, listMemories } from '../../../libs/infrastructure/db/index.mjs'
import { createLearnedRitualStore } from '../../../libs/infrastructure/learned-rituals.mjs'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

function startFakeMcp() {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const msg = JSON.parse(body || '{}')
      let result
      if (msg.method === 'tools/list') result = { tools: [] }
      else if (msg.method === 'tools/call' && msg.params.name === 'get_my_work') {
        result = { content: [{ type: 'text', text: JSON.stringify({ user: { name: 'Alex Chen' }, lenses: ['developer'], defaultLens: 'developer', needsYou: [], inFlight: { taskGroups: [], plans: [], specs: [] }, watching: [], panels: {} }) }] }
      } else if (msg.method === 'tools/call' && msg.params.name === 'get_review_queue') {
        result = { content: [{ type: 'text', text: JSON.stringify({ total: 0, totals: {}, sections: [], next: [], suggestedPass: [] }) }] }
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

async function startApp(t, { learnedDir }) {
  const mcp = await startFakeMcp()
  const db = openDatabase()
  const app = createAppServer({
    appId: 'calvin',
    appName: 'Calvin',
    publicDirs: [],
    demoKeysFile: null,
    settingsFile: null,
    settings: null,
    db,
    ritualsDir: path.join(ROOT, 'rituals'),
    learnedRitualsDir: learnedDir,
    env: { CODEPLANS_MCP_URL: `http://127.0.0.1:${mcp.address().port}/api/mcp/voice/mcp`, CODEPLANS_API_KEY: 'cpk_test' },
    Orchestrator,
  })
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    app.server.close()
    mcp.close()
    db.close()
  })
  return { base: `http://127.0.0.1:${app.server.address().port}`, app, db }
}

async function startSession(base) {
  const res = await jsonReq(`${base}/api/session`, 'POST', { userId: 'api-key' })
  assert.equal(res.status, 200)
  return res.data.sessionId
}

test('/api/memory lists, adds, edits and forgets facts (nothing is deleted)', async (t) => {
  const learnedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-http-learned-'))
  const { base, db } = await startApp(t, { learnedDir })

  const empty = await jsonReq(`${base}/api/memory`, 'GET')
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.data.facts, [])
  assert.deepEqual(empty.data.caps, { user: 30, project: 50 })

  const added = await jsonReq(`${base}/api/memory`, 'POST', { text: 'I prefer tabs over spaces', scope: 'user' })
  assert.equal(added.status, 200)
  assert.equal(added.data.fact.text, 'I prefer tabs over spaces')
  const id = added.data.fact.id

  const list1 = await jsonReq(`${base}/api/memory`, 'GET')
  assert.equal(list1.data.facts.length, 1)

  const edited = await jsonReq(`${base}/api/memory/${id}`, 'PATCH', { text: 'I prefer four spaces' })
  assert.equal(edited.status, 200)
  assert.equal(edited.data.fact.text, 'I prefer four spaces')

  const removed = await jsonReq(`${base}/api/memory/${id}`, 'DELETE')
  assert.equal(removed.status, 200)
  assert.deepEqual(removed.data.facts, [])
  assert.equal(listMemories(db.db, { scope: 'user', includeClosed: true }).length, 1, 'forget closes the row, never deletes it')
  assert.ok(listMemories(db.db, { scope: 'user', includeClosed: true })[0].validTo)

  const missing = await jsonReq(`${base}/api/memory/does-not-exist`, 'DELETE')
  assert.equal(missing.status, 404)
})

test('turns and confirmed decisions feed the past-session search; /api/config lists learned rituals', async (t) => {
  const learnedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-http-learned2-'))
  const { base, app } = await startApp(t, { learnedDir })
  const sessionId = await startSession(base)

  // A confirmed memory write is audited as a decision and indexed for search.
  const propose = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text: 'Remember that I prefer tabs over spaces' })
  assert.equal(propose.data.pending, true)
  const confirm = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text: 'Yes' })
  assert.match(confirm.data.spoken, /^Done\. I'll remember/)
  assert.equal(app.memory.factsInForce({ scope: 'user' }).length, 1)

  const hits = app.sessionSearch.search('tabs', { limit: 10 })
  assert.ok(hits.matches.some((m) => m.kind === 'turn'), 'turn text is indexed')
  assert.ok(hits.matches.some((m) => m.kind === 'decision'), 'confirmed decision is indexed')
  assert.ok(hits.matches.every((m) => typeof m.at === 'string' && m.at.length >= 10))

  // A learned ritual in userData shows up in /api/config marked learned.
  const store = createLearnedRitualStore({ dir: learnedDir })
  store.save({
    id: 'queue-glance',
    markdown: `---\nid: queue-glance\ntitle: Queue glance\nrole: Learned\ndescription: Look at the queue\nallowedTools: get_review_queue\n---\n\n## 1. Open the queue\naction: queue_top\nprompt: What is waiting?\ntools: get_review_queue\nexit: Queue open.\n`,
  })
  const config = await jsonReq(`${base}/api/config`, 'GET')
  const learned = config.data.rituals.find((r) => r.id === 'queue-glance')
  assert.ok(learned, 'learned ritual listed')
  assert.equal(learned.learned, true)
  assert.ok(config.data.rituals.find((r) => r.id === 'spec-review').learned === false, 'built-ins are not marked learned')

  // A new session loads the learned ritual and can start it.
  const session2 = await startSession(base)
  const started = await jsonReq(`${base}/api/turn`, 'POST', { sessionId: session2, modality: 'text', text: 'Start the Queue glance ritual' })
  assert.equal(started.data.intent, 'start_ritual')
  assert.match(started.data.spoken, /Starting Queue glance/)
})
