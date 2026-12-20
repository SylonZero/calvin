import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../src/orchestrator.mjs'
import { createCodePlansRegistryConnector } from '../../infrastructure/connectors/codeplans.mjs'
import { ConnectorRegistry } from '../../infrastructure/connectors/contracts.mjs'
import { loadRitualsFromDir } from '../../infrastructure/rituals.mjs'
import { CLOUD_CAPABILITIES } from '../../infrastructure/inference/cloud.mjs'
import { createSittingQueue } from '../../../tools/sitting-queue.mjs'
import { MODEL_LED_SYSTEM_PROMPT } from '../src/model-led.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RITUALS = loadRitualsFromDir(path.resolve(HERE, '../../../rituals'))

/**
 * A scripted provider that records every request together with the orchestrator's
 * model segment at the time of the call (so the test can group by segment).
 */
function recordingProvider(o, responses) {
  const queue = [...responses]
  const seen = []
  return {
    id: 'scripted',
    model: 'scripted-model',
    capabilities: CLOUD_CAPABILITIES,
    seen,
    async chatWithTools(req) {
      // Snapshot the request as it was sent (the loop appends to its own array afterwards).
      const snapshot = { system: JSON.parse(JSON.stringify(req.system)), tools: JSON.parse(JSON.stringify(req.tools)), messages: JSON.parse(JSON.stringify(req.messages)) }
      seen.push({ req: snapshot, segment: o.ctx.modelSegment ? { key: o.ctx.modelSegment.key, startIndex: o.ctx.modelSegment.startIndex } : null })
      return queue.shift() || { content: 'done', toolCalls: [], stopReason: 'end_turn' }
    },
  }
}

function makeOrchestrator(responses) {
  const fake = createSittingQueue()
  const connectors = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: fake })] })
  const o = new Orchestrator({ client: fake, user: { name: 'Alex', email: 'alex.chen@codeplans.local' }, inference: null, connectors, tier: 'model-led', rituals: RITUALS })
  const provider = recordingProvider(o, responses)
  o.inference = provider
  return { o, provider, fake }
}

/** Consecutive calls with the same segment key: system identical, messages append-only. */
function assertAppendOnly(seen) {
  const groups = []
  for (const entry of seen) {
    const last = groups[groups.length - 1]
    if (last && last.key === entry.segment.key && last.startIndex === entry.segment.startIndex) last.calls.push(entry)
    else groups.push({ key: entry.segment.key, startIndex: entry.segment.startIndex, calls: [entry] })
  }
  for (const g of groups) {
    const first = g.calls[0].req
    for (let i = 1; i < g.calls.length; i++) {
      const prev = g.calls[i - 1].req
      const cur = g.calls[i].req
      assert.deepEqual(cur.system, first.system, `segment ${g.key}: system must be identical on every request`)
      assert.deepEqual(cur.tools, first.tools, `segment ${g.key}: tools must be identical on every request`)
      assert.deepEqual(cur.messages.slice(0, prev.messages.length), prev.messages, `segment ${g.key}: request ${i + 1} must start with request ${i}'s messages, unchanged`)
      assert.ok(cur.messages.length > prev.messages.length, `segment ${g.key}: request ${i + 1} must append to the conversation`)
    }
  }
  return groups
}

test('model-led history is append-only within a walkthrough item segment and starts fresh on the next item', async () => {
  const thinking = [{ type: 'thinking', thinking: '', signature: 'sig-1' }, { type: 'tool_use', id: 't1', name: 'diff_spec', input: { id: 's1' } }]
  const { o, provider } = makeOrchestrator([
    // P1 (item 1): a tool round with a thinking block, then the reply.
    { content: '', toolCalls: [{ id: 't1', name: 'get_code_plan', args: { id: 'p1' } }], providerContent: [{ type: 'thinking', thinking: '', signature: 'sig-p1' }, { type: 'tool_use', id: 't1', name: 'get_code_plan', input: { id: 'p1' } }], stopReason: 'tool_use' },
    { content: 'The plan has five tasks, none started.', toolCalls: [], stopReason: 'end_turn' },
    // S1 (item 2): a tool round with thinking blocks, the reply, an off-agenda question, and another question after resuming.
    { content: '', toolCalls: [{ id: 't2', name: 'diff_spec', args: { id: 's1' } }], providerContent: thinking, stopReason: 'tool_use' },
    { content: 'Proration and Rollout changed.', toolCalls: [], stopReason: 'end_turn' },
    { content: '', toolCalls: [{ id: 't3', name: 'get_my_work', args: {} }], providerContent: [{ type: 'tool_use', id: 't3', name: 'get_my_work', input: {} }], stopReason: 'tool_use' },
    { content: 'You have twelve items waiting.', toolCalls: [], stopReason: 'end_turn' },
    { content: 'No comments from Mike on this item.', toolCalls: [], stopReason: 'end_turn' },
    // S2 (item 3): a fresh conversation.
    { content: 'Payment retries changed in two sections.', toolCalls: [], stopReason: 'end_turn' },
    // After the walkthrough ends: free conversation, fresh.
    { content: 'Just chatting now.', toolCalls: [], stopReason: 'end_turn' },
  ])

  await o.handle('Start the queue walkthrough', { modality: 'text' })
  await o.handle('Yes', { modality: 'text' }) // opens P1
  await o.handle('Summarise the changes for me', { modality: 'text' }) // P1: two rounds
  await o.handle('Approve it', { modality: 'text' })
  await o.handle('Yes', { modality: 'text' }) // recorded → offer S1
  await o.handle('Yes', { modality: 'text' }) // opens S1
  await o.handle('Summarise the changes for me', { modality: 'text' }) // S1: tool round
  await o.handle('Give me a quick read on my workload today', { modality: 'text' }) // off-agenda, stays in S1's segment
  await o.handle('Yes', { modality: 'text' }) // resume (routed) — still S1
  await o.handle('Is there anything from Mike on this one?', { modality: 'text' }) // S1 again
  await o.handle('Defer it', { modality: 'text' })
  await o.handle('Yes', { modality: 'text' }) // deferred → offer S2
  await o.handle('Yes', { modality: 'text' }) // opens S2
  await o.handle('Summarise the changes for me', { modality: 'text' }) // S2: new segment
  await o.handle('Stop the ritual', { modality: 'text' })
  await o.handle('Is there anything from Mike on this one?', { modality: 'text' }) // free: new segment

  const groups = assertAppendOnly(provider.seen)

  // P1: one segment, two rounds; the first request has only the user turn; the second carries the round back.
  const p1 = groups.find((g) => g.key === 'walk:0:code_plan:p1')
  assert.ok(p1, 'a segment per walkthrough item')
  assert.equal(p1.calls.length, 2)
  assert.equal(p1.calls[0].req.messages.length, 1, 'a new segment starts with only the current user turn')
  assert.match(p1.calls[0].req.system.dynamic, /Current item \(1 of 12\): "Usage metering pipeline"/)
  assert.equal(p1.calls[1].req.messages.length, 3, 'user, assistant tool_calls, tool result — the second round of the tool loop')
  assert.equal(p1.calls[1].req.messages[1].providerContent[0].signature, 'sig-p1')

  // S1: three requests in the same segment (tool round, off-agenda, after resume); thinking blocks go back byte for byte.
  const s1 = groups.find((g) => g.key === 'walk:1:spec:s1')
  assert.ok(s1, 'the off-agenda turn and its resume stay in the item segment')
  assert.equal(s1.calls.length, 5, 'three turns on the item: two tool rounds, two off-agenda rounds, one reply')
  assert.equal(s1.calls[0].req.messages.length, 1)
  assert.match(s1.calls[0].req.system.dynamic, /Current item \(2 of 12\): "Usage-based billing"/)
  assert.deepEqual(s1.calls[1].req.messages[1].providerContent, thinking, 'thinking blocks and signatures are unchanged inside the segment')
  assert.equal(s1.calls[2].req.messages.at(-1).content, 'Give me a quick read on my workload today')
  assert.equal(s1.calls[4].req.messages.at(-1).content, 'Is there anything from Mike on this one?')
  for (const c of s1.calls) assert.equal(c.req.system.dynamic, s1.calls[0].req.system.dynamic, 'the per-item context is fixed for the whole segment')

  // S2: a new item starts a new conversation with no history.
  const s2 = groups.find((g) => g.key === 'walk:2:spec:s2')
  assert.ok(s2)
  assert.equal(s2.calls.length, 1)
  assert.equal(s2.calls[0].req.messages.length, 1, 'the next item starts with only the current user turn')
  assert.match(s2.calls[0].req.system.dynamic, /Current item \(3 of 12\): "Payment retries and dunning"/)
  assert.equal(s2.calls[0].req.system.stable, MODEL_LED_SYSTEM_PROMPT)

  // Ending the walkthrough starts a free segment.
  const free = groups.find((g) => g.key === 'free')
  assert.ok(free, 'ending the walkthrough starts a new free conversation')
  assert.equal(free.calls[0].req.messages.length, 1)
  // No walkthrough or focus context in a free segment; the stable prompt is
  // fixed and the dynamic block still states what the key can write.
  assert.equal(free.calls[0].req.system.stable, MODEL_LED_SYSTEM_PROMPT)
  assert.match(free.calls[0].req.system.dynamic, /WRITES — the user's spec registry \(CodePlans\) key can record review decisions/)
})

test('the free model conversation starts fresh after 12 user turns (and stays append-only before that)', async () => {
  const responses = Array.from({ length: 20 }, (_, i) => ({ content: `ok ${i + 1}`, toolCalls: [], stopReason: 'end_turn' }))
  const { o, provider } = makeOrchestrator(responses)
  for (let i = 1; i <= 13; i++) await o.handle(`Consider this thought number ${i}`, { modality: 'text' })
  const groups = assertAppendOnly(provider.seen)
  assert.equal(provider.seen.length, 13)
  assert.equal(groups.length, 2, 'one fresh conversation after the cap')
  assert.equal(groups[0].calls.length, 12, '12 user turns in the first free segment')
  assert.equal(groups[0].calls[0].req.messages.length, 1)
  assert.equal(groups[1].calls[0].req.messages.length, 1, 'the 13th turn starts a new conversation with only the current user turn')
  assert.equal(groups[1].calls[0].req.messages[0].content, 'Consider this thought number 13')
  assert.equal(groups[0].calls[0].req.system.stable, MODEL_LED_SYSTEM_PROMPT)
  assert.equal(groups[1].calls[0].req.system.stable, MODEL_LED_SYSTEM_PROMPT)
  assert.equal(groups[0].calls[0].req.system.dynamic, groups[1].calls[0].req.system.dynamic, 'the free dynamic context is the same on both segments')
})
