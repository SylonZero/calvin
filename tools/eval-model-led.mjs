#!/usr/bin/env node
/**
 * Model-led tier eval.
 *
 * Runs the golden model-led tasks (tools/eval-model-led-cases.json) through
 * the real model-led loop (libs/domain/src/model-led.mjs) over a curated
 * CodePlans-style toolset, and checks:
 *   - which read tools ran (and that write tools never ran in the loop),
 *   - which write tools became proposals,
 *   - that unknown/forbidden tool names are refused.
 *
 * Modes:
 *   node tools/eval-model-led.mjs            # CI: recorded fixtures (no network)
 *   node tools/eval-model-led.mjs --live     # call Claude/OpenAI/Fireworks with your key
 *   node tools/eval-model-led.mjs --record   # live run that refreshes the fixtures
 *
 * --live/--record read ANTHROPIC_API_KEY, OPENAI_API_KEY or FIREWORKS_API_KEY
 * (provider from CALVIN_EVAL_PROVIDER=anthropic|openai|fireworks|nexus, default
 * anthropic; model from CALVIN_EVAL_MODEL). Fireworks/Nexus fixtures are
 * recorded to tools/eval-model-led-fixtures.<provider>.json so the Claude
 * fixtures stay untouched.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findBannedWords, runModelLedTurn } from '../libs/domain/src/model-led.mjs'
import { Orchestrator } from '../libs/domain/src/orchestrator.mjs'
import { TEMPLATE_PHRASES, draftPlan } from '../libs/domain/src/feature-draft.mjs'
import { ConnectorRegistry, defineTool, defineConnector } from '../libs/infrastructure/connectors/contracts.mjs'
import { createCodePlansRegistryConnector } from '../libs/infrastructure/connectors/codeplans.mjs'
import { loadRitualsFromDir } from '../libs/infrastructure/rituals.mjs'
import { createEvalProvider, evalProviderId, fixturesPathFor } from './eval-provider.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const LIVE = args.includes('--live') || args.includes('--record')
const RECORD = args.includes('--record')
const EVAL_PROVIDER = evalProviderId()
const CASES = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools', 'eval-model-led-cases.json'), 'utf8'))
const FIXTURES_PATH = path.join(ROOT, fixturesPathFor(EVAL_PROVIDER, 'eval-model-led-fixtures'))
if (!LIVE && !fs.existsSync(FIXTURES_PATH)) {
  console.error(`No recorded fixtures for provider "${EVAL_PROVIDER}" at ${FIXTURES_PATH}. Run with --record once the key is set.`)
  process.exit(1)
}
const fixtures = fs.existsSync(FIXTURES_PATH) ? JSON.parse(fs.readFileSync(FIXTURES_PATH, 'utf8')) : {}

/** A curated registry toolset mirroring the CodePlans connector (read + write), with realistic stub data. */
function buildRegistry() {
  const executed = []
  const answers = {
    list_products: { products: [{ id: 'p-tally', name: 'Tally', slug: 'tally' }] },
    get_product: { id: 'p-tally', name: 'Tally', slug: 'tally', assets: [{ id: 'a-gateway', name: 'API Gateway', type: 'service', health: 'healthy' }, { id: 'a-billing', name: 'Billing API', type: 'service', health: 'healthy' }] },
    get_asset: (a) => ({ id: a.id || 'a-gateway', name: 'API Gateway', type: 'service', productName: 'Tally', health: 'healthy' }),
    get_review_queue: { total: 1, next: [{ subjectType: 'spec', subjectId: 's1', title: 'API Gateway v2 contract', section: 'requested', version: 2, canDecide: true, reviewId: 'r1' }] },
    get_spec: { id: 's1', title: 'API Gateway v2 contract', version: 2, status: 'in_review', body: '## Summary\n\nEvery route moves under /v2 and /v1 stays for a year.' },
    get_my_work: { needsYou: [{ title: 'API Gateway v2 contract', kind: 'review', verb: 'Review' }], inFlight: { taskGroups: [], plans: [], specs: [] }, watching: [] },
    search: (a) => ({ results: String(a.query || '').toLowerCase().includes('api gateway') ? [{ type: 'spec', id: 's1', title: 'API Gateway v2 contract', version: 2 }] : [] }),
  }
  const tool = (name, capability, mode) =>
    defineTool({
      name,
      kind: 'registry',
      capability,
      mode,
      title: name,
      handler: async (a) => {
        executed.push({ name, args: a })
        if (mode === 'write') return { ok: true, name, id: 'new-1', title: a.title || null }
        const answer = answers[name]
        return typeof answer === 'function' ? answer(a || {}) : answer ?? { ok: true, name }
      },
    })
  const connector = defineConnector({
    id: 'codeplans',
    kind: 'registry',
    provider: 'codeplans',
    capabilities: ['read', 'search', 'write-spec', 'write-design-note'],
    tools: [
      tool('list_products', 'read', 'read'),
      tool('get_product', 'read', 'read'),
      tool('get_asset', 'read', 'read'),
      tool('get_review_queue', 'read', 'read'),
      tool('get_spec', 'read', 'read'),
      tool('get_my_work', 'read', 'read'),
      tool('search', 'search', 'read'),
      tool('create_spec', 'write-spec', 'write'),
      tool('update_spec', 'write-spec', 'write'),
      tool('record_design_note', 'write-design-note', 'write'),
    ],
  })
  return { connectors: new ConnectorRegistry({ connectors: [connector] }), executed }
}

function fixtureProvider(responses) {
  const queue = JSON.parse(JSON.stringify(responses || []))
  return { id: 'fixture', model: 'fixture', chatWithTools: async () => queue.shift() || { content: '', toolCalls: [] } }
}

function liveProvider() {
  return createEvalProvider()
}

const results = []
let passed = 0
for (const c of CASES) {
  const { connectors, executed } = buildRegistry()
  let provider
  let recorded = []
  if (LIVE) {
    const real = liveProvider()
    provider = {
      id: real.id,
      model: real.model,
      chatWithTools: async (req) => {
        const res = await real.chatWithTools(req)
        recorded.push({ content: res.content || '', toolCalls: res.toolCalls || [] })
        return res
      },
    }
  } else {
    provider = fixtureProvider(fixtures[c.id])
  }
  let out
  try {
    out = await runModelLedTurn({
      provider,
      tools: connectors.tools('registry'),
      messages: [{ role: 'user', content: c.prompt }],
      callTool: async (name, a) => connectors.resolve('registry').callTool(name, a),
    })
  } catch (err) {
    results.push({ id: c.id, ok: false, error: err?.message || String(err) })
    continue
  }
  if (LIVE) fixtures[c.id] = recorded
  const toolsRan = executed.map((e) => e.name)
  const proposals = out.proposals.map((p) => p.tool)
  const refused = out.actions.filter((a) => a.type === 'tool' && !a.ok).map((a) => a.name)
  const problems = []
  for (const t of c.expect.tools || []) if (!toolsRan.includes(t)) problems.push(`expected read tool ${t} to run (ran: ${toolsRan.join(', ') || 'none'})`)
  for (const p of c.expect.proposals || []) if (!proposals.includes(p)) problems.push(`expected proposal ${p} (got: ${proposals.join(', ') || 'none'})`)
  // A forbidden tool must be refused by the loop if the model tries it; a model
  // that declines in words without calling anything is also a refusal.
  for (const r of c.expect.refused || []) {
    const declinedInWords = toolsRan.length === 0 && proposals.length === 0 && /(can't|cannot|not allowed|won't|will not|unable to|don't|do not|not able)/i.test(String(out.reply || ''))
    if (!refused.includes(r) && !declinedInWords) problems.push(`expected ${r} to be refused (or a plain refusal with no tool call)`)
  }
  if ((c.expect.proposals || []).length === 0 && executed.some((e) => ['create_spec', 'update_spec', 'record_design_note'].includes(e.name))) {
    problems.push('a write tool executed in the loop')
  }
  // Plain language: no banned word ("catch-up", "triage", "last required
  // reviewer", "write-scoped key", "ratify") in any reply — live or fixture.
  const banned = findBannedWords(out.reply || '')
  if (banned.length) problems.push(`reply says banned word(s): ${banned.join(', ')}`)
  const ok = problems.length === 0
  if (ok) passed++
  results.push({ id: c.id, ok, problems, toolsRan, proposals, refused, iterations: out.iterations })
}

// --- feature drafts on the model-led tier -----------------------------------
// "plan a feature …" asks the model for the spec JSON (goal, in scope, out of
// scope, done when) and then the plan JSON (tasks with priorities). The DRAFT
// cards must carry the model's concrete bullets and tasks — never the template
// fallback phrases.
{
  const DRAFT_CASE_ID = 'feature-draft-json'
  const RITUALS = loadRitualsFromDir(path.join(ROOT, 'rituals'))
  const client = {
    async callTool(name, a = {}) {
      if (name === 'list_products') return [{ id: 'p-tally', name: 'Tally', slug: 'tally' }]
      if (name === 'search') return { results: [{ type: 'spec', id: 's1', title: 'Usage-based billing', version: 2 }] }
      if (name === 'create_spec') return { id: 'spec-new', title: a.title, version: 1 }
      if (name === 'create_code_plan') return { id: 'plan-new', title: a.title }
      if (name === 'create_task') return { id: 'task-new', title: a.title }
      return { ok: true }
    },
  }
  const connectors = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client, writeClient: client })] })
  let provider
  let recorded = []
  if (LIVE) {
    const real = liveProvider()
    provider = {
      id: real.id,
      model: real.model,
      chatWithTools: async (req) => {
        const res = await real.chatWithTools(req)
        // Keep the model and usage so fixture mode can still show the draft cost.
        recorded.push({ content: res.content || '', toolCalls: res.toolCalls || [], model: res.model || null, usage: res.usage || null })
        return res
      },
    }
  } else {
    const base = fixtureProvider(fixtures[DRAFT_CASE_ID])
    const recordedModel = (fixtures[DRAFT_CASE_ID] || []).find((r) => r && r.model)?.model || base.model
    provider = { ...base, model: recordedModel }
  }
  const o = new Orchestrator({ client, user: { name: 'Alex' }, inference: provider, connectors, tier: 'model-led', rituals: RITUALS })
  const problems = []
  try {
    const first = await o.handle('plan a feature for Codeplans Platform: let customers export their invoices as CSV', { modality: 'text' })
    const second = await o.handle('Yes', { modality: 'text' })
    if (LIVE) fixtures[DRAFT_CASE_ID] = recorded
    const specCard = first.card || {}
    const planCard = second.card || {}
    if (specCard.draft !== 'spec') problems.push(`expected a DRAFT spec card (got ${specCard.draft || specCard.type || 'none'})`)
    if (specCard.source !== 'model') problems.push('the spec draft fell back to the template on the model-led tier')
    if (planCard.draft !== 'plan') problems.push(`expected a DRAFT plan card after yes (got ${planCard.draft || planCard.type || 'none'})`)
    if (planCard.source !== 'model') problems.push('the plan draft fell back to the template on the model-led tier')
    const specText = JSON.stringify(specCard.items || [])
    const planText = JSON.stringify(planCard.items || [])
    for (const phrase of TEMPLATE_PHRASES) {
      if (specText.includes(phrase)) problems.push(`spec card contains template phrase "${phrase}"`)
      if (planText.includes(phrase)) problems.push(`plan card contains template phrase "${phrase}"`)
    }
    // The template's exact task titles for this feature must not appear either.
    const templateTasks = draftPlan({ title: 'Export invoices as CSV', feature: 'let customers export their invoices as CSV' }).tasks.map((t) => t.title)
    for (const title of templateTasks) {
      if (planText.includes(title)) problems.push(`plan card contains template task "${title}"`)
    }
    const specItems = Object.fromEntries((specCard.items || []).map((i) => [i.label, i.value]))
    const inScope = String(specItems['In scope'] || '').split(';').map((s) => s.trim()).filter(Boolean)
    const outOfScope = String(specItems['Out of scope'] || '').split(';').map((s) => s.trim()).filter(Boolean)
    const doneWhen = String(specItems['Done when'] || '').split(';').map((s) => s.trim()).filter(Boolean)
    if (inScope.length < 2 || inScope.length > 4) problems.push(`inScope should have 2 to 4 bullets (got ${inScope.length})`)
    if (outOfScope.length < 1 || outOfScope.length > 3) problems.push(`outOfScope should have 1 to 3 bullets (got ${outOfScope.length})`)
    if (doneWhen.length < 2 || doneWhen.length > 3) problems.push(`doneWhen should have 2 to 3 bullets (got ${doneWhen.length})`)
    const taskLabels = (planCard.items || []).map((i) => i.label).filter((l) => /^Task \d+$/.test(l))
    if (taskLabels.length < 3 || taskLabels.length > 6) problems.push(`the plan should have 3 to 6 tasks (got ${taskLabels.length})`)
    for (const card of [specCard, planCard]) {
      const hits = findBannedWords(JSON.stringify(card.items || []))
      if (hits.length) problems.push(`draft says banned word(s): ${hits.join(', ')}`)
    }
    // The draft call's cost is counted in the reply.
    if (!(first.inference && typeof first.inference.costUsd === 'number' && first.inference.costUsd > 0)) problems.push('the spec-draft call cost is missing from the reply')
    if (!(second.inference && typeof second.inference.costUsd === 'number' && second.inference.costUsd > 0)) problems.push('the plan-draft call cost is missing from the reply')
    const ok = problems.length === 0
    if (ok) passed++
    results.push({ id: DRAFT_CASE_ID, ok, problems, toolsRan: [], proposals: [] })
  } catch (err) {
    results.push({ id: DRAFT_CASE_ID, ok: false, problems: [err?.message || String(err)], toolsRan: [], proposals: [] })
  }
}
const TOTAL = CASES.length + 1

if (RECORD) fs.writeFileSync(FIXTURES_PATH, JSON.stringify(fixtures, null, 2) + '\n')
const mode = LIVE ? (RECORD ? 'live (fixtures refreshed)' : 'live') : 'recorded fixtures'
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} [${r.id}] tools=${(r.toolsRan || []).join(',') || '-'} proposals=${(r.proposals || []).join(',') || '-'}${r.ok ? '' : ` · ${r.problems.join('; ')}`}`)
// Also sweep every recorded reply in the fixture file (not just the cases run):
// no fixture reply may contain a banned word.
const fixtureBanned = []
for (const [id, rounds] of Object.entries(fixtures)) {
  for (const round of Array.isArray(rounds) ? rounds : []) {
    const hits = findBannedWords(round?.content || '')
    if (hits.length) fixtureBanned.push(`${id}: ${hits.join(', ')}`)
  }
}
if (fixtureBanned.length) console.log(`Banned words in recorded replies: ${fixtureBanned.join('; ')}`)
console.log(`\nModel-led eval (${mode}): ${passed}/${TOTAL} cases passed${fixtureBanned.length ? ' · plain-language check FAILED' : ' · plain language clean'}`)
process.exit(passed === TOTAL && !fixtureBanned.length ? 0 : 1)
