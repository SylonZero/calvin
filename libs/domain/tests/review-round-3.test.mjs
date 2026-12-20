import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../src/orchestrator.mjs'
import { createCodePlansRegistryConnector } from '../../infrastructure/connectors/codeplans.mjs'
import { createClaudeCodeHarnessConnector } from '../../infrastructure/connectors/claude-code.mjs'
import { ConnectorRegistry } from '../../infrastructure/connectors/contracts.mjs'
import { loadRitualsFromDir } from '../../infrastructure/rituals.mjs'
import { CLOUD_CAPABILITIES } from '../../infrastructure/inference/cloud.mjs'
import { findBannedWords, PLAIN_LANGUAGE_BANNED } from '../src/model-led.mjs'
import {
  PLAN_DRAFT_SYSTEM_PROMPT,
  SPEC_DRAFT_SYSTEM_PROMPT,
  TEMPLATE_PHRASES,
  parsePlanDraftJson,
  parseSpecDraftJson,
  planDraftPrompt,
  specDraftPrompt,
} from '../src/feature-draft.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RITUALS = loadRitualsFromDir(path.resolve(HERE, '../../../rituals'))

const SPEC_JSON = JSON.stringify({
  goal: 'Let customers export their invoices as a CSV file',
  inScope: ['Export button on the invoices list', 'Date-range filter', 'Server route that streams the CSV'],
  outOfScope: ['PDF export', 'Scheduled exports'],
  doneWhen: ['A 50,000-row export finishes without timing out', 'An empty account exports a header-only file'],
})

const PLAN_JSON = JSON.stringify({
  description: 'Adds CSV export to the invoices list',
  tasks: [
    { title: 'Add the Export CSV button to the invoices list', priority: 'high' },
    { title: 'Add the date-range filter', priority: 'medium' },
    { title: 'Stream the CSV from a server route', priority: 'high' },
    { title: 'Test large and empty exports', priority: 'low' },
  ],
})

/** A small queue (item 1 cannot be decided, item 2 can) + write tools + search. */
function fakeRegistry() {
  const rows = [
    { subjectType: 'spec', subjectId: 's1', title: 'API Gateway v2 contract', product: 'Tally', section: 'blocking', reviewId: 'r-s1', version: 2, canDecide: false, canRatify: false, effort: 'small', why: ['overdue'], headline: 'API Gateway v2 contract spec needs your review.', sections: ['Summary'] },
    { subjectType: 'spec', subjectId: 's2', title: 'Refund rules', product: 'Tally', section: 'requested', reviewId: 'r-s2', version: 1, canDecide: true, canRatify: false, effort: 'small', why: ['required'], headline: 'Refund rules spec needs your review.', sections: ['Summary'] },
    { subjectType: 'code_plan', subjectId: 'p3', title: 'Usage metering pipeline', product: 'Tally', section: 'requested', reviewId: 'r-p3', version: 1, canDecide: true, canRatify: false, effort: 'medium', why: ['required'], headline: 'Usage metering pipeline plan needs your review.', tasks: [{ title: 'Meter usage', status: 'not_started' }] },
  ]
  const summary = {
    total: 3,
    sections: ['blocking', 'requested'].map((section) => ({ section, count: rows.filter((r) => r.section === section).length })),
    suggestedPass: ['blocking', 'requested'].map((section) => ({ section, count: rows.filter((r) => r.section === section).length })),
    next: rows,
  }
  const writes = []
  const calls = []
  const callTool = async (name, args = {}) => {
    calls.push({ name, args })
    if (name === 'get_review_queue') return args.section ? { items: rows.filter((r) => r.section === args.section), total: rows.filter((r) => r.section === args.section).length } : summary
    if (name === 'get_my_work') return { needsYou: [], inFlight: { taskGroups: [], plans: [], specs: [] }, watching: [], checkedAt: '2026-12-20T08:00:00.000Z' }
    if (name === 'get_spec') {
      const r = rows.find((x) => x.subjectId === args.id)
      return { id: r.subjectId, title: r.title, version: r.version, status: 'in_review', body: '## Summary\n\nPlain words.', productName: r.product }
    }
    if (name === 'get_review') {
      const r = rows.find((x) => x.subjectId === args.subjectId)
      return { current: { id: r?.reviewId || null, subjectVersion: r?.version || 1, state: 'open' }, viewer: { canDecide: Boolean(r?.canDecide), canRatify: false } }
    }
    if (name === 'diff_spec') return { specId: args.id, title: 'x', fromVersion: 1, toVersion: 2, sections: [], hunks: [] }
    if (name === 'get_code_plan') {
      const r = rows.find((x) => x.subjectId === args.id)
      return { id: r.subjectId, title: r.title, status: 'draft', revision: r.version, description: 'Meters usage.', tasks: r.tasks || [] }
    }
    if (name === 'get_spec_outline') return { id: args.id, title: 'x', sections: [{ heading: 'Summary', slug: 'summary' }] }
    if (name === 'list_comments') return []
    if (name === 'list_products') return [{ id: 'prod-tally', name: 'Tally', slug: 'tally' }]
    if (name === 'search') return { results: [{ type: 'spec', id: 's1', title: 'Usage-based billing', version: 2 }] }
    if (name === 'create_spec') {
      writes.push({ name, args })
      return { id: 'spec-new', title: args.title, version: 1 }
    }
    if (name === 'create_code_plan') {
      writes.push({ name, args })
      return { id: 'plan-new', title: args.title }
    }
    if (name === 'create_task') {
      writes.push({ name, args })
      return { id: `task-${writes.length}`, title: args.title }
    }
    if (['decide_review', 'defer_review_item', 'add_comment', 'approve_spec'].includes(name)) {
      writes.push({ name, args })
      return { ok: true, state: args.decision || 'ok' }
    }
    throw new Error(`Unexpected tool in fake client: ${name}`)
  }
  return { calls, writes, callTool }
}

function scriptedProvider(responses = []) {
  const seen = []
  const queue = [...responses]
  return {
    id: 'nexus',
    model: 'auto',
    capabilities: CLOUD_CAPABILITIES,
    seen,
    async chatWithTools(req) {
      seen.push(req)
      return queue.shift() || { content: 'ok', toolCalls: [], model: 'deepseek-v4p1-flash-1214', stopReason: 'end_turn' }
    },
  }
}

function makeOrchestrator(responses = [], { tier = 'model-led', inference = undefined } = {}) {
  const fake = fakeRegistry()
  const harnessCalls = []
  const adapter = {
    detect: () => ({ available: true, detail: 'fixture' }),
    listSessions: () => [],
    getSession: () => ({}),
    startSession: async (opts) => {
      harnessCalls.push(opts)
      return { sessionId: 'sess-new', status: 'running' }
    },
    resumeSession: async () => ({}),
    stopSession: async () => ({ stopped: true }),
  }
  const connectors = new ConnectorRegistry({
    connectors: [createCodePlansRegistryConnector({ client: { callTool: fake.callTool }, writeClient: { callTool: fake.callTool } }), createClaudeCodeHarnessConnector({ adapter, cwd: '/repo/tally' })],
  })
  const provider = inference === undefined ? scriptedProvider(responses) : inference
  const o = new Orchestrator({ client: { callTool: fake.callTool }, user: { name: 'Alex' }, inference: provider, connectors, tier, rituals: RITUALS })
  return { o, fake, provider, harnessCalls }
}

// ---------- fix 1: the model writes the drafts ----------

test('feature drafts: the spec-draft and plan-draft prompts ask for concrete JSON and carry product context', () => {
  const specPrompt = specDraftPrompt({ feature: 'let customers export their invoices as CSV', title: 'Export invoices as CSV', productName: 'Tally', existingSpecs: ['Usage-based billing'] })
  assert.match(specPrompt, /let customers export their invoices as CSV/)
  assert.match(specPrompt, /Product: Tally/)
  assert.match(specPrompt, /Existing specs in this product \(context only — do not copy them\): Usage-based billing/)
  assert.match(specPrompt, /"inScope":\["2 to 4 concrete bullets"\]/)
  assert.match(specPrompt, /"outOfScope":\["1 to 3 concrete bullets"\]/)
  assert.match(specPrompt, /"doneWhen":\["2 to 3 testable bullets"\]/)
  assert.match(SPEC_DRAFT_SYSTEM_PROMPT, /JSON only/)
  assert.match(PLAN_DRAFT_SYSTEM_PROMPT, /JSON only/)
  const planPrompt = planDraftPrompt({ title: 'Export invoices as CSV', feature: 'let customers export their invoices as CSV', productName: 'Tally', spec: { goal: 'Customers can export their invoices as CSV.', inScope: ['Export button on the invoices list', 'Date-range filter'], outOfScope: ['PDF export'] } })
  assert.match(planPrompt, /Spec in scope: Export button on the invoices list; Date-range filter/)
  assert.match(planPrompt, /Spec out of scope \(do not plan these\): PDF export/)
  assert.match(planPrompt, /3 to 6 tasks/)
  assert.match(planPrompt, /"priority":"high\|medium\|low"/)
})

test('feature drafts: JSON validation accepts good output (fenced too) and rejects bad shapes', () => {
  const ok = parseSpecDraftJson(SPEC_JSON)
  assert.deepEqual(ok, {
    goal: 'Let customers export their invoices as a CSV file.',
    inScope: ['Export button on the invoices list', 'Date-range filter', 'Server route that streams the CSV'],
    outOfScope: ['PDF export', 'Scheduled exports'],
    doneWhen: ['A 50,000-row export finishes without timing out', 'An empty account exports a header-only file'],
  })
  assert.deepEqual(parseSpecDraftJson('```json\n' + SPEC_JSON + '\n```'), ok, 'fenced JSON is accepted')
  // Bad shapes → null (the caller falls back to the template).
  assert.equal(parseSpecDraftJson('not json at all'), null)
  assert.equal(parseSpecDraftJson('{"goal":"x","inScope":["only one"],"outOfScope":["a"],"doneWhen":["a","b"]}'), null, 'inScope needs 2 to 4')
  assert.equal(parseSpecDraftJson(JSON.stringify({ ...JSON.parse(SPEC_JSON), inScope: ['a', 'b', 'c', 'd', 'e'] })).inScope.length, 4, 'a slightly long inScope is trimmed to 4')
  assert.equal(parseSpecDraftJson(JSON.stringify({ ...JSON.parse(SPEC_JSON), doneWhen: ['a', 'b', 'c', 'd'] })).doneWhen.length, 3, 'a slightly long doneWhen is trimmed to 3')
  assert.equal(parseSpecDraftJson(JSON.stringify({ ...JSON.parse(SPEC_JSON), inScope: Array.from({ length: 9 }, (_, i) => `b${i}`) })), null, 'a wildly long list is malformed')
  assert.equal(parseSpecDraftJson(JSON.stringify({ ...JSON.parse(SPEC_JSON), outOfScope: [] })), null, 'outOfScope needs at least 1')
  assert.equal(parseSpecDraftJson(JSON.stringify({ ...JSON.parse(SPEC_JSON), doneWhen: ['only one'] })), null, 'doneWhen needs 2 to 3')
  assert.equal(parseSpecDraftJson(JSON.stringify({ ...JSON.parse(SPEC_JSON), goal: '' })), null, 'goal must be non-empty')
  assert.equal(parseSpecDraftJson(JSON.stringify({ ...JSON.parse(SPEC_JSON), inScope: ['a', 'x'.repeat(200)] })), null, 'bullets are length-capped')
  assert.equal(parseSpecDraftJson(JSON.stringify({ inScope: ['a', 'b'], outOfScope: ['c'], doneWhen: ['d', 'e'] })), null, 'goal is required')

  const plan = parsePlanDraftJson(PLAN_JSON)
  assert.equal(plan.tasks.length, 4)
  assert.deepEqual(plan.tasks[0], { title: 'Add the Export CSV button to the invoices list', priority: 'high' })
  assert.equal(plan.description, 'Adds CSV export to the invoices list')
  assert.equal(parsePlanDraftJson('nope'), null)
  assert.equal(parsePlanDraftJson(JSON.stringify({ tasks: [{ title: 'a' }, { title: 'b' }] })), null, 'needs 3 to 6 tasks')
  assert.equal(parsePlanDraftJson(JSON.stringify({ tasks: Array.from({ length: 7 }, (_, i) => ({ title: `t${i}` })) })).tasks.length, 6, 'a slightly long task list is trimmed to 6')
  assert.equal(parsePlanDraftJson(JSON.stringify({ tasks: Array.from({ length: 10 }, (_, i) => ({ title: `t${i}` })) })), null, 'a wildly long task list is malformed')
  assert.equal(parsePlanDraftJson(JSON.stringify({ tasks: [{ title: 'a' }, { title: '  ' }, { title: 'c' }] })), null, 'task titles must be non-empty')
  assert.equal(parsePlanDraftJson(JSON.stringify({ tasks: [{ title: 'a', priority: 'urgent' }, { title: 'b' }, { title: 'c' }] })).tasks[0].priority, 'medium', 'an unknown priority becomes medium')
})

test('model-led tier: the model writes the spec and plan drafts; the cards show its bullets and tasks, and the cost counts', async () => {
  const provider = scriptedProvider([
    { content: SPEC_JSON, toolCalls: [], model: 'deepseek-v4p1-flash-1214', stopReason: 'end_turn', usage: { input_tokens: 600, output_tokens: 120, cost: 0.0011 } },
    { content: PLAN_JSON, toolCalls: [], model: 'deepseek-v4p1-flash-1214', stopReason: 'end_turn', usage: { input_tokens: 700, output_tokens: 90, cost: 0.0009 } },
  ])
  const { o, fake } = makeOrchestrator([], { inference: provider })
  const say = (text) => o.handle(text, { modality: 'text' })

  // 1. The CSV sentence → the model drafts the spec (one JSON call, no tools).
  let res = await say('plan a feature for Codeplans Platform: let customers export their invoices as CSV')
  assert.equal(res.pending, true)
  assert.equal(res.card.draft, 'spec')
  assert.equal(res.card.source, 'model')
  assert.deepEqual(res.card.items, [
    { label: 'Goal', value: 'Let customers export their invoices as a CSV file.' },
    { label: 'In scope', value: 'Export button on the invoices list; Date-range filter; Server route that streams the CSV' },
    { label: 'Out of scope', value: 'PDF export; Scheduled exports' },
    { label: 'Done when', value: 'A 50,000-row export finishes without timing out; An empty account exports a header-only file' },
  ])
  for (const phrase of TEMPLATE_PHRASES) {
    assert.equal(JSON.stringify(res.card.items).includes(phrase), false, `no template phrase "${phrase}" on the model-led tier`)
  }
  const call1 = provider.seen[0]
  assert.equal(call1.system, SPEC_DRAFT_SYSTEM_PROMPT)
  assert.deepEqual(call1.tools, [], 'the draft call uses no tools')
  assert.match(call1.messages[0].content, /Product: Tally/)
  assert.match(call1.messages[0].content, /Existing specs in this product.*Usage-based billing/, 'existing specs are passed as cheap context')
  assert.equal(res.inference.model, 'deepseek-v4p1-flash-1214')
  assert.equal(res.inference.provider, 'nexus')
  assert.equal(res.inference.costUsd, 0.0011, 'the spec-draft call is counted in the reply')
  assert.equal(res.reply, "Here's the draft spec. Yes to save it, Edit to change it.")
  assert.match(res.spoken, /^Confirm: create the spec "Export invoices as CSV"/)

  // 2. Yes → the spec is created with the model's sections; the model drafts the plan.
  res = await say('Yes')
  assert.equal(fake.writes[0].name, 'create_spec')
  assert.match(fake.writes[0].args.body, /## Goal\n\nLet customers export their invoices as a CSV file\./)
  assert.match(fake.writes[0].args.body, /## In scope\n\n- Export button on the invoices list\n- Date-range filter\n- Server route that streams the CSV/)
  assert.match(fake.writes[0].args.body, /## Out of scope\n\n- PDF export\n- Scheduled exports/)
  assert.match(fake.writes[0].args.body, /## Done when\n\n- A 50,000-row export finishes without timing out/)
  assert.equal(res.card.draft, 'plan')
  assert.equal(res.card.source, 'model')
  assert.deepEqual(res.card.items.slice(0, 2), [
    { label: 'Spec', value: 'Export invoices as CSV · v1' },
    { label: 'What it does', value: 'Adds CSV export to the invoices list' },
  ])
  assert.deepEqual(res.card.items.slice(2).map((i) => i.value), [
    'Add the Export CSV button to the invoices list',
    'Add the date-range filter',
    'Stream the CSV from a server route',
    'Test large and empty exports',
  ])
  const call2 = provider.seen[1]
  assert.equal(call2.system, PLAN_DRAFT_SYSTEM_PROMPT)
  assert.match(call2.messages[0].content, /Spec in scope: Export button on the invoices list; Date-range filter; Server route that streams the CSV/)
  assert.match(call2.messages[0].content, /Spec out of scope \(do not plan these\): PDF export; Scheduled exports/)
  assert.equal(res.inference.costUsd, 0.0009, 'the plan-draft call is counted in the reply')

  // 3. Yes → the plan and its tasks are created from the model's tasks and priorities.
  res = await say('Yes')
  const planWrite = fake.writes.find((w) => w.name === 'create_code_plan')
  assert.equal(planWrite.args.description, 'Adds CSV export to the invoices list')
  const tasks = fake.writes.filter((w) => w.name === 'create_task')
  assert.deepEqual(tasks.map((t) => t.args.title), [
    'Add the Export CSV button to the invoices list',
    'Add the date-range filter',
    'Stream the CSV from a server route',
    'Test large and empty exports',
  ])
  assert.deepEqual(tasks.map((t) => t.args.priority), ['high', 'medium', 'high', 'low'])
  assert.match(res.spoken, /^Saved the plan \(4 tasks\)\. Confirm: hand off "Export invoices as CSV" to Claude Code/, 'speech reads the full read-back')
  assert.equal(res.reply, "Saved the plan (4 tasks). Here's the hand-off. Yes to hand it off, or Not now.")
  assert.equal(res.card.draft, 'handoff')
})

test('malformed model output falls back to the template drafts (and the keyword tier never calls the model)', async () => {
  const provider = scriptedProvider([
    { content: '{"goal":"Export invoices","inScope":["only one bullet"],"outOfScope":[],"doneWhen":"nope"}', toolCalls: [], model: 'm', usage: { input_tokens: 10, output_tokens: 10, cost: 0.0002 } },
    { content: 'sorry, I cannot produce JSON', toolCalls: [], model: 'm', usage: { input_tokens: 10, output_tokens: 10, cost: 0.0002 } },
  ])
  const { o } = makeOrchestrator([], { inference: provider })
  let res = await o.handle('plan a feature for Tally: let customers export their invoices as CSV', { modality: 'text' })
  assert.equal(res.card.draft, 'spec')
  assert.equal(res.card.source, 'template', 'malformed spec JSON falls back to the template')
  assert.deepEqual(res.card.items, [
    { label: 'Goal', value: 'Customers can export their invoices as CSV.' },
    { label: 'In scope', value: 'The change needed for this in Tally, end to end' },
    { label: 'Out of scope', value: 'Anything not described here — edit the draft to add or remove it' },
    { label: 'Done when', value: 'Customers can export their invoices as CSV, and it is covered by tests' },
  ])
  assert.equal(res.inference.costUsd, 0.0002, 'a failed draft call still counts its cost')
  res = await o.handle('Yes', { modality: 'text' })
  assert.equal(res.card.draft, 'plan')
  assert.equal(res.card.source, 'template', 'malformed plan JSON falls back to the template')
  assert.equal(res.card.items[2].value, 'Add the entry point for export invoices as CSV')
  assert.equal(provider.seen.length, 2, 'one draft call each for the spec and the plan')

  // Keyword tier (routed): the model is never called; the template is used.
  const keyword = scriptedProvider([])
  const { o: routed } = makeOrchestrator([], { tier: 'routed', inference: keyword })
  res = await routed.handle('plan a feature for Tally: let customers export their invoices as CSV', { modality: 'text' })
  assert.equal(res.card.source, 'template')
  assert.equal(keyword.seen.length, 0, 'no model call on the keyword tier')
  assert.equal(res.inference, null)
})

// ---------- fix 2 + 3: one confirmation, said once; plain words ----------

test('confirmations: the reply is one short line, the card and the spoken form carry the plain read-back', async () => {
  const { o, fake } = makeOrchestrator()
  const say = (text) => o.handle(text, { modality: 'text' })
  await say('Start a review pass') // item 1 cannot be decided
  await say('Skip it')
  let res = await say('Yes') // item 2: Refund rules (decidable)
  assert.equal(res.state.focus.title, 'Refund rules')
  res = await say('Approve it')
  assert.equal(res.pending, true)
  assert.equal(res.reply, 'Approve "Refund rules"? Say yes to record it, or no to cancel.', 'the reply is one short line')
  assert.match(res.spoken, /^Confirm: Approve "Refund rules" — spec, version 1, Tally\. Calvin will save this in CodePlans as you, marked as done by Calvin\. Say yes to confirm, or no to cancel\.$/)
  assert.equal(res.card.body, 'Calvin will save this in CodePlans as you, marked as done by Calvin.', 'the DRAFT card carries one line, never the read-back paragraph')
  assert.equal(res.card.body.includes('Confirm:'), false)
  assert.equal(/API key|agent-recorded/.test(res.spoken + res.reply + res.card.body), false, 'plain words only')
  // The spoken form keeps the full read-back (voice reads it).
  assert.match(res.spoken, /Calvin will save this in CodePlans as you, marked as done by Calvin\./)

  // Yes → recorded, and the DONE card says what happened.
  res = await say('Yes')
  assert.match(res.spoken, /^Recorded\. "Refund rules" \(version 1\) is now approved\./)
  assert.match(res.confirmationDone, /^Approved at \d{2}:\d{2}\.$/)
  assert.equal(fake.writes[0].name, 'decide_review')

  // The next item is offered; a deferral read-back is short too, and its DONE
  // card says what happened.
  res = await say('Yes') // opens Usage metering pipeline
  assert.equal(res.state.focus.title, 'Usage metering pipeline')
  res = await say('Do it tomorrow')
  assert.match(res.reply, /^Defer "Usage metering pipeline" until .*\? Say yes to confirm, or no to cancel\.$/)
  assert.match(res.spoken, /^Confirm: defer "Usage metering pipeline" until /)
  assert.equal(res.card.body, 'Calvin will defer it in CodePlans for you.')
  assert.equal(fake.writes.filter((w) => w.name === 'defer_review_item').length, 0, 'nothing written before yes')
  res = await say('Yes')
  assert.match(res.spoken, /^Deferred\. "Usage metering pipeline" is out of your queue until /)
  assert.match(res.confirmationDone, /^Deferred until .* at \d{2}:\d{2}\.$/)
})

test('plain words: "API key" and "agent-recorded" are banned in model replies and gone from every read-back', () => {
  assert.ok(PLAIN_LANGUAGE_BANNED.includes('API key'))
  assert.ok(PLAIN_LANGUAGE_BANNED.includes('agent-recorded'))
  assert.deepEqual(findBannedWords('This records it through your API key and will be shown as agent-recorded.'), ['API key', 'agent-recorded'])
  assert.deepEqual(findBannedWords('Calvin will save this in CodePlans as you, marked as done by Calvin.'), [])
  assert.match(SPEC_DRAFT_SYSTEM_PROMPT, /"API key" or "agent-recorded"/)
})

// ---------- fix 4: finished cards read as finished ----------

test('finished cards: a confirmed hand-off is reported as handed off, not as another question', async () => {
  const { o, harnessCalls } = makeOrchestrator()
  const say = (text) => o.handle(text, { modality: 'text' })
  await say('plan a feature for Tally: let customers export their invoices as CSV')
  await say('Yes')
  let res = await say('Yes')
  assert.equal(res.card.draft, 'handoff')
  assert.equal(res.reply, "Saved the plan (4 tasks). Here's the hand-off. Yes to hand it off, or Not now.")
  assert.equal(res.card.body, 'Calvin will start a Claude Code session when you say yes.', 'the hand-off DRAFT carries one line')
  assert.match(res.spoken, /^Saved the plan \(4 tasks\)\. Confirm: hand off "Export invoices as CSV" to Claude Code — start a coding session with the spec "Export invoices as CSV" and the 4-task plan as its brief\. Say yes to confirm, or no to cancel\.$/, 'the full read-back stays for speech')
  res = await say('Yes')
  assert.equal(harnessCalls.length, 1)
  assert.equal(res.spoken, 'Handed off. Claude Code is working on Export invoices as CSV.')
  assert.equal(res.reply, res.spoken)
  assert.match(res.confirmationDone, /^Handed off to Claude Code at \d{2}:\d{2}\.$/)
  assert.equal(res.offers.some((o) => o.intent === 'save_ritual'), false, 'no "save this as a ritual?" right after a hand-off')
})

// ---------- fix 5: a dropped draft is said once ----------

test('a pending approval dropped by a new task is said once: "I didn\'t record the approval of Refund rules — it\'s still waiting."', async () => {
  const { o, fake } = makeOrchestrator()
  const say = (text) => o.handle(text, { modality: 'text' })
  await say('Start a review pass')
  await say('Skip it')
  let res = await say('Yes') // Refund rules
  assert.equal(res.state.focus.title, 'Refund rules')
  res = await say('Approve it')
  assert.equal(res.pending, true)
  // The CSV sentence arrives instead of "yes": the approval is dropped, not recorded.
  res = await say('plan a feature for Codeplans Platform: let customers export their invoices as CSV')
  assert.equal(res.pending, true)
  assert.equal(res.card.draft, 'spec')
  assert.equal(res.reply, "Here's the draft spec. Yes to save it, Edit to change it. I didn't record the approval of Refund rules — it's still waiting.")
  assert.match(res.spoken, /I didn't record the approval of Refund rules — it's still waiting\.$/)
  assert.equal(fake.writes.length, 0, 'the approval was not recorded')
  // Yes now saves the spec (the most recent proposal on screen), not the approval.
  res = await say('Yes')
  assert.deepEqual(fake.writes.map((w) => w.name), ['create_spec'])
})

test('a pending draft spec dropped by another command is said once too', async () => {
  const { o, fake } = makeOrchestrator([], { tier: 'routed', inference: null })
  let res = await o.handle('plan a feature for Tally: let customers export their invoices as CSV', { modality: 'text' })
  assert.equal(res.pending, true)
  res = await o.handle("what's in flight", { modality: 'text' })
  assert.equal(res.intent, 'in_flight')
  assert.equal(res.pending, false)
  assert.match(res.spoken, /I didn't save the draft spec — nothing was written\.$/)
  assert.equal(fake.writes.length, 0)
})
