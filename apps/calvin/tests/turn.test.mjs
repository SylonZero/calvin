import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createAppServer } from '../../../libs/infrastructure/server/http-server.mjs'
import { Orchestrator } from '../../../libs/domain/src/orchestrator.mjs'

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

async function startApp(t) {
  const mcp = await startFakeMcp()
  const app = createAppServer({
    appId: 'calvin',
    appName: 'Calvin',
    publicDirs: [],
    demoKeysFile: null,
    settingsFile: null,
    settings: null,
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
