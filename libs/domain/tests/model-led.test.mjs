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
  assert.equal(res.reply, res.spoken)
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
