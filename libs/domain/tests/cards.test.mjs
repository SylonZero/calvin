import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../src/orchestrator.mjs'
import { loadRitualsFromDir } from '../../infrastructure/rituals.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RITUALS = loadRitualsFromDir(path.resolve(HERE, '../../../rituals'))

function makeClient() {
  return {
    async callTool(name, args = {}) {
      if (name === 'get_my_work') {
        return {
          lenses: ['developer', 'architect'],
          defaultLens: 'developer',
          needsYou: [],
          inFlight: { taskGroups: [], plans: [], specs: [] },
          watching: [],
          panels: {},
        }
      }
      if (name === 'get_review_queue') {
        return {
          total: 1,
          sections: [{ section: 'blocking', count: 1, top: 'API Gateway v2 contract' }],
          suggestedPass: [{ section: 'blocking', count: 1 }],
          next: [{ rank: 1, title: 'API Gateway v2 contract', subjectType: 'spec', subjectId: 's1', version: 2, section: 'blocking', verb: 'Review', canDecide: true, why: ['required'] }],
        }
      }
      return {}
    },
  }
}

test('help, unknown and plain answers produce no card (no generic echo card, no intent id, no user name)', async () => {
  const o = new Orchestrator({ client: makeClient(), user: { name: 'Alex Chen', email: 'alex@example.com' }, rituals: RITUALS })
  const plain = [
    ['help', 'help'],
    ['help please', 'help'],
    ['what can you do', 'help'],
    ['blah blah flibbertigibbet', 'unknown'],
    ['yes', 'affirm'],
    ['no', 'decline'],
    ['hello', 'greeting'],
    ['what did we decide about auth?', 'search_past_sessions'],
    ["what's Claude Code doing?", 'harness_status'],
  ]
  for (const [utterance, expectedIntent] of plain) {
    // Fresh orchestrator per phrase so one turn's closing offer can't change the next route.
    const fresh = new Orchestrator({ client: makeClient(), user: { name: 'Alex Chen', email: 'alex@example.com' }, rituals: RITUALS })
    const res = await fresh.handle(utterance, { modality: 'text' })
    assert.equal(res.intent, expectedIntent, `${utterance} routes to ${expectedIntent}`)
    assert.equal(res.card, null, `${utterance} must not render a card`)
  }
  // Plain answers from skills with no structured card: lens critique, patterns, search.
  const lens = await o.handle("Look at this through Kent Beck's lens", { modality: 'text' })
  assert.equal(lens.card, null)
  const patterns = await o.handle('What patterns fit this?', { modality: 'text' })
  assert.equal(patterns.card, null)
  const search = await o.handle('Search for billing', { modality: 'text' })
  assert.equal(search.card, null)
})

test('structured cards stay: queue/digest reads, plan summary, DRAFT write read-back, memory proposal', async () => {
  const o = new Orchestrator({ client: makeClient(), user: { name: 'Alex Chen' }, rituals: RITUALS })
  const queue = await o.handle('Review queue', { modality: 'text' })
  assert.equal(queue.card.type, 'queue')
  assert.equal(queue.card.rows[0].line, "Can't go live until you decide")

  // A write read-back is the structured DRAFT card.
  await o.handle('Tell me about the first one', { modality: 'text' })
  const approve = await o.handle('Approve it', { modality: 'text' })
  assert.equal(approve.pending, true)
  assert.equal(approve.card.type, 'confirm')
  assert.equal(approve.card.kindLabel, 'Write read-back')
  assert.equal(approve.card.body, 'Calvin will save this in CodePlans as you, marked as done by Calvin.', 'the approve DRAFT card carries one line, not the read-back paragraph')
  assert.match(approve.speech, /^Confirm: Approve "API Gateway v2 contract"/, 'the full read-back stays for speech')
  assert.equal(JSON.stringify(approve.card).includes('Alex Chen'), false, 'no user name as card chrome')

  const work = await o.handle("What's on my plate?", { modality: 'text' })
  assert.equal(work.card.type, 'queue')
})

test('a help turn card stays null even with inference configured', async () => {
  const inference = {
    model: 'mlx-community/Qwen2.5-3B-Instruct-4bit',
    async route() {
      return { intent: 'help', args: {}, confidence: 0.1 }
    },
    async respond() {
      return { speech: 'I can help you plan, review and decide.' }
    },
  }
  const o = new Orchestrator({ client: makeClient(), user: { name: 'Alex Chen' }, rituals: RITUALS, inference })
  const res = await o.handle('help', { modality: 'text' })
  assert.equal(res.intent, 'help')
  assert.equal(res.card, null)
})
