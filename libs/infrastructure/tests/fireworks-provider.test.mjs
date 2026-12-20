import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import {
  ANTHROPIC_CAPABILITIES,
  AnthropicProvider,
  CLOUD_DEFAULT_MODELS,
  CLOUD_MODELS,
  FIREWORKS_BASE_URL,
  FireworksProvider,
  NEXUS_BASE_URL,
  NEXUS_CAPABILITIES,
  NexusProvider,
  OPENAI_CAPABILITIES,
  OpenAiProvider,
  defaultTierFor,
  localityFor,
} from '../inference/cloud.mjs'
import { createInferenceProvider, describeInference } from '../inference/factory.mjs'
import { SettingsStore, normalizeInference } from '../config/settings-store.mjs'
import { createEvalProvider, defaultEvalModel, evalProviderId, fixturesPathFor } from '../../../tools/eval-provider.mjs'

const TOOLS = [
  { name: 'get_spec', description: 'Read a spec', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
  { name: 'diff_spec', description: 'Diff a spec', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
]

function jsonResponse(obj, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => obj }
}

function recordingFetch(responses) {
  const calls = []
  const queue = Array.isArray(responses) ? [...responses] : null
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    return queue ? queue.shift() : responses
  }
  return { calls, fetchImpl }
}

test('fireworks provider: OpenAI-format request and response mapping (tools, parallel results, errors flagged)', async () => {
  const { calls, fetchImpl } = recordingFetch(
    jsonResponse({
      model: 'accounts/fireworks/models/deepseek-v4p1-flash-1214',
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: '  Let me check.  ',
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'get_spec', arguments: '{"id":"s1"}' } },
              { id: 'c2', type: 'function', function: { name: 'diff_spec', arguments: '{"id":"s1"}' } },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    }),
  )
  const p = new FireworksProvider({ apiKey: 'fw_test', fetchImpl })
  assert.equal(p.id, 'fireworks')
  assert.equal(p.label, 'Fireworks')
  assert.equal(p.baseUrl, FIREWORKS_BASE_URL)
  assert.equal(p.model, CLOUD_DEFAULT_MODELS.fireworks)
  assert.equal(p.capabilities.providerFormat, 'openai')
  assert.equal(p.capabilities.locality, 'cloud')

  const messages = [
    { role: 'user', content: 'Tell me about s1' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'x1', name: 'get_spec', args: { id: 's1' } }],
      // Anthropic-only history fields must never leak to an OpenAI-format endpoint.
      providerContent: [{ type: 'thinking', thinking: 'secret', signature: 'sig' }],
    },
    { role: 'tool', tool_call_id: 'x1', content: '{"title":"Spec"}' },
    { role: 'tool', tool_call_id: 'x2', content: 'boom', isError: true },
    { role: 'tool', tool_call_id: 'x3', content: '{"error":"already flagged"}' },
  ]
  const res = await p.chatWithTools({ system: { stable: 'FIXED', dynamic: 'CURRENT' }, messages, tools: TOOLS })

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.fireworks.ai/inference/v1/chat/completions')
  assert.equal(calls[0].headers.Authorization, 'Bearer fw_test')
  assert.equal(calls[0].headers['anthropic-beta'], undefined)
  assert.equal(calls[0].headers['x-api-key'], undefined)

  const body = calls[0].body
  assert.equal(body.model, CLOUD_DEFAULT_MODELS.fireworks)
  assert.equal(body.max_tokens, 8000, 'generous default ceiling so long tool-call JSON is not cut off')
  // { stable, dynamic } system is flattened to one string for OpenAI-format endpoints.
  assert.deepEqual(body.messages[0], { role: 'system', content: 'FIXED\n\nCURRENT' })
  // assistant tool_calls are translated to OpenAI's function-call shape; providerContent is dropped.
  assert.deepEqual(body.messages[2], {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'x1', type: 'function', function: { name: 'get_spec', arguments: '{"id":"s1"}' } }],
  })
  assert.equal('providerContent' in body.messages[2], false)
  // parallel tool results: one tool message each, in order, with their own tool_call_id.
  assert.deepEqual(body.messages.slice(3), [
    { role: 'tool', tool_call_id: 'x1', content: '{"title":"Spec"}' },
    { role: 'tool', tool_call_id: 'x2', content: '{"error":"boom"}' },
    { role: 'tool', tool_call_id: 'x3', content: '{"error":"already flagged"}' },
  ])
  assert.equal(body.tools[0].type, 'function')
  assert.equal(body.tools[0].function.name, 'get_spec')
  assert.equal(body.tools[0].function.parameters.type, 'object')
  // No Anthropic-only request fields on the OpenAI-format path.
  const wire = JSON.stringify(body)
  for (const forbidden of ['cache_control', 'output_config', 'fallbacks', 'providerContent', 'anthropic-beta']) {
    assert.equal(wire.includes(forbidden), false, `${forbidden} must not be sent to Fireworks`)
  }

  // Response mapping.
  assert.equal(res.content, 'Let me check.')
  assert.deepEqual(res.toolCalls, [
    { id: 'c1', name: 'get_spec', args: { id: 's1' } },
    { id: 'c2', name: 'diff_spec', args: { id: 's1' } },
  ])
  assert.deepEqual(res.usage, { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 })
  assert.equal(res.model, 'accounts/fireworks/models/deepseek-v4p1-flash-1214')
  assert.equal(res.stopReason, 'tool_use')
  assert.equal(res.providerContent, undefined, 'OpenAI-format path has no providerContent passthrough')
})

test('fireworks provider: finish_reason maps to the neutral stopReason (length → max_tokens, content_filter → refusal)', async () => {
  const make = (finish_reason, message = { content: 'partial' }) =>
    new FireworksProvider({
      apiKey: 'fw_test',
      fetchImpl: async () => jsonResponse({ choices: [{ finish_reason, message }] }),
    })
  assert.equal((await make('stop').chatWithTools({ messages: [{ role: 'user', content: 'hi' }] })).stopReason, 'end_turn')
  assert.equal((await make('tool_calls', { content: '', tool_calls: [] }).chatWithTools({ messages: [{ role: 'user', content: 'hi' }] })).stopReason, 'tool_use')
  const cut = await make('length', { content: 'partial', tool_calls: [{ id: 'c1', function: { name: 'get_spec', arguments: '{"id":' } }] }).chatWithTools({ messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(cut.stopReason, 'max_tokens')
  const refused = await make('content_filter', { content: '' }).chatWithTools({ messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(refused.stopReason, 'refusal')
  assert.deepEqual(refused.stopDetails, { category: 'content_filter' })
})

test('fireworks provider: HTTP errors are flagged with status/provider and probe reports not reachable', async () => {
  const limited = new FireworksProvider({
    apiKey: 'fw_test',
    fetchImpl: async () => jsonResponse({ error: { message: 'rate limited' } }, { ok: false, status: 429 }),
  })
  await assert.rejects(
    () => limited.chatWithTools({ messages: [{ role: 'user', content: 'hi' }] }),
    (err) => {
      assert.match(err.message, /rate limited/)
      assert.equal(err.status, 429)
      assert.equal(err.provider, 'fireworks')
      return true
    },
  )
  const probe = await limited.probe()
  assert.equal(probe.ok, false)
  assert.match(probe.detail, /Fireworks not reachable/)
})

test('fireworks provider: aborts after timeoutMs using a fake clock', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => mock.timers.reset())
  let aborted = false
  const fetchImpl = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => {
        aborted = true
        reject(new Error('aborted by timeout'))
      })
    })
  const p = new FireworksProvider({ apiKey: 'fw_test', fetchImpl, timeoutMs: 5000 })
  const pending = p.chatWithTools({ messages: [{ role: 'user', content: 'hi' }], tools: [] })
  mock.timers.tick(4999)
  assert.equal(aborted, false)
  mock.timers.tick(1)
  await assert.rejects(pending, /aborted by timeout/)
  assert.equal(aborted, true)
})

test('capability gating: Claude sends every Anthropic-only field; Nexus sends only the supported ones', async () => {
  const tools = [{ name: 'get_spec', description: 'Read', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } }]
  const blocks = [{ type: 'thinking', thinking: '', signature: 'sig-1' }, { type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 't1', name: 'get_spec', input: { id: 's1' } }]
  const messages = [
    { role: 'user', content: 'Review s1' },
    { role: 'assistant', content: 'Checking.', tool_calls: [{ id: 't1', name: 'get_spec', args: { id: 's1' } }], providerContent: blocks },
    { role: 'tool', tool_call_id: 't1', content: '{"title":"Spec"}' },
  ]
  const okResponse = jsonResponse({ model: 'm', content: blocks, stop_reason: 'tool_use', usage: { input_tokens: 1 } })

  // Claude (default capabilities): all Anthropic-only fields on.
  const claude = recordingFetch(okResponse)
  const a = new AnthropicProvider({ apiKey: 'sk-ant', fetchImpl: claude.fetchImpl })
  assert.deepEqual(a.capabilities, ANTHROPIC_CAPABILITIES)
  const ar = await a.chatWithTools({ system: { stable: 'FIXED', dynamic: 'DYN' }, messages, tools })
  const ab = claude.calls[0].body
  assert.equal(claude.calls[0].headers['anthropic-beta'], 'server-side-fallback-2026-07-01')
  assert.equal(ab.fallbacks, 'default')
  assert.deepEqual(ab.output_config, { effort: 'low' })
  assert.deepEqual(ab.cache_control, { type: 'ephemeral' })
  assert.deepEqual(ab.tools.at(-1).cache_control, { type: 'ephemeral' })
  assert.deepEqual(ab.system[0].cache_control, { type: 'ephemeral' })
  assert.deepEqual(ab.messages[1].content, blocks, 'Claude receives providerContent back untouched')
  assert.deepEqual(ar.providerContent, blocks)

  // Nexus: Anthropic format at the Fireworks base URL, Fireworks bearer key,
  // effort only; no cache_control, no fallbacks/beta header, no providerContent.
  const nexus = recordingFetch(okResponse)
  const n = new NexusProvider({ apiKey: 'fw_test', fetchImpl: nexus.fetchImpl })
  assert.equal(n.id, 'nexus')
  assert.equal(n.model, CLOUD_DEFAULT_MODELS.nexus)
  assert.equal(n.baseUrl, NEXUS_BASE_URL)
  assert.equal(n.capabilities.anthropicCache, false)
  assert.equal(n.capabilities.anthropicEffort, true)
  assert.equal(n.capabilities.anthropicFallbacks, false)
  assert.equal(n.capabilities.anthropicProviderContent, false)
  const nr = await n.chatWithTools({ system: { stable: 'FIXED', dynamic: 'DYN' }, messages, tools })
  assert.equal(nexus.calls[0].url, 'https://api.fireworks.ai/inference/v1/messages')
  assert.equal(nexus.calls[0].headers.Authorization, 'Bearer fw_test')
  assert.equal(nexus.calls[0].headers['x-api-key'], undefined)
  assert.equal(nexus.calls[0].headers['anthropic-beta'], undefined)
  const nb = nexus.calls[0].body
  assert.deepEqual(nb.output_config, { effort: 'low' }, 'Nexus supports output_config.effort')
  assert.equal(nb.fallbacks, undefined)
  assert.equal(nb.cache_control, undefined)
  assert.equal(nb.tools.some((t) => 'cache_control' in t), false)
  assert.equal(nb.system, 'FIXED\n\nDYN', 'no cache blocks: the system prompt is flattened')
  assert.equal(JSON.stringify(nb).includes('cache_control'), false)
  // providerContent is not replayed: the assistant turn is rebuilt from text + tool_use.
  assert.deepEqual(nb.messages[1], { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 't1', name: 'get_spec', input: { id: 's1' } }] })
  assert.equal(nr.providerContent, undefined, 'Nexus does not return providerContent for passthrough')
})

test('capability gating: each Anthropic-only field can be turned off independently', async () => {
  const tools = [{ name: 'get_spec', description: 'Read', inputSchema: { type: 'object', properties: {} } }]
  const blocks = [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id: 't1', name: 'get_spec', input: {} }]
  const messages = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', tool_calls: [{ id: 't1', name: 'get_spec', args: {} }], providerContent: blocks },
    { role: 'tool', tool_call_id: 't1', content: '{}' },
  ]
  const make = (capabilities) => {
    const rec = recordingFetch(jsonResponse({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }))
    const p = new AnthropicProvider({ apiKey: 'sk-ant', fetchImpl: rec.fetchImpl, capabilities })
    return { p, rec }
  }
  const noCache = make({ anthropicCache: false })
  const r1 = await noCache.p.chatWithTools({ system: { stable: 'F', dynamic: 'D' }, messages, tools })
  assert.equal(noCache.rec.calls[0].body.cache_control, undefined)
  assert.equal(noCache.rec.calls[0].body.tools.some((t) => 'cache_control' in t), false)
  assert.equal(noCache.rec.calls[0].body.system, 'F\n\nD')
  assert.equal(noCache.rec.calls[0].body.fallbacks, 'default', 'other capabilities stay on')
  assert.equal(noCache.rec.calls[0].headers['anthropic-beta'], 'server-side-fallback-2026-07-01')
  assert.ok(Array.isArray(r1.providerContent))

  const noFallback = make({ anthropicFallbacks: false })
  await noFallback.p.chatWithTools({ system: 'sys', messages, tools })
  assert.equal(noFallback.rec.calls[0].body.fallbacks, undefined)
  assert.equal(noFallback.rec.calls[0].headers['anthropic-beta'], undefined)
  assert.deepEqual(noFallback.rec.calls[0].body.output_config, { effort: 'low' })

  const noEffort = make({ anthropicEffort: false })
  await noEffort.p.chatWithTools({ system: 'sys', messages, tools })
  assert.equal(noEffort.rec.calls[0].body.output_config, undefined)
  assert.equal(noEffort.rec.calls[0].body.fallbacks, 'default')

  const noContent = make({ anthropicProviderContent: false })
  const r4 = await noContent.p.chatWithTools({ system: 'sys', messages, tools })
  assert.equal(r4.providerContent, undefined)
  assert.equal(JSON.stringify(noContent.rec.calls[0].body).includes('sig'), false, 'providerContent is not replayed')
})

test('provider selection: defaultTierFor, localityFor, factory and describeInference treat Fireworks and Nexus as cloud', () => {
  for (const provider of ['fireworks', 'nexus']) {
    assert.equal(defaultTierFor({ provider, model: 'anything' }), 'model-led')
    assert.equal(localityFor({ provider }), 'cloud')
  }
  assert.equal(defaultTierFor({ provider: 'bundled-mlx', model: 'mlx-community/gemma-4-12B-it-OptiQ-4bit' }), 'routed')
  assert.equal(localityFor({ provider: 'bundled-mlx' }), 'local')

  assert.equal(createInferenceProvider({ enabled: true, provider: 'fireworks', model: CLOUD_DEFAULT_MODELS.fireworks }), null, 'no key = no provider')
  const fw = createInferenceProvider({ enabled: true, provider: 'fireworks', model: CLOUD_DEFAULT_MODELS.fireworks, apiKey: 'fw_key' })
  assert.ok(fw instanceof FireworksProvider)
  assert.equal(fw.id, 'fireworks')
  assert.equal(fw.baseUrl, FIREWORKS_BASE_URL)
  assert.equal(fw.apiKey, 'fw_key')
  assert.equal(fw.capabilities.defaultTier, 'model-led')

  const fwDefault = createInferenceProvider({ enabled: true, provider: 'fireworks', apiKey: 'fw_key' })
  assert.equal(fwDefault.model, CLOUD_DEFAULT_MODELS.fireworks)

  const fwCustom = createInferenceProvider({ enabled: true, provider: 'fireworks', apiKey: 'fw_key', baseUrl: 'http://127.0.0.1:9000/v1/' })
  assert.equal(fwCustom.baseUrl, 'http://127.0.0.1:9000/v1')

  assert.equal(createInferenceProvider({ enabled: true, provider: 'nexus', model: 'auto' }), null, 'nexus needs a Fireworks key')
  const nx = createInferenceProvider({ enabled: true, provider: 'nexus', apiKey: 'fw_key' })
  assert.ok(nx instanceof NexusProvider)
  assert.equal(nx.id, 'nexus')
  assert.equal(nx.baseUrl, NEXUS_BASE_URL)
  assert.equal(nx.model, 'auto')
  assert.equal(nx.authStyle, 'bearer')

  const fwInfo = describeInference({ enabled: true, provider: 'fireworks', model: CLOUD_DEFAULT_MODELS.fireworks, tier: 'routed' })
  assert.equal(fwInfo.locality, 'cloud')
  assert.equal(fwInfo.defaultTier, 'model-led')
  assert.equal(fwInfo.tier, 'model-led', 'cloud tier cannot be overridden to routed')
  assert.equal(fwInfo.label, 'Fireworks')

  const nxInfo = describeInference({ enabled: true, provider: 'nexus', model: 'auto' })
  assert.equal(nxInfo.locality, 'cloud')
  assert.equal(nxInfo.tier, 'model-led')
  assert.equal(nxInfo.label, 'Fireworks Nexus')
})

test('settings: Fireworks/Nexus get cloud defaults, model-led tier and their own env key', () => {
  const fw = normalizeInference({ enabled: true, provider: 'fireworks', apiKey: 'fw_key', tier: 'routed' })
  assert.equal(fw.provider, 'fireworks')
  assert.equal(fw.model, CLOUD_DEFAULT_MODELS.fireworks)
  assert.equal(fw.tier, 'model-led')
  assert.equal(normalizeInference({ enabled: true, provider: 'fireworks', model: 'mlx-community/Qwen2.5-3B-Instruct-4bit' }).model, CLOUD_DEFAULT_MODELS.fireworks, 'never the bundled local id')
  const nx = normalizeInference({ enabled: true, provider: 'nexus', apiKey: 'fw_key' })
  assert.equal(nx.provider, 'nexus')
  assert.equal(nx.model, 'auto')
  assert.equal(nx.tier, 'model-led')
  // Every Fireworks model id is in the accounts/fireworks/{models,routers}/... form.
  for (const m of CLOUD_MODELS.fireworks) assert.match(m.id, /^accounts\/fireworks\/(models|routers)\//)

  // Env fallback: the Fireworks key is used for Fireworks/Nexus, never the Anthropic key.
  const fwEnv = new SettingsStore({ filePath: null, env: { INFERENCE_ENABLED: '1', INFERENCE_PROVIDER: 'fireworks', FIREWORKS_API_KEY: 'fw_env', ANTHROPIC_API_KEY: 'sk-ant' } })
  assert.equal(fwEnv.inference.provider, 'fireworks')
  assert.equal(fwEnv.inference.apiKey, 'fw_env')
  assert.equal(fwEnv.inference.model, CLOUD_DEFAULT_MODELS.fireworks)
  const nxEnv = new SettingsStore({ filePath: null, env: { INFERENCE_ENABLED: '1', INFERENCE_PROVIDER: 'nexus', FIREWORKS_API_KEY: 'fw_env', ANTHROPIC_API_KEY: 'sk-ant' } })
  assert.equal(nxEnv.inference.apiKey, 'fw_env')
  const noKey = new SettingsStore({ filePath: null, env: { INFERENCE_ENABLED: '1', INFERENCE_PROVIDER: 'fireworks', ANTHROPIC_API_KEY: 'sk-ant' } })
  assert.equal(noKey.inference.apiKey, null, 'the Anthropic key is not handed to Fireworks')
  const antEnv = new SettingsStore({ filePath: null, env: { INFERENCE_ENABLED: '1', INFERENCE_PROVIDER: 'anthropic', FIREWORKS_API_KEY: 'fw_env', ANTHROPIC_API_KEY: 'sk-ant' } })
  assert.equal(antEnv.inference.apiKey, 'sk-ant')
})

test('eval provider selection: fireworks/nexus read FIREWORKS_API_KEY and keep fixtures separate', () => {
  assert.equal(evalProviderId({ CALVIN_EVAL_PROVIDER: 'Fireworks' }), 'fireworks')
  assert.equal(evalProviderId({}), 'anthropic')
  assert.equal(evalProviderId({ CALVIN_EVAL_PROVIDER: 'bogus' }), 'anthropic')
  assert.equal(defaultEvalModel('fireworks'), CLOUD_DEFAULT_MODELS.fireworks)
  assert.equal(defaultEvalModel('nexus'), 'auto')
  assert.equal(fixturesPathFor('anthropic', 'eval-sitting-fixtures'), 'tools/eval-sitting-fixtures.json')
  assert.equal(fixturesPathFor('fireworks', 'eval-sitting-fixtures'), 'tools/eval-sitting-fixtures.fireworks.json')
  assert.equal(fixturesPathFor('nexus', 'eval-model-led-fixtures'), 'tools/eval-model-led-fixtures.nexus.json')

  assert.throws(() => createEvalProvider({ provider: 'fireworks', env: {} }), /FIREWORKS_API_KEY is not set/)
  assert.throws(() => createEvalProvider({ provider: 'nexus', env: {} }), /FIREWORKS_API_KEY is not set/)
  const fw = createEvalProvider({ provider: 'fireworks', env: { FIREWORKS_API_KEY: 'fw_test' } })
  assert.ok(fw instanceof FireworksProvider)
  assert.equal(fw.model, CLOUD_DEFAULT_MODELS.fireworks)
  const nx = createEvalProvider({ provider: 'nexus', env: { FIREWORKS_API_KEY: 'fw_test', CALVIN_EVAL_MODEL: 'accounts/fireworks/models/kimi-k3p1-pro' } })
  assert.ok(nx instanceof NexusProvider)
  assert.equal(nx.model, 'accounts/fireworks/models/kimi-k3p1-pro')
  const mocked = createEvalProvider({ provider: 'fireworks', env: { FIREWORKS_API_KEY: 'fw_test', CALVIN_EVAL_BASE_URL: 'http://127.0.0.1:9/v1' } })
  assert.equal(mocked.baseUrl, 'http://127.0.0.1:9/v1')
  const ant = createEvalProvider({ provider: 'anthropic', env: { ANTHROPIC_API_KEY: 'sk-ant' } })
  assert.ok(ant instanceof AnthropicProvider)
  assert.equal(ant.model, 'claude-sonnet-5-5')
})

test('OpenAI provider keeps its capability declaration and never sends Anthropic-only fields', async () => {
  const { calls, fetchImpl } = recordingFetch(jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }))
  const o = new OpenAiProvider({ apiKey: 'sk-oai', fetchImpl })
  assert.deepEqual(o.capabilities, OPENAI_CAPABILITIES)
  assert.equal(o.capabilities.providerFormat, 'openai')
  await o.chatWithTools({
    system: { stable: 'FIXED', dynamic: 'DYN' },
    messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'x', providerContent: [{ type: 'thinking', signature: 's' }] }],
    tools: TOOLS,
  })
  const wire = JSON.stringify(calls[0].body)
  for (const forbidden of ['cache_control', 'output_config', 'fallbacks', 'providerContent']) assert.equal(wire.includes(forbidden), false)
})
