import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createInferenceProvider, describeInference } from '../inference/factory.mjs'
import { BundledMlxProvider, BUNDLED_MLX_MODELS, DEFAULT_BUNDLED_MODEL } from '../inference/bundled-mlx.mjs'
import { OpenAiCompatibleProvider, OPENAI_COMPATIBLE_PRESETS, cleanReply, parseRouteContent, providerLabel, resolveBaseUrl } from '../inference/openai-compatible.mjs'
import { validateInferredRoute } from '../inference/policy.mjs'

function startServer(handler) {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => handler(req, res, body ? JSON.parse(body) : null))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

function startFakeOpenAi({ routeContent, respondContent, fail = false } = {}) {
  return startServer((req, res, body) => {
    if (fail) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end('{"error":"boom"}')
      return
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'llama3' }, { id: 'qwen2.5' }] }))
      return
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const system = body.messages?.[0]?.content || ''
      const content = system.includes('intent router')
        ? routeContent ?? '```json\n{"intent":"my_work","args":{"all":false},"confidence":0.92,"reason":"asks for workload"}\n```'
        : respondContent ?? 'You have two items that need you and one plan in flight.'
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
}

test('factory builds providers from settings and returns null when disabled or misconfigured', () => {
  assert.equal(createInferenceProvider({ enabled: false }), null)
  const bundled = createInferenceProvider({ enabled: true, provider: 'bundled-mlx', model: DEFAULT_BUNDLED_MODEL }, { env: { VOICE_PORT: '4180' } })
  assert.ok(bundled instanceof BundledMlxProvider)
  assert.equal(bundled.id, 'bundled-mlx')
  assert.equal(bundled.label, 'Bundled MLX')
  assert.equal(bundled.preset, null)
  assert.equal(bundled.url, 'http://127.0.0.1:4180')

  const ollama = createInferenceProvider({ enabled: true, provider: 'openai-compatible', preset: 'ollama', model: 'llama3' })
  assert.ok(ollama instanceof OpenAiCompatibleProvider)
  assert.equal(ollama.id, 'openai-compatible')
  assert.equal(ollama.baseUrl, 'http://localhost:11434/v1')
  assert.equal(ollama.label, 'Ollama')

  assert.equal(createInferenceProvider({ enabled: true, provider: 'openai-compatible', preset: 'custom', model: 'x' }), null, 'custom needs a baseUrl')
  const custom = createInferenceProvider({ enabled: true, provider: 'openai-compatible', preset: 'custom', baseUrl: 'http://localhost:9000/v1', apiKey: 'secret', model: 'x' })
  assert.equal(custom.baseUrl, 'http://localhost:9000/v1')
  assert.equal(custom.apiKey, 'secret')
})

test('presets only supply default base URLs and labels', () => {
  assert.equal(resolveBaseUrl({ preset: 'ollama' }), 'http://localhost:11434/v1')
  assert.equal(resolveBaseUrl({ preset: 'lmstudio' }), 'http://localhost:1234/v1')
  assert.equal(resolveBaseUrl({ preset: 'llamacpp' }), 'http://localhost:8080/v1')
  assert.equal(resolveBaseUrl({ preset: 'custom' }), null)
  assert.equal(resolveBaseUrl({ preset: 'custom', baseUrl: 'http://x/v1/' }), 'http://x/v1')
  assert.equal(resolveBaseUrl({ preset: 'ollama', baseUrl: 'http://other/v1' }), 'http://other/v1')
  assert.equal(providerLabel({ provider: 'openai-compatible', preset: 'lmstudio' }), 'LM Studio')
  assert.equal(providerLabel({ provider: 'bundled-mlx' }), 'Bundled MLX')
  assert.equal(OPENAI_COMPATIBLE_PRESETS.custom.baseUrl, null)
})

test('OpenAI-compatible provider: probe, listModels, route and respond against a fake server', async (t) => {
  const server = await startFakeOpenAi()
  t.after(() => server.close())
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`
  const provider = new OpenAiCompatibleProvider({ baseUrl, model: 'llama3', preset: 'custom' })

  const probe = await provider.probe()
  assert.equal(probe.ok, true)
  assert.match(probe.detail, /2 models/)

  const models = await provider.listModels()
  assert.deepEqual(models, ['llama3', 'qwen2.5'])

  const route = await provider.route({ utterance: 'Give me a quick overview of my workload', context: { lens: 'developer' } })
  assert.equal(route.intent, 'my_work')
  assert.equal(route.confidence, 0.92)
  const checked = validateInferredRoute(route, { lenses: ['developer'] })
  assert.equal(checked.ok, true)

  const reply = await provider.respond({ utterance: 'x', intent: 'my_work', templateSpeech: 'template', detail: '', state: {} })
  assert.equal(reply.speech, 'You have two items that need you and one plan in flight.')
})

test('OpenAI-compatible provider surfaces failures and parses defensively', async (t) => {
  const failing = await startFakeOpenAi({ fail: true })
  t.after(() => failing.close())
  const bad = new OpenAiCompatibleProvider({ baseUrl: `http://127.0.0.1:${failing.address().port}/v1`, model: 'llama3', preset: 'ollama' })
  const probe = await bad.probe()
  assert.equal(probe.ok, false)
  assert.match(probe.detail, /HTTP 500/)
  await assert.rejects(() => bad.route({ utterance: 'x', context: {} }), /HTTP 500/)

  const prose = await startFakeOpenAi({ routeContent: 'Sure! {"intent":"review_queue","args":{"all":true},"confidence":0.8,"reason":"queue"} hope that helps' })
  t.after(() => prose.close())
  const p2 = new OpenAiCompatibleProvider({ baseUrl: `http://127.0.0.1:${prose.address().port}/v1`, model: 'llama3' })
  const route = await p2.route({ utterance: 'x', context: {} })
  assert.equal(route.intent, 'review_queue')
  assert.equal(route.args.all, true)

  assert.throws(() => parseRouteContent('no json here'), /no JSON/)
  assert.equal(cleanReply('"Hello there."'), 'Hello there.')
})

test('Bundled MLX provider: probe reads the speech service /health and route/respond post to /infer', async (t) => {
  const calls = []
  const server = await startServer((req, res, body) => {
    calls.push({ method: req.method, url: req.url, body })
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, tts: 'kokoro:af_heart', inference: { enabled: true, model: 'mlx-community/Qwen2.5-7B-Instruct-4bit', loaded: false } }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, intent: 'my_work', args: {}, confidence: 0.9, reason: 'x', speech: 'hi' }))
  })
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}`
  const provider = new BundledMlxProvider({ url, model: DEFAULT_BUNDLED_MODEL })
  const probe = await provider.probe()
  assert.equal(probe.ok, true)
  assert.match(probe.detail, /Qwen2\.5-7B/)
  assert.equal(probe.version, 'kokoro:af_heart')
  assert.deepEqual(await provider.listModels(), BUNDLED_MLX_MODELS.map((m) => m.id))
  await provider.route({ utterance: 'u', context: {} })
  await provider.respond({ utterance: 'u', intent: 'my_work', templateSpeech: 't', detail: '', state: {} })
  assert.ok(calls.some((c) => c.url === '/infer/route' && c.body.utterance === 'u'))
  assert.ok(calls.some((c) => c.url === '/infer/respond' && c.body.templateSpeech === 't'))

  const disabled = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, inference: { enabled: false } }))
  })
  t.after(() => disabled.close())
  const p2 = new BundledMlxProvider({ url: `http://127.0.0.1:${disabled.address().port}` })
  assert.equal((await p2.probe()).ok, false)
  const p3 = new BundledMlxProvider({ url: 'http://127.0.0.1:1', timeoutMs: 800 })
  assert.equal((await p3.probe()).ok, false)
})

test('describeInference returns public provider info', () => {
  assert.deepEqual(describeInference({ enabled: true, provider: 'openai-compatible', preset: 'ollama', model: 'llama3' }), {
    enabled: true,
    provider: 'openai-compatible',
    preset: 'ollama',
    model: 'llama3',
    baseUrl: 'http://localhost:11434/v1',
    timeoutMs: 12000,
    label: 'Ollama',
  })
})
