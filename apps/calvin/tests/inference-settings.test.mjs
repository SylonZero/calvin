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
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const msg = JSON.parse(body || '{}')
      let result
      if (msg.method === 'tools/list') result = { tools: [] }
      else if (msg.method === 'tools/call' && msg.params.name === 'get_my_work') {
        result = { content: [{ type: 'text', text: JSON.stringify({ user: { name: 'Alex Chen', email: 'alex@example.com' }, lenses: ['developer'], defaultLens: 'developer', needsYou: [{ verb: 'Review', title: 'API Gateway v2 contract', detail: 'Spec', reason: 'architect' }], inFlight: { taskGroups: [{ planTitle: 'Desktop app', productName: 'Calvin', tasks: [{ title: 'Task', status: 'in_progress' }] }], plans: [], specs: [] }, watching: [], panels: {} }) }] }
      } else result = { content: [{ type: 'text', text: '[]' }] }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`)
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

/** An Anthropic-format (Nexus-style) stub: POST /v1/messages returns one text block. */
function startFakeNexus() {
  const calls = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      calls.push({ url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null })
      if (req.method === 'POST' && req.url === '/v1/messages') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ content: [{ type: 'text', text: 'Two things need you today, and one plan is in flight.' }], model: 'served-model-x', stop_reason: 'end_turn', usage: { input_tokens: 12, output_tokens: 8 } }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls })))
}

function startFakeOpenAi() {
  const calls = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      calls.push({ url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null })
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'llama3' }, { id: 'qwen2.5' }] }))
        return
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(body)
        const system = parsed.messages?.[0]?.content || ''
        const content = system.includes('intent router')
          ? '{"intent":"my_work","args":{"all":false},"confidence":0.93,"reason":"asks for workload overview"}'
          : 'Alex, two items need you and one plan is in flight.'
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls })))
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
  const res = await fetch(url, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, data: await res.json() }
}

test('inference provider settings: save, probe, models, sample test, and live session routing', async (t) => {
  const mcp = await startFakeMcp()
  const mcpBase = `http://127.0.0.1:${mcp.address().port}`
  const { server: openai, calls } = await startFakeOpenAi()
  const openaiBase = `http://127.0.0.1:${openai.address().port}/v1`
  const port = await freePort()
  const voicePort = await freePort()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-inference-test-'))
  const settingsFile = path.join(dir, 'config.json')
  fs.writeFileSync(settingsFile, JSON.stringify({ nodePort: port, voicePort, voiceEnabled: true }))

  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
    env: { ...process.env, PORT: String(port), VOICE_PORT: String(voicePort), CODEPLANS_MCP_URL: `${mcpBase}/api/mcp/mcp`, CODEPLANS_API_KEY: '', CODEPLANS_KEYS_FILE: '/nonexistent/keys.json', INFERENCE_ENABLED: '', CALVIN_SETTINGS_FILE: settingsFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    child.kill('SIGTERM')
    mcp.close()
    openai.close()
  })
  const base = `http://127.0.0.1:${port}`
  await waitFor(`${base}/api/config`)

  // Fresh config: inference off, bundled-mlx default
  let cfg = (await jsonReq(`${base}/api/config`, 'GET')).data
  assert.equal(cfg.inference.enabled, false)
  assert.equal(cfg.inference.provider, 'bundled-mlx')
  assert.equal(cfg.inference.label, 'Bundled MLX')

  // Custom without a base URL is rejected
  let res = await jsonReq(`${base}/api/settings/inference`, 'PUT', { enabled: true, provider: 'openai-compatible', preset: 'custom', model: 'llama3' })
  assert.equal(res.status, 400)
  assert.equal(res.data.error.code, 'missing_base_url')

  // Save an OpenAI-compatible provider (custom URL, bearer token)
  res = await jsonReq(`${base}/api/settings/inference`, 'PUT', { enabled: true, provider: 'openai-compatible', preset: 'custom', baseUrl: openaiBase, apiKey: 'tok_test', model: 'llama3' })
  assert.equal(res.status, 200)
  assert.equal(res.data.ok, true)
  assert.equal(res.data.inference.label, 'OpenAI-compatible')
  assert.equal(res.data.settings.inference.apiKey, '••••')
  const raw = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.equal(raw.inference.provider, 'openai-compatible')
  assert.equal(raw.inference.baseUrl, openaiBase)
  assert.equal(raw.inference.apiKey, 'tok_test')

  cfg = (await jsonReq(`${base}/api/config`, 'GET')).data
  assert.equal(cfg.inference.enabled, true)
  assert.equal(cfg.inference.provider, 'openai-compatible')
  assert.equal(cfg.inference.preset, 'custom')
  assert.equal(cfg.inference.baseUrl, openaiBase)
  assert.equal(cfg.inference.label, 'OpenAI-compatible')
  assert.ok(!JSON.stringify(cfg).includes('tok_test'), 'bearer token never leaves the server')

  // Probe + model listing
  const probe = (await jsonReq(`${base}/api/settings/inference/probe`, 'POST', {})).data
  assert.equal(probe.ok, true)
  assert.match(probe.detail, /2 models/)
  assert.equal(calls.find((c) => c.url === '/v1/models')?.auth, 'Bearer tok_test')
  const models = (await jsonReq(`${base}/api/settings/inference/models`, 'POST', {})).data
  assert.deepEqual(models.models, ['llama3', 'qwen2.5'])

  // Sample test (route + humanized reply, no CodePlans calls)
  const sample = (await jsonReq(`${base}/api/settings/inference/test`, 'POST', {})).data
  assert.equal(sample.ok, true)
  assert.equal(sample.route.ok, true)
  assert.equal(sample.route.intent, 'my_work')
  assert.equal(sample.humanized, true)
  assert.match(sample.speech, /two items need you/)

  // Live session: configure account, start session, free-form utterance routed by the provider
  await jsonReq(`${base}/api/settings/account`, 'PUT', { url: mcpBase, apiKey: 'cpk_good' })
  const session = await jsonReq(`${base}/api/session`, 'POST', { userId: 'api-key' })
  assert.equal(session.status, 200)
  const utter = await jsonReq(`${base}/api/utterance`, 'POST', { sessionId: session.data.sessionId, text: 'Give me a quick overview of my workload' })
  assert.equal(utter.status, 200)
  assert.equal(utter.data.intent, 'my_work')
  assert.equal(utter.data.inference?.used, true)
  assert.match(utter.data.speech, /two items need you/)

  // Switch to bundled-mlx: config reflects the provider; probe reports the speech service unreachable
  res = await jsonReq(`${base}/api/settings/inference`, 'PUT', { enabled: true, provider: 'bundled-mlx', model: 'mlx-community/Qwen2.5-7B-Instruct-4bit' })
  assert.equal(res.data.inference.provider, 'bundled-mlx')
  assert.equal(res.data.inference.label, 'Bundled MLX')
  cfg = (await jsonReq(`${base}/api/config`, 'GET')).data
  assert.equal(cfg.inference.provider, 'bundled-mlx')
  assert.equal(cfg.inference.model, 'mlx-community/Qwen2.5-7B-Instruct-4bit')
  const bundledProbe = (await jsonReq(`${base}/api/settings/inference/probe`, 'POST', {})).data
  assert.equal(bundledProbe.ok, false, 'no speech service on the test port')
})

test('the sample test with a cloud (model-led) provider returns 200 JSON with ok:true and the speech', async (t) => {
  const mcp = await startFakeMcp()
  const mcpBase = `http://127.0.0.1:${mcp.address().port}`
  const { server: nexus, calls } = await startFakeNexus()
  const nexusBase = `http://127.0.0.1:${nexus.address().port}`
  const port = await freePort()
  const voicePort = await freePort()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-modelled-test-'))
  const settingsFile = path.join(dir, 'config.json')
  fs.writeFileSync(settingsFile, JSON.stringify({ nodePort: port, voicePort, voiceEnabled: false }))

  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
    env: { ...process.env, PORT: String(port), VOICE_PORT: String(voicePort), CODEPLANS_MCP_URL: `${mcpBase}/api/mcp/voice/mcp`, CODEPLANS_API_KEY: '', CODEPLANS_KEYS_FILE: '/nonexistent/keys.json', INFERENCE_ENABLED: '', CALVIN_SETTINGS_FILE: settingsFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    child.kill('SIGTERM')
    mcp.close()
    nexus.close()
  })
  const base = `http://127.0.0.1:${port}`
  await waitFor(`${base}/api/config`)

  // A cloud (model-led) provider passed straight into the sample test: the
  // response must be 200 JSON with ok:true and the model's speech — not the
  // old "✗ res.writeHead is not a function" failure.
  const sample = await jsonReq(`${base}/api/settings/inference/test`, 'POST', { provider: 'nexus', model: 'auto', apiKey: 'fw_test_key', baseUrl: nexusBase })
  assert.equal(sample.status, 200)
  assert.equal(sample.data.ok, true, JSON.stringify(sample.data))
  assert.equal(sample.data.route?.intent, 'model-led')
  assert.equal(sample.data.route?.reason, 'model-led provider')
  assert.equal(sample.data.humanized, true)
  assert.match(sample.data.speech, /Two things need you today/)
  assert.equal(sample.data.error, undefined)
  // The call went to the provider with the key as a bearer token.
  assert.equal(calls.find((c) => c.url === '/v1/messages')?.auth, 'Bearer fw_test_key')
})