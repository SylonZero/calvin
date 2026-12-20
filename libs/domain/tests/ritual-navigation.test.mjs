import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../src/orchestrator.mjs'
import { parseIntent } from '../src/intent-router.mjs'
import { createCodePlansRegistryConnector } from '../../infrastructure/connectors/codeplans.mjs'
import { ConnectorRegistry } from '../../infrastructure/connectors/contracts.mjs'
import { loadRitualsFromDir } from '../../infrastructure/rituals.mjs'
import { CLOUD_CAPABILITIES } from '../../infrastructure/inference/cloud.mjs'
import { createSittingQueue } from '../../../tools/sitting-queue.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RITUALS = loadRitualsFromDir(path.resolve(HERE, '../../../rituals'))

function scriptedProvider() {
  const seen = []
  return {
    id: 'scripted',
    model: 'scripted-model',
    capabilities: CLOUD_CAPABILITIES,
    seen,
    async chatWithTools(req) {
      seen.push(req)
      return { content: 'ok', toolCalls: [], stopReason: 'end_turn' }
    },
  }
}

function makeOrchestrator({ tier = 'model-led' } = {}) {
  const fake = createSittingQueue()
  const connectors = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: fake })] })
  const provider = tier === 'model-led' ? scriptedProvider() : null
  const o = new Orchestrator({ client: fake, user: { name: 'Alex', email: 'alex.chen@codeplans.local' }, inference: provider, connectors, tier, rituals: RITUALS })
  return { o, fake, provider }
}

/** Start the review pass and walk to item 4 (cursor 3). */
async function openItem4(o) {
  await o.handle('Start the queue walkthrough', { modality: 'text' })
  let res = await o.handle('Yes', { modality: 'text' })
  assert.match(res.spoken, /^Item 1 of 12\./)
  for (let i = 0; i < 3; i++) {
    await o.handle('Skip it', { modality: 'text' })
    res = await o.handle('Yes', { modality: 'text' })
  }
  assert.equal(res.state.walkthrough.cursor, 3)
  assert.match(res.spoken, /^Item 4 of 12\./)
  return res
}

// ---------- 1. Run buttons are direct actions ----------

test('mid-pass direct Run on another ritual: the pass pauses, the new ritual opens at step 1, no item speech repeats', async () => {
  const { o, provider } = makeOrchestrator()
  const item4 = await openItem4(o)
  const item4Speech = item4.spoken
  assert.equal(provider.seen.length, 0, 'the walk so far is deterministic')

  const res = await o.handle('Started: Start a project', { modality: 'card', direct: { type: 'start_ritual', ritualId: 'start-a-project' } })
  assert.equal(res.intent, 'start_ritual')
  assert.equal(res.state.ritual.id, 'start-a-project')
  assert.equal(res.state.ritual.stepIndex, 0, 'the new ritual is at its first step')
  assert.equal(res.state.ritual.completed, false)
  assert.equal(res.state.walkthrough, null, 'the review pass is paused, not running')
  assert.equal(res.state.pausedWalkthrough.label, 'Review pass paused · item 4 of 12', 'the cursor is kept')
  assert.equal(res.state.focus, null, 'the paused item is no longer in focus')
  assert.match(res.spoken, /^Started: Start a project\./, 'the reply reads "Started: <title>."')
  assert.match(res.spoken, /Project setup/, 'the new ritual ran its first step')
  assert.equal(res.spoken.includes('Item 4 of 12'), false, 'the item-4 speech is not repeated')
  assert.equal(res.spoken.includes(item4Speech.slice(0, 40)), false)
  assert.equal(provider.seen.length, 0, 'a direct Run never goes through the model')

  // Resume review pass returns to item 4.
  const back = await o.handle('Resume review pass', { modality: 'text' })
  assert.equal(back.intent, 'walkthrough_resume')
  assert.equal(back.state.walkthrough.phase, 'item')
  assert.equal(back.state.walkthrough.cursor, 3)
  assert.equal(back.state.pausedWalkthrough, null)
  assert.match(back.spoken, /^Review pass resumed\. Item 4 of 12\. Background sync battery budget/)
  assert.equal(provider.seen.length, 0)
})

test('typed ritual start while another is active follows the same rule on every tier (keyword pre-check, no model)', async () => {
  for (const tier of ['model-led', 'routed']) {
    const { o, provider } = makeOrchestrator({ tier })
    await openItem4(o)
    const res = await o.handle('start a project', { modality: 'text' })
    assert.equal(res.intent, 'start_ritual', `${tier}: typed "start a project" starts the ritual`)
    assert.equal(res.state.ritual.id, 'start-a-project')
    assert.equal(res.state.ritual.stepIndex, 0)
    assert.equal(res.state.pausedWalkthrough.label, 'Review pass paused · item 4 of 12')
    assert.equal(res.spoken.includes('Item 4 of 12'), false, `${tier}: no repeat of the item speech`)
    assert.match(res.spoken, /The review pass is paused at item 4 of 12\./)
    if (provider) assert.equal(provider.seen.length, 0, `${tier}: the model is never asked`)
  }
  // The router alone does not know the phrase; the pre-check does.
  assert.equal(parseIntent('start a project', {}).intent, 'unknown')
  // Other typed starts.
  const { o, provider } = makeOrchestrator()
  let res = await o.handle('morning check-in', { modality: 'text' })
  assert.equal(res.intent, 'start_ritual')
  assert.equal(res.state.ritual.id, 'morning-triage')
  res = await o.handle('build a feature', { modality: 'text' })
  assert.equal(res.intent, 'start_ritual')
  assert.equal(res.state.ritual.id, 'plan-a-feature')
  assert.equal(provider.seen.length, 0)
  // A pre-check that would hijack an unrelated command does not fire.
  res = await o.handle('open Settings', { modality: 'text' })
  assert.notEqual(res.state.ritual?.id, 'start-a-project')
})

// ---------- 2. Exit ----------

test('Exit (typed keywords, every tier) pauses the ritual and returns home; Resume returns to item 4', async () => {
  for (const [tier, keywords] of [
    ['routed', ['exit', 'stop', 'go home', 'leave the review']],
    ['model-led', ['exit', 'go home', 'leave the review']],
  ]) {
    for (const kw of keywords) {
      const { o, provider } = makeOrchestrator({ tier })
      await openItem4(o)
      const res = await o.handle(kw, { modality: 'text' })
      assert.equal(res.intent, 'exit_ritual', `${tier}: "${kw}" exits`)
      assert.equal(res.state.ritual, null, `${tier}: home has no active ritual`)
      assert.equal(res.state.pausedWalkthrough.label, 'Review pass paused · item 4 of 12')
      assert.match(res.spoken, /Review pass paused at item 4 of 12\./)
      if (provider) assert.equal(provider.seen.length, 0, `${tier}: "${kw}" is handled by keyword before the model`)
      const back = await o.handle('Resume review pass', { modality: 'text' })
      assert.equal(back.state.walkthrough.cursor, 3, `${tier}: Resume returns to item 4`)
      assert.equal(back.state.walkthrough.phase, 'item')
    }
  }
  // "stop" with a read-back pending still cancels the read-back (not an exit).
  const { o } = makeOrchestrator()
  await o.handle('Start a review pass', { modality: 'text' })
  await o.handle('Approve it', { modality: 'text' })
  const cancel = await o.handle('stop', { modality: 'text' })
  assert.equal(cancel.intent, 'cancel')
  assert.equal(cancel.pending, false)
  assert.equal(o.ctx.ritual?.id, 'queue-walkthrough', 'the pass is still open after cancelling the read-back')
  // Exit with nothing running is harmless.
  const home = await o.handle('exit', { modality: 'text' })
  assert.equal(home.intent, 'exit_ritual')
  assert.equal(home.state.ritual, null)
})

test('the Calvin breadcrumb (home) pauses an active ritual, same as Exit', async () => {
  const { o, provider } = makeOrchestrator()
  await openItem4(o)
  const res = await o.handle('Home', { modality: 'card', direct: { type: 'home' } })
  assert.equal(res.intent, 'exit_ritual')
  assert.equal(res.state.ritual, null)
  assert.equal(res.state.pausedWalkthrough.label, 'Review pass paused · item 4 of 12')
  assert.equal(provider.seen.length, 0)
  const back = await o.handle('Resume review pass', { modality: 'text' })
  assert.equal(back.state.walkthrough.cursor, 3)
})

// ---------- 3. Pausing any other ritual ----------

test('any active ritual is paused by a new start and by Exit, keeps its step, and resumes', async () => {
  const { o } = makeOrchestrator()
  let res = await o.handle('Started: Start a project', { modality: 'card', direct: { type: 'start_ritual', ritualId: 'start-a-project' } })
  assert.equal(res.state.ritual.id, 'start-a-project')
  res = await o.handle('next step', { modality: 'text' })
  assert.equal(res.state.ritual.stepIndex, 1)
  // Start another ritual: the first is paused at step 2 of 2.
  res = await o.handle('Started: Release check', { modality: 'card', direct: { type: 'start_ritual', ritualId: 'release-check' } })
  assert.equal(res.state.ritual.id, 'release-check')
  assert.equal(res.state.pausedRitual.label, 'Start a project paused · step 2 of 2')
  assert.equal(res.state.pausedWalkthrough, null)
  // Resume it by name.
  res = await o.handle('Resume Start a project', { modality: 'text' })
  assert.equal(res.intent, 'resume_ritual')
  assert.equal(res.state.ritual.id, 'start-a-project')
  assert.equal(res.state.ritual.stepIndex, 1, 'the step is kept')
  assert.equal(res.state.pausedRitual, null)
  assert.match(res.spoken, /^Start a project resumed — step 2 of 2/)
  // Exit pauses it too; Resume brings it back.
  res = await o.handle('Exit: Start a project', { modality: 'card', direct: { type: 'exit_ritual' } })
  assert.equal(res.intent, 'exit_ritual')
  assert.equal(res.state.ritual, null)
  assert.equal(res.state.pausedRitual.label, 'Start a project paused · step 2 of 2')
  res = await o.handle('Resume Start a project', { modality: 'text' })
  assert.equal(res.state.ritual.id, 'start-a-project')
  assert.equal(res.state.ritual.stepIndex, 1)
})

test('router: exit keywords and paused-ritual resume', () => {
  const ctx = { ritual: { id: 'start-a-project', title: 'Start a project', walk: null } }
  assert.deepEqual(parseIntent('exit', ctx), { intent: 'exit_ritual', args: {} })
  assert.deepEqual(parseIntent('stop', ctx), { intent: 'exit_ritual', args: {} })
  assert.deepEqual(parseIntent('go home', ctx), { intent: 'exit_ritual', args: {} })
  assert.deepEqual(parseIntent('leave the review', ctx), { intent: 'exit_ritual', args: {} })
  assert.deepEqual(parseIntent('stop the ritual', ctx), { intent: 'exit_ritual', args: {} })
  // Without a ritual, bare "stop" is still the old cancel command.
  assert.deepEqual(parseIntent('stop', {}), { intent: 'cancel', args: {} })
  assert.deepEqual(parseIntent('exit', {}), { intent: 'exit_ritual', args: {} })
  // Resume a paused ritual by name.
  assert.deepEqual(parseIntent('Resume Start a project', { pausedRitual: { id: 'start-a-project', title: 'Start a project' } }), { intent: 'resume_ritual', args: { query: 'start a project' } })
  // A pending confirmation still wins: "stop" cancels it.
  assert.deepEqual(parseIntent('stop', { pendingConfirmation: { kind: 'review_decision', expiresAt: Date.now() + 60000 } }), { intent: 'cancel', args: {} })
})
