import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { classifyConnectionError, normalizeAccountUrl, testAccountConnection } from '../server/account.mjs'

test('normalizeAccountUrl accepts base URLs, path prefixes and MCP endpoints', () => {
  assert.deepEqual(normalizeAccountUrl('https://codeplans.example.com'), { ok: true, url: 'https://codeplans.example.com', mcpUrl: 'https://codeplans.example.com/api/mcp/voice/mcp' })
  assert.deepEqual(normalizeAccountUrl('https://codeplans.example.com/'), { ok: true, url: 'https://codeplans.example.com', mcpUrl: 'https://codeplans.example.com/api/mcp/voice/mcp' })
  assert.deepEqual(normalizeAccountUrl('https://example.com/cp/'), { ok: true, url: 'https://example.com/cp', mcpUrl: 'https://example.com/cp/api/mcp/voice/mcp' })
  assert.deepEqual(normalizeAccountUrl('http://localhost:4123/api/mcp/voice/mcp'), { ok: true, url: 'http://localhost:4123', mcpUrl: 'http://localhost:4123/api/mcp/voice/mcp' })
  assert.deepEqual(normalizeAccountUrl('http://localhost:4123/api/mcp/mcp'), { ok: true, url: 'http://localhost:4123', mcpUrl: 'http://localhost:4123/api/mcp/voice/mcp' })
  assert.deepEqual(normalizeAccountUrl('codeplans.example.com'), { ok: true, url: 'https://codeplans.example.com', mcpUrl: 'https://codeplans.example.com/api/mcp/voice/mcp' })
  assert.equal(normalizeAccountUrl('').ok, false)
  assert.equal(normalizeAccountUrl('').code, 'invalid_url')
  assert.equal(normalizeAccountUrl('ftp://x').code, 'invalid_url')
})

test('classifyConnectionError maps errors to distinct codes', () => {
  assert.equal(classifyConnectionError({ rpcCode: 401, message: 'x' }).code, 'invalid_key')
  assert.equal(classifyConnectionError({ rpcCode: 403, message: 'x' }).code, 'invalid_key')
  assert.equal(classifyConnectionError({ name: 'AbortError', message: 'aborted' }).code, 'timeout')
  assert.equal(classifyConnectionError({ message: 'self-signed certificate' }).code, 'tls')
  assert.equal(classifyConnectionError({ message: 'Could not reach CodePlans: fetch failed' }).code, 'unreachable')
  assert.equal(classifyConnectionError({ rpcCode: 404, message: 'HTTP 404' }).code, 'wrong_url')
  assert.equal(classifyConnectionError({ message: 'Unexpected MCP response (not JSON)' }).code, 'wrong_url')
  assert.equal(classifyConnectionError({ message: 'boom' }).code, 'error')
})

function startMcp(handler) {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => handler(req, res, JSON.parse(body || '{}')))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

const ok = (res, msg, result) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`)
}

test('testAccountConnection validates a key and resolves identity', async (t) => {
  const mcp = await startMcp((req, res, msg) => {
    assert.equal(req.headers.authorization, 'Bearer cpk_good')
    if (msg.method === 'tools/list') return ok(res, msg, { tools: [] })
    if (msg.method === 'tools/call' && msg.params.name === 'get_my_work') {
      return ok(res, msg, { content: [{ type: 'text', text: JSON.stringify({ user: { name: 'Alex Chen', email: 'alex@example.com', organization: { name: 'Acme' } } }) }] })
    }
    return ok(res, msg, { content: [{ type: 'text', text: '{}' }] })
  })
  t.after(() => mcp.close())
  const base = `http://127.0.0.1:${mcp.address().port}`
  const res = await testAccountConnection({ url: base, apiKey: 'cpk_good' })
  assert.equal(res.ok, true)
  assert.equal(res.mcpUrl, `${base}/api/mcp/voice/mcp`)
  assert.deepEqual(res.identity, { name: 'Alex Chen', email: 'alex@example.com', org: 'Acme' })

  const fallback = await testAccountConnection({ url: base, apiKey: 'cpk_good', name: 'Given Name', email: 'g@x.y' })
  assert.equal(fallback.ok, true)
})

test('testAccountConnection returns distinct errors for bad key, wrong URL and unreachable host', async (t) => {
  const mcp = await startMcp((req, res, msg) => {
    if (req.headers.authorization === 'Bearer cpk_bad') {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    if (req.url !== '/api/mcp/voice/mcp') {
      res.writeHead(404, { 'Content-Type': 'text/html' })
      res.end('not found')
      return
    }
    ok(res, msg, { tools: [] })
  })
  t.after(() => mcp.close())
  const base = `http://127.0.0.1:${mcp.address().port}`

  const badKey = await testAccountConnection({ url: base, apiKey: 'cpk_bad' })
  assert.equal(badKey.ok, false)
  assert.equal(badKey.error.code, 'invalid_key')

  const wrongUrl = await testAccountConnection({ url: `${base}/nope/api/mcp/voice/mcp`, apiKey: 'cpk_good' })
  assert.equal(wrongUrl.ok, false)
  assert.equal(wrongUrl.error.code, 'wrong_url')

  const unreachable = await testAccountConnection({ url: 'http://127.0.0.1:1', apiKey: 'cpk_good', timeoutMs: 1500 })
  assert.equal(unreachable.ok, false)
  assert.equal(unreachable.error.code, 'unreachable')

  const missing = await testAccountConnection({ url: base, apiKey: '' })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'missing_key')

  const badFormat = await testAccountConnection({ url: base, apiKey: 'not-a-key' })
  assert.equal(badFormat.ok, false)
  assert.equal(badFormat.error.code, 'invalid_key_format')

  const badUrl = await testAccountConnection({ url: 'not a url ://', apiKey: 'cpk_good' })
  assert.equal(badUrl.ok, false)
  assert.equal(badUrl.error.code, 'invalid_url')
})
