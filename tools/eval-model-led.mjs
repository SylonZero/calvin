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
 *   node tools/eval-model-led.mjs --live     # call Claude/OpenAI with your key
 *   node tools/eval-model-led.mjs --record   # live run that refreshes the fixtures
 *
 * --live/--record read ANTHROPIC_API_KEY or OPENAI_API_KEY (provider from
 * CALVIN_EVAL_PROVIDER=anthropic|openai, default anthropic).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runModelLedTurn } from '../libs/domain/src/model-led.mjs'
import { AnthropicProvider, OpenAiProvider } from '../libs/infrastructure/inference/cloud.mjs'
import { ConnectorRegistry, defineTool, defineConnector } from '../libs/infrastructure/connectors/contracts.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const LIVE = args.includes('--live') || args.includes('--record')
const RECORD = args.includes('--record')
const CASES = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools', 'eval-model-led-cases.json'), 'utf8'))
const FIXTURES_PATH = path.join(ROOT, 'tools', 'eval-model-led-fixtures.json')
const fixtures = JSON.parse(fs.readFileSync(FIXTURES_PATH, 'utf8'))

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
  const which = (process.env.CALVIN_EVAL_PROVIDER || 'anthropic').toLowerCase()
  if (which === 'openai') {
    const key = process.env.OPENAI_API_KEY
    if (!key) throw new Error('OPENAI_API_KEY is not set')
    return new OpenAiProvider({ apiKey: key, model: process.env.CALVIN_EVAL_MODEL || 'gpt-5.2' })
  }
  const key = process.env.ANTHROPIC_API_KEY
  if (!key) throw new Error('ANTHROPIC_API_KEY is not set (or set CALVIN_EVAL_PROVIDER=openai with OPENAI_API_KEY)')
  return new AnthropicProvider({ apiKey: key, model: process.env.CALVIN_EVAL_MODEL || 'claude-sonnet-5-5' })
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
  const ok = problems.length === 0
  if (ok) passed++
  results.push({ id: c.id, ok, problems, toolsRan, proposals, refused, iterations: out.iterations })
}

if (RECORD) fs.writeFileSync(FIXTURES_PATH, JSON.stringify(fixtures, null, 2) + '\n')
const mode = LIVE ? (RECORD ? 'live (fixtures refreshed)' : 'live') : 'recorded fixtures'
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} [${r.id}] tools=${(r.toolsRan || []).join(',') || '-'} proposals=${(r.proposals || []).join(',') || '-'}${r.ok ? '' : ` · ${r.problems.join('; ')}`}`)
console.log(`\nModel-led eval (${mode}): ${passed}/${CASES.length} cases passed`)
process.exit(passed === CASES.length ? 0 : 1)
