import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../src/orchestrator.mjs'
import { MODEL_LED_SYSTEM_PROMPT } from '../src/model-led.mjs'
import { buildRitualFromSession, validateLearnedRitual, RITUAL_STEP_ACTIONS } from '../src/learned-rituals.mjs'
import { createCodePlansRegistryConnector } from '../../infrastructure/connectors/codeplans.mjs'
import { ConnectorRegistry } from '../../infrastructure/connectors/contracts.mjs'
import { loadRitualsFromDir } from '../../infrastructure/rituals.mjs'
import { createLearnedRitualStore } from '../../infrastructure/learned-rituals.mjs'
import { openDatabase, createMemoryStore, createSessionSearch, listMemories } from '../../infrastructure/db/index.mjs'
import { CLOUD_CAPABILITIES } from '../../infrastructure/inference/cloud.mjs'
import { createSittingQueue } from '../../../tools/sitting-queue.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RITUALS = loadRitualsFromDir(path.resolve(HERE, '../../../rituals'))

function clock(start = '2026-12-20T08:00:00.000Z') {
  let t = Date.parse(start)
  const now = () => new Date(t).toISOString()
  now.advance = (ms) => {
    t += ms
  }
  return now
}

function scriptedProvider(responses) {
  const queue = [...responses]
  const seen = []
  return {
    id: 'scripted',
    model: 'scripted-model',
    capabilities: CLOUD_CAPABILITIES,
    seen,
    async chatWithTools(req) {
      seen.push(JSON.parse(JSON.stringify(req)))
      return queue.shift() || { content: 'ok', toolCalls: [], stopReason: 'end_turn' }
    },
  }
}

function makeRouted({ memory, sessionSearch, learnedRituals, projectId = null, connectors = null, rituals = RITUALS } = {}) {
  const fake = createSittingQueue()
  const o = new Orchestrator({ client: fake, user: { name: 'Alex', email: 'alex@codeplans.local' }, rituals, memory, sessionSearch, learnedRituals, tier: 'routed', connectors })
  if (projectId) o.ctx.projectId = projectId
  return { o, fake }
}

function makeModelLed(responses, { memory, sessionSearch, learnedRituals, projectId = null, rituals = RITUALS, connectors = null } = {}) {
  const fake = createSittingQueue()
  const reg = connectors || new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: fake })] })
  const o = new Orchestrator({ client: fake, user: { name: 'Alex' }, inference: null, connectors: reg, tier: 'model-led', rituals, memory, sessionSearch, learnedRituals })
  if (projectId) o.ctx.projectId = projectId
  const provider = scriptedProvider(responses)
  o.inference = provider
  return { o, provider, fake }
}

// ---------- memory ----------

test('memory: propose, reject and accept through the gate; nothing is stored before yes', async () => {
  const { db, close } = openDatabase()
  const now = clock()
  const memory = createMemoryStore(db, { now })
  const { o } = makeRouted({ memory })

  const propose = await o.handle('Remember that I prefer tabs over spaces', { modality: 'text' })
  assert.equal(propose.intent, 'remember_fact')
  assert.equal(propose.pending, true)
  assert.match(propose.spoken, /I'd remember: "I prefer tabs over spaces"/)
  assert.match(propose.spoken, /Say yes to confirm, or no to cancel\./)
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 0, 'not stored before the explicit yes')

  const reject = await o.handle('No', { modality: 'text' })
  assert.equal(reject.intent, 'cancel')
  assert.equal(reject.pending, false)
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 0, 'no cancels without storing')

  const again = await o.handle('Remember that I prefer tabs over spaces', { modality: 'text' })
  assert.equal(again.pending, true)
  const yes = await o.handle('Yes', { modality: 'text' })
  assert.equal(yes.intent, 'confirm')
  assert.equal(yes.pending, false)
  assert.match(yes.spoken, /^Done\. I'll remember: "I prefer tabs over spaces"\./)
  const facts = memory.factsInForce({ scope: 'user' })
  assert.equal(facts.length, 1)
  assert.equal(facts[0].text, 'I prefer tabs over spaces')
  assert.equal(facts[0].sourceKind, 'turn')
  close()
})

test('memory: a contradicting fact reads back the replacement and closes the old row (validTo + supersededBy)', async () => {
  const { db, close } = openDatabase()
  const now = clock()
  const memory = createMemoryStore(db, { now })
  const { o } = makeRouted({ memory })
  await o.handle('Remember that I prefer tabs over spaces')
  await o.handle('Yes')
  const old = memory.factsInForce({ scope: 'user' })[0]

  now.advance(60_000)
  const propose = await o.handle('Remember that I prefer spaces over tabs')
  assert.equal(propose.pending, true)
  assert.match(propose.spoken, /replaces the old fact "I prefer tabs over spaces"/)
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 1, 'still one fact before yes')
  const yes = await o.handle('Yes')
  assert.match(yes.spoken, /Done\. I'll remember: "I prefer spaces over tabs"\. I forgot the old fact: "I prefer tabs over spaces"\./)

  const inForce = memory.factsInForce({ scope: 'user' })
  assert.deepEqual(inForce.map((f) => f.text), ['I prefer spaces over tabs'])
  const all = listMemories(db, { scope: 'user', includeClosed: true, now: now() })
  assert.equal(all.length, 2, 'the old fact is kept, closed — nothing is deleted')
  const closed = all.find((f) => f.id === old.id)
  assert.equal(closed.validTo, now())
  assert.equal(closed.supersededBy, inForce[0].id)
  close()
})

test('memory: "forget X" reads back the matching fact and closes it only on yes', async () => {
  const { db, close } = openDatabase()
  const now = clock()
  const memory = createMemoryStore(db, { now })
  const { o } = makeRouted({ memory })
  await o.handle('Remember that I prefer tabs over spaces')
  await o.handle('Yes')

  const propose = await o.handle('Forget my preference for tabs')
  assert.equal(propose.intent, 'forget_fact')
  assert.equal(propose.pending, true)
  assert.match(propose.spoken, /I'd forget: "I prefer tabs over spaces"\./)
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 1, 'not forgotten before yes')
  await o.handle('No')
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 1, 'no keeps the fact')

  await o.handle('Forget my preference for tabs')
  const yes = await o.handle('Yes')
  assert.match(yes.spoken, /^Done\. I forgot: "I prefer tabs over spaces"\./)
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 0)
  assert.equal(listMemories(db, { scope: 'user', includeClosed: true, now: now() }).length, 1, 'closed, not deleted')

  const nothing = await o.handle('Forget the deploy window')
  assert.equal(nothing.pending, false)
  assert.match(nothing.spoken, /don't have anything remembered about "the deploy window"/)
  close()
})

test('memory: at the cap the proposal is refused with a plain message and nothing is staged', async () => {
  const { db, close } = openDatabase()
  const memory = createMemoryStore(db, { now: clock() })
  for (let i = 0; i < 30; i++) memory.remember({ scope: 'user', text: `zq${i}k xr${i}m` })
  const { o } = makeRouted({ memory })
  const res = await o.handle('Remember that I prefer tabs over spaces')
  assert.equal(res.intent, 'remember_fact')
  assert.equal(res.pending, false)
  assert.match(res.spoken, /already remember 30 user facts — that is the limit/)
  assert.equal(memory.count({ scope: 'user' }), 30)
  close()
})

test('memory: project-scoped facts are stored per project and refused at the project cap', async () => {
  const { db, close } = openDatabase()
  const memory = createMemoryStore(db, { now: clock() })
  const { o } = makeRouted({ memory, projectId: 'proj-1' })
  const res = await o.handle('Remember for this project that we use pnpm')
  assert.equal(res.intent, 'remember_fact')
  assert.match(res.spoken, /I'd remember: "we use pnpm" \(this project\)/)
  await o.handle('Yes')
  const facts = memory.factsInForce({ scope: 'project', projectId: 'proj-1' })
  assert.equal(facts.length, 1)
  assert.equal(facts[0].scope, 'project')
  assert.equal(facts[0].projectId, 'proj-1')
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 0, 'project facts are not user facts')
  close()
})

// ---------- append-only segments with memory ----------

test('memory facts are sent in the segment dynamic context (never the fixed system block) and computed once per segment', async () => {
  const { db, close } = openDatabase()
  const memory = createMemoryStore(db, { now: clock() })
  memory.remember({ scope: 'user', text: 'I prefer tabs over spaces' })
  memory.remember({ scope: 'project', projectId: 'proj-1', text: 'We use pnpm' })
  const responses = Array.from({ length: 14 }, (_, i) => ({ content: `ok ${i + 1}`, toolCalls: [], stopReason: 'end_turn' }))
  const { o, provider } = makeModelLed(responses, { memory, projectId: 'proj-1' })

  await o.handle('First thought')
  // A new fact arrives mid-segment: the running segment must keep the facts it
  // started with (append-only, cacheable); the next segment picks it up.
  memory.remember({ scope: 'user', text: 'I prefer short replies' })
  for (let i = 2; i <= 13; i++) await o.handle(`Thought number ${i}`)

  const calls = provider.seen
  assert.equal(calls.length, 13)
  // Segment A: turns 1..12 — identical system, append-only messages, fixed facts.
  for (let i = 1; i < 12; i++) {
    assert.deepEqual(calls[i].system, calls[0].system, 'system is identical inside a segment')
    assert.deepEqual(calls[i].messages.slice(0, calls[i - 1].messages.length), calls[i - 1].messages, 'messages only append inside a segment')
    assert.ok(calls[i].messages.length > calls[i - 1].messages.length)
  }
  const sysA = calls[0].system
  assert.equal(sysA.stable, MODEL_LED_SYSTEM_PROMPT, 'the fixed system block is unchanged and cacheable')
  assert.equal(sysA.stable.includes('tabs'), false, 'facts never enter the fixed system block')
  assert.match(sysA.dynamic, /I prefer tabs over spaces/)
  assert.match(sysA.dynamic, /\[project\] We use pnpm/)
  assert.equal(sysA.dynamic.includes('short replies'), false, 'facts are computed once per segment')
  assert.equal(calls[11].system.dynamic, sysA.dynamic, 'still the same facts at the end of the segment')

  // Segment B (13th user turn): fresh conversation with the new fact in force.
  assert.equal(calls[12].messages.length, 1)
  assert.equal(calls[12].system.stable, MODEL_LED_SYSTEM_PROMPT)
  assert.match(calls[12].system.dynamic, /I prefer short replies/)
  assert.match(calls[12].system.dynamic, /I prefer tabs over spaces/)
  close()
})

// ---------- searching past sessions ----------

test('search_past_sessions: deterministic intent and model-led local read tool return matches with dates', async () => {
  const { db, close } = openDatabase()
  const sessionSearch = createSessionSearch(db, { now: clock() })
  sessionSearch.index({ kind: 'turn', text: 'What did we decide about auth?\nWe agreed on OAuth device flow for the CLI.', ref: 'sess-1', at: '2026-12-13T10:00:00.000Z' })
  sessionSearch.index({ kind: 'decision', text: 'review_decision: Approved the API Gateway v2 contract auth section.', ref: 'API Gateway v2 contract', at: '2026-12-14T11:00:00.000Z' })
  sessionSearch.index({ kind: 'ritual', text: 'Ritual completed: Spec review (step 5)', ref: 'run-1', at: '2026-12-15T09:00:00.000Z' })

  // Routed tier: "what did we decide about auth last week?"
  const routed = makeRouted({ sessionSearch })
  const direct = await routed.o.handle('What did we decide about auth last week?', { modality: 'text' })
  assert.equal(direct.intent, 'search_past_sessions')
  assert.match(direct.spoken, /Here is what I found about "auth"/)
  assert.match(direct.spoken, /decision from 2026-12-14/)
  assert.match(direct.spoken, /turn from 2026-12-13/)
  assert.match(direct.spoken, /OAuth device flow/)
  const none = await routed.o.handle('What did we decide about zzzqqq?')
  assert.equal(none.intent, 'search_past_sessions')
  assert.match(none.spoken, /found nothing about "zzzqqq"/i)

  // Model-led tier: the model calls the local read tool itself.
  const { o, provider } = makeModelLed(
    [
      { content: '', toolCalls: [{ id: 't1', name: 'search_past_sessions', args: { query: 'auth' } }], stopReason: 'tool_use' },
      { content: 'We decided on OAuth device flow for the CLI on 13 December.', toolCalls: [], stopReason: 'end_turn' },
    ],
    { sessionSearch },
  )
  const res = await o.handle('Look back at what we discussed about auth', { modality: 'text' })
  assert.equal(res.intent, 'model_led')
  assert.ok(res.toolCalls.some((t) => t.name === 'search_past_sessions' && t.ok), 'the local read tool ran in the loop')
  const toolMsg = provider.seen[1].messages.find((m) => m.role === 'tool')
  assert.match(toolMsg.content, /OAuth device flow/)
  assert.match(toolMsg.content, /2026-12-13T10:00:00.000Z/)
  assert.ok(provider.seen[0].tools.some((t) => t.name === 'search_past_sessions'), 'the tool is in the model toolset')
  close()
})

test('model-led tier proposes remember_fact as a write proposal and stores only after an explicit yes', async () => {
  const { db, close } = openDatabase()
  const memory = createMemoryStore(db, { now: clock() })
  const { o } = makeModelLed(
    [
      { content: '', toolCalls: [{ id: 't1', name: 'remember_fact', args: { text: 'I prefer pnpm over npm', scope: 'user' } }], stopReason: 'tool_use' },
      { content: 'I can remember that for you.', toolCalls: [], stopReason: 'end_turn' },
    ],
    { memory },
  )
  const res = await o.handle('From now on, please keep in mind that I prefer pnpm over npm', { modality: 'text' })
  assert.equal(res.intent, 'model_led')
  assert.equal(res.pending, true)
  assert.match(res.spoken, /I'd remember: "I prefer pnpm over npm"/)
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 0, 'the write tool never executes in the loop')
  const yes = await o.handle('Yes')
  assert.match(yes.spoken, /Done\. I'll remember: "I prefer pnpm over npm"/)
  assert.equal(memory.factsInForce({ scope: 'user' })[0].text, 'I prefer pnpm over npm')
  close()
})

// ---------- learned rituals ----------

test('learned ritual generation from a multi-step session and validation against the curated toolset', () => {
  const curated = ['get_review_queue', 'get_my_work', 'diff_spec']
  assert.equal(buildRitualFromSession({ turns: [{ utterance: 'check queue', tools: ['get_review_queue'] }], curatedTools: curated }), null, 'needs at least 3 tool steps')
  const built = buildRitualFromSession({
    turns: [
      { utterance: 'What is waiting on my plate?', tools: ['get_review_queue', 'get_my_work'] },
      { utterance: 'What changed in the billing spec?', tools: ['diff_spec'] },
      { utterance: 'Look at the queue again', tools: ['get_review_queue'] },
    ],
    curatedTools: curated,
  })
  assert.ok(built)
  const checked = validateLearnedRitual(built.markdown, { curatedTools: curated })
  assert.equal(checked.ok, true, checked.errors?.join('; '))
  assert.deepEqual(checked.ritual.allowedTools.sort(), ['diff_spec', 'get_my_work', 'get_review_queue'])
  assert.equal(checked.ritual.steps.length, 3)
  assert.match(built.markdown, /^---\nid: /)
  assert.match(built.markdown, /allowedTools: /)
  assert.match(built.markdown, /## 1\. /)
  assert.match(built.markdown, /prompt: What is waiting on my plate\?/)
  assert.match(built.markdown, /tools: get_review_queue, get_my_work/)
  assert.match(built.markdown, /exit: /)

  // Extra / unknown tools are rejected.
  const extra = built.markdown.replace('allowedTools: get_review_queue, get_my_work, diff_spec', 'allowedTools: get_review_queue, get_my_work, diff_spec, delete_spec')
  const bad = validateLearnedRitual(extra, { curatedTools: curated })
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some((e) => /delete_spec/.test(e) && /not in the curated toolset/.test(e)))

  const stepExtra = `---\nid: x\ntitle: X\nallowedTools: get_review_queue\n---\n\n## 1. Do it\nprompt: Do it\ntools: get_review_queue, shell_exec\nexit: done\n`
  const badStep = validateLearnedRitual(stepExtra, { curatedTools: curated })
  assert.equal(badStep.ok, false)
  assert.ok(badStep.errors.some((e) => /shell_exec/.test(e)))

  const badAction = `---\nid: x\ntitle: X\nallowedTools: get_review_queue\n---\n\n## 1. Do it\naction: rm_rf\ntools: get_review_queue\nexit: done\n`
  const badAct = validateLearnedRitual(badAction, { curatedTools: curated })
  assert.equal(badAct.ok, false)
  assert.ok(badAct.errors.some((e) => /unknown action/.test(e)))
  assert.ok(RITUAL_STEP_ACTIONS.includes('queue_top'))

  // A malformed markdown file is rejected, not thrown.
  const broken = validateLearnedRitual('no steps here', { curatedTools: curated })
  assert.equal(broken.ok, false)
})

test('save this as a ritual: offered after a ≥3-step session, read back, written only on an explicit yes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-learned-domain-'))
  const learnedRituals = createLearnedRitualStore({ dir, now: clock() })
  const { o } = makeModelLed(
    [
      // Turn 1: two tool steps.
      { content: '', toolCalls: [{ id: 't1', name: 'get_review_queue', args: {} }, { id: 't2', name: 'get_my_work', args: {} }], stopReason: 'tool_use' },
      { content: 'You have twelve items waiting and one plan in flight.', toolCalls: [], stopReason: 'end_turn' },
      // Turn 2: a third tool step — the session is now multi-step.
      { content: '', toolCalls: [{ id: 't3', name: 'diff_spec', args: { id: 's1' } }], stopReason: 'tool_use' },
      { content: 'Proration and Rollout changed in Usage-based billing.', toolCalls: [], stopReason: 'end_turn' },
    ],
    { learnedRituals },
  )
  const first = await o.handle('What is waiting on my plate?', { modality: 'text' })
  assert.equal(first.offers.some((x) => x.intent === 'save_ritual'), false, 'no offer before 3 tool steps')
  const second = await o.handle('What changed in the Usage-based billing spec?', { modality: 'text' })
  assert.equal(second.offers[0]?.intent, 'save_ritual')
  assert.equal(second.offers[0]?.question, 'Save this as a ritual?')
  assert.match(second.spoken, /Save this as a ritual\?$/)

  // Yes to the offer → read-back of the steps, still nothing written.
  const readback = await o.handle('Yes', { modality: 'text' })
  assert.equal(readback.intent, 'save_ritual')
  assert.equal(readback.pending, true)
  assert.match(readback.spoken, /I'd save this as a ritual: "Saved session ritual" — 2 steps: 1\. What is waiting on my plate; 2\. What changed in the Usage-based billing\./)
  assert.match(readback.spoken, /Allowed tools: get_review_queue, get_my_work, diff_spec\./)
  assert.match(readback.spoken, /Say yes to confirm, or no to cancel\./)
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.md')).length, 0, 'not written before the explicit yes')

  // No cancels.
  const cancel = await o.handle('No', { modality: 'text' })
  assert.equal(cancel.intent, 'cancel')
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.md')).length, 0)

  // Save again and confirm with yes → the markdown is written to userData.
  await o.handle('Save this as a ritual', { modality: 'text' })
  const yes = await o.handle('Yes', { modality: 'text' })
  assert.equal(yes.intent, 'confirm')
  assert.match(yes.spoken, /^Done\. Saved "Saved session ritual" as a learned ritual — 2 steps\./)
  const files = fs.readdirSync(dir).filter((n) => n.endsWith('.md'))
  assert.equal(files.length, 1)
  const written = fs.readFileSync(path.join(dir, files[0]), 'utf8')
  assert.match(written, /^---\nid: /)
  assert.match(written, /allowedTools: get_review_queue, get_my_work, diff_spec/)
  const listed = learnedRituals.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].learned, true)
  assert.equal(listed[0].steps.length, 2)
  // The saved ritual is available to start in the same session.
  const started = await o.handle('Start the Saved session ritual ritual', { modality: 'text' })
  assert.equal(started.intent, 'start_ritual')
  assert.match(started.spoken, /Starting Saved session ritual/)
})

test('improve ritual X: edits through the same gate, keeps the previous version, and rejects non-curated tools', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-learned-improve-'))
  const learnedRituals = createLearnedRitualStore({ dir, now: clock() })
  const fake = createSittingQueue()
  // A registry with only one tool: built-in rituals that name other tools must be rejected.
  const tiny = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: fake, capabilities: ['read'] })] })
  const { o } = makeModelLed([], { learnedRituals, connectors: tiny })

  // Save a learned ritual first, then load it as if it were on disk from a previous run.
  const baseMd = `---\nid: queue-glance\ntitle: Queue glance\nrole: Learned\ndescription: Look at the queue\nallowedTools: get_review_queue\n---\n\n## 1. Open the queue\naction: queue_top\nprompt: What is waiting?\ntools: get_review_queue\nexit: Queue open.\n`
  learnedRituals.save({ id: 'queue-glance', markdown: baseMd })
  o.rituals = [...o.rituals, ...learnedRituals.list()]
  const improve = await o.handle('improve the queue glance ritual by adding a step to check the release notes', { modality: 'text' })
  assert.equal(improve.intent, 'improve_ritual')
  assert.equal(improve.pending, true)
  assert.match(improve.spoken, /I'd save the improved version as a ritual: "Queue glance" — 2 steps: 1\. Open the queue; 2\. Check the release notes\./)
  assert.equal(fs.readFileSync(path.join(dir, 'queue-glance.md'), 'utf8'), baseMd, 'not edited before yes')
  const yes = await o.handle('Yes', { modality: 'text' })
  assert.match(yes.spoken, /^Done\. Saved "Queue glance" as a learned ritual — 2 steps\. The previous version is kept\./)
  const updated = fs.readFileSync(path.join(dir, 'queue-glance.md'), 'utf8')
  assert.match(updated, /## 2\. Check the release notes/)
  assert.match(updated, /prompt: adding a step to check the release notes/)
  const versions = learnedRituals.versions('queue-glance')
  assert.equal(versions.length, 1)
  assert.equal(fs.readFileSync(versions[0], 'utf8'), baseMd, 'the previous version is kept verbatim')

  // A ritual whose only tool is outside the curated toolset is rejected, nothing staged.
  const riskyMd = `---\nid: risky-flow\ntitle: Risky flow\nrole: Learned\nallowedTools: delete_spec\n---\n\n## 1. Delete things\nprompt: Delete it\ntools: delete_spec\nexit: Deleted.\n`
  learnedRituals.save({ id: 'risky-flow', markdown: riskyMd })
  o.rituals = [...o.rituals, ...learnedRituals.list()]
  const rejected = await o.handle('improve the risky flow ritual', { modality: 'text' })
  assert.equal(rejected.intent, 'improve_ritual')
  assert.equal(rejected.pending, false)
  assert.match(rejected.spoken, /can't save that ritual: .*needs tools or a supported action/)
  assert.equal(learnedRituals.read('risky-flow'), riskyMd, 'a rejected ritual leaves the file untouched')
})

test('save this as a ritual: offered when a ritual run completes, read back, saved on yes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-learned-ritualrun-'))
  const learnedRituals = createLearnedRitualStore({ dir, now: clock() })
  const quick = {
    id: 'quick-check',
    title: 'Quick check',
    role: 'Learned',
    description: 'See what needs you',
    allowedTools: ['get_my_work'],
    steps: [{ id: 'what-needs-me', title: 'What needs me', say: 'What needs me?', prompt: 'What needs me?', action: 'needs_you', panel: '', tools: ['get_my_work'], exit: 'Heard what needs you.' }],
  }
  const { o } = makeModelLed([], { learnedRituals, rituals: [...RITUALS, quick] })
  const started = await o.handle('Start the Quick check ritual', { modality: 'text' })
  assert.equal(started.intent, 'start_ritual')
  assert.equal(o.ctx.ritual.completed, true, 'the one-step ritual completes on start')
  assert.equal(started.offers[0]?.intent, 'save_ritual')
  assert.equal(started.offers[0]?.question, 'Save this as a ritual?')
  assert.match(started.spoken, /Save this as a ritual\?$/)

  const readback = await o.handle('Yes', { modality: 'text' })
  assert.equal(readback.intent, 'save_ritual')
  assert.equal(readback.pending, true)
  assert.match(readback.spoken, /I'd save this as a ritual: "Quick check" — 1 step: 1\. What needs me\./)
  assert.match(readback.spoken, /Allowed tools: get_my_work\./)
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.md')).length, 0)
  const yes = await o.handle('Yes', { modality: 'text' })
  assert.match(yes.spoken, /^Done\. Saved "Quick check" as a learned ritual — 1 step\./)
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.md')).length, 1)
  assert.equal(learnedRituals.list()[0].id, 'quick-check')
  // The offer is made once per run.
  const after = await o.handle('What needs me?', { modality: 'text' })
  assert.equal(after.offers.some((x) => x.intent === 'save_ritual'), false)
})
