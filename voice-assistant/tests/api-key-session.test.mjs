import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import path from 'node:path'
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
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const msg = JSON.parse(body || '{}')
      const result = msg.method === 'tools/list' ? { tools: [] } : { content: [{ type: 'text', text: '[]' }] }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`)
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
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
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`timed out waiting for ${url}`)
}

test('server offers an api-key session from CODEPLANS_API_KEY and passes the key to MCP', async (t) => {
  const mcp = await startFakeMcp()
  const mcpPort = mcp.address().port
  const port = await freePort()
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
    env: {
      ...process.env,
      PORT: String(port),
      CODEPLANS_MCP_URL: `http://127.0.0.1:${mcpPort}/api/mcp/mcp`,
      CODEPLANS_API_KEY: 'cpk_desktop_test_key',
      CODEPLANS_USER_NAME: 'Desktop Tester',
      CODEPLANS_KEYS_FILE: '/nonexistent/keys.json',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    child.kill('SIGTERM')
    mcp.close()
  })
  await waitFor(`http://127.0.0.1:${port}/api/config`)

  const cfg = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json()
  const apiUser = cfg.users.find((u) => u.id === 'api-key')
  assert.ok(apiUser, 'api-key user is listed')
  assert.equal(apiUser.name, 'Desktop Tester')

  const res = await fetch(`http://127.0.0.1:${port}/api/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: 'api-key' }),
  })
  assert.equal(res.status, 200)
  const session = await res.json()
  assert.ok(session.sessionId)
  assert.equal(session.user.name, 'Desktop Tester')
  assert.equal(session.user.role, 'API key session')
})

test('without CODEPLANS_API_KEY no api-key user is offered', async (t) => {
  const port = await freePort()
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
    env: {
      ...process.env,
      PORT: String(port),
      CODEPLANS_API_KEY: '',
      CODEPLANS_KEYS_FILE: '/nonexistent/keys.json',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => child.kill('SIGTERM'))
  await waitFor(`http://127.0.0.1:${port}/api/config`)
  const cfg = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json()
  assert.equal(cfg.users.length, 0)
  const res = await fetch(`http://127.0.0.1:${port}/api/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: 'api-key' }),
  })
  assert.equal(res.status, 404)
})
