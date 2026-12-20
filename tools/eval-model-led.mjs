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
import { ConnectorRegistry, defineTool, defineConnector } from '../libs/infrastructure/connectors/contracts.mjs'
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
console.log(`\nModel-led eval (${mode}): ${passed}/${CASES.length} cases passed${fixtureBanned.length ? ' · plain-language check FAILED' : ' · plain language clean'}`)
process.exit(passed === CASES.length && !fixtureBanned.length ? 0 : 1)
