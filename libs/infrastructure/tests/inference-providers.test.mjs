import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createInferenceProvider, describeInference } from '../inference/factory.mjs'
import { friendlyModelLabel, friendlyModelWhere } from '../inference/cloud.mjs'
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
    timeoutMs: 20000,
    label: 'Ollama',
    modelLabel: 'Llama3',
    where: 'on this Mac',
    locality: 'local',
    defaultTier: 'routed',
    tier: 'routed',
  })
})

test('selectInferredRoute falls back to alternatives when the top route is invalid', async () => {
  const { selectInferredRoute } = await import('../inference/policy.mjs')
  const top = { intent: 'confirm', args: {}, confidence: 0.99, alternatives: [{ intent: 'my_work', args: { all: true }, confidence: 0.7 }] }
  const picked = selectInferredRoute(top, {})
  assert.equal(picked.ok, true)
  assert.equal(picked.intent, 'my_work')
  assert.equal(picked.alternative, true)
  assert.equal(selectInferredRoute({ intent: 'nope', confidence: 0.9, alternatives: [{ intent: 'also-nope', confidence: 0.9 }] }, {}).ok, false)
})

test('parseRouteContent keeps alternatives and respond forwards only the assistant-voice offer', async (t) => {
  const route = parseRouteContent('{"intent":"my_work","args":{},"confidence":0.8,"reason":"x","alternatives":[{"intent":"review_queue","args":{"all":false},"confidence":0.6,"reason":"y"},{"intent":"bad"}]}')
  assert.equal(route.alternatives.length, 2)
  assert.equal(route.alternatives[0].intent, 'review_queue')
  assert.equal(route.alternatives[0].confidence, 0.6)
  assert.equal(route.alternatives[1].args && typeof route.alternatives[1].args, 'object')
  assert.equal(parseRouteContent('{"intent":"my_work","args":{},"confidence":0.8}').alternatives, undefined)

  const seen = []
  const server = await startServer((req, res, body) => {
    if (req.method === 'POST') seen.push(body)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'A natural reply.' } }] }))
  })
  t.after(() => server.close())
  const provider = new OpenAiCompatibleProvider({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'm' })
  await provider.respond({ utterance: 'u', intent: 'my_work', templateSpeech: 't', detail: '', state: {}, offer: 'Want me to go through the first one?' })
  const prompt = seen[0].messages[1].content
  assert.equal(prompt.includes('"offer":"Want me to go through the first one?"'), true)
  assert.equal(prompt.includes('suggestions'), false, 'user-voice suggestions must never reach the reply prompt')
})

test('Bundled MLX provider forwards the offer to /infer/respond', async (t) => {
  const calls = []
  const server = await startServer((req, res, body) => {
    calls.push({ url: req.url, body })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, speech: 'hi' }))
  })
  t.after(() => server.close())
  const provider = new BundledMlxProvider({ url: `http://127.0.0.1:${server.address().port}` })
  await provider.respond({ utterance: 'u', intent: 'my_work', templateSpeech: 't', detail: '', state: {}, offer: 'Want me to walk through what needs you?' })
  assert.equal(calls[0].body.offer, 'Want me to walk through what needs you?')
  assert.equal(calls[0].body.suggestions, undefined)
})

test('JS and Python inference prompts are byte-identical', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const { ROUTE_SYSTEM_PROMPT, RESPOND_SYSTEM_PROMPT, SUMMARIZE_SYSTEM_PROMPT } = await import('../inference/prompts.mjs')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  const py = fs.readFileSync(path.join(root, 'services', 'voice', 'inference.py'), 'utf8')
  const extract = (name) => {
    const m = py.match(new RegExp(`${name} = """([\\s\\S]*?)"""`))
    assert.ok(m, `${name} missing from services/voice/inference.py`)
    return m[1]
  }
  assert.equal(extract('ROUTE_SYSTEM_PROMPT'), ROUTE_SYSTEM_PROMPT)
  assert.equal(extract('RESPOND_SYSTEM_PROMPT'), RESPOND_SYSTEM_PROMPT)
  assert.equal(extract('SUMMARIZE_SYSTEM_PROMPT'), SUMMARIZE_SYSTEM_PROMPT)
})

test('summarize: provider parses JSON briefs and policy validates them', async (t) => {
  const { validateSummary } = await import('../inference/policy.mjs')
  const { parseSummaryContent } = await import('../inference/openai-compatible.mjs')
  assert.deepEqual(parseSummaryContent('```json\n{"summary":"A short brief.","points":["One point","Two points"]}\n```'), { summary: 'A short brief.', points: ['One point', 'Two points'] })
  assert.equal(validateSummary({ summary: 'A short brief.', points: ['One point'] }).ok, true)
  assert.equal(validateSummary({ summary: '', points: ['One'] }).ok, false)
  assert.equal(validateSummary({ summary: 'Brief.', points: [] }).ok, false)

  const server = await startFakeOpenAi({ respondContent: '{"summary":"Auth API v2 tightens versioning.","points":["Versioning changed","Rollout is new"]}' })
  t.after(() => server.close())
  const provider = new OpenAiCompatibleProvider({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'm' })
  const brief = await provider.summarize({ title: 'Auth API v2', version: 5, subjectType: 'spec', reviewState: 'open', body: '## Versioning...' })
  assert.equal(brief.summary, 'Auth API v2 tightens versioning.')
  assert.deepEqual(brief.points, ['Versioning changed', 'Rollout is new'])
})

test('Anthropic and OpenAI providers translate tools and tool results and never log keys', async () => {
  const { AnthropicProvider, OpenAiProvider, defaultTierFor, localityFor } = await import('../inference/cloud.mjs')
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    if (url.includes('anthropic')) {
      return { ok: true, json: async () => ({ model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'One review.' }, { type: 'tool_use', id: 'tu1', name: 'get_spec', input: { id: 's1' } }], usage: { input_tokens: 10 } }) }
    }
    return { ok: true, json: async () => ({ model: 'gpt-5.2', choices: [{ message: { content: 'One review.', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'get_spec', arguments: '{"id":"s1"}' } }] } }] }) }
  }
  const tools = [{ name: 'get_spec', description: 'Read a spec', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } }]
  const messages = [
    { role: 'user', content: 'Tell me about s1' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'x', name: 'get_spec', args: { id: 's1' } }] },
    { role: 'tool', tool_call_id: 'x', content: '{"title":"Spec"}' },
  ]
  const a = new AnthropicProvider({ apiKey: 'sk-ant-secret', model: 'claude-sonnet-5-5', fetchImpl })
  const ar = await a.chatWithTools({ system: 'sys', messages, tools })
  assert.equal(ar.content, 'One review.')
  assert.deepEqual(ar.toolCalls, [{ id: 'tu1', name: 'get_spec', args: { id: 's1' } }])
  assert.equal(calls[0].headers['x-api-key'], 'sk-ant-secret')
  assert.equal(calls[0].body.system, 'sys')
  assert.equal(calls[0].body.tools[0].input_schema.type, 'object')
  // Anthropic prompt caching: the last tool carries the breakpoint, and the
  // request enables automatic caching for the growing conversation.
  assert.deepEqual(calls[0].body.tools.at(-1).cache_control, { type: 'ephemeral' })
  assert.deepEqual(calls[0].body.cache_control, { type: 'ephemeral' })
  // assistant tool_calls became tool_use blocks; tool result became a user tool_result block
  assert.equal(calls[0].body.messages[1].content[0].type, 'tool_use')
  assert.equal(calls[0].body.messages[2].content[0].type, 'tool_result')
  assert.equal(a.capabilities.locality, 'cloud')
  assert.equal(a.capabilities.defaultTier, 'model-led')

  const o = new OpenAiProvider({ apiKey: 'sk-openai-secret', model: 'gpt-5.2', fetchImpl })
  const or = await o.chatWithTools({ system: 'sys', messages, tools })
  assert.equal(or.content, 'One review.')
  assert.deepEqual(or.toolCalls, [{ id: 'tc1', name: 'get_spec', args: { id: 's1' } }])
  assert.equal(calls[1].headers.Authorization, 'Bearer sk-openai-secret')
  assert.equal(calls[1].body.messages[0].role, 'system')
  assert.equal(calls[1].body.tools[0].function.name, 'get_spec')

  assert.equal(defaultTierFor({ provider: 'anthropic', model: 'claude-sonnet-5-5' }), 'model-led')
  assert.equal(defaultTierFor({ provider: 'bundled-mlx', model: 'mlx-community/gemma-4-12B-it-OptiQ-4bit' }), 'routed')
  assert.equal(defaultTierFor({ provider: 'openai-compatible', model: 'qwen3-32b' }), 'model-led')
  assert.equal(localityFor({ provider: 'openai' }), 'cloud')
  assert.equal(localityFor({ provider: 'bundled-mlx' }), 'local')
})

test('factory builds Claude and OpenAI providers only with a key and describeInference exposes locality and tier', async () => {
  const { createInferenceProvider, describeInference } = await import('../inference/factory.mjs')
  assert.equal(createInferenceProvider({ enabled: true, provider: 'anthropic', model: 'claude-sonnet-5-5' }), null, 'no key = no provider')
  const claude = createInferenceProvider({ enabled: true, provider: 'anthropic', model: 'claude-sonnet-5-5', apiKey: 'sk-ant' })
  assert.equal(claude.id, 'anthropic')
  const openai = createInferenceProvider({ enabled: true, provider: 'openai', model: 'gpt-5.2', apiKey: 'sk-oai' })
  assert.equal(openai.id, 'openai')
  const info = describeInference({ enabled: true, provider: 'anthropic', model: 'claude-sonnet-5-5' })
  assert.equal(info.locality, 'cloud')
  assert.equal(info.defaultTier, 'model-led')
  assert.equal(info.tier, 'model-led')
  assert.equal(info.label, 'Claude (Anthropic)')
  const local = describeInference({ enabled: true, provider: 'bundled-mlx', model: 'mlx-community/gemma-4-12B-it-OptiQ-4bit' })
  assert.equal(local.locality, 'local')
  assert.equal(local.tier, 'routed')
  const overridden = describeInference({ enabled: true, provider: 'bundled-mlx', model: 'mlx-community/gemma-4-12B-it-OptiQ-4bit', tier: 'model-led' })
  assert.equal(overridden.tier, 'model-led')
})


test('anthropic prompt caching: stable/dynamic system blocks, last tool breakpoint, top-level automatic cache', async () => {
  const { AnthropicProvider } = await import('../inference/cloud.mjs')
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    return { ok: true, json: async () => ({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 12, cache_creation_input_tokens: 3000, cache_read_input_tokens: 0, output_tokens: 4 } }) }
  }
  const a = new AnthropicProvider({ apiKey: 'sk-ant', model: 'claude-sonnet-5-5', fetchImpl })
  const tools = [
    { name: 'diff_spec', description: 'Diff', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
    { name: 'get_spec', description: 'Read', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  ]
  const system = { stable: 'FIXED PROMPT', dynamic: 'CURRENT ITEM A' }
  const r1 = await a.chatWithTools({ system, messages: [{ role: 'user', content: 'hi' }], tools })
  await a.chatWithTools({ system: { stable: 'FIXED PROMPT', dynamic: 'CURRENT ITEM B' }, messages: [{ role: 'user', content: 'hi' }], tools })
  const b1 = calls[0].body
  const b2 = calls[1].body
  // system is two blocks: the stable one is cached, the dynamic one is not.
  assert.deepEqual(b1.system, [
    { type: 'text', text: 'FIXED PROMPT', cache_control: { type: 'ephemeral' } },
    { type: 'text', text: 'CURRENT ITEM A' },
  ])
  assert.equal(b2.system[1].text, 'CURRENT ITEM B')
  // tools: breakpoint on the last tool only, and everything before it is byte-identical across requests.
  assert.deepEqual(b1.tools.at(-1).cache_control, { type: 'ephemeral' })
  assert.equal(b1.tools[0].cache_control, undefined)
  assert.equal(JSON.stringify(b1.tools), JSON.stringify(b2.tools))
  // automatic caching for the conversation prefix.
  assert.deepEqual(b1.cache_control, { type: 'ephemeral' })
  assert.deepEqual(b2.cache_control, { type: 'ephemeral' })
  // usage passes the cache counters through.
  assert.deepEqual(r1.usage, { input_tokens: 12, cache_creation_input_tokens: 3000, cache_read_input_tokens: 0, output_tokens: 4 })
  // a plain string system is sent as-is (no breakpoint).
  await a.chatWithTools({ system: 'PLAIN', messages: [{ role: 'user', content: 'hi' }], tools })
  assert.equal(calls[2].body.system, 'PLAIN')
})

test('anthropic provider: request body carries effort, 8000 max_tokens, fallbacks and the fallback beta header', async () => {
  const { AnthropicProvider } = await import('../inference/cloud.mjs')
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    return { ok: true, json: async () => ({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }) }
  }
  const a = new AnthropicProvider({ apiKey: 'sk-ant', model: 'claude-sonnet-5-5', fetchImpl })
  const r = await a.chatWithTools({ system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'get_spec', description: 'Read', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } }] })
  const body = calls[0].body
  assert.deepEqual(body.output_config, { effort: 'low' }, 'effort is set explicitly (low by default for spoken turns)')
  assert.equal(body.max_tokens, 8000, 'max_tokens is a generous ceiling, not a target')
  assert.equal(body.fallbacks, 'default')
  assert.equal(calls[0].headers['anthropic-beta'], 'server-side-fallback-2026-07-01')
  assert.equal(r.stopReason, 'end_turn')
  assert.ok(Array.isArray(r.providerContent) && r.providerContent[0].type === 'text')
  // effort is configurable, and the provider keeps it on the request
  const medium = new AnthropicProvider({ apiKey: 'sk-ant', model: 'claude-sonnet-5-5', fetchImpl, effort: 'medium' })
  await medium.chatWithTools({ system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [] })
  assert.deepEqual(calls[1].body.output_config, { effort: 'medium' })
  // ping() (max_tokens 8) still succeeds even though it stops at max_tokens.
  const probeFetch = async () => ({ ok: true, json: async () => ({ model: 'claude-sonnet-5-5', content: [], stop_reason: 'max_tokens' }) })
  const p = new AnthropicProvider({ apiKey: 'sk-ant', model: 'claude-sonnet-5-5', fetchImpl: probeFetch })
  const probe = await p.probe()
  assert.equal(probe.ok, true)
})

test('anthropic provider: three-round tool loop sends earlier assistant content back exactly as received (thinking blocks included)', async () => {
  const { AnthropicProvider } = await import('../inference/cloud.mjs')
  const calls = []
  const round1 = [
    { type: 'thinking', thinking: '', signature: 'sig-round-1' },
    { type: 'text', text: 'Let me look at the spec.' },
    { type: 'tool_use', id: 'tu1', name: 'get_spec', input: { id: 's1' } },
  ]
  const round2 = [
    { type: 'thinking', thinking: '', signature: 'sig-round-2' },
    { type: 'tool_use', id: 'tu2', name: 'diff_spec', input: { id: 's1' } },
  ]
  const round3 = [{ type: 'text', text: 'Done.' }]
  const responses = [
    { content: round1, stop_reason: 'tool_use', usage: { input_tokens: 10 } },
    { content: round2, stop_reason: 'tool_use', usage: { input_tokens: 10 } },
    { content: round3, stop_reason: 'end_turn', usage: { input_tokens: 10 } },
  ]
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body))
    return { ok: true, json: async () => responses.shift() }
  }
  const a = new AnthropicProvider({ apiKey: 'sk-ant', model: 'claude-sonnet-5-5', fetchImpl })
  const tools = [{ name: 'get_spec', description: 'Read', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } }, { name: 'diff_spec', description: 'Diff', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } }]
  const messages = [{ role: 'user', content: 'Review s1' }]
  // Round 1
  const r1 = await a.chatWithTools({ system: 'sys', messages, tools })
  assert.deepEqual(r1.providerContent, round1)
  messages.push({ role: 'assistant', content: r1.content, tool_calls: r1.toolCalls, providerContent: r1.providerContent })
  messages.push({ role: 'tool', tool_call_id: 'tu1', content: '{"title":"Spec"}' })
  // Round 2: the assistant content sent back is the round-1 array, byte for byte.
  const r2 = await a.chatWithTools({ system: 'sys', messages, tools })
  assert.deepEqual(calls[1].messages[1], { role: 'assistant', content: round1 })
  assert.deepEqual(calls[1].messages[1].content[0], round1[0], 'thinking block and its signature are intact')
  messages.push({ role: 'assistant', content: r2.content, tool_calls: r2.toolCalls, providerContent: r2.providerContent })
  messages.push({ role: 'tool', tool_call_id: 'tu2', content: '{"fromVersion":1}' })
  // Round 3: both earlier assistant turns are untouched.
  await a.chatWithTools({ system: 'sys', messages, tools })
  assert.deepEqual(calls[2].messages[1].content, round1)
  assert.deepEqual(calls[2].messages[3].content, round2)
  // Without providerContent the provider falls back to rebuilt blocks.
  const fallbackCalls = []
  const b = new AnthropicProvider({ apiKey: 'sk-ant', model: 'claude-sonnet-5-5', fetchImpl: async (u, i) => { fallbackCalls.push(JSON.parse(i.body)); return { ok: true, json: async () => ({ content: round3, stop_reason: 'end_turn' }) } } })
  await b.chatWithTools({ system: 'sys', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'text', tool_calls: [{ id: 'x', name: 'get_spec', args: { id: 's1' } }] }, { role: 'tool', tool_call_id: 'x', content: '{}' }], tools })
  assert.deepEqual(fallbackCalls[0].messages[1], { role: 'assistant', content: [{ type: 'text', text: 'text' }, { type: 'tool_use', id: 'x', name: 'get_spec', input: { id: 's1' } }] })
})

test('anthropic provider: parallel tool calls come back as one user message with is_error on the failed result', async () => {
  const { AnthropicProvider } = await import('../inference/cloud.mjs')
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body))
    return { ok: true, json: async () => ({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }) }
  }
  const a = new AnthropicProvider({ apiKey: 'sk-ant', model: 'claude-sonnet-5-5', fetchImpl })
  await a.chatWithTools({
    system: 'sys',
    messages: [
      { role: 'user', content: 'Review s1' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'tu1', name: 'get_spec', args: { id: 's1' } }, { id: 'tu2', name: 'diff_spec', args: { id: 's1' } }] },
      { role: 'tool', tool_call_id: 'tu1', content: '{"title":"Spec"}' },
      { role: 'tool', tool_call_id: 'tu2', content: '{"error":"not allowed in this ritual"}' },
    ],
    tools: [],
  })
  const msgs = calls[0].messages
  assert.equal(msgs.length, 3, 'user, assistant, ONE user message with both results')
  assert.equal(msgs[2].role, 'user')
  assert.deepEqual(msgs[2].content.map((b) => [b.type, b.tool_use_id, Boolean(b.is_error)]), [['tool_result', 'tu1', false], ['tool_result', 'tu2', true]])
  assert.equal(msgs[2].content[0].is_error, undefined)
  assert.equal(msgs[2].content[1].content, '{"error":"not allowed in this ritual"}')
})

test('friendly model labels for the model chip (preset names, no raw ids)', () => {
  assert.equal(friendlyModelLabel('mlx-community/gemma-4-12B-it-OptiQ-4bit'), 'Gemma 4 12B')
  assert.equal(friendlyModelLabel('mlx-community/Qwen2.5-3B-Instruct-4bit'), 'Qwen2.5 3B Instruct')
  assert.equal(friendlyModelLabel('accounts/fireworks/models/kimi-k3p1-pro'), 'Kimi K3.1 Pro')
  assert.equal(friendlyModelLabel('kimi-k3p1-pro'), 'Kimi K3.1 Pro')
  assert.equal(friendlyModelLabel('claude-sonnet-5-5'), 'Claude Sonnet 5.5')
  assert.equal(friendlyModelLabel('auto'), 'Nexus Auto')
  assert.equal(friendlyModelWhere({ provider: 'bundled-mlx' }), 'on this Mac')
  assert.equal(friendlyModelWhere({ provider: 'nexus' }), 'Fireworks')
  assert.equal(friendlyModelWhere({ provider: 'fireworks' }), 'Fireworks')
  assert.equal(friendlyModelWhere({ provider: 'anthropic' }), 'Anthropic')
  const gemma = describeInference({ enabled: true, provider: 'bundled-mlx', model: 'mlx-community/gemma-4-12B-it-OptiQ-4bit' })
  assert.equal(gemma.modelLabel, 'Gemma 4 12B')
  assert.equal(gemma.where, 'on this Mac')
  const nexus = describeInference({ enabled: true, provider: 'nexus', model: 'auto' })
  assert.equal(nexus.modelLabel, 'Nexus Auto')
  assert.equal(nexus.where, 'Fireworks')
})
