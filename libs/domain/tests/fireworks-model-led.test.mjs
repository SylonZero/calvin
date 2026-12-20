import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runModelLedTurn } from '../src/model-led.mjs'
import { ConnectorRegistry, defineTool, defineConnector } from '../../infrastructure/connectors/contracts.mjs'
import { FireworksProvider } from '../../infrastructure/inference/cloud.mjs'

function registry() {
  const ran = []
  const connector = defineConnector({
    id: 'codeplans',
    kind: 'registry',
    provider: 'codeplans',
    capabilities: ['read', 'write-spec'],
    tools: [
      defineTool({
        name: 'get_review_queue',
        kind: 'registry',
        capability: 'read',
        handler: async (args) => {
          ran.push({ name: 'get_review_queue', args })
          return { total: 1 }
        },
      }),
      defineTool({ name: 'create_spec', kind: 'registry', capability: 'write-spec', mode: 'write', title: 'Create spec', handler: async () => ({ id: 's-new' }) }),
    ],
  })
  return { connectors: new ConnectorRegistry({ connectors: [connector] }), ran }
}

function fireworks(responses) {
  const calls = []
  const queue = [...responses]
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    const next = queue.shift()
    return { ok: true, status: 200, json: async () => next }
  }
  return { calls, provider: new FireworksProvider({ apiKey: 'fw_test', fetchImpl }) }
}

const cutOffResponse = {
  choices: [
    {
      finish_reason: 'length',
      message: {
        role: 'assistant',
        content: 'Partial thought…',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_review_queue', arguments: '{}' } }],
      },
    },
  ],
  usage: { prompt_tokens: 50, completion_tokens: 8000 },
}

test('fireworks + model-led: finish_reason "length" never runs the half-formed tool call; retries once with more room', async () => {
  const { connectors, ran } = registry()
  const { calls, provider } = fireworks([
    cutOffResponse,
    { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'One review is waiting.' } }], usage: { prompt_tokens: 60, completion_tokens: 10 } },
  ])
  const res = await runModelLedTurn({
    provider,
    tools: connectors.tools('registry'),
    messages: [{ role: 'user', content: 'What is waiting?' }],
    callTool: async (name, args) => connectors.resolve('registry').callTool(name, args),
  })
  assert.equal(calls.length, 2, 'retried once')
  assert.equal(calls[0].body.max_tokens, 8000, 'first try uses the provider default')
  assert.equal(calls[1].body.max_tokens, 16000, 'the retry asks for more room (accepted by the OpenAI-format path)')
  assert.equal(ran.length, 0, 'the cut-off tool call never ran')
  assert.equal(res.proposals.length, 0)
  assert.equal(res.reply, 'One review is waiting.', 'the retry reply is used, not the partial one')
  assert.equal(res.stopReason, 'end_turn')
})

test('fireworks + model-led: a second cut-off falls back to one line with no partial reply or tool calls', async () => {
  const { connectors, ran } = registry()
  const { calls, provider } = fireworks([cutOffResponse, cutOffResponse])
  const res = await runModelLedTurn({
    provider,
    tools: connectors.tools('registry'),
    messages: [{ role: 'user', content: 'What is waiting?' }],
    callTool: async (name, args) => connectors.resolve('registry').callTool(name, args),
  })
  assert.equal(calls.length, 2, 'retried once, then gave up')
  assert.equal(ran.length, 0)
  assert.equal(res.proposals.length, 0)
  assert.equal(res.reply, 'Sorry, let me try that again.')
  assert.equal(res.stopReason, 'max_tokens')
  assert.equal(res.exchange.some((m) => /Partial thought/.test(m.content || '')), false, 'the partial reply was never spoken')
})

test('fireworks + model-led: finish_reason "content_filter" is a plain refusal and logs the category', async () => {
  const { connectors, ran } = registry()
  const { provider } = fireworks([{ choices: [{ finish_reason: 'content_filter', message: { role: 'assistant', content: '' } }] }])
  const logs = []
  const origWarn = console.warn
  console.warn = (...a) => logs.push(a.join(' '))
  let res
  try {
    res = await runModelLedTurn({
      provider,
      tools: connectors.tools('registry'),
      messages: [{ role: 'user', content: 'do something disallowed' }],
      callTool: async (name, args) => connectors.resolve('registry').callTool(name, args),
    })
  } finally {
    console.warn = origWarn
  }
  assert.equal(ran.length, 0)
  assert.equal(res.reply, "I can't help with that request.")
  assert.deepEqual(res.refusal, { category: 'content_filter' })
  assert.equal(res.stopReason, 'refusal')
  assert.ok(logs.some((l) => /refusal/.test(l) && /content_filter/.test(l)), `logged the category (got ${JSON.stringify(logs)})`)
})
