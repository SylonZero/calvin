import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAppServer } from '../../../libs/infrastructure/server/http-server.mjs'
import { Orchestrator } from '../../../libs/domain/src/orchestrator.mjs'

function startFakeKeychain() {
  const secrets = new Map()
  const calls = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (req.headers.authorization !== 'Bearer tok') {
        res.writeHead(401)
        res.end('{}')
        return
      }
      const url = new URL(req.url, 'http://x')
      if (req.method === 'POST' && url.pathname === '/secrets') {
        const { name, value } = JSON.parse(body || '{}')
        secrets.set(name, value)
        calls.push({ op: 'put', name })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, ref: `secret:${name}` }))
      } else if (req.method === 'GET' && url.pathname.startsWith('/secrets/')) {
        const name = decodeURIComponent(url.pathname.slice('/secrets/'.length))
        calls.push({ op: 'get', name })
        if (!secrets.has(name)) {
          res.writeHead(404)
          res.end('{}')
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, value: secrets.get(name) }))
        }
      } else {
        res.writeHead(404)
        res.end('{}')
      }
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, secrets, calls, url: `http://127.0.0.1:${server.address().port}` })))
}

async function startApp(t, env, settingsFile = null) {
  const app = createAppServer({
    appId: 'calvin',
    appName: 'Calvin',
    publicDirs: [],
    demoKeysFile: null,
    settingsFile,
    env: { CODEPLANS_MCP_URL: 'http://127.0.0.1:1/x', ...env },
    Orchestrator,
  })
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(() => app.server.close())
  return { base: `http://127.0.0.1:${app.server.address().port}`, app }
}

async function jsonReq(url, method, body) {
  const res = await fetch(url, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, data: await res.json() }
}

test('saving a cloud API key moves it into the keychain at save time and resolves it for providers', async (t) => {
  const keychain = await startFakeKeychain()
  t.after(() => keychain.server.close())
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-byok-'))
  const settingsFile = path.join(dir, 'config.json')
  const { base, app } = await startApp(t, { CALVIN_SECRETS_URL: keychain.url, CALVIN_SECRETS_TOKEN: 'tok' }, settingsFile)

  const put = await jsonReq(`${base}/api/settings/inference`, 'PUT', { enabled: true, provider: 'anthropic', apiKey: 'sk-ant-secret', tier: 'routed' })
  assert.equal(put.status, 200)
  assert.equal(put.data.inference.model, 'claude-sonnet-5-5', 'anthropic default model, not Qwen')
  assert.equal(put.data.inference.tier, 'model-led', 'cloud providers are always model-led')
  // The key went to the keychain, not config.json.
  assert.equal(keychain.secrets.get('inference.apiKey'), 'sk-ant-secret')
  const onDisk = fs.readFileSync(settingsFile, 'utf8')
  assert.equal(onDisk.includes('sk-ant-secret'), false, 'no plaintext key in config.json')
  const saved = JSON.parse(onDisk).inference
  assert.equal(saved.apiKeyRef, 'secret:inference.apiKey')
  assert.equal(saved.apiKey, null)
  assert.equal(saved.model, 'claude-sonnet-5-5')

  // The provider is rebuilt from the keychain value and attached to a session.
  const sessionId = 'test-session'
  app.sessions.set(sessionId, { orchestrator: new Orchestrator({ client: { callTool: async () => ({}) }, user: { name: 'Alex' } }), user: { name: 'Alex' }, apiKey: 'cpk_x' })
  const put2 = await jsonReq(`${base}/api/settings/inference`, 'PUT', { enabled: true, provider: 'anthropic' })
  assert.equal(put2.status, 200)
  const attached = app.sessions.get(sessionId).orchestrator
  assert.equal(attached.tier, 'model-led')
  assert.equal(attached.inference?.id, 'anthropic', 'provider resolved from the keychain')
  assert.equal(attached.inference.model, 'claude-sonnet-5-5')
  assert.ok(keychain.calls.some((c) => c.op === 'get' && c.name === 'inference.apiKey'))
})

test('saving the CodePlans account key uses the keychain and keeps config.json clean', async (t) => {
  const keychain = await startFakeKeychain()
  t.after(() => keychain.server.close())
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-byok-acc-'))
  const settingsFile = path.join(dir, 'config.json')
  // Fake MCP so the connection test can pass.
  const mcp = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const msg = JSON.parse(body || '{}')
      const result = msg.method === 'tools/list' ? { tools: [] } : { content: [{ type: 'text', text: JSON.stringify({ user: { name: 'Alex', email: 'alex@example.com' }, lenses: ['developer'], defaultLens: 'developer' }) }] }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`)
    })
  })
  await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
  t.after(() => mcp.close())
  const { base } = await startApp(t, { CALVIN_SECRETS_URL: keychain.url, CALVIN_SECRETS_TOKEN: 'tok' }, settingsFile)
  const put = await jsonReq(`${base}/api/settings/account`, 'PUT', { url: `http://127.0.0.1:${mcp.address().port}`, apiKey: 'cpk_secret_value', name: 'Alex' })
  assert.equal(put.status, 200)
  assert.equal(keychain.secrets.get('codeplans.apiKey'), 'cpk_secret_value')
  const onDisk = fs.readFileSync(settingsFile, 'utf8')
  assert.equal(onDisk.includes('cpk_secret_value'), false, 'no plaintext account key in config.json')
  assert.equal(JSON.parse(onDisk).account.apiKeyRef, 'secret:codeplans.apiKey')
})

test('the account screen takes both keys: review key (voice) and author key (writes), both in the keychain', async (t) => {
  const keychain = await startFakeKeychain()
  t.after(() => keychain.server.close())
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-two-keys-'))
  const settingsFile = path.join(dir, 'config.json')
  const mcp = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const msg = JSON.parse(body || '{}')
      const result = msg.method === 'tools/list' ? { tools: [] } : { content: [{ type: 'text', text: JSON.stringify({ user: { name: 'Alex', email: 'alex@example.com' }, lenses: ['developer'], defaultLens: 'developer' }) }] }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`)
    })
  })
  await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
  t.after(() => mcp.close())
  const { base, app } = await startApp(t, { CALVIN_SECRETS_URL: keychain.url, CALVIN_SECRETS_TOKEN: 'tok' }, settingsFile)
  const put = await jsonReq(`${base}/api/settings/account`, 'PUT', {
    url: `http://127.0.0.1:${mcp.address().port}`.replace('127.0.0.1', '127.0.0.1'),
    apiKey: 'cpk_review_key',
    writeApiKey: 'cpk_author_key',
    name: 'Alex',
  })
  assert.equal(put.status, 200, JSON.stringify(put.data))
  assert.equal(keychain.secrets.get('codeplans.apiKey'), 'cpk_review_key')
  assert.equal(keychain.secrets.get('codeplans.writeApiKey'), 'cpk_author_key')
  const onDisk = fs.readFileSync(settingsFile, 'utf8')
  assert.equal(onDisk.includes('cpk_review_key'), false)
  assert.equal(onDisk.includes('cpk_author_key'), false, 'no plaintext author key in config.json')
  const account = JSON.parse(onDisk).account
  assert.equal(account.apiKeyRef, 'secret:codeplans.apiKey')
  assert.equal(account.writeApiKeyRef, 'secret:codeplans.writeApiKey')
  assert.equal(put.data.settings.account.hasApiKey, true)
  assert.equal(put.data.settings.account.hasWriteApiKey, true)

  // Saving again without keys keeps both references; a session resolves both from the keychain.
  const put2 = await jsonReq(`${base}/api/settings/account`, 'PUT', { url: `http://127.0.0.1:${mcp.address().port}`, name: 'Alex' })
  assert.equal(put2.status, 200)
  const after = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).account
  assert.equal(after.apiKeyRef, 'secret:codeplans.apiKey')
  assert.equal(after.writeApiKeyRef, 'secret:codeplans.writeApiKey')

  // A session resolves both keys from the keychain: the registry connector gets write capabilities.
  const session = await jsonReq(`${base}/api/session`, 'POST', { userId: 'api-key' })
  assert.equal(session.status, 200, JSON.stringify(session.data))
  const registry = app.sessions.get(session.data.sessionId).orchestrator.connectors.resolve('registry')
  assert.equal(registry.hasCapability('write-spec'), true)
  assert.equal(registry.hasCapability('write-work-item'), true)
  assert.equal(registry.hasCapability('write-task'), true)
})

test('fireworks and nexus providers: key goes to the keychain, defaults are cloud and model-led', async (t) => {
  const keychain = await startFakeKeychain()
  t.after(() => keychain.server.close())
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-fireworks-'))
  const settingsFile = path.join(dir, 'config.json')
  const { base, app } = await startApp(t, { CALVIN_SECRETS_URL: keychain.url, CALVIN_SECRETS_TOKEN: 'tok' }, settingsFile)

  const put = await jsonReq(`${base}/api/settings/inference`, 'PUT', { enabled: true, provider: 'fireworks', apiKey: 'fw_secret', tier: 'routed' })
  assert.equal(put.status, 200, JSON.stringify(put.data))
  assert.equal(put.data.inference.provider, 'fireworks')
  assert.equal(put.data.inference.model, 'accounts/fireworks/models/deepseek-v4p1-flash-1214')
  assert.equal(put.data.inference.tier, 'model-led', 'cloud providers are always model-led')
  assert.equal(put.data.inference.locality, 'cloud')
  assert.equal(put.data.inference.label, 'Fireworks')
  // The key went to the keychain, not config.json.
  assert.equal(keychain.secrets.get('inference.apiKey'), 'fw_secret')
  const onDisk = fs.readFileSync(settingsFile, 'utf8')
  assert.equal(onDisk.includes('fw_secret'), false, 'no plaintext key in config.json')
  assert.equal(JSON.parse(onDisk).inference.apiKeyRef, 'secret:inference.apiKey')

  // The provider is rebuilt from the keychain value and attached to a session.
  const sessionId = 'fw-session'
  app.sessions.set(sessionId, { orchestrator: new Orchestrator({ client: { callTool: async () => ({}) }, user: { name: 'Alex' } }), user: { name: 'Alex' }, apiKey: 'cpk_x' })
  const put2 = await jsonReq(`${base}/api/settings/inference`, 'PUT', { enabled: true, provider: 'fireworks' })
  assert.equal(put2.status, 200)
  const attached = app.sessions.get(sessionId).orchestrator
  assert.equal(attached.tier, 'model-led')
  assert.equal(attached.inference?.id, 'fireworks', 'Fireworks provider resolved from the keychain')
  assert.equal(attached.inference.baseUrl, 'https://api.fireworks.ai/inference/v1')

  // Nexus selects the Anthropic-format provider at the Fireworks base URL.
  const put3 = await jsonReq(`${base}/api/settings/inference`, 'PUT', { enabled: true, provider: 'nexus', apiKey: 'fw_nexus' })
  assert.equal(put3.status, 200, JSON.stringify(put3.data))
  assert.equal(put3.data.inference.provider, 'nexus')
  assert.equal(put3.data.inference.model, 'auto')
  assert.equal(put3.data.inference.label, 'Fireworks Nexus')
  assert.equal(keychain.secrets.get('inference.apiKey'), 'fw_nexus')
  const attachedNexus = app.sessions.get(sessionId).orchestrator.inference
  assert.equal(attachedNexus?.id, 'nexus')
  assert.equal(attachedNexus.baseUrl, 'https://api.fireworks.ai/inference')
})

test('a key saved in the wizard/Settings wins over the stale launch-time env key (keychain ref is not shadowed)', async (t) => {
  // Reproduces the desktop wizard bug: the shell passes the key it read from the
  // keychain at launch as CODEPLANS_API_KEY; saving a new key stores only a
  // keychain reference (apiKey: '') — the env key must not shadow it.
  const keychain = await startFakeKeychain()
  t.after(() => keychain.server.close())
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-stale-env-'))
  const settingsFile = path.join(dir, 'config.json')
  const seen = []
  const mcp = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const msg = JSON.parse(body || '{}')
      const auth = String(req.headers.authorization || '')
      seen.push(auth)
      if (auth === 'Bearer cpk_old_launch_key') {
        // The stale key from the previous instance: refused with 401.
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'API key refused' }))
        return
      }
      if (auth !== 'Bearer cpk_new_review_key' && auth !== 'Bearer cpk_new_author_key') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'unknown key' }))
        return
      }
      const result = msg.method === 'tools/list' ? { tools: [] } : { content: [{ type: 'text', text: JSON.stringify({ user: { name: 'Alex', email: 'alex@example.com' }, lenses: ['developer'], defaultLens: 'developer', needsYou: [], inFlight: { taskGroups: [], plans: [], specs: [] }, watching: [], total: 0, sections: [], suggestedPass: [], next: [] }) }] }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`)
    })
  })
  await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
  t.after(() => mcp.close())
  const mcpUrl = `http://127.0.0.1:${mcp.address().port}/api/mcp/voice/mcp`
  const { base, app } = await startApp(
    t,
    {
      CALVIN_SECRETS_URL: keychain.url,
      CALVIN_SECRETS_TOKEN: 'tok',
      CODEPLANS_MCP_URL: mcpUrl,
      CODEPLANS_API_KEY: 'cpk_old_launch_key',
      CODEPLANS_WRITE_API_KEY: 'cpk_old_write_key',
    },
    settingsFile,
  )
  // The desktop shell starts with the old key in the env; a session would fail with 401.
  const before = await jsonReq(`${base}/api/session`, 'POST', { userId: 'api-key' })
  assert.equal(before.status, 502)
  assert.match(before.data.error, /401|refused/i)

  // The wizard/Settings saves the new review + author keys: both go to the keychain, config.json keeps refs.
  const put = await jsonReq(`${base}/api/settings/account`, 'PUT', { url: `http://127.0.0.1:${mcp.address().port}`, apiKey: 'cpk_new_review_key', writeApiKey: 'cpk_new_author_key', name: 'Alex' })
  assert.equal(put.status, 200, JSON.stringify(put.data))
  assert.equal(put.data.reachable, true)
  const onDisk = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.equal(onDisk.account.apiKey, '')
  assert.equal(onDisk.account.apiKeyRef, 'secret:codeplans.apiKey')
  assert.equal(onDisk.account.writeApiKey, '')
  assert.equal(onDisk.account.writeApiKeyRef, 'secret:codeplans.writeApiKey')

  // The very next session (same sidecar, stale env still set) uses the keychain keys, not the env key.
  seen.length = 0
  const session = await jsonReq(`${base}/api/session`, 'POST', { userId: 'api-key' })
  assert.equal(session.status, 200, JSON.stringify(session.data))
  assert.equal(seen.includes('Bearer cpk_old_launch_key'), false, 'the stale launch-time env key is not used')
  assert.ok(seen.includes('Bearer cpk_new_review_key'), 'the session uses the saved review key from the keychain')
  const entry = app.sessions.get(session.data.sessionId)
  assert.equal(entry.apiKey, 'cpk_new_review_key')
  const registry = entry.orchestrator.connectors.resolve('registry')
  assert.equal(registry.writeClient?.apiKey, 'cpk_new_author_key', 'writes use the saved author key, not the stale env write key')
})
