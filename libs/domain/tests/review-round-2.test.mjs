import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../src/orchestrator.mjs'
import { createCodePlansRegistryConnector } from '../../infrastructure/connectors/codeplans.mjs'
import { createClaudeCodeHarnessConnector } from '../../infrastructure/connectors/claude-code.mjs'
import { ConnectorRegistry } from '../../infrastructure/connectors/contracts.mjs'
import { loadRitualsFromDir } from '../../infrastructure/rituals.mjs'
import { CLOUD_CAPABILITIES } from '../../infrastructure/inference/cloud.mjs'
import { MODEL_LED_SYSTEM_PROMPT, PLAIN_LANGUAGE_BANNED, findBannedWords, runModelLedTurn } from '../src/model-led.mjs'
import { draftPlan, draftSpec, parseFeatureRequest, reviseSpecDraft } from '../src/feature-draft.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../../..')
const RITUALS = loadRitualsFromDir(path.resolve(ROOT, 'rituals'))

/**
 * A three-item queue: item 1 is blocking but Alex can only comment on it
 * (canDecide false), items 2 and 3 are decidable. The why tags are the raw
 * CodePlans reason tags.
 */
function threeItemQueue() {
  const rows = [
    {
      subjectType: 'spec', subjectId: 's1', title: 'API Gateway v2 contract', product: 'Tally', section: 'blocking', verb: 'Review',
      reviewId: 'r-s1', version: 2, canDecide: false, canRatify: false, effort: 'small',
      why: ['last required reviewer', 'overdue', 'work in flight', 'waiting 9 days'],
      headline: 'API Gateway v2 contract spec needs your review; it is blocking.',
      sections: ['Summary', 'Routes'], diff: { fromVersion: 1, toVersion: 2, changed: ['Routes'] },
    },
    {
      subjectType: 'spec', subjectId: 's2', title: 'Refund rules', product: 'Tally', section: 'requested', verb: 'Review',
      reviewId: 'r-s2', version: 1, canDecide: true, canRatify: false, effort: 'small', why: ['required', 'due within 3 days'],
      headline: 'Refund rules spec needs your review.', sections: ['Summary'],
    },
    {
      subjectType: 'code_plan', subjectId: 'p3', title: 'Usage metering pipeline', product: 'Tally', section: 'requested', verb: 'Review',
      reviewId: 'r-p3', version: 1, canDecide: true, canRatify: false, effort: 'medium', why: ['blocks 2 plans and tasks', 'already delivered'],
      headline: 'Usage metering pipeline plan needs your review.',
      tasks: [{ title: 'Meter usage', status: 'not_started' }, { title: 'Rollup job', status: 'not_started' }],
    },
  ]
  const summary = {
    total: 3,
    totals: { spec: 2, code_plan: 1 },
    sections: ['blocking', 'requested'].map((section) => ({ section, count: rows.filter((r) => r.section === section).length })),
    suggestedPass: ['blocking', 'requested'].map((section) => ({ section, count: rows.filter((r) => r.section === section).length })),
    next: rows,
  }
  const calls = []
  const writes = []
  const callTool = async (name, args = {}) => {
    calls.push({ name, args })
    if (name === 'get_review_queue') {
      if (args.section) return { items: rows.filter((r) => r.section === args.section), total: rows.filter((r) => r.section === args.section).length }
      return summary
    }
    if (name === 'get_my_work') return { needsYou: [], inFlight: { taskGroups: [], plans: [], specs: [] }, watching: [], checkedAt: '2026-12-20T08:00:00.000Z' }
    if (name === 'get_spec') {
      const r = rows.find((x) => x.subjectId === args.id)
      return { id: r.subjectId, title: r.title, version: r.version, status: 'in_review', body: '## Summary\n\nPlain words.', productName: r.product }
    }
    if (name === 'get_code_plan') {
      const r = rows.find((x) => x.subjectId === args.id)
      return { id: r.subjectId, title: r.title, status: 'draft', revision: r.version, description: 'Meters usage.', tasks: r.tasks || [] }
    }
    if (name === 'get_review') {
      const r = rows.find((x) => x.subjectId === args.subjectId)
      return { current: { id: r?.reviewId || null, subjectVersion: r?.version || 1, state: 'open' }, viewer: { canDecide: Boolean(r?.canDecide), canRatify: Boolean(r?.canRatify) } }
    }
    if (name === 'diff_spec') {
      const r = rows.find((x) => x.subjectId === args.id)
      const d = r?.diff || { fromVersion: 1, toVersion: r?.version || 1, changed: [] }
      return { specId: args.id, title: r?.title || '', fromVersion: d.fromVersion, toVersion: d.toVersion, sections: (r?.sections || []).map((h) => ({ heading: h, change: d.changed.includes(h) ? 'changed' : 'unchanged' })), hunks: [] }
    }
    if (name === 'get_spec_outline') {
      const r = rows.find((x) => x.subjectId === args.id)
      return { id: args.id, title: r?.title || '', sections: (r?.sections || ['Summary']).map((h) => ({ heading: h, slug: h.toLowerCase().replace(/\s+/g, '-') })) }
    }
    if (name === 'list_comments') return []
    if (name === 'list_products') return [{ id: 'prod-tally', name: 'Tally', slug: 'tally' }, { id: 'prod-fieldkit', name: 'Fieldkit', slug: 'fieldkit' }]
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

function scriptedProvider(responses = [], { id = 'nexus', model = 'scripted-model' } = {}) {
  const seen = []
  const queue = [...responses]
  return {
    id,
    model,
    capabilities: CLOUD_CAPABILITIES,
    seen,
    async chatWithTools(req) {
      seen.push(req)
      return queue.shift() || { content: 'ok', toolCalls: [], model, stopReason: 'end_turn' }
    },
  }
}

function makeOrchestrator(provider = scriptedProvider(), { harness = true } = {}) {
  const fake = threeItemQueue()
  const harnessCalls = []
  const connectorsList = [createCodePlansRegistryConnector({ client: { callTool: fake.callTool }, writeClient: { callTool: fake.callTool } })]
  if (harness) {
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
    connectorsList.push(createClaudeCodeHarnessConnector({ adapter, cwd: '/repo/tally' }))
  }
  const connectors = new ConnectorRegistry({ connectors: connectorsList })
  const o = new Orchestrator({ client: { callTool: fake.callTool }, user: { name: 'Alex' }, inference: provider, connectors, tier: 'model-led', rituals: RITUALS })
  return { o, fake, provider, harnessCalls }
}

// ---------- fix 1: planning during a review pass ----------

test('feature drafts: parse the request, title it, and build spec + plan drafts', () => {
  const parsed = parseFeatureRequest('for Codeplans Platform: let customers export their invoices as CSV')
  assert.equal(parsed.productName, 'Codeplans Platform')
  assert.equal(parsed.feature, 'let customers export their invoices as CSV')
  assert.equal(parsed.title, 'Export invoices as CSV')
  assert.equal(parseFeatureRequest('export invoices as CSV').productName, null)

  const spec = draftSpec({ title: parsed.title, feature: parsed.feature, productName: 'Tally' })
  assert.equal(spec.goal, 'Customers can export their invoices as CSV.')
  assert.match(spec.body, /## Goal\n\nCustomers can export their invoices as CSV\./)
  assert.match(spec.body, /## In scope\n\n- The change needed for this in Tally, end to end/)
  assert.match(spec.body, /## Out of scope\n\n- Anything not described here/)
  assert.match(spec.body, /## Done when\n\n- Customers can export their invoices as CSV, and it is covered by tests/)
  const edited = reviseSpecDraft(spec, 'add a date range filter')
  assert.match(edited.body, /- Add a date range filter\./)
  assert.equal(edited.goal, spec.goal)

  const plan = draftPlan({ title: parsed.title, feature: parsed.feature, productName: 'Tally' })
  assert.equal(plan.tasks.length, 4)
  assert.equal(plan.tasks[0].title, 'Add the entry point for export invoices as CSV')
  assert.match(plan.description, /Implements the "Export invoices as CSV" spec: Customers can export their invoices as CSV\./)
})

test('mid-pass plan request pauses the review pass, drafts the spec → plan → hand-off, and resumes at item 1', async () => {
  const { o, fake, harnessCalls } = makeOrchestrator()
  const say = (text) => o.handle(text, { modality: 'text' })

  // Opening brief: item 1 is blocking but Alex can only comment on it.
  let res = await say('Start the queue walkthrough')
  assert.equal(res.intent, 'start_ritual')
  assert.match(res.spoken, /1 waiting on your comment/)
  assert.equal(/Needs your decision:/.test(res.spoken), false, 'never "Needs your decision" for an item Alex cannot decide')
  assert.match(res.spoken, /Waiting on your comment \(you can comment on this one but not approve\): "API Gateway v2 contract"\./)
  assert.match(res.spoken, /Suggested order: 1\. API Gateway v2 contract spec needs your review; it is blocking\. \(waiting on your comment\)/)
  res = await say('Yes')
  assert.equal(res.state.walkthrough.phase, 'item')
  assert.equal(res.state.walkthrough.cursor, 0)
  assert.equal(res.card.sectionLabel, 'Waiting on your comment')
  assert.equal(res.card.canDecide, false)
  assert.equal(res.card.notice, 'You can comment on this one but not approve it.')
  assert.match(res.spoken, /You can comment on this one but not approve it\./)
  assert.deepEqual(res.card.why, [
    'Your decision is the last one it needs',
    "It's past its review date",
    'Code is already being built against it',
    "It's been waiting 9 days",
  ])

  // Asking to approve an item Alex cannot decide is refused, not staged.
  res = await say('Approve it')
  assert.equal(res.intent, 'decide')
  assert.equal(res.pending, false)
  assert.match(res.spoken, /You can comment on "API Gateway v2 contract" but not approve it/)

  // A plan request mid-pass pauses the review pass and goes straight to the DRAFT spec card.
  res = await say('plan a feature for Codeplans Platform: let customers export their invoices as CSV')
  assert.equal(res.intent, 'start_ritual')
  assert.equal(res.state.ritual.id, 'plan-a-feature')
  assert.equal(res.state.walkthrough, null, 'the review pass is paused, not running')
  assert.equal(res.state.pausedWalkthrough.label, 'Review pass paused · item 1 of 3')
  assert.equal(res.state.pausedWalkthrough.cursor, 0)
  assert.equal(res.state.pausedWalkthrough.total, 3)
  assert.equal(res.pending, true)
  assert.equal(res.card.type, 'confirm')
  assert.equal(res.card.draft, 'spec')
  assert.deepEqual(res.card.items.map((i) => i.label), ['Goal', 'In scope', 'Out of scope', 'Done when'])
  assert.deepEqual(res.card.actions, ['Yes', 'Edit', 'Not now'])
  assert.equal(/Review pass paused at item/.test(res.spoken), false, 'the paused note lives in the header, not the reply')
  assert.match(res.spoken, /^Confirm: create the spec "Export invoices as CSV" \(version 1, draft\) in Tally\./)
  assert.match(res.spoken, /Goal: Customers can export their invoices as CSV\./)
  assert.match(res.spoken, /Calvin will save this in CodePlans as you, marked as done by Calvin\./)
  assert.equal(/API key|agent-recorded/.test(res.spoken), false, 'plain confirmation words')
  assert.equal(res.reply, "Here's the draft spec. Yes to save it, Edit to change it.", 'one short reply line; the card carries the read-back')
  assert.equal(res.offers.length, 0, 'the paused review pass never appends its question')
  assert.ok(res.suggestions.includes('Resume review pass'), 'resuming is offered as a chip')
  assert.equal(/Back to .*\?/.test(res.spoken), false)
  assert.equal(fake.writes.length, 0, 'nothing written before yes')

  // Edit changes the draft and re-reads it back; nothing written.
  res = await say('Edit')
  assert.equal(res.intent, 'edit_draft')
  assert.equal(res.pending, true)
  assert.match(res.spoken, /Tell me what to change/)
  res = await say('add a date range filter')
  assert.equal(res.intent, 'edit_draft')
  assert.equal(res.pending, true)
  assert.equal(res.card.draft, 'spec')
  assert.match(res.spoken, /In scope: .*Add a date range filter\./)
  assert.equal(fake.writes.length, 0)

  // Yes creates the spec with the write key, then the DRAFT code plan card follows.
  res = await say('Yes')
  assert.equal(res.intent, 'confirm')
  assert.equal(fake.writes.length, 1)
  assert.equal(fake.writes[0].name, 'create_spec')
  assert.equal(fake.writes[0].args.productId, 'prod-tally')
  assert.equal(fake.writes[0].args.title, 'Export invoices as CSV')
  assert.equal(fake.writes[0].args.specType, 'feature')
  assert.match(fake.writes[0].args.body, /## Goal\n\nCustomers can export their invoices as CSV\./)
  assert.match(fake.writes[0].args.body, /- Add a date range filter\./)
  assert.equal(res.pending, true)
  assert.equal(res.card.draft, 'plan')
  assert.equal(res.card.actions[0], 'Yes')
  assert.match(res.spoken, /^Saved the spec "Export invoices as CSV" \(version 1, draft\) in Tally\. Confirm: create the code plan "Export invoices as CSV" in Tally with 4 tasks:/, 'speech reads the full read-back')
  assert.equal(res.reply, "Saved the spec \"Export invoices as CSV\" (version 1, draft) in Tally. Here's the draft plan. Yes to save it, Edit to change it.", 'the thread shows the short line')
  assert.match(res.confirmationDone, /^Saved the spec at \d{2}:\d{2}\.$/)
  assert.equal(fake.writes.filter((w) => w.name === 'create_code_plan').length, 0, 'the plan is not created before its own yes')

  // Yes creates the plan and its tasks, then the hand-off draft.
  res = await say('Yes')
  assert.equal(res.intent, 'confirm')
  assert.equal(fake.writes.filter((w) => w.name === 'create_code_plan').length, 1)
  assert.equal(fake.writes.filter((w) => w.name === 'create_task').length, 4)
  assert.equal(fake.writes.find((w) => w.name === 'create_code_plan').args.type, 'feature')
  assert.equal(res.pending, true)
  assert.equal(res.card.draft, 'handoff')
  assert.deepEqual(res.card.items.map((i) => i.label), ['Spec', 'Code plan', 'Coding session'])
  assert.match(res.spoken, /^Saved the plan \(4 tasks\)\. Confirm: hand off "Export invoices as CSV" to Claude Code/, 'speech reads the full read-back')
  assert.equal(res.reply, "Saved the plan (4 tasks). Here's the hand-off. Yes to hand it off, or Not now.")
  assert.match(res.confirmationDone, /^Saved the plan \(4 tasks\) at \d{2}:\d{2}\.$/)
  assert.equal(harnessCalls.length, 0, 'nothing handed off before yes')
  assert.equal(o.ctx.ritual.completed, true, 'the Build a feature ritual is complete')

  // Yes hands off to Claude Code.
  res = await say('Yes')
  assert.equal(res.intent, 'confirm')
  assert.equal(harnessCalls.length, 1)
  assert.match(harnessCalls[0].prompt, /^Work on: Export invoices as CSV\. Read the spec "Export invoices as CSV"/)
  assert.equal(res.spoken, 'Handed off. Claude Code is working on Export invoices as CSV.')
  assert.match(res.confirmationDone, /^Handed off to Claude Code at \d{2}:\d{2}\.$/)
  assert.equal(res.pending, false)
  assert.equal(res.offers.some((o) => o.intent === 'save_ritual'), false, 'no "save as a ritual?" right after the hand-off')
  assert.ok(res.suggestions.includes('Resume review pass'))

  // Resume review pass returns to item 1 with its cursor and card intact.
  res = await say('Resume review pass')
  assert.equal(res.intent, 'walkthrough_resume')
  assert.equal(res.state.ritual.id, 'queue-walkthrough')
  assert.equal(res.state.pausedWalkthrough, null)
  assert.equal(res.state.walkthrough.phase, 'item')
  assert.equal(res.state.walkthrough.cursor, 0)
  assert.equal(res.state.focus.title, 'API Gateway v2 contract')
  assert.equal(res.card.type, 'review_item')
  assert.equal(res.card.index, 0)
  assert.match(res.spoken, /^Review pass resumed\. Item 1 of 3\. API Gateway v2 contract/)
})

test('a DRAFT spec card can be turned down with "Not now": nothing is written and the ritual stops', async () => {
  const { o, fake } = makeOrchestrator()
  let res = await o.handle('plan a feature for Tally: let users export invoices as CSV', { modality: 'text' })
  assert.equal(res.pending, true)
  assert.equal(res.card.draft, 'spec')
  res = await o.handle('Not now', { modality: 'text' })
  assert.equal(res.intent, 'cancel')
  assert.equal(res.pending, false)
  assert.match(res.spoken, /^Cancelled\. Nothing was recorded\./)
  assert.equal(fake.writes.length, 0)
  assert.equal(o.ctx.ritual, null)
})

test('a feature request with no idea asks what people should be able to do, then drafts', async () => {
  const { o } = makeOrchestrator()
  let res = await o.handle('plan a feature', { modality: 'text' })
  assert.equal(res.intent, 'start_ritual')
  assert.match(res.spoken, /What should people be able to do\?/)
  assert.equal(res.pending, false)
  res = await o.handle('let customers export their invoices as CSV', { modality: 'text' })
  assert.equal(res.intent, 'start_ritual')
  assert.equal(res.pending, true)
  assert.equal(res.card.draft, 'spec')
  assert.equal(res.card.title, 'Spec: Export invoices as CSV')
})

// ---------- fix 2: don't offer decisions the user can't make ----------

test('canDecide false: no Approve or Request changes, "Waiting on your comment" everywhere, comment still works', async () => {
  const { o, fake } = makeOrchestrator()
  let res = await o.handle('Start a review pass', { modality: 'text' })
  assert.equal(res.state.walkthrough.phase, 'item')
  assert.equal(res.state.focus.title, 'API Gateway v2 contract')
  assert.equal(res.card.canDecide, false)
  assert.equal(res.card.sectionLabel, 'Waiting on your comment')
  assert.equal(res.state.walkthrough.agenda[0].sectionLabel, 'Waiting on your comment')
  assert.equal(res.state.walkthrough.agenda[1].sectionLabel, 'Asked by someone')

  // The model-led tier is told not to offer a decision, and a proposal is refused.
  res = await o.handle('Request changes on it', { modality: 'text' })
  assert.equal(res.pending, false)
  assert.match(res.spoken, /but not approve it/)

  // Commenting is still offered and works through the gate.
  res = await o.handle('Comment on it saying can we keep /v1 for a year?', { modality: 'text' })
  assert.equal(res.intent, 'decide')
  assert.equal(res.pending, true)
  res = await o.handle('Yes', { modality: 'text' })
  assert.equal(res.intent, 'confirm')
  assert.equal(fake.writes[0].name, 'decide_review')
  assert.equal(fake.writes[0].args.decision, 'commented')
  assert.equal(fake.writes[0].args.note, 'can we keep /v1 for a year?')
})

// ---------- fix 5: model-led prompt hygiene + context ----------

test('model-led prompt: writes are stated, plain-language words are banned, and fixtures never say them', () => {
  for (const word of ['catch-up', 'triage', 'last required reviewer', 'write-scoped key', 'ratify']) {
    assert.ok(PLAIN_LANGUAGE_BANNED.includes(word))
    assert.ok(MODEL_LED_SYSTEM_PROMPT.toLowerCase().includes(word), `the do-not-say list names "${word}"`)
  }
  assert.match(MODEL_LED_SYSTEM_PROMPT, /never tell the user their key is read-only/)
  assert.match(MODEL_LED_SYSTEM_PROMPT, /Never say these words in a reply/)
  assert.deepEqual(findBannedWords('Here is what is new since you last looked.'), [])
  assert.deepEqual(findBannedWords('The catch-up list: triage, last required reviewer, write-scoped key, ratify'), ['catch-up', 'triage', 'last required reviewer', 'write-scoped key', 'ratify'])
  // Every recorded model-led fixture reply (Claude + Fireworks/Nexus) is clean.
  for (const file of ['eval-model-led-fixtures.json', 'eval-model-led-fixtures.nexus.json']) {
    const p = path.join(ROOT, 'tools', file)
    if (!fs.existsSync(p)) continue
    const fixtures = JSON.parse(fs.readFileSync(p, 'utf8'))
    for (const [id, rounds] of Object.entries(fixtures)) {
      for (const round of Array.isArray(rounds) ? rounds : []) {
        assert.deepEqual(findBannedWords(round?.content || ''), [], `${file} ${id} says a banned word`)
      }
    }
  }
})

test('model-led context: writes are available, and "tell me more" after the opening brief sees the queue and the item in focus', async () => {
  const provider = scriptedProvider([
    { content: '', toolCalls: [{ id: 't1', name: 'diff_spec', args: { id: 's1' } }], stopReason: 'tool_use' },
    { content: 'Since v1, the Routes section changed: every route moves under /v2.', toolCalls: [], stopReason: 'end_turn' },
  ])
  const { o } = makeOrchestrator(provider)
  let res = await o.handle('Start the queue walkthrough', { modality: 'text' })
  assert.equal(res.state.walkthrough.phase, 'brief')
  res = await o.handle('tell me more', { modality: 'text' })
  assert.equal(res.intent, 'model_led')
  assert.match(res.spoken, /Routes section changed/)
  const dynamic = provider.seen[0].system.dynamic
  assert.match(dynamic, /ACTIVE RITUAL — "Review pass"/)
  assert.match(dynamic, /phase brief/)
  assert.match(dynamic, /What the user was just shown: What's waiting for review has 3 items/)
  assert.match(dynamic, /The item in focus: "API Gateway v2 contract" — spec \(id s1\)/)
  assert.match(dynamic, /The user can comment on it but not approve it\./)
  assert.match(dynamic, /WRITES — the user's spec registry \(CodePlans\) key can write\./)
  assert.match(dynamic, /Never tell the user their key is read-only/)
  // The item's segment carries the walkthrough item context instead.
  await o.handle('Start with the first one', { modality: 'text' })
  await o.handle('Summarise the changes for me', { modality: 'text' })
  const itemDynamic = provider.seen.at(-1).system.dynamic
  assert.match(itemDynamic, /QUEUE WALKTHROUGH/)
  assert.match(itemDynamic, /Can the user decide this item\? NO/)
})

test('model-led cost per reply: usage and cost are summed across tool rounds and returned on the turn', async () => {
  const provider = scriptedProvider(
    [
      { content: '', toolCalls: [{ id: 't1', name: 'get_review_queue', args: {} }], stopReason: 'tool_use', usage: { input_tokens: 1200, output_tokens: 40, cost: 0.002 }, model: 'deepseek-v4p1-flash-1214' },
      { content: 'One item is waiting on your comment.', toolCalls: [], stopReason: 'end_turn', usage: { input_tokens: 1500, output_tokens: 30, cost: 0.003 }, model: 'deepseek-v4p1-flash-1214' },
    ],
    { id: 'nexus', model: 'auto' },
  )
  const { o } = makeOrchestrator(provider)
  const res = await o.handle('What is waiting for review?', { modality: 'text' })
  assert.equal(res.intent, 'model_led')
  assert.equal(res.inference.model, 'deepseek-v4p1-flash-1214')
  assert.equal(res.inference.provider, 'nexus')
  assert.equal(res.inference.costUsd, 0.005)
  assert.deepEqual(res.inference.usage, { input: 2700, cacheWrite: 0, cacheRead: 0, output: 70, costUsd: 0.005 })

  // Without a provider-reported cost, the shared price table is used.
  const priced = await runModelLedTurn({
    provider: scriptedProvider([{ content: 'Hi.', toolCalls: [], usage: { input_tokens: 1_000_000, output_tokens: 0 } }], { id: 'anthropic', model: 'claude-sonnet-5-5' }),
    tools: [],
    messages: [{ role: 'user', content: 'hi' }],
    callTool: async () => ({}),
  })
  assert.equal(priced.usage.costUsd, 2.0)
})
