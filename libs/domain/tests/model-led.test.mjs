import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runModelLedTurn, describeProposal, MODEL_LED_SYSTEM_PROMPT } from '../src/model-led.mjs'
import { Orchestrator } from '../src/orchestrator.mjs'
import { ConnectorRegistry, defineTool, defineConnector } from '../../infrastructure/connectors/contracts.mjs'
import { defaultTierFor, localityFor, CLOUD_CAPABILITIES } from '../../infrastructure/inference/cloud.mjs'

function scriptedProvider(responses) {
  const seen = []
  return {
    id: 'scripted',
    model: 'scripted-model',
    capabilities: CLOUD_CAPABILITIES,
    seen,
    async chatWithTools(req) {
      seen.push(req)
      return responses.shift() || { content: 'done', toolCalls: [] }
    },
  }
}

function registry() {
  const calls = []
  const connector = defineConnector({
    id: 'codeplans',
    kind: 'registry',
    provider: 'codeplans',
    capabilities: ['read', 'write-spec'],
    tools: [
      defineTool({ name: 'get_review_queue', kind: 'registry', capability: 'read', handler: async () => ({ total: 1 }) }),
      defineTool({ name: 'create_spec', kind: 'registry', capability: 'write-spec', mode: 'write', title: 'Create spec', handler: async (a) => { calls.push(a); return { id: 's-new' } } }),
    ],
  })
  return { connectors: new ConnectorRegistry({ connectors: [connector] }), calls }
}

test('tier defaults: cloud is model-led, local under 30B is routed, local 30B+ is model-led', () => {
  assert.equal(defaultTierFor({ provider: 'anthropic', model: 'claude-sonnet-5-5' }), 'model-led')
  assert.equal(defaultTierFor({ provider: 'openai', model: 'gpt-5.2' }), 'model-led')
  assert.equal(defaultTierFor({ provider: 'bundled-mlx', model: 'mlx-community/gemma-4-12B-it-OptiQ-4bit' }), 'routed')
  assert.equal(defaultTierFor({ provider: 'openai-compatible', model: 'llama-3-8b' }), 'routed')
  assert.equal(defaultTierFor({ provider: 'openai-compatible', model: 'qwen3-32b' }), 'model-led')
  assert.equal(localityFor({ provider: 'anthropic' }), 'cloud')
  assert.equal(localityFor({ provider: 'bundled-mlx' }), 'local')
})

test('model-led loop runs read tools freely and turns write tools into proposals', async () => {
  const { connectors, calls } = registry()
  const provider = scriptedProvider([
    { content: '', toolCalls: [{ id: 't1', name: 'get_review_queue', args: {} }, { id: 't2', name: 'create_spec', args: { title: 'Auth v2', body: 'Draft body' } }] },
    { content: 'You have one review waiting. I have drafted a spec for your approval.', toolCalls: [] },
  ])
  const executed = []
  const acks = []
  const res = await runModelLedTurn({
    provider,
    tools: connectors.tools('registry'),
    messages: [{ role: 'user', content: 'What is waiting? Also draft a spec for Auth v2.' }],
    callTool: async (name, args) => {
      executed.push(name)
      return connectors.resolve('registry').callTool(name, args)
    },
    onAck: (t) => acks.push(t),
  })
  assert.deepEqual(executed, ['get_review_queue'], 'only the read tool executed')
  assert.equal(calls.length, 0, 'the write tool was not executed in the loop')
  assert.equal(res.proposals.length, 1)
  assert.equal(res.proposals[0].tool, 'create_spec')
  assert.match(res.reply, /drafted a spec/)
  assert.equal(acks.length, 1, 'an acknowledgement was emitted while the tool ran')
  assert.equal(provider.seen.length, 2)
  assert.match(provider.seen[0].system, /curated tools/)
})

test('model-led loop refuses unknown or forbidden tool names and reports them', async () => {
  const { connectors } = registry()
  const provider = scriptedProvider([
    { content: '', toolCalls: [{ id: 't1', name: 'delete_spec', args: {} }] },
    { content: 'I cannot do that.', toolCalls: [] },
  ])
  const res = await runModelLedTurn({ provider, tools: connectors.tools('registry'), messages: [{ role: 'user', content: 'delete it' }], callTool: async () => ({}) })
  assert.equal(res.actions[0].ok, false)
  assert.match(res.actions[0].error, /not in the curated toolset/)
  assert.equal(res.proposals.length, 0)
})

test('describeProposal builds a deterministic read-back', () => {
  const text = describeProposal({ tool: 'registry.create_spec', args: { title: 'Auth v2', body: 'Hello world' } })
  assert.match(text, /create spec "Auth v2"/)
  assert.match(text, /Body starts: Hello world/)
})

test('orchestrator model-led tier: read tools run, a write is read back and needs an explicit yes', async () => {
  const { connectors, calls } = registry()
  const provider = scriptedProvider([
    { content: '', toolCalls: [{ id: 't1', name: 'create_spec', args: { title: 'Auth v2', body: 'Draft body' } }] },
    { content: 'I have drafted the Auth v2 spec.', toolCalls: [] },
  ])
  const o = new Orchestrator({ client: { callTool: async () => ({}) }, user: { name: 'Alex' }, inference: provider, connectors, tier: 'model-led' })
  const first = await o.handle('Draft a spec for Auth v2', { modality: 'text' })
  assert.equal(first.intent, 'model_led')
  assert.equal(first.pending, true)
  assert.equal(first.modality, 'text')
  assert.equal(first.card.type, 'confirm')
  assert.match(first.spoken, /Say yes to confirm/)
  assert.deepEqual(first.actions.map((a) => a.type), ['proposal'])
  assert.equal(calls.length, 0, 'not executed before confirmation')

  const no = await o.handle('No', { modality: 'text' })
  assert.equal(no.intent, 'cancel')
  assert.equal(no.pending, false)
  assert.equal(calls.length, 0, 'no cancels without writing')

  // Ask again and confirm with a card click.
  provider.seen.length = 0
  provider.chatWithTools = scriptedProvider([
    { content: '', toolCalls: [{ id: 't1', name: 'create_spec', args: { title: 'Auth v2', body: 'Draft body' } }] },
    { content: 'Drafted.', toolCalls: [] },
  ]).chatWithTools
  const again = await o.handle('Draft a spec for Auth v2', { modality: 'voice' })
  assert.equal(again.pending, true)
  const yes = await o.handle('Yes', { modality: 'card', actionId: 'confirm' })
  assert.equal(yes.intent, 'confirm')
  assert.match(yes.spoken, /^Done\./)
  assert.equal(calls.length, 1, 'executed exactly once after yes')
  assert.equal(calls[0].title, 'Auth v2')
})

test('model-led tier emits the same turn-contract shape as the routed tier', async () => {
  const { connectors } = registry()
  const provider = scriptedProvider([{ content: 'You have one review waiting.', toolCalls: [] }])
  const o = new Orchestrator({ client: { callTool: async () => ({}) }, user: { name: 'Alex' }, inference: provider, connectors, tier: 'model-led' })
  const res = await o.handle('What is waiting?')
  for (const key of ['intent', 'actions', 'reply', 'spoken', 'card', 'offers', 'suggestions', 'pending', 'state', 'inference']) {
    assert.ok(key in res, `missing ${key}`)
  }
  assert.equal(res.inference.tier, 'model-led')
  assert.equal(res.reply, 'You have one review waiting.')
  // The deterministic closing question and offer are applied in both tiers.
  assert.equal(res.spoken, 'You have one review waiting. Want to hear what is on your plate?')
  assert.ok(Array.isArray(res.offers) && res.offers.length > 0)
  assert.equal(res.state.pendingOffer.intent, 'my_work')
})

test('model-led tier runs a ritual all the way through: model tool call advances the step, yes completes it', async () => {
  const { parseRitual } = await import('../../infrastructure/rituals.mjs')
  const ritual = parseRitual(`---
id: mini
title: Mini review
role: Architect
description: tiny
allowedTools: get_review_queue, get_spec, get_review, decide_review, approve_spec
---
## 1. Pick a spec
action: queue_top
prompt: Which one?
tools: get_review_queue, get_spec, get_review
## 2. Decide
action: decide
prompt: Approve it or request changes?
tools: approve_spec, decide_review
`)
  const calls = []
  const client = {
    async callTool(name, args = {}) {
      calls.push({ name, args })
      if (name === 'get_review_queue') return { total: 1, next: [{ rank: 1, title: 'Auth API v2', subjectType: 'spec', subjectId: 's1', version: 5, section: 'look_again', verb: 'Look again', reviewId: 'r1', canDecide: true, why: ['changed'] }], sections: [] }
      if (name === 'get_spec') return { id: 's1', title: 'Auth API v2', body: '## Rollout\n\nSessions roll out per region.', version: 5, status: 'in_review', specType: 'api' }
      if (name === 'get_review') return { current: { id: 'r1', subjectVersion: 5, state: 'open' }, viewer: { canDecide: true } }
      if (name === 'decide_review') return { state: args.decision }
      return {}
    },
  }
  const connector = defineConnector({
    id: 'codeplans',
    kind: 'registry',
    provider: 'codeplans',
    capabilities: ['read', 'review-decide'],
    tools: [
      defineTool({ name: 'get_review_queue', kind: 'registry', capability: 'read', handler: (a) => client.callTool('get_review_queue', a) }),
      defineTool({ name: 'get_spec', kind: 'registry', capability: 'read', handler: (a) => client.callTool('get_spec', a) }),
      defineTool({ name: 'get_review', kind: 'registry', capability: 'read', handler: (a) => client.callTool('get_review', a) }),
      defineTool({ name: 'decide_review', kind: 'registry', capability: 'review-decide', mode: 'write', handler: (a) => client.callTool('decide_review', a) }),
    ],
  })
  const provider = scriptedProvider([
    { content: '', toolCalls: [{ id: 'c1', name: 'get_spec', args: { id: 's1' } }, { id: 'c2', name: 'get_review', args: { subjectType: 'spec', subjectId: 's1' } }] },
    { content: 'Here is Auth API v2: it rolls sessions out per region and you can decide on it.' },
  ])
  const o = new Orchestrator({ client, user: { name: 'Alex' }, inference: provider, connectors: new ConnectorRegistry({ connectors: [connector] }), tier: 'model-led', rituals: [ritual] })

  // Start runs step 1's deterministic action straight away.
  let res = await o.handle('Start the mini review ritual', { modality: 'text' })
  assert.equal(res.intent, 'start_ritual')
  assert.equal(res.state.ritual.steps[0].status, 'now')

  // The pick is a model-led turn; the model calls get_spec, which completes step 1
  // and runs step 2's decide action automatically — exactly as in the routed tier.
  res = await o.handle('the first one', { modality: 'text' })
  assert.equal(res.intent, 'model_led')
  assert.match(res.spoken, /Here is Auth API v2/)
  assert.match(res.spoken, /what would you like to do\?/) // ritual notice appended by shared post-processing
  assert.equal(res.state.ritual.steps[0].status, 'done')
  assert.equal(res.state.ritual.steps[1].status, 'now')
  assert.ok(res.suggestions.length > 0, 'follow-up suggestions are produced by the shared post-processing')

  // Deciding and confirming use the shared gate and complete the ritual.
  res = await o.handle('Approve it', { modality: 'text' })
  assert.equal(res.intent, 'decide')
  assert.equal(res.pending, true)
  res = await o.handle('Yes', { modality: 'voice' })
  assert.equal(res.intent, 'confirm')
  assert.match(res.spoken, /^Recorded\./)
  assert.match(res.spoken, /Ritual complete: Mini review\./)
  assert.equal(res.state.ritual.completed, true)
  assert.equal(calls.filter((c) => c.name === 'decide_review').length, 1)
})

test('write gate with the CodePlans registry connector: writes go to the author client once, audited with modality', async () => {
  const { createCodePlansRegistryConnector } = await import('../../infrastructure/connectors/codeplans.mjs')
  const voiceCalls = []
  const writeCalls = []
  const voice = { async callTool(name, args) { voiceCalls.push(name); return { ok: true } } }
  const write = { async callTool(name, args) { writeCalls.push({ name, args }); return { id: 'spec-1', title: args.title } } }
  const registry = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: voice, writeClient: write, writeUrl: 'http://localhost:4123/api/mcp/mcp' })] })
  const audit = []
  const provider = scriptedProvider([
    { content: '', toolCalls: [{ id: 'c1', name: 'create_spec', args: { title: 'Auth v2', body: 'Draft body' } }] },
    { content: 'Drafted.', toolCalls: [] },
  ])
  const o = new Orchestrator({
    client: voice,
    user: { name: 'Alex' },
    inference: provider,
    connectors: registry,
    tier: 'model-led',
    audit: { decision: (e) => audit.push(e), ritualStart: () => null, ritualUpdate: () => {} },
  })
  const turn = await o.handle('Draft a spec for Auth v2', { modality: 'voice' })
  assert.equal(turn.pending, true)
  assert.equal(writeCalls.length, 0)
  const yes = await o.handle('Yes', { modality: 'text' })
  assert.equal(yes.intent, 'confirm')
  assert.equal(writeCalls.length, 1)
  assert.equal(writeCalls[0].name, 'create_spec')
  assert.equal(writeCalls[0].args.title, 'Auth v2')
  assert.equal(voiceCalls.length, 0, 'the voice endpoint never saw the write')
  assert.equal(audit.length, 1)
  assert.equal(audit[0].kind, 'registry_write')
  assert.equal(audit[0].modality, 'text')
  assert.equal(audit[0].targetRef, 'Auth v2')
  // A second yes has nothing pending: it is not a write.
  const again = await o.handle('Yes', { modality: 'text' })
  assert.equal(again.intent, 'affirm')
  assert.equal(writeCalls.length, 1)
})

test('the acknowledgement is surfaced immediately through onAck while tools run', async () => {
  const { connectors } = registry()
  const provider = scriptedProvider([
    { content: '', toolCalls: [{ id: 't1', name: 'get_review_queue', args: {} }] },
    { content: 'One review is waiting.', toolCalls: [] },
  ])
  const o = new Orchestrator({ client: { callTool: async () => ({}) }, user: { name: 'Alex' }, inference: provider, connectors, tier: 'model-led' })
  const acks = []
  const res = await o.handle('What is waiting?', { modality: 'text', onAck: (t) => acks.push(t) })
  assert.equal(acks.length, 1)
  assert.match(acks[0], /One moment/)
  assert.equal(res.inference.ack, acks[0])
  assert.match(res.spoken, /One review is waiting\./)
})

test('author close-out writes (mark task done, resolve work item) are proposed, read back and executed on yes', async () => {
  const { createCodePlansRegistryConnector } = await import('../../infrastructure/connectors/codeplans.mjs')
  const writeCalls = []
  const voice = { async callTool() { return { ok: true } } }
  const write = { async callTool(name, args) { writeCalls.push({ name, args }); return { ok: true, id: args.id } } }
  const registry = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: voice, writeClient: write })] })
  const provider = scriptedProvider([
    {
      content: '',
      toolCalls: [
        { id: 'c1', name: 'update_task_status', args: { id: 't1', status: 'done' } },
        { id: 'c2', name: 'update_work_item_status', args: { id: 'w1', status: 'resolved' } },
      ],
    },
    { content: 'Ready to close them out.', toolCalls: [] },
  ])
  const o = new Orchestrator({ client: voice, user: { name: 'Alex' }, inference: provider, connectors: registry, tier: 'model-led' })
  const turn = await o.handle('Mark the task done and resolve the work item', { modality: 'text' })
  assert.equal(turn.pending, true)
  assert.deepEqual(turn.actions.filter((a) => a.type === 'proposal').map((a) => a.name), ['update_task_status', 'update_work_item_status'])
  assert.equal(writeCalls.length, 0, 'nothing written before yes')
  // The first proposal is read back; yes executes it once.
  assert.match(turn.spoken, /update task status/)
  const yes = await o.handle('Yes', { modality: 'card', actionId: 'confirm' })
  assert.equal(yes.intent, 'confirm')
  assert.equal(writeCalls.length, 1)
  assert.equal(writeCalls[0].name, 'update_task_status')
  assert.deepEqual(writeCalls[0].args, { id: 't1', status: 'done' })
})

test('model-led: a max_tokens cut-off never runs the half-formed tool call; retries once with more room, then falls back', async () => {
  const { connectors, calls } = registry()
  const seen = []
  const cutOff = { content: 'Partial thought…', toolCalls: [{ id: 'c1', name: 'get_review_queue', args: {} }], stopReason: 'max_tokens' }
  const provider = {
    id: 'scripted',
    model: 'scripted-model',
    async chatWithTools(req) {
      seen.push(req)
      return cutOff
    },
  }
  const res = await runModelLedTurn({
    provider,
    tools: connectors.tools('registry'),
    messages: [{ role: 'user', content: 'What is waiting?' }],
    callTool: async (name, args) => { calls.push({ name, args }); return {} },
  })
  assert.equal(seen.length, 2, 'retried once')
  assert.equal(seen[0].maxTokens, undefined, 'first try uses the provider default (8000)')
  assert.equal(seen[1].maxTokens, 16000, 'the retry asks for more room')
  assert.equal(calls.length, 0, 'the cut-off tool call never ran')
  assert.equal(res.proposals.length, 0)
  assert.equal(res.reply, 'Sorry, let me try that again.')
  assert.equal(res.stopReason, 'max_tokens')

  // A retry that succeeds is used normally.
  let n = 0
  const good = { content: 'One review is waiting.', toolCalls: [], stopReason: 'end_turn' }
  const flaky = { id: 'scripted', model: 'scripted-model', async chatWithTools() { n++; return n === 1 ? cutOff : good } }
  const ran = []
  const ok = await runModelLedTurn({ provider: flaky, tools: connectors.tools('registry'), messages: [{ role: 'user', content: 'hi' }], callTool: async (name) => { ran.push(name); return {} } })
  assert.equal(ok.reply, 'One review is waiting.')
  assert.equal(n, 2)
  assert.equal(ran.length, 0, 'the cut-off tool call still never ran')
})

test('model-led: a refusal says so plainly and logs stop_details.category', async () => {
  const { connectors } = registry()
  const provider = { id: 'scripted', model: 'scripted-model', async chatWithTools() { return { content: '', toolCalls: [], stopReason: 'refusal', stopDetails: { category: 'cyber' } } } }
  const logs = []
  const origWarn = console.warn
  console.warn = (...a) => logs.push(a.join(' '))
  let res
  try {
    res = await runModelLedTurn({ provider, tools: connectors.tools('registry'), messages: [{ role: 'user', content: 'do something disallowed' }], callTool: async () => ({}) })
  } finally {
    console.warn = origWarn
  }
  assert.equal(res.reply, "I can't help with that request.")
  assert.deepEqual(res.refusal, { category: 'cyber' })
  assert.equal(res.stopReason, 'refusal')
  assert.ok(logs.some((l) => /refusal/.test(l) && /cyber/.test(l)), `logged the category (got ${JSON.stringify(logs)})`)
})

test('model-led: the exchange (tool rounds, model content blocks, final reply) is kept for the next turn', async () => {
  const { connectors } = registry()
  const blocks = [{ type: 'thinking', thinking: '', signature: 'sig-1' }, { type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 't1', name: 'get_review_queue', input: {} }]
  const provider = scriptedProvider([
    { content: 'Checking.', toolCalls: [{ id: 't1', name: 'get_review_queue', args: {} }], providerContent: blocks, stopReason: 'tool_use' },
    { content: 'One review is waiting.', toolCalls: [], stopReason: 'end_turn' },
  ])
  const res = await runModelLedTurn({ provider, tools: connectors.tools('registry'), messages: [{ role: 'user', content: 'What is waiting?' }], callTool: async () => ({ total: 1 }) })
  assert.equal(res.exchange.length, 3)
  assert.equal(res.exchange[0].role, 'assistant')
  assert.deepEqual(res.exchange[0].providerContent, blocks, 'the model content blocks are kept as received')
  assert.equal(res.exchange[1].role, 'tool')
  assert.deepEqual(res.exchange[2], { role: 'assistant', content: 'One review is waiting.' })
})

test('orchestrator: the next model-led turn sees the earlier tool rounds as they were sent', async () => {
  const { connectors } = registry()
  const provider = scriptedProvider([
    { content: 'Checking.', toolCalls: [{ id: 't1', name: 'get_review_queue', args: {} }], providerContent: [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 't1', name: 'get_review_queue', input: {} }], stopReason: 'tool_use' },
    { content: 'One review is waiting.', toolCalls: [], stopReason: 'end_turn' },
    { content: 'Still one review.', toolCalls: [], stopReason: 'end_turn' },
  ])
  const o = new Orchestrator({ client: { callTool: async () => ({}) }, user: { name: 'Alex' }, inference: provider, connectors, tier: 'model-led' })
  await o.handle('What is waiting?', { modality: 'text' })
  await o.handle('Anything else?', { modality: 'text' })
  const second = provider.seen[2].messages
  // The first turn comes back with its assistant tool_calls message and its tool result, then the new user turn.
  const assistantTool = second.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
  assert.ok(assistantTool, 'the earlier tool round is in the history')
  assert.ok(second.some((m) => m.role === 'tool' && m.tool_call_id === 't1'))
  assert.equal(second.at(-1).content, 'Anything else?')
})

test('an unrelated sentence after a read-back still reaches the model-led tier (not "unknown")', async () => {
  const { connectors } = registry()
  const provider = scriptedProvider([{ content: 'Happy to help you plan CSV invoice export. Want me to draft a spec?', toolCalls: [] }])
  const o = new Orchestrator({ client: { callTool: async () => ({}) }, user: { name: 'Alex' }, inference: provider, connectors, tier: 'model-led' })
  o.ctx.focusReview = { subjectType: 'spec', subjectId: 's1', title: 'Usage-based billing', version: 2, reviewId: 'r1', canDecide: true, canRatify: false, why: [] }
  const readback = await o.handle('Approve it', { modality: 'text' })
  assert.equal(readback.intent, 'decide')
  assert.equal(readback.pending, true)
  const res = await o.handle('I want people to export their invoices as CSV', { modality: 'text' })
  assert.equal(res.intent, 'model_led')
  assert.equal(res.pending, false)
  assert.match(res.spoken, /CSV invoice export/)
  assert.equal(o.ctx.pendingConfirmation, null, 'the stale read-back is discarded')
})
