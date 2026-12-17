import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

function startFakeMcp() {
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const msg = JSON.parse(body || '{}')
      seen.push({ auth: req.headers.authorization, method: msg.method, name: msg.params?.name })
      if (req.headers.authorization !== 'Bearer cpk_good') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      let result
      if (msg.method === 'tools/list') result = { tools: [] }
      else if (msg.method === 'tools/call' && msg.params.name === 'get_my_work') {
        result = { content: [{ type: 'text', text: JSON.stringify({ user: { name: 'Alex Chen', email: 'alex@example.com' }, lenses: ['developer'], defaultLens: 'developer', needsYou: [], inFlight: {}, watching: [], panels: {} }) }] }
      } else result = { content: [{ type: 'text', text: '[]' }] }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`)
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen })))
}

async function waitFor(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return res
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 120))
  }
  throw new Error(`timed out waiting for ${url}`)
}

async function jsonReq(url, method, body) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, data: await res.json() }
}

test('account settings: test, save, session, redaction, sign-out', async (t) => {
  const { server: mcp, seen } = await startFakeMcp()
  const mcpBase = `http://127.0.0.1:${mcp.address().port}`
  const port = await freePort()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-account-test-'))
  const settingsFile = path.join(dir, 'config.json')
  fs.writeFileSync(settingsFile, JSON.stringify({ nodePort: port, voicePort: 4180, voiceEnabled: true }))

  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
    env: {
      ...process.env,
      PORT: String(port),
      CODEPLANS_MCP_URL: `${mcpBase}/api/mcp/voice/mcp`,
      CODEPLANS_API_KEY: '',
      CODEPLANS_USER_NAME: '',
      CODEPLANS_USER_EMAIL: '',
      CODEPLANS_KEYS_FILE: '/nonexistent/keys.json',
      JARVIS_SETTINGS_FILE: settingsFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    child.kill('SIGTERM')
    mcp.close()
  })
  const base = `http://127.0.0.1:${port}`
  await waitFor(`${base}/api/config`)

  // Fresh config → needsSetup
  let cfg = (await jsonReq(`${base}/api/config`, 'GET')).data
  assert.equal(cfg.needsSetup, true)
  assert.deepEqual(cfg.users, [])
  let settings = (await jsonReq(`${base}/api/settings`, 'GET')).data
  assert.equal(settings.configured, false)
  assert.equal(settings.account.hasApiKey, false)

  // Test with a bad key → invalid_key
  let res = (await jsonReq(`${base}/api/settings/account/test`, 'POST', { url: mcpBase, apiKey: 'cpk_bad' })).data
  assert.equal(res.ok, false)
  assert.equal(res.error.code, 'invalid_key')

  // Test with the good key → identity
  res = (await jsonReq(`${base}/api/settings/account/test`, 'POST', { url: mcpBase, apiKey: 'cpk_good' })).data
  assert.equal(res.ok, true)
  assert.equal(res.identity.name, 'Alex Chen')
  assert.equal(res.mcpUrl, `${mcpBase}/api/mcp/voice/mcp`)

  // Save → persists to config.json (0600), keeps unrelated keys
  res = (await jsonReq(`${base}/api/settings/account`, 'PUT', { url: mcpBase, apiKey: 'cpk_good', name: '', email: '' })).data
  assert.equal(res.ok, true)
  assert.equal(res.reachable, true)
  assert.equal(res.settings.configured, true)
  assert.equal(res.settings.account.name, 'Alex Chen', 'identity name filled in when not provided')
  const raw = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.equal(raw.account.apiKey, 'cpk_good')
  assert.equal(raw.account.mcpUrl, `${mcpBase}/api/mcp/voice/mcp`)
  assert.equal(raw.nodePort, port, 'desktop config keys survive')
  assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600)

  // Config + settings now configured; raw key never leaves the server
  cfg = (await jsonReq(`${base}/api/config`, 'GET')).data
  assert.equal(cfg.needsSetup, false)
  assert.equal(cfg.users[0].id, 'api-key')
  assert.ok(!JSON.stringify(cfg).includes('cpk_good'))
  settings = (await jsonReq(`${base}/api/settings`, 'GET')).data
  assert.equal(settings.account.apiKey, 'cpk_…')
  assert.ok(!JSON.stringify(settings).includes('cpk_good'))

  // Session uses the saved account key against the saved MCP URL
  const session = await jsonReq(`${base}/api/session`, 'POST', { userId: 'api-key' })
  assert.equal(session.status, 200)
  assert.equal(session.data.user.name, 'Alex Chen')
  assert.ok(session.data.sessionId)
  assert.ok(seen.some((s) => s.auth === 'Bearer cpk_good' && s.method === 'tools/list'))

  // Sign out clears the key and returns to setup state
  res = (await jsonReq(`${base}/api/settings/account/signout`, 'POST', {})).data
  assert.equal(res.ok, true)
  assert.equal(res.settings.configured, false)
  cfg = (await jsonReq(`${base}/api/config`, 'GET')).data
  assert.equal(cfg.needsSetup, true)
  const after = await jsonReq(`${base}/api/session`, 'POST', { userId: 'api-key' })
  assert.equal(after.status, 404)
})

test('PUT /api/settings/account rejects an invalid URL and a malformed key', async (t) => {
  const port = await freePort()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-account-test-'))
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
    env: { ...process.env, PORT: String(port), CODEPLANS_API_KEY: '', CODEPLANS_KEYS_FILE: '/nonexistent/keys.json', JARVIS_SETTINGS_FILE: path.join(dir, 'config.json') },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => child.kill('SIGTERM'))
  const base = `http://127.0.0.1:${port}`
  await waitFor(`${base}/api/config`)

  let res = await jsonReq(`${base}/api/settings/account`, 'PUT', { url: 'ftp://nope', apiKey: 'cpk_good' })
  assert.equal(res.status, 400)
  assert.equal(res.data.error.code, 'invalid_url')

  res = await jsonReq(`${base}/api/settings/account`, 'PUT', { url: 'https://cp.example.com', apiKey: 'bad-key' })
  assert.equal(res.status, 400)
  assert.equal(res.data.error.code, 'invalid_key_format')

  res = await jsonReq(`${base}/api/settings/account`, 'PUT', { url: 'https://cp.example.com', apiKey: '' })
  assert.equal(res.status, 400)
  assert.equal(res.data.error.code, 'missing_key')
})
