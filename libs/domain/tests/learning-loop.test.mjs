import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../src/orchestrator.mjs'
import { MODEL_LED_SYSTEM_PROMPT } from '../src/model-led.mjs'
import { buildRitualFromSession, validateLearnedRitual, ritualReadback, RITUAL_STEP_ACTIONS } from '../src/learned-rituals.mjs'
import { createCodePlansRegistryConnector } from '../../infrastructure/connectors/codeplans.mjs'
import { createClaudeCodeHarnessConnector } from '../../infrastructure/connectors/claude-code.mjs'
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

function makeModelLed(responses, { memory, sessionSearch, learnedRituals, projectId = null, rituals = RITUALS, connectors = null, audit = null } = {}) {
  const fake = createSittingQueue()
  const reg = connectors || new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: fake })] })
  const o = new Orchestrator({ client: fake, user: { name: 'Alex' }, inference: null, connectors: reg, tier: 'model-led', rituals, memory, sessionSearch, learnedRituals, audit })
  if (projectId) o.ctx.projectId = projectId
  const provider = scriptedProvider(responses)
  o.inference = provider
  return { o, provider, fake }
}

/** A registry client with the write tools needed by the plan-a-feature loop. */
function fakeWriteRegistry() {
  const calls = []
  const callTool = async (name, args = {}) => {
    calls.push({ name, args })
    if (name === 'list_products') return [{ id: 'prod-1', name: 'Tally', slug: 'tally' }]
    if (name === 'create_spec') return { id: 'spec-new', title: args.title, version: 1 }
    if (name === 'create_code_plan') return { id: 'plan-new', title: args.title }
    if (name === 'create_task') return { id: 'task-new', title: args.title }
    if (name === 'get_my_work') return { needsYou: [], inFlight: { taskGroups: [], plans: [], specs: [] }, watching: [] }
    if (name === 'get_review_queue') return { total: 0, next: [], items: [], sections: [], totals: {} }
    return { ok: true }
  }
  return { calls, callTool }
}

// ---------- memory ----------

test('memory: propose, reject and accept through the gate; nothing is stored before yes', async () => {
  const { db, close } = openDatabase()
  const now = clock()
  const memory = createMemoryStore(db, { now })
  const { o } = makeRouted({ memory })

  const propose = await o.handle("Remember that I'm new to TypeScript", { modality: 'text' })
  assert.equal(propose.intent, 'remember_fact')
  assert.equal(propose.pending, true)
  assert.match(propose.spoken, /I'd remember: "I'm new to TypeScript"/)
  assert.match(propose.spoken, /Say yes to confirm, or no to cancel\./)
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 0, 'not stored before the explicit yes')

  const reject = await o.handle('No', { modality: 'text' })
  assert.equal(reject.intent, 'cancel')
  assert.equal(reject.pending, false)
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 0, 'no cancels without storing')

  const again = await o.handle("Remember that I'm new to TypeScript", { modality: 'text' })
  assert.equal(again.pending, true)
  const yes = await o.handle('Yes', { modality: 'text' })
  assert.equal(yes.intent, 'confirm')
  assert.equal(yes.pending, false)
  assert.match(yes.spoken, /^Done\. I'll remember: "I'm new to TypeScript"\./)
  const facts = memory.factsInForce({ scope: 'user' })
  assert.equal(facts.length, 1)
  assert.equal(facts[0].text, "I'm new to TypeScript")
  assert.equal(facts[0].sourceKind, 'turn')
  close()
})

test('memory: a contradicting fact reads back the replacement and closes the old row (validTo + supersededBy)', async () => {
  const { db, close } = openDatabase()
  const now = clock()
  const memory = createMemoryStore(db, { now })
  const { o } = makeRouted({ memory })
  await o.handle('Remember that we use pnpm workspaces')
  await o.handle('Yes')
  const old = memory.factsInForce({ scope: 'user' })[0]

  now.advance(60_000)
  const propose = await o.handle('Remember that we use npm workspaces instead')
  assert.equal(propose.pending, true)
  assert.match(propose.spoken, /replaces the old fact "we use pnpm workspaces"/)
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 1, 'still one fact before yes')
  const yes = await o.handle('Yes')
  assert.match(yes.spoken, /Done\. I'll remember: "we use npm workspaces instead"\. I forgot the old fact: "we use pnpm workspaces"\./)

  const inForce = memory.factsInForce({ scope: 'user' })
  assert.deepEqual(inForce.map((f) => f.text), ['we use npm workspaces instead'])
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
  await o.handle("Remember that I'm new to TypeScript")
  await o.handle('Yes')

  const propose = await o.handle('Forget my TypeScript skill level')
  assert.equal(propose.intent, 'forget_fact')
  assert.equal(propose.pending, true)
  assert.match(propose.spoken, /I'd forget: "I'm new to TypeScript"\./)
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 1, 'not forgotten before yes')
  await o.handle('No')
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 1, 'no keeps the fact')

  await o.handle('Forget my TypeScript skill level')
  const yes = await o.handle('Yes')
  assert.match(yes.spoken, /^Done\. I forgot: "I'm new to TypeScript"\./)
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
  const res = await o.handle('Remember that I prefer pnpm over npm')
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
  const res = await o.handle('Remember for this project that we use pnpm workspaces')
  assert.equal(res.intent, 'remember_fact')
  assert.match(res.spoken, /I'd remember: "we use pnpm workspaces" \(this project\)/)
  await o.handle('Yes')
  const facts = memory.factsInForce({ scope: 'project', projectId: 'proj-1' })
  assert.equal(facts.length, 1)
  assert.equal(facts[0].scope, 'project')
  assert.equal(facts[0].projectId, 'proj-1')
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 0, 'project facts are not user facts')
  close()
})

test('memory: remembers builder and project facts — skill level, conventions, goals and why a decision was made', async () => {
  const { db, close } = openDatabase()
  const memory = createMemoryStore(db, { now: clock() })
  const { o } = makeRouted({ memory, projectId: 'proj-1' })
  for (const utterance of [
    "Remember that I'm new to TypeScript",
    'Remember for this project that we use pnpm workspaces',
    'Remember for this project that we chose OAuth device flow because the CLI has no browser',
    'Remember that my goal is to ship a working desktop app this month',
  ]) {
    await o.handle(utterance)
    await o.handle('Yes')
  }
  assert.deepEqual(memory.factsInForce({ scope: 'user' }).map((f) => f.text), ["I'm new to TypeScript", 'my goal is to ship a working desktop app this month'])
  assert.deepEqual(memory.factsInForce({ scope: 'project', projectId: 'proj-1' }).map((f) => f.text), ['we use pnpm workspaces', 'we chose OAuth device flow because the CLI has no browser'])
  close()
})

// ---------- append-only segments with memory ----------

test('memory facts are sent in the segment dynamic context (never the fixed system block) and computed once per segment', async () => {
  const { db, close } = openDatabase()
  const memory = createMemoryStore(db, { now: clock() })
  memory.remember({ scope: 'user', text: "I'm new to TypeScript" })
  memory.remember({ scope: 'project', projectId: 'proj-1', text: 'We use pnpm workspaces' })
  const responses = Array.from({ length: 14 }, (_, i) => ({ content: `ok ${i + 1}`, toolCalls: [], stopReason: 'end_turn' }))
  const { o, provider } = makeModelLed(responses, { memory, projectId: 'proj-1' })

  await o.handle('First thought')
  // A new fact arrives mid-segment: the running segment must keep the facts it
  // started with (append-only, cacheable); the next segment picks it up.
  memory.remember({ scope: 'user', text: 'My goal is a working desktop app' })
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
  assert.equal(sysA.stable.includes('TypeScript'), false, 'facts never enter the fixed system block')
  assert.match(sysA.dynamic, /I'm new to TypeScript/)
  assert.match(sysA.dynamic, /\[project\] We use pnpm workspaces/)
  assert.equal(sysA.dynamic.includes('working desktop app'), false, 'facts are computed once per segment')
  assert.equal(calls[11].system.dynamic, sysA.dynamic, 'still the same facts at the end of the segment')

  // Segment B (13th user turn): fresh conversation with the new fact in force.
  assert.equal(calls[12].messages.length, 1)
  assert.equal(calls[12].system.stable, MODEL_LED_SYSTEM_PROMPT)
  assert.match(calls[12].system.dynamic, /My goal is a working desktop app/)
  assert.match(calls[12].system.dynamic, /I'm new to TypeScript/)
  close()
})

// ---------- searching past sessions ----------

test('search_past_sessions: deterministic intent and model-led local read tool return matches with dates', async () => {
  const { db, close } = openDatabase()
  const sessionSearch = createSessionSearch(db, { now: clock() })
  sessionSearch.index({ kind: 'turn', text: 'What did we decide about auth?\nWe agreed on OAuth device flow for the CLI.', ref: 'sess-1', at: '2026-12-13T10:00:00.000Z' })
  sessionSearch.index({ kind: 'decision', text: 'Decision: Recorded. Approved the API Gateway v2 contract auth section.', ref: 'API Gateway v2 contract', at: '2026-12-14T11:00:00.000Z' })
  sessionSearch.index({ kind: 'decision', text: 'Hand-off: Done. Started a Claude Code session for the usage metering pipeline.', ref: 'Hand off: Usage metering pipeline', at: '2026-12-15T14:00:00.000Z' })
  sessionSearch.index({ kind: 'turn', text: 'What did we plan for billing?\nWe agreed to start with usage metering and add proration later.', ref: 'sess-2', at: '2026-12-16T09:00:00.000Z' })
  sessionSearch.index({ kind: 'ritual', text: 'Ritual completed: Plan a feature (step 3)', ref: 'run-1', at: '2026-12-15T09:00:00.000Z' })

  // Routed tier: decisions, plans and hand-offs all resolve to past-session search.
  const routed = makeRouted({ sessionSearch })
  const direct = await routed.o.handle('What did we decide about auth last week?', { modality: 'text' })
  assert.equal(direct.intent, 'search_past_sessions')
  assert.match(direct.spoken, /Here is what I found about "auth"/)
  assert.match(direct.spoken, /decision from 2026-12-14/)
  assert.match(direct.spoken, /conversation from 2026-12-13/)
  assert.match(direct.spoken, /OAuth device flow/)

  const planned = await routed.o.handle('What did we plan for billing?', { modality: 'text' })
  assert.equal(planned.intent, 'search_past_sessions')
  assert.match(planned.spoken, /Here is what I found about "billing"/)
  assert.match(planned.spoken, /usage metering/)

  const handoff = await routed.o.handle('What did we hand off?', { modality: 'text' })
  assert.equal(handoff.intent, 'search_past_sessions')
  assert.match(handoff.spoken, /Hand-off: Done\. Started a Claude Code session/)
  assert.match(handoff.spoken, /decision from 2026-12-15/)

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
  const decl = provider.seen[0].tools.find((t) => t.name === 'search_past_sessions')
  assert.ok(decl, 'the tool is in the model toolset')
  assert.match(decl.description, /plans/)
  assert.match(decl.description, /hand-offs/)
  assert.match(decl.description, /explanations of what changed/)
  assert.match(decl.description, /decisions/)
  close()
})

test('model-led tier proposes remember_fact as a write proposal and stores only after an explicit yes', async () => {
  const { db, close } = openDatabase()
  const memory = createMemoryStore(db, { now: clock() })
  const { o, provider } = makeModelLed(
    [
      { content: '', toolCalls: [{ id: 't1', name: 'remember_fact', args: { text: 'We use pnpm workspaces', scope: 'project' } }], stopReason: 'tool_use' },
      { content: 'I can remember that for you.', toolCalls: [], stopReason: 'end_turn' },
    ],
    { memory, projectId: 'proj-1' },
  )
  const res = await o.handle('From now on, please keep in mind that this project uses pnpm workspaces', { modality: 'text' })
  assert.equal(res.intent, 'model_led')
  assert.equal(res.pending, true)
  assert.match(res.spoken, /I'd remember: "We use pnpm workspaces" \(this project\)/)
  assert.equal(memory.factsInForce({ scope: 'project', projectId: 'proj-1' }).length, 0, 'the write tool never executes in the loop')
  const decl = provider.seen[0].tools.find((t) => t.name === 'remember_fact')
  assert.ok(decl, 'remember_fact is in the model toolset')
  assert.match(decl.description, /stack and conventions/)
  assert.match(decl.description, /skill level/)
  assert.match(decl.description, /why a decision was made/)
  const yes = await o.handle('Yes')
  assert.match(yes.spoken, /Done\. I'll remember: "We use pnpm workspaces"/)
  assert.equal(memory.factsInForce({ scope: 'project', projectId: 'proj-1' })[0].text, 'We use pnpm workspaces')
  close()
})

// ---------- learned rituals ----------

test('learned ritual generation from a multi-step factory session and validation against the curated toolset', () => {
  const curated = ['get_spec', 'create_spec', 'create_code_plan', 'list_sessions', 'start_session']
  assert.equal(buildRitualFromSession({ turns: [{ utterance: 'Draft a spec', tools: ['create_spec'] }], curatedTools: curated }), null, 'needs at least 3 tool steps')
  const built = buildRitualFromSession({
    turns: [
      { utterance: 'Draft a spec for offline mode', tools: ['get_spec', 'create_spec'] },
      { utterance: 'Turn it into a code plan', tools: ['create_code_plan'] },
      { utterance: 'Hand it off to Claude Code', tools: ['list_sessions', 'start_session'] },
    ],
    curatedTools: curated,
  })
  assert.ok(built)
  const checked = validateLearnedRitual(built.markdown, { curatedTools: curated })
  assert.equal(checked.ok, true, checked.errors?.join('; '))
  assert.deepEqual(checked.ritual.allowedTools.sort(), ['create_code_plan', 'create_spec', 'get_spec', 'list_sessions', 'start_session'])
  assert.equal(checked.ritual.steps.length, 3)
  assert.match(built.markdown, /^---\nid: /)
  assert.match(built.markdown, /allowedTools: /)
  assert.match(built.markdown, /## 1\. /)
  assert.match(built.markdown, /prompt: Draft a spec for offline mode/)
  assert.match(built.markdown, /tools: get_spec, create_spec/)
  assert.match(built.markdown, /exit: /)

  // Extra / unknown tools are rejected.
  const extra = built.markdown.replace('allowedTools: get_spec, create_spec, create_code_plan, list_sessions, start_session', 'allowedTools: get_spec, create_spec, create_code_plan, list_sessions, start_session, delete_spec')
  const bad = validateLearnedRitual(extra, { curatedTools: curated })
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some((e) => /delete_spec/.test(e) && /not in the curated toolset/.test(e)))

  const stepExtra = `---\nid: x\ntitle: X\nallowedTools: get_spec\n---\n\n## 1. Do it\nprompt: Do it\ntools: get_spec, shell_exec\nexit: done\n`
  const badStep = validateLearnedRitual(stepExtra, { curatedTools: curated })
  assert.equal(badStep.ok, false)
  assert.ok(badStep.errors.some((e) => /shell_exec/.test(e)))

  const badAction = `---\nid: x\ntitle: X\nallowedTools: get_spec\n---\n\n## 1. Do it\naction: rm_rf\ntools: get_spec\nexit: done\n`
  const badAct = validateLearnedRitual(badAction, { curatedTools: curated })
  assert.equal(badAct.ok, false)
  assert.ok(badAct.errors.some((e) => /unknown action/.test(e)))
  assert.ok(RITUAL_STEP_ACTIONS.includes('queue_top'))

  // A malformed markdown file is rejected, not thrown.
  const broken = validateLearnedRitual('no steps here', { curatedTools: curated })
  assert.equal(broken.ok, false)
})

test('ritual read-back names steps and capabilities in plain words, never raw tool names', () => {
  const text = ritualReadback({
    title: 'Build a feature',
    allowedTools: ['list_products', 'create_spec', 'create_code_plan', 'start_session'],
    steps: [{ title: 'Describe the feature' }, { title: 'Draft the spec' }, { title: 'Hand it off' }],
  })
  assert.match(text, /I'd save this as a ritual: "Build a feature" — 3 steps: 1\. Describe the feature; 2\. Draft the spec; 3\. Hand it off\./)
  assert.match(text, /It can use: products, draft a spec, draft a plan, hand off to the coding agent\./)
  assert.equal(/create_spec|create_code_plan|start_session|list_products/.test(text), false, 'no raw tool names in the read-back')
})

test('save this as a ritual: offered after a ≥3-step factory session, read back, written only on an explicit yes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-learned-domain-'))
  const learnedRituals = createLearnedRitualStore({ dir, now: clock() })
  const { o } = makeModelLed(
    [
      // Turn 1: two tool steps reading the spec for a plan.
      { content: '', toolCalls: [{ id: 't1', name: 'get_spec', args: { id: 's1' } }, { id: 't2', name: 'get_spec_outline', args: { id: 's1' } }], stopReason: 'tool_use' },
      { content: 'The billing spec covers metering and proration.', toolCalls: [], stopReason: 'end_turn' },
      // Turn 2: a third tool step — the session is now multi-step.
      { content: '', toolCalls: [{ id: 't3', name: 'get_code_plan', args: { id: 'p1' } }], stopReason: 'tool_use' },
      { content: 'The plan has three tasks for the metering work.', toolCalls: [], stopReason: 'end_turn' },
    ],
    { learnedRituals },
  )
  const first = await o.handle('Plan the metering work', { modality: 'text' })
  assert.equal(first.offers.some((x) => x.intent === 'save_ritual'), false, 'no offer before 3 tool steps')
  const second = await o.handle('Check the hand-off follow-up', { modality: 'text' })
  assert.equal(second.offers[0]?.intent, 'save_ritual')
  assert.equal(second.offers[0]?.question, 'Save this as a ritual you can run again?')
  assert.match(second.spoken, /Save this as a ritual you can run again\?$/)

  // Yes to the offer → read-back of the steps, still nothing written.
  const readback = await o.handle('Yes', { modality: 'text' })
  assert.equal(readback.intent, 'save_ritual')
  assert.equal(readback.pending, true)
  assert.match(readback.spoken, /I'd save this as a ritual: "Saved session ritual" — 2 steps: 1\. Plan the metering work; 2\. Check the hand-off follow-up\./)
  assert.match(readback.spoken, /It can use: a spec, a spec outline, a plan\./)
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
  assert.match(written, /allowedTools: get_spec, get_spec_outline, get_code_plan/)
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
  // A registry with only read tools: built-in rituals that name write tools must be rejected.
  const tiny = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: fake, capabilities: ['read'] })] })
  const { o } = makeModelLed([], { learnedRituals, connectors: tiny })

  // Save a learned ritual first, then load it as if it were on disk from a previous run.
  const baseMd = `---\nid: plan-check\ntitle: Plan check\nrole: Learned\ndescription: Check the spec before planning\nallowedTools: get_spec\n---\n\n## 1. Open the spec\naction: outline\nprompt: Which section should we plan from?\ntools: get_spec\nexit: A section is open.\n`
  learnedRituals.save({ id: 'plan-check', markdown: baseMd })
  o.rituals = [...o.rituals, ...learnedRituals.list()]
  const improve = await o.handle('improve the plan check ritual by adding a step to check the release notes', { modality: 'text' })
  assert.equal(improve.intent, 'improve_ritual')
  assert.equal(improve.pending, true)
  assert.match(improve.spoken, /I'd save the improved version as a ritual: "Plan check" — 2 steps: 1\. Open the spec; 2\. Check the release notes\./)
  assert.match(improve.spoken, /It can use: a spec\./)
  assert.equal(fs.readFileSync(path.join(dir, 'plan-check.md'), 'utf8'), baseMd, 'not edited before yes')
  const yes = await o.handle('Yes', { modality: 'text' })
  assert.match(yes.spoken, /^Done\. Saved "Plan check" as a learned ritual — 2 steps\. The previous version is kept\./)
  const updated = fs.readFileSync(path.join(dir, 'plan-check.md'), 'utf8')
  assert.match(updated, /## 2\. Check the release notes/)
  assert.match(updated, /prompt: adding a step to check the release notes/)
  const versions = learnedRituals.versions('plan-check')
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

test('save this as a ritual: offered when the Build a feature factory loop completes, read back, saved on yes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-learned-plan-'))
  const learnedRituals = createLearnedRitualStore({ dir, now: clock() })
  const registry = fakeWriteRegistry()
  const connectors = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: registry, writeClient: registry })] })
  // The feature loop is deterministic now: the idea goes straight to a DRAFT
  // spec card (goal, in scope, out of scope, done when), then the DRAFT code
  // plan card; the draft itself is the read-back, and nothing is written before yes.
  const { o } = makeModelLed([], { learnedRituals, connectors })
  const started = await o.handle('Start the Plan a feature ritual', { modality: 'text' })
  assert.equal(started.intent, 'start_ritual')
  assert.match(started.spoken, /What should people be able to do\?/)
  assert.equal(started.offers.some((x) => x.intent === 'save_ritual'), false, 'the loop is not complete yet')

  const draft = await o.handle('Add a dark mode toggle to the settings screen', { modality: 'text' })
  assert.equal(draft.intent, 'start_ritual')
  assert.equal(draft.pending, true)
  assert.equal(draft.card.draft, 'spec')
  assert.match(draft.spoken, /^Confirm: create the spec "Add a dark mode toggle to the settings screen" \(version 1, draft\) in Tally\. Goal: Add a dark mode toggle to the settings screen\./)
  assert.deepEqual(draft.card.items.map((i) => i.label), ['Goal', 'In scope', 'Out of scope', 'Done when'])
  assert.deepEqual(draft.card.actions, ['Yes', 'Edit', 'Not now'])
  assert.equal(registry.calls.some((c) => c.name === 'create_spec'), false, 'nothing written before yes')
  assert.equal(o.ctx.ritual.steps[0].status, 'done')

  const confirmSpec = await o.handle('Yes', { modality: 'text' })
  assert.equal(confirmSpec.intent, 'confirm')
  assert.equal(o.ctx.ritual.steps[1].status, 'done')
  assert.equal(registry.calls.filter((c) => c.name === 'create_spec').length, 1, 'the spec is created with the write key on yes')
  assert.equal(confirmSpec.pending, true)
  assert.equal(confirmSpec.card.draft, 'plan')
  assert.match(confirmSpec.spoken, /^Saved the spec "Add a dark mode toggle to the settings screen" \(version 1, draft\) in Tally\. Confirm: create the code plan /, 'speech reads the full read-back')
  assert.equal(confirmSpec.reply, 'Saved the spec "Add a dark mode toggle to the settings screen" (version 1, draft) in Tally. Here\'s the draft plan. Yes to save it, Edit to change it.', 'the thread shows the short line')
  assert.equal(confirmSpec.card.body, 'Calvin will save this in CodePlans as you, marked as done by Calvin.', 'no read-back paragraph inside the DRAFT card')
  assert.match(confirmSpec.confirmationDone, /^Saved the spec at \d{2}:\d{2}\.$/)
  assert.equal(confirmSpec.offers.some((x) => x.intent === 'save_ritual'), false)

  const confirmPlan = await o.handle('Yes', { modality: 'text' })
  assert.equal(registry.calls.filter((c) => c.name === 'create_code_plan').length, 1)
  assert.equal(registry.calls.filter((c) => c.name === 'create_task').length, 4, 'the plan gets its four tasks')
  assert.equal(o.ctx.ritual.completed, true, 'the factory loop completed')
  assert.equal(confirmPlan.offers[0]?.intent, 'save_ritual')
  assert.equal(confirmPlan.offers[0]?.question, 'Save this as a ritual you can run again?')
  assert.match(confirmPlan.spoken, /Save this as a ritual you can run again\?$/)

  // Yes to the offer → read-back of the steps in plain words, nothing written yet.
  const readback = await o.handle('Yes', { modality: 'text' })
  assert.equal(readback.intent, 'save_ritual')
  assert.equal(readback.pending, true)
  assert.match(readback.spoken, /I'd save this as a ritual: "Build a feature" — 3 steps: 1\. Describe the feature; 2\. Draft and confirm the spec; 3\. Draft and confirm the code plan\./)
  assert.match(readback.spoken, /It can use: a spec, a spec outline, products, search, draft a spec, update a spec, draft a plan, add tasks\./)
  assert.equal(/get_spec|create_spec|create_code_plan|list_products/.test(readback.spoken), false, 'no raw tool names are spoken')
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.md')).length, 0)

  const yes = await o.handle('Yes', { modality: 'text' })
  assert.match(yes.spoken, /^Done\. Saved "Build a feature" as a learned ritual — 3 steps\./)
  const files = fs.readdirSync(dir).filter((n) => n.endsWith('.md'))
  assert.equal(files.length, 1)
  assert.equal(learnedRituals.list()[0].id, 'plan-a-feature')
  assert.equal(learnedRituals.list()[0].learned, true)
})

test('save this as a ritual: offered when a hand-off to the coding agent completes; the hand-off is audited as harness_handoff', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-learned-handoff-'))
  const learnedRituals = createLearnedRitualStore({ dir, now: clock() })
  const decisions = []
  const audit = { decision: (e) => decisions.push(e), ritualStart: () => 'run-1', ritualUpdate: () => ({}) }
  const adapter = {
    detect: () => ({ available: true, detail: 'fixture harness' }),
    listSessions: () => [{ sessionId: 'sess-1', status: 'done', lastMessage: 'Added the metering task.', lastTimestamp: '2026-12-19T20:00:00Z' }],
    getSession: () => ({ sessionId: 'sess-1', status: 'done', filesTouched: [] }),
    startSession: async () => ({ sessionId: 'sess-new', status: 'running' }),
    resumeSession: async (opts) => ({ sessionId: opts.sessionId, status: 'running' }),
    stopSession: async () => ({ stopped: true }),
  }
  const connectors = new ConnectorRegistry({
    connectors: [createClaudeCodeHarnessConnector({ adapter, cwd: '/repo/app' }), createCodePlansRegistryConnector({ client: createSittingQueue() })],
  })
  const { o } = makeModelLed(
    [
      { content: '', toolCalls: [{ id: 'h1', name: 'list_sessions', args: {} }], stopReason: 'tool_use' },
      { content: 'I found your latest coding session.', toolCalls: [], stopReason: 'end_turn' },
    ],
    { learnedRituals, connectors, audit },
  )
  const started = await o.handle('Start the Hand off to the harness ritual', { modality: 'text' })
  assert.equal(started.intent, 'start_ritual')
  const handed = await o.handle('Hand off the metering task to Claude Code', { modality: 'text' })
  assert.equal(handed.pending, true, 'the hand-off is read back before it starts')
  assert.match(handed.spoken, /I'd like to hand off to the coding agent/)
  assert.equal(handed.offers.some((x) => x.intent === 'save_ritual'), false, 'no offer while the hand-off waits for yes')

  const yes = await o.handle('Yes', { modality: 'text' })
  assert.equal(o.ctx.ritual.completed, true, 'the hand-off loop completed')
  assert.equal(yes.offers[0]?.intent, 'save_ritual')
  assert.equal(yes.offers[0]?.question, 'Save this as a ritual you can run again?')
  assert.equal(decisions.at(-1)?.kind, 'harness_handoff', 'the hand-off is recorded as its own decision kind')
  assert.match(decisions.at(-1)?.summary, /^Handed off\. Claude Code is working on/)

  const readback = await o.handle('Yes', { modality: 'text' })
  assert.equal(readback.intent, 'save_ritual')
  assert.match(readback.spoken, /I'd save this as a ritual: "Hand off to Claude Code" — 2 steps: 1\. Choose the task; 2\. Read back and start the session\./)
  assert.match(readback.spoken, /It can use: coding sessions/)
  assert.match(readback.spoken, /hand off to the coding agent/)
  assert.equal(/list_sessions|start_session|resume_session|get_session/.test(readback.spoken), false, 'no raw tool names are spoken')
  const saved = await o.handle('Yes', { modality: 'text' })
  assert.match(saved.spoken, /^Done\. Saved "Hand off to Claude Code" as a learned ritual — 2 steps\./)
})

test('a confirmed design note is audited as its own decision kind', async () => {
  const fake = createSittingQueue()
  const registry = fakeWriteRegistry()
  const connectors = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: fake, writeClient: registry })] })
  const decisions = []
  const audit = { decision: (e) => decisions.push(e) }
  const { o } = makeModelLed(
    [
      { content: '', toolCalls: [{ id: 'd1', name: 'record_design_note', args: { assetId: 'a1', title: 'What changed: API Gateway', body: 'Routes moved under /v2.' } }], stopReason: 'tool_use' },
      { content: 'I can record that design note.', toolCalls: [], stopReason: 'end_turn' },
    ],
    { connectors, audit },
  )
  const proposed = await o.handle('Record a design note about what changed in the API Gateway', { modality: 'text' })
  assert.equal(proposed.pending, true)
  assert.equal(proposed.card.title, 'record a design note', 'the read-back card names the action, not the tool')
  const yes = await o.handle('Yes', { modality: 'text' })
  assert.match(yes.spoken, /^Done\./)
  assert.equal(decisions.at(-1)?.kind, 'design_note')
})
