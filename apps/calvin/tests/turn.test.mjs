import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createAppServer } from '../../../libs/infrastructure/server/http-server.mjs'
import { Orchestrator } from '../../../libs/domain/src/orchestrator.mjs'
import { openDatabase, listDecisions } from '../../../libs/infrastructure/db/index.mjs'

function startFakeMcp() {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const msg = JSON.parse(body || '{}')
      let result
      if (msg.method === 'tools/list') result = { tools: [] }
      else if (msg.method === 'tools/call' && msg.params.name === 'get_my_work') {
        result = {
          content: [{
            type: 'text',
            text: JSON.stringify({
              user: { name: 'Alex Chen', email: 'alex@example.com' },
              lenses: ['developer', 'architect'],
              defaultLens: 'developer',
              needsYou: [],
              inFlight: { taskGroups: [], plans: [], specs: [] },
              watching: [],
              panels: {},
            }),
          }],
        }
      } else if (msg.method === 'tools/call' && msg.params.name === 'get_review_queue') {
        const row = { rank: 1, title: 'API Gateway v2 contract', subjectType: 'spec', subjectId: 's1', version: 2, section: 'blocking', verb: 'Review', canDecide: true, canRatify: true, why: ['architect'] }
        const payload = msg.params.arguments?.section ? { items: [row], total: 1 } : { total: 1, totals: { spec: 1, code_plan: 0 }, sections: [{ section: 'blocking', label: 'Blocking', count: 1, top: row.title }], suggestedPass: [{ section: 'blocking', count: 1 }], next: [row] }
        result = { content: [{ type: 'text', text: JSON.stringify(payload) }] }
      } else if (msg.method === 'tools/call' && msg.params.name === 'get_spec') {
        result = { content: [{ type: 'text', text: JSON.stringify({ id: 's1', title: 'API Gateway v2 contract', body: '## Versioning\n\nAll routes move under /v2.', version: 2, status: 'in_review', specType: 'api', productName: 'Codeplans API' }) }] }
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

async function startApp(t, { db = null, settingsFile = null } = {}) {
  const mcp = await startFakeMcp()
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

test('/api/turn carries modality and actionId through to the engine', async (t) => {
  const { base, app } = await startApp(t)
  const sessionId = await startSession(base)

  const text = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text: "What's on my plate?" })
  assert.equal(text.status, 200)
  assert.equal(text.data.modality, 'text')
  assert.equal(text.data.intent, 'my_work')
  assert.ok(Array.isArray(text.data.actions) && text.data.actions[0].name === 'get_my_work')
  assert.equal(typeof text.data.reply, 'string')
  assert.equal(typeof text.data.spoken, 'string')
  assert.ok(Array.isArray(text.data.offers))
  assert.equal(typeof text.data.state, 'object')

  const card = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'card', text: 'Yes', actionId: 'confirm' })
  assert.equal(card.status, 200)
  assert.equal(card.data.modality, 'card')
  assert.equal(card.data.actionId, 'confirm')

  const session = app.sessions.get(sessionId)
  const turns = session.orchestrator.ctx.history.filter((h) => h.role === 'user')
  assert.equal(turns[0].modality, 'text')
  assert.equal(turns[1].modality, 'card')
  assert.equal(turns[1].actionId, 'confirm')
})

test('/api/utterance is the voice alias for /api/turn', async (t) => {
  const { base } = await startApp(t)
  const sessionId = await startSession(base)
  const res = await jsonReq(`${base}/api/utterance`, 'POST', { sessionId, text: "What's on my plate?" })
  assert.equal(res.status, 200)
  assert.equal(res.data.modality, 'voice')
  assert.equal(res.data.intent, 'my_work')
})

test('/api/turn validates the session, the text and the modality', async (t) => {
  const { base } = await startApp(t)
  const missing = await jsonReq(`${base}/api/turn`, 'POST', { sessionId: 'nope', text: 'hi' })
  assert.equal(missing.status, 404)

  const sessionId = await startSession(base)
  const empty = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text: '   ' })
  assert.equal(empty.status, 400)

  // An unknown modality falls back to text rather than failing.
  const odd = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'telepathy', text: "What's on my plate?" })
  assert.equal(odd.status, 200)
  assert.equal(odd.data.modality, 'text')
})

test('a long pasted error message is accepted by /api/turn and never executed', async (t) => {
  const { base, app } = await startApp(t)
  const sessionId = await startSession(base)
  const pasted = 'TypeError: boom\n' + '    at frame (/Users/alex/project/src/app.js:10:5)\n'.repeat(120)
  assert.ok(pasted.length > 5000)
  const res = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text: pasted })
  assert.equal(res.status, 200)
  assert.equal(res.data.intent, 'unknown')
  assert.deepEqual(res.data.actions, [])
  assert.match(res.data.spoken, /pasted text rather than a command/)
  const tools = app.sessions.get(sessionId).orchestrator.ctx.history
  assert.ok(tools.some((h) => h.role === 'user' && h.text === pasted.trim()), 'the full pasted text is kept as the user turn')
})

test('session state exposes the pending offer and ritual state to the UI', async (t) => {
  const { base } = await startApp(t)
  const sessionId = await startSession(base)
  await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text: 'Review queue' })
  const reset = await jsonReq(`${base}/api/reset`, 'POST', { sessionId })
  assert.equal(reset.status, 200)
  assert.equal(reset.data.state.pendingOffer, null)
  assert.equal(reset.data.state.ritual, null)
})


test('the database logs confirmed decisions with modality and imports a legacy config once', async (t) => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-http-db-'))
  const settingsFile = path.join(dir, 'config.json')
  fs.writeFileSync(settingsFile, JSON.stringify({ account: { url: 'http://localhost:4123', apiKey: 'cpk_SECRET' }, voice: { voice: 'af_heart', speed: 1 } }))
  const db = openDatabase()
  const { base, app } = await startApp(t, { db, settingsFile })
  assert.equal(app.legacyImport.imported, true)
  assert.equal(app.legacyImport.skippedSecrets.includes('account.apiKey'), true)
  t.after(() => db.close())

  const sessionId = await startSession(base)
  await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text: 'Review queue' })
  await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'card', text: 'Tell me about the first one', actionId: 'suggest:0' })
  const approve = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'text', text: 'Approve it' })
  assert.equal(approve.data.pending, true)
  const yes = await jsonReq(`${base}/api/turn`, 'POST', { sessionId, modality: 'card', text: 'Yes', actionId: 'confirm' })
  assert.equal(yes.data.intent, 'confirm')
  assert.match(yes.data.spoken, /^Recorded\./)

  const logged = listDecisions(db.db)
  assert.equal(logged.length, 1)
  assert.equal(logged[0].modality, 'card')
  assert.equal(logged[0].targetRef, 'API Gateway v2 contract')
  assert.ok(logged[0].confirmedAt)
})

test('/api/turn with stream:true emits an ack line while tools run and then the result', async (t) => {
  class AckOrchestrator extends Orchestrator {
    async handle(text, opts = {}) {
      try {
        opts.onAck?.('One moment — checking your workspace.')
      } catch {
        /* ignore */
      }
      return super.handle(text, opts)
    }
  }
  const mcp = await startFakeMcp()
  const app = createAppServer({
    appId: 'calvin',
    appName: 'Calvin',
    publicDirs: [],
    demoKeysFile: null,
    settingsFile: null,
    env: { CODEPLANS_MCP_URL: `http://127.0.0.1:${mcp.address().port}/api/mcp/voice/mcp`, CODEPLANS_API_KEY: 'cpk_test' },
    Orchestrator: AckOrchestrator,
  })
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    app.server.close()
    mcp.close()
  })
  const base = `http://127.0.0.1:${app.server.address().port}`
  const sessionId = await startSession(base)
  const res = await fetch(`${base}/api/turn`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, modality: 'text', text: "What's on my plate?", stream: true }),
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /ndjson/)
  const lines = (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l))
  assert.equal(lines[0].type, 'ack')
  assert.match(lines[0].text, /One moment/)
  assert.equal(lines.at(-1).type, 'result')
  assert.equal(lines.at(-1).result.intent, 'my_work')
})
