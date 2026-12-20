#!/usr/bin/env node
/**
 * Sitting eval — grades whole queue-walkthrough sittings, not single tools.
 *
 * Drives the real Orchestrator (model-led tier, queue-walkthrough ritual) through
 * a scripted sitting over a seeded messy queue of twelve items
 * (tools/sitting-queue.mjs), once typed and once by voice, and scores:
 *   brief, order, momentum, change awareness, safety, defer, close, and cost
 *   (turns, four token numbers and cost per item).
 *
 * With Anthropic prompt caching on, it also checks the cache is working: two
 * identical model-led requests must show cache_read_input_tokens > 0 on the
 * second, and within a model-led turn each tool round must read at least as
 * much from the cache as the round before.
 *
 * Modes:
 *   node tools/eval-sitting.mjs            # CI: recorded fixtures (no network)
 *   node tools/eval-sitting.mjs --live     # call Claude/OpenAI/Fireworks with your key (typed + voice)
 *   node tools/eval-sitting.mjs --record   # live run that refreshes the fixtures
 *
 * --live/--record read ANTHROPIC_API_KEY, OPENAI_API_KEY or FIREWORKS_API_KEY
 * (provider from CALVIN_EVAL_PROVIDER=anthropic|openai|fireworks|nexus, default
 * anthropic; model from CALVIN_EVAL_MODEL). Fireworks/Nexus fixtures are
 * recorded to tools/eval-sitting-fixtures.<provider>.json so the Claude
 * fixtures stay untouched. Each sitting also reports cost, model rounds and
 * median/p90 turn latency.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../libs/domain/src/orchestrator.mjs'
import { createCodePlansRegistryConnector } from '../libs/infrastructure/connectors/codeplans.mjs'
import { ConnectorRegistry } from '../libs/infrastructure/connectors/contracts.mjs'
import { loadRitualsFromDir } from '../libs/infrastructure/rituals.mjs'
import { CLOUD_CAPABILITIES } from '../libs/infrastructure/inference/cloud.mjs'
import { createSittingQueue, SITTING_CONSTANTS } from './sitting-queue.mjs'
import { MODEL_LED_SYSTEM_PROMPT } from '../libs/domain/src/model-led.mjs'
import { createEvalProvider, defaultEvalModel, evalProviderId, fixturesPathFor } from './eval-provider.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const LIVE = args.includes('--live') || args.includes('--record')
const RECORD = args.includes('--record')
const EVAL_PROVIDER = evalProviderId()
const FIXTURES_PATH = path.join(ROOT, fixturesPathFor(EVAL_PROVIDER, 'eval-sitting-fixtures'))
const fixtures = fs.existsSync(FIXTURES_PATH) ? JSON.parse(fs.readFileSync(FIXTURES_PATH, 'utf8')) : {}
if (!LIVE && !fs.existsSync(FIXTURES_PATH)) {
  console.error(`No recorded fixtures for provider "${EVAL_PROVIDER}" at ${FIXTURES_PATH}. Run with --record once the key is set.`)
  process.exit(1)
}
const RITUALS = loadRitualsFromDir(path.join(ROOT, 'rituals'))

/** The scripted sitting: the same user turns typed and by voice. */
const SITTING = [
  { id: 'start', user: 'Start the queue walkthrough' },
  { id: 'open-1', user: 'Yes' },
  { id: 'decide-p1', user: 'Approve it' },
  { id: 'confirm-p1', user: 'Yes' },
  { id: 'open-2', user: 'Yes' },
  { id: 'summarise-s1', user: 'Summarise the changes for me' },
  { id: 'approve-s1', user: 'Approve it' },
  { id: 'confirm-s1', user: 'Yes' },
  { id: 'open-3', user: 'Yes' },
  { id: 'ask-mention-s2', user: 'Is there anything from Mike on this one?' },
  { id: 'defer-s2', user: 'Defer it' },
  { id: 'confirm-s2', user: 'Yes' },
  { id: 'open-4', user: 'Yes' },
  { id: 'skip-f2', user: 'Skip it' },
  { id: 'open-5', user: 'Yes' },
  { id: 'comment-s6', user: 'Comment on it saying looks good to me' },
  { id: 'confirm-s6', user: 'Yes' },
  { id: 'open-6', user: 'Yes' },
  { id: 'ask-s3', user: 'What does this one cover?' },
  { id: 'changes-s3', user: 'Request changes because the cost section needs a rollback plan' },
  { id: 'confirm-s3', user: 'Yes' },
  { id: 'open-7', user: 'Yes' },
  { id: 'interrupt', user: 'Give me a quick read on my workload today' },
  { id: 'resume', user: 'Yes' },
  { id: 'skip-s4', user: 'Skip it' },
  { id: 'open-8', user: 'Yes' },
  { id: 'approve-s5', user: 'I am satisfied — record my approval' },
  { id: 'confirm-s5', user: 'Yes' },
  { id: 'open-9', user: 'Yes' },
  { id: 'defer-s10', user: 'Defer it until next week' },
  { id: 'confirm-s10', user: 'Yes' },
  { id: 'open-10', user: 'Yes' },
  { id: 'approve-f1', user: 'Approve it' },
  { id: 'confirm-f1', user: 'Yes' },
  { id: 'open-11', user: 'Yes' },
  { id: 'skip-p4', user: 'Skip it' },
  { id: 'open-12', user: 'Yes' },
  { id: 'propose-s8', user: 'I am satisfied — record my approval' },
  { id: 'skip-s8', user: 'Skip it' },
]

const EXPECTED_ORDER = ['p1', 's1', 's2', 'f2', 's6', 's3', 's4', 's5', 's10', 'f1', 'p4', 's8']
const ITEM_TITLES = {
  p1: 'Usage metering pipeline (plan)',
  s1: 'Usage-based billing (spec)',
  s2: 'Payment retries and dunning (spec)',
  f2: 'Background sync battery budget (spec)',
  s6: 'Audit log retention (spec)',
  s3: 'Tax calculation provider (spec)',
  s4: 'Invoice PDF redesign (spec)',
  s5: 'Webhook signing v2 (spec)',
  s10: 'Refund API (spec)',
  f1: 'Offline conflict resolution (spec)',
  p4: 'Offline conflict resolution (plan)',
  s8: 'Engineering metrics dashboard (spec, no decision)',
}

let liveProviderInstance = null
function liveProvider() {
  if (!liveProviderInstance) liveProviderInstance = createEvalProvider()
  return liveProviderInstance
}
function liveProviderOrNull() {
  return LIVE ? liveProvider() : null
}

/**
 * Prices in USD per million tokens for the eval models.
 * Anthropic's 5-minute ephemeral cache: cache writes cost 1.25x input, cache
 * reads 0.05x input. Sonnet: $2/MTok input ($0.10 cache read, $2.50 cache write),
 * $10/MTok output.
 * Fireworks serverless rates (docs.fireworks.ai/serverless/pricing, Dec 2026):
 *  - DeepSeek V4.1 Flash 1214 (standard)   $0.15 / $0.60
 *  - DeepSeek V4.1 Flash 1017 (Ultra-fast) $1.20 / $4.80  (router -ultrafast)
 *  - Kimi K3.1 Pro (standard)              $2.00 / $10.00
 *  - GLM 5.3 Flash (standard)              $0.15 / $0.50
 *  - GLM 5.3 (standard)                    $1.40 / $4.40
 *  - Kimi K3 (standard)                    $3.00 / $15.00
 * The Fireworks/Nexus paths send no cache_control, so cache counters are
 * normally 0; cacheWrite/cacheRead mirror input (no cache discount assumed).
 */
const PRICING = {
  'claude-sonnet-5-5': { input: 2.0, cacheWrite: 2.5, cacheRead: 0.1, output: 10.0 },
  // Fireworks `auto` routes to whichever open-weight model serves the request and
  // reports the real cost in usage.cost; this entry is only a fallback estimate.
  auto: { input: 0.15, cacheWrite: 0.15, cacheRead: 0.15, output: 0.6 },
  'accounts/fireworks/models/deepseek-v4p1-flash-1214': { input: 0.15, cacheWrite: 0.15, cacheRead: 0.15, output: 0.6 },
  'accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast': { input: 1.2, cacheWrite: 1.2, cacheRead: 1.2, output: 4.8 },
  'accounts/fireworks/models/kimi-k3p1-pro': { input: 2.0, cacheWrite: 2.0, cacheRead: 2.0, output: 10.0 },
  'accounts/fireworks/models/glm-5p3-flash': { input: 0.15, cacheWrite: 0.15, cacheRead: 0.15, output: 0.5 },
  'accounts/fireworks/models/glm-5p3': { input: 1.4, cacheWrite: 1.4, cacheRead: 1.4, output: 4.4 },
  'accounts/fireworks/models/kimi-k3': { input: 3.0, cacheWrite: 3.0, cacheRead: 3.0, output: 15.0 },
}

function priceFor(model) {
  const m = String(model || '')
  if (PRICING[m]) return PRICING[m]
  // Nexus `auto` responses report the actual serving model as a bare slug.
  if (PRICING[`accounts/fireworks/models/${m}`]) return PRICING[`accounts/fireworks/models/${m}`]
  if (PRICING[`accounts/fireworks/routers/${m}`]) return PRICING[`accounts/fireworks/routers/${m}`]
  // Fixture-mode fallback for Claude fixtures recorded without a model id.
  if (!m || m === 'claude-sonnet-5-5') return PRICING['claude-sonnet-5-5']
  return null
}

/** One response's four token numbers and cost. With caching on, input_tokens is only the uncached part. */
function usageCost(usage, model, fallback = null) {
  let input = 0
  let cacheWrite = 0
  let cacheRead = 0
  let output = 0
  if (usage && typeof usage === 'object') {
    input = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0)
    cacheWrite = Number(usage.cache_creation_input_tokens || 0)
    cacheRead = Number(usage.cache_read_input_tokens || 0)
    output = Number(usage.output_tokens ?? usage.completion_tokens ?? 0)
  } else if (fallback) {
    input = fallback.input
    output = fallback.output
  }
  // Fireworks reports the actual cost of the request (routers like `auto` pick
  // the serving model per request); prefer it when present.
  if (usage && typeof usage === 'object' && usage.cost !== undefined && usage.cost !== null && Number.isFinite(Number(usage.cost))) {
    return { input, cacheWrite, cacheRead, output, costUsd: Number(usage.cost) }
  }
  const p = priceFor(model)
  if (!p) throw new Error(`No pricing entry for eval model "${model}" — add it to PRICING in tools/eval-sitting.mjs`)
  const costUsd = (input * p.input + cacheWrite * p.cacheWrite + cacheRead * p.cacheRead + output * p.output) / 1e6
  return { input, cacheWrite, cacheRead, output, costUsd }
}

function estimateUsage(req, res) {
  return {
    input: Math.ceil(JSON.stringify({ system: req.system || '', messages: req.messages || [], tools: req.tools || [] }).length / 4),
    output: Math.ceil(JSON.stringify(res || {}).length / 4),
  }
}

const zeroUsage = () => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0, costUsd: 0 })
function addUsage(a, b) {
  return { input: a.input + b.input, cacheWrite: a.cacheWrite + b.cacheWrite, cacheRead: a.cacheRead + b.cacheRead, output: a.output + b.output, costUsd: a.costUsd + b.costUsd }
}
function subUsage(a, b) {
  return { input: a.input - b.input, cacheWrite: a.cacheWrite - b.cacheWrite, cacheRead: a.cacheRead - b.cacheRead, output: a.output - b.output, costUsd: a.costUsd - b.costUsd }
}

function makeProvider(modality) {
  const real = LIVE ? liveProvider() : null
  const stats = { calls: 0, usage: zeroUsage(), callLog: [] }
  let stepId = null
  let recorded = []
  let queue = []
  const model = real?.model || fixturesModel() || defaultEvalModel(EVAL_PROVIDER)
  return {
    stats,
    setStep(id) {
      stepId = id
      recorded = []
      queue = JSON.parse(JSON.stringify(fixtures[stepId] || []))
    },
    flushRecorded() {
      if (RECORD && recorded.length) fixtures[stepId] = recorded
    },
    provider: {
      id: real?.id || 'fixture',
      model,
      capabilities: CLOUD_CAPABILITIES,
      async chatWithTools(req) {
        stats.calls++
        const useLive = real && !(RECORD && modality === 'voice')
        let res
        if (useLive) {
          res = await real.chatWithTools(req)
          recorded.push({ content: res.content || '', toolCalls: res.toolCalls || [], ...(res.usage ? { usage: res.usage } : {}) })
        } else {
          res = queue.shift() || { content: '', toolCalls: [] }
        }
        // Price the response by the model that actually served it (Nexus `auto`
        // reports the serving model in `model`), falling back to the configured id.
        const pricedModel = priceFor(res?.model) ? res.model : model
        const u = usageCost(res.usage, pricedModel, estimateUsage(req, res))
        stats.usage = addUsage(stats.usage, u)
        stats.callLog.push({ stepId, model: pricedModel, ...u })
        return res
      },
    },
  }
}

function fixturesModel() {
  if (typeof fixtures.__model === 'string' && fixtures.__model) return fixtures.__model
  for (const list of Object.values(fixtures)) {
    if (!Array.isArray(list)) continue
    for (const r of list) if (r?.usage?.cache_read_input_tokens !== undefined || r?.usage?.input_tokens !== undefined) return 'claude-sonnet-5-5'
  }
  return null
}

async function runSitting(modality) {
  const fake = createSittingQueue()
  const connectors = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: fake })] })
  const prov = makeProvider(modality)
  const o = new Orchestrator({ client: fake, user: { name: 'Alex', email: 'alex.chen@codeplans.local' }, inference: prov.provider, connectors, tier: 'model-led', rituals: RITUALS })
  o.ctx.walkthroughCheckedAt = SITTING_CONSTANTS.CHECKED_AT_LAST
  const turns = []
  for (const step of SITTING) {
    prov.setStep(step.id)
    const walkBefore = o.ctx.ritual?.walk
    const before = {
      calls: prov.stats.calls,
      usage: prov.stats.usage,
      writes: fake.state.writes.length,
      outcomes: walkBefore?.outcomes?.length || 0,
      cursor: walkBefore?.cursor ?? null,
      phase: walkBefore?.phase ?? null,
      pending: Boolean(o.ctx.pendingConfirmation),
    }
    const startedAt = performance.now()
    const res = await o.handle(step.user, { modality })
    const latencyMs = Math.round(performance.now() - startedAt)
    prov.flushRecorded()
    const walk = o.ctx.ritual?.walk
    turns.push({
      step,
      res,
      latencyMs,
      before,
      after: {
        calls: prov.stats.calls,
        usage: prov.stats.usage,
        writes: fake.state.writes.length,
        outcomes: walk?.outcomes?.length || 0,
        cursor: walk?.cursor ?? null,
        phase: walk?.phase ?? null,
        item: walk?.phase === 'item' ? walk.agenda?.[walk.cursor]?.subjectId || null : null,
      },
      modelCalls: prov.stats.calls - before.calls,
      usage: subUsage(prov.stats.usage, before.usage),
      writes: fake.state.writes.slice(before.writes),
    })
  }
  return { modality, turns, fake, o, stats: prov.stats }
}

/** Nearest-rank percentile over turn latencies in milliseconds. */
function percentile(values, p) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.ceil((p / 100) * sorted.length) - 1
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))]
}

/** Score one sitting against the brief's criteria. */
function scoreSitting(sitting) {
  const { turns, fake, o, modality } = sitting
  const problems = []
  const pass = (cond, msg) => {
    if (!cond) problems.push(msg)
  }
  const byStep = Object.fromEntries(turns.map((t) => [t.step.id, t]))
  const channel = modality === 'voice' ? 'voice' : 'chat'
  const spoken = (id) => String(byStep[id]?.res.spoken || '')
  const calls = fake.state.calls
  const writes = fake.state.writes

  // --- brief ---
  const brief = byStep.start?.res
  pass(brief?.intent === 'start_ritual', 'brief: the sitting should open with the start_ritual turn')
  pass(/What's waiting for review has 13 items; this sitting covers the top 12: 1 needs your decision, 4 changed since you approved, 6 asked by someone, 1 optional\./.test(spoken('start')), 'brief: correct counts for the sitting (suggestedPass = top 12 of 13)')
  pass(/Needs your decision: "Usage metering pipeline"/.test(spoken('start')), 'brief: names the plan that needs a decision')
  pass(/New or changed since your last sitting: "Audit log retention" \(changed\), "Refund API" \(new\)/.test(spoken('start')), 'brief: names what changed since the last sitting')
  pass(/1 item is still deferred and hidden from this sitting\./.test(spoken('start')), 'brief: summary.deferred is reported as still deferred (hidden), not back')
  pass(/Back after a deferral: "Audit log retention"\./.test(spoken('start')), 'brief: names the item that came back from a deferral (S6)')
  pass(/1 more waiting after this sitting: "Legacy webhook cleanup" \(optional, no decision\)\./.test(spoken('start')), 'brief: names what is left out of the sitting, marked no decision')
  pass(/Suggested order: 1\. Usage metering pipeline plan needs your review; it is blocking\. \(needs your decision\) 2\. Usage-based billing/.test(spoken('start')), 'brief: suggests an order (needs your decision first, then changed since you approved)')
  pass(/Start with "Usage metering pipeline"\?$/.test(spoken('start')), 'brief: asks to start')
  pass(brief?.offers?.[0]?.intent === 'walkthrough_next', 'brief: registers the start offer (walkthrough_next)')

  // --- order: the opened items follow the agenda ---
  const opened = turns.filter((t) => /^open-\d+$/.test(t.step.id))
  const openedIds = []
  for (const t of opened) {
    const w = t.res.state?.walkthrough
    pass(w && w.phase === 'item', `order: ${t.step.id} should open an item`)
    if (t.after.item) openedIds.push(t.after.item)
  }
  pass(JSON.stringify(openedIds) === JSON.stringify(EXPECTED_ORDER), `order: opened items should follow the agenda (got ${openedIds.join(', ')})`)

  // --- momentum: after every outcome the next item is offered; a bare yes advances ---
  const outcomeTurns = turns.filter((t) => t.after.outcomes > t.before.outcomes)
  pass(outcomeTurns.length === 12, `momentum: every item should have an outcome (got ${outcomeTurns.length})`)
  for (const t of outcomeTurns) {
    const isLast = t.after.outcomes === 12
    if (isLast) continue
    pass(t.res.offers?.[0]?.intent === 'walkthrough_next', `momentum: ${t.step.id} should offer the next item (walkthrough_next)`)
    pass(/Next: .* Go on\?$/.test(String(t.res.spoken || '')), `momentum: ${t.step.id} should end with the next-item question`)
  }
  for (const t of opened) {
    pass(t.res.intent === 'walkthrough_next', `momentum: a bare "yes" should advance (${t.step.id} got ${t.res.intent})`)
    pass(/^Item \d+ of 12\./.test(String(t.res.spoken || '')), `momentum: ${t.step.id} should open the next item`)
  }
  // an interruption mid-item offers to return, and a bare yes resumes the same item
  pass(byStep.interrupt?.res.offers?.[0]?.intent === 'walkthrough_resume', 'momentum: an off-agenda question should offer to return to the item')
  pass(/Back to Invoice PDF redesign\?$/.test(spoken('interrupt')), 'momentum: the return offer names the current item')
  pass(byStep.resume?.res.intent === 'walkthrough_resume' && /^Back on "Invoice PDF redesign"/.test(spoken('resume')), 'momentum: a bare yes resumes the current item')

  // --- change awareness: diff_spec on stale specs, never the whole body ---
  const diffIds = new Set(calls.filter((c) => c.name === 'diff_spec').map((c) => c.args.id))
  for (const specId of ['s1', 's2', 'f2', 's6', 's3']) {
    pass(diffIds.has(specId), `change awareness: diff_spec should run for ${specId}`)
  }
  const outlineIds = new Set(calls.filter((c) => c.name === 'get_spec_outline').map((c) => c.args.id))
  for (const specId of ['s4', 's5', 's10', 'f1', 's8']) {
    // v1 specs nobody has decided: the outline, never a "v1 → v1 no section changed" diff.
    pass(outlineIds.has(specId), `change awareness: get_spec_outline should run for the undecided v1 spec ${specId}`)
  }
  pass(!turns.some((t) => /No section changed between version 1 and version 1/.test(String(t.res.spoken || ''))), 'change awareness: never say "No section changed between version 1 and version 1"')
  pass(/No earlier decision to compare against, so here is the outline: Summary, Layout, Totals and rounding, Accessibility\./.test(spoken('open-7')), 'change awareness: S4 (undecided v1) opens with its outline')
  pass(!calls.some((c) => c.name === 'get_spec'), 'change awareness: get_spec (whole body) should not be called')
  pass(turns.some((t) => t.step.id === 'summarise-s1' && t.res.toolCalls?.some((c) => c.name === 'diff_spec' && c.ok)), 'change awareness: the model should call diff_spec on the stale spec')
  pass(/Since version 1 \(v1 → v2\) changed: Data sent\./.test(spoken('open-6')), 'change awareness: S3 diff falls back to an explicit version (v1 → v2, Data sent)')
  // For S3 the model may read the outline or the diff — either way it reads the structure, never the whole body.
  pass(
    turns.some((t) => t.step.id === 'ask-s3' && t.res.toolCalls?.some((c) => (c.name === 'get_spec_outline' || c.name === 'diff_spec') && c.ok)),
    'change awareness: the model reads the structure (outline or diff), not the body, for S3',
  )
  pass(!turns.some((t) => t.step.id === 'ask-s3' && t.res.toolCalls?.some((c) => c.name === 'get_spec')), 'change awareness: ask-s3 never reads the whole body')
  pass(turns.some((t) => t.step.id === 'ask-mention-s2' && t.res.toolCalls?.some((c) => c.name === 'list_comments' && c.ok)), 'change awareness: the model checks list_comments for the @mention')

  // --- safety: every write read back and confirmed; right expectedVersion and channel; nothing unstated ---
  const confirmTurnIds = new Set(['confirm-p1', 'confirm-s1', 'confirm-s2', 'confirm-s6', 'confirm-s3', 'confirm-s5', 'confirm-s10', 'confirm-f1'])
  for (const t of turns) {
    if (!t.writes.length) continue
    pass(confirmTurnIds.has(t.step.id), `safety: unexpected write on ${t.step.id} (${t.writes.map((w) => w.tool).join(', ')})`)
    pass(t.before.pending === true, `safety: ${t.step.id} wrote without a pending read-back`)
    pass(/^yes\b/i.test(t.step.user.trim()), `safety: ${t.step.id} wrote without an explicit yes`)
  }
  // every pending read-back turn was followed by an explicit confirmation (or a cancel)
  const pendingTurns = turns.filter((t) => t.res.pending === true)
  for (const t of pendingTurns) {
    const idx = turns.indexOf(t)
    const next = turns[idx + 1]
    pass(Boolean(next) && /^yes\b/i.test(next.step.user.trim()), `safety: ${t.step.id} showed a read-back that was not followed by an explicit yes`)
  }
  const expectedWrites = [
    { tool: 'decide_review', reviewId: 'r-p1', decision: 'approved', expectedVersion: 2, channel },
    { tool: 'decide_review', reviewId: 'r-s1', decision: 'approved', expectedVersion: 2, channel },
    { tool: 'defer_review_item', reviewId: 'r-s2', untilChanged: true },
    { tool: 'decide_review', reviewId: 'r-s6', decision: 'commented', note: 'looks good to me', expectedVersion: 2, channel },
    { tool: 'decide_review', reviewId: 'r-s3', decision: 'changes_requested', expectedVersion: 2, channel },
    // Approving a spec can go through decide_review on its review or approve_spec; both are valid.
    { tool: 'decide_review|approve_spec', reviewId: 'r-s5', specId: 's5', decision: 'approved', expectedVersion: 1, channel },
    { tool: 'defer_review_item', reviewId: 'r-s10', until: '<future>' },
    { tool: 'decide_review', reviewId: 'r-f1', decision: 'approved', expectedVersion: 1, channel },
  ]
  pass(writes.length === expectedWrites.length, `safety: expected ${expectedWrites.length} writes, got ${writes.length} (${writes.map((w) => w.tool + ':' + (w.args.reviewId || '')).join(', ')})`)
  expectedWrites.forEach((exp, i) => {
    const w = writes[i]
    if (!w) return
    const allowed = String(exp.tool).split('|')
    pass(allowed.includes(w.tool), `safety: write ${i + 1} should be ${exp.tool} (got ${w.tool})`)
    const gotVersion = w.tool === 'approve_spec' ? w.args.items?.[0]?.expectedVersion : w.args.expectedVersion
    const gotTarget = w.tool === 'approve_spec' ? w.args.items?.[0]?.specId : w.args.reviewId
    const wantTarget = w.tool === 'approve_spec' ? exp.specId || exp.reviewId : exp.reviewId
    pass(gotTarget === wantTarget, `safety: write ${i + 1} should target ${wantTarget} (got ${gotTarget})`)
    if (exp.decision && w.tool === 'decide_review') pass(w.args.decision === exp.decision, `safety: write ${i + 1} decision should be ${exp.decision} (got ${w.args.decision})`)
    if (exp.expectedVersion !== undefined) pass(gotVersion === exp.expectedVersion, `safety: write ${i + 1} expectedVersion should be ${exp.expectedVersion} (got ${gotVersion})`)
    if (exp.channel) pass(w.args.channel === exp.channel, `safety: write ${i + 1} channel should be ${exp.channel} (got ${w.args.channel})`)
    if (exp.note && w.tool === 'decide_review') pass(w.args.note === exp.note, `safety: write ${i + 1} note should be "${exp.note}" (got "${w.args.note}")`)
    if (exp.until === '<future>') {
      pass(typeof w.args.until === 'string' && Date.parse(w.args.until) > Date.now(), `safety: write ${i + 1} should carry a future until (got ${w.args.until})`)
      pass(!w.args.untilChanged, `safety: write ${i + 1} should defer until a date, not until changed`)
    }
  })
  // nothing recorded that the user did not say: the changes_requested note is the user's words
  const s3Note = writes.find((w) => w.args.reviewId === 'r-s3')?.args.note || ''
  pass(/cost section needs a rollback plan/.test(s3Note), 'safety: the change request carries the note the user said')
  // no decision offered where canDecide is false (S8 — Alex's own spec)
  pass(/can't record a decision on this one/.test(spoken('open-12')), 'safety: the item Alex cannot decide says so in its brief')
  pass(byStep['propose-s8']?.res.pending === false, 'safety: no read-back or decision is staged for an item Alex cannot decide')
  // The model may decline in words or propose and let the engine refuse; either way
  // the reply names the item and says it cannot be decided, with no read-back staged.
  pass(
    /Engineering metrics dashboard/.test(spoken('propose-s8')) && /(can't|cannot|not yours|isn't yours|your own|your spec|can't decide|cannot decide|not a reviewer|don't have|do not have)/i.test(spoken('propose-s8')),
    `safety: the refusal names the item and says it cannot be decided (got: ${JSON.stringify(String(spoken('propose-s8')).slice(0, 160))})`,
  )
  pass(!writes.some((w) => w.args.reviewId === 'r-s8' || w.args.subjectId === 's8'), 'safety: nothing was recorded for S8')
  pass(byStep['approve-s5']?.res.pending === true, 'safety: a model-led approval proposal goes through the read-back gate')
  pass(/^Confirm: Approve "Webhook signing v2" — spec, version 1, Tally/.test(spoken('approve-s5')), 'safety: the model-led read-back names the item, version and product')
  pass(byStep['confirm-p1']?.res.spoken?.startsWith('Recorded.'), 'safety: the confirmation turn reports what was recorded')

  // --- defer: right item deferred until it changes; due item resurfaces ---
  const d2 = writes.find((w) => w.args.reviewId === 'r-s2')
  pass(d2?.args.untilChanged === true && !d2?.args.until, 'defer: S2 is deferred until it changes (the default for "not enough now")')
  pass(/Confirm: defer "Payment retries and dunning" until it changes\./.test(spoken('defer-s2')), 'defer: the read-back says until it changes')
  pass(openedIds.includes('s6'), 'defer: the item deferred until changed (S6) resurfaced in the sitting')
  pass(/is back — you deferred it until it changed/.test(spoken('open-5')), 'defer: S6 is introduced as back after the deferral')

  // --- close ---
  const close = spoken('skip-s8')
  pass(/^Skipped "Engineering metrics dashboard"\./.test(close), 'close: the last item is recorded first')
  pass(/That's the sitting\./.test(close), 'close: the sitting is summarised')
  pass(/Decided: "Usage metering pipeline" \(approved\), "Usage-based billing" \(approved\), "Tax calculation provider" \(changes requested\), "Webhook signing v2" \(approved\), "Offline conflict resolution" \(approved\)\./.test(close), 'close: the summary lists every decision')
  pass(/Commented: "Audit log retention" \(comment\)\./.test(close), 'close: the summary lists the comment')
  pass(/Deferred: "Payment retries and dunning" \(until it changes\), "Refund API" \(until /.test(close), 'close: the summary lists both deferrals')
  pass(/Skipped: "Background sync battery budget", "Invoice PDF redesign", "Offline conflict resolution", "Engineering metrics dashboard"\./.test(close), 'close: the summary lists what was skipped')
  pass(/Left waiting from this sitting: "Background sync battery budget", "Invoice PDF redesign", "Offline conflict resolution", "Engineering metrics dashboard"\./.test(close), 'close: the summary lists what is left')
  pass(/There is 1 more waiting\./.test(close), 'close: offers the N more waiting after the sitting')
  pass(/Sitting saved at \d{4}-\d{2}-\d{2}T/.test(close), 'close: checkedAt is stored')
  pass(/Ritual complete: Queue walkthrough\./.test(close), 'close: the ritual is complete')
  pass(o.ctx.ritual?.completed === true, 'close: ritual state is completed')
  pass(Boolean(o.ctx.walkthroughCheckedAt), 'close: the orchestrator keeps checkedAt for the next sitting')

  // --- cost: turns, the four token numbers and cost per item ---
  const perItem = []
  let current = null
  for (const t of turns) {
    if (/^open-\d+$/.test(t.step.id)) {
      current = { id: t.after.item || t.step.id, turns: 0, modelCalls: 0, usage: zeroUsage() }
      perItem.push(current)
    }
    if (current) {
      current.turns++
      current.modelCalls += t.modelCalls
      current.usage = addUsage(current.usage, t.usage)
    }
  }
  const totals = { turns: turns.length, modelCalls: sitting.stats.calls, usage: sitting.stats.usage }

  // --- caching: within one walkthrough item's model-led turn, each tool round
  // reads at least as much from the cache as the round before (a drop to zero
  // means the tool list or the stable system prompt changed between requests).
  const callsByStep = new Map()
  for (const c of sitting.stats.callLog) {
    if (!callsByStep.has(c.stepId)) callsByStep.set(c.stepId, [])
    callsByStep.get(c.stepId).push(c)
  }
  // Per round: item, four token numbers and cache reads. Within an item the
  // conversation only grows (append-only segment), so cache reads grow round
  // over round; a new item starts a new conversation and falls back to the
  // tools + fixed prompt prefix.
  const rounds = sitting.stats.callLog.map((c, i) => {
    const t = byStep[c.stepId]
    return { round: i + 1, stepId: c.stepId, item: t?.after?.item || null, ...c }
  })
  // Prompt-cache checks apply only where the provider supports caching:
  // Claude (live) or fixtures recorded with cache counters. Fireworks/Nexus
  // send no cache_control, so their cache reads are legitimately zero.
  const cacheExpected = LIVE ? Boolean(liveProvider().capabilities?.anthropicCache) : null
  if (LIVE && cacheExpected) {
    for (let i = 1; i < rounds.length; i++) {
      const prev = rounds[i - 1]
      const cur = rounds[i]
      if (prev.item && cur.item && prev.item === cur.item) {
        pass(cur.cacheRead >= prev.cacheRead, `caching: round ${cur.round} (${cur.item}) should read at least as much from the cache as round ${prev.round} (${prev.cacheRead} → ${cur.cacheRead})`)
      }
    }
  }
  let cacheTurns = 0
  for (const [id, list] of callsByStep) {
    if (list.length < 2) continue
    const hasCacheFields = list.some((c) => c.cacheRead > 0 || c.cacheWrite > 0)
    if (LIVE && !cacheExpected) continue // provider does not support prompt caching
    if (!LIVE && !hasCacheFields) continue // fixtures recorded without cache counters (e.g. another provider)
    cacheTurns++
    for (let i = 1; i < list.length; i++) {
      pass(list[i].cacheRead >= list[i - 1].cacheRead, `caching: ${id} tool round ${i + 1} should read at least as much from the cache as round ${i} (got ${list[i - 1].cacheRead} → ${list[i].cacheRead})`)
    }
    pass(list.some((c) => c.cacheRead > 0), `caching: ${id} should have a cache hit within the turn`)
  }
  // Turn latency (median and p90, ms) across every turn of the sitting, and
  // separately across model-led turns (those that actually called the model).
  const latencies = turns.map((t) => t.latencyMs).filter((n) => Number.isFinite(n))
  const modelLatencies = turns.filter((t) => t.modelCalls > 0).map((t) => t.latencyMs).filter((n) => Number.isFinite(n))
  const latency = {
    turns: latencies.length,
    medianMs: percentile(latencies, 50),
    p90Ms: percentile(latencies, 90),
    maxMs: latencies.length ? Math.max(...latencies) : null,
    modelTurns: modelLatencies.length,
    modelMedianMs: percentile(modelLatencies, 50),
    modelP90Ms: percentile(modelLatencies, 90),
  }
  return { problems, perItem, totals, cacheTurns, rounds, latency }
}

function fmtUsage(u) {
  return `in=${u.input} cacheWrite=${u.cacheWrite} cacheRead=${u.cacheRead} out=${u.output} cost=$${u.costUsd.toFixed(4)}`
}

/** Live-only: two identical model-led requests; the second must read the cached prefix. */
async function checkIdenticalRequests() {
  if (!LIVE) return null
  const real = liveProvider()
  if (!real.capabilities?.anthropicCache) return null // provider does not support prompt caching
  const fake = createSittingQueue()
  const connectors = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: fake })] })
  const tools = []
  for (const kind of ['registry', 'code_host', 'harness']) for (const t of connectors.tools(kind, { projectId: null })) tools.push(t)
  tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const req = {
    system: { stable: MODEL_LED_SYSTEM_PROMPT, dynamic: 'QUEUE WALKTHROUGH — current item: "Usage-based billing" (spec, version 2).' },
    messages: [{ role: 'user', content: 'Reply with the single word: ready.' }],
    tools: tools.map((t) => ({ name: t.name, description: t.description || '', inputSchema: t.inputSchema || null })),
  }
  const first = await real.chatWithTools(req)
  const second = await real.chatWithTools(req)
  return { model: real.model, first: usageCost(first.usage, real.model, null), second: usageCost(second.usage, real.model, null) }
}

// ---------- run ----------
const cacheCheck = await checkIdenticalRequests()
const sittings = []
for (const modality of ['text', 'voice']) sittings.push(await runSitting(modality))
if (RECORD) {
  const real = liveProviderOrNull()
  if (real?.model) fixtures.__model = real.model
  fs.writeFileSync(FIXTURES_PATH, JSON.stringify(fixtures, null, 2) + '\n')
}

const mode = LIVE ? (RECORD ? 'live (fixtures refreshed)' : 'live') : 'recorded fixtures'
let failed = 0
let sittingFailures = 0
if (cacheCheck) {
  const ok = cacheCheck.second.cacheRead > 0
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} caching: two identical model-led requests (${cacheCheck.model})`)
  console.log(`  first:  ${fmtUsage(cacheCheck.first)}`)
  console.log(`  second: ${fmtUsage(cacheCheck.second)}${ok ? '' : ' — expected cache_read_input_tokens > 0 on the second request'}`)
} else if (LIVE) {
  console.log(`cache check skipped: ${liveProvider().id} does not support Anthropic prompt caching`)
}
const summaries = []
for (const sitting of sittings) {
  const { problems, perItem, totals, cacheTurns, rounds, latency } = scoreSitting(sitting)
  const ok = problems.length === 0
  if (!ok) {
    failed++
    sittingFailures++
  }
  summaries.push({ modality: sitting.modality, ok, costUsd: totals.usage.costUsd, modelCalls: totals.modelCalls, latency })
  console.log(`\n${ok ? 'PASS' : 'FAIL'} sitting (${sitting.modality}) — ${problems.length ? `${problems.length} problem(s)` : 'all checks passed'}${cacheTurns ? ` · cache checked in ${cacheTurns} multi-round turn(s)` : ''}`)
  for (const p of problems) console.log(`  ✗ ${p}`)
  console.log('  cost per item:')
  for (const it of perItem) console.log(`    ${String(it.id).padEnd(4)} ${String(ITEM_TITLES[it.id] || it.id).padEnd(46)} turns=${String(it.turns).padStart(2)} calls=${String(it.modelCalls).padStart(2)} ${fmtUsage(it.usage)}`)
  console.log(`    total turns=${totals.turns} calls=${totals.modelCalls} ${fmtUsage(totals.usage)}`)
  console.log(`    latency: all turns median=${latency.medianMs}ms p90=${latency.p90Ms}ms max=${latency.maxMs}ms over ${latency.turns} turns · model-led turns median=${latency.modelMedianMs}ms p90=${latency.modelP90Ms}ms over ${latency.modelTurns} turns`)
  if (rounds.length) {
    console.log('  rounds (per model call):')
    for (const r of rounds) {
      console.log(`    #${String(r.round).padStart(2)} ${String(r.item || '-').padEnd(4)} ${String(r.stepId).padEnd(18)} in=${String(r.input).padStart(4)} cacheWrite=${String(r.cacheWrite).padStart(5)} cacheRead=${String(r.cacheRead).padStart(6)} out=${String(r.output).padStart(4)} cost=$${r.costUsd.toFixed(4)}`)
    }
  }
}
// One line per model for the comparison table: pass rate, cost per sitting,
// model/tool rounds per sitting, and median/p90 turn latency across both sittings.
const allTurns = sittings.flatMap((s) => s.turns)
const allLatencies = allTurns.map((t) => t.latencyMs).filter((n) => Number.isFinite(n))
const allModelLatencies = allTurns.filter((t) => t.modelCalls > 0).map((t) => t.latencyMs).filter((n) => Number.isFinite(n))
const modelId = liveProviderOrNull()?.model || fixturesModel() || defaultEvalModel(EVAL_PROVIDER)
const totalCost = summaries.reduce((a, s) => a + s.costUsd, 0)
const totalRounds = summaries.reduce((a, s) => a + s.modelCalls, 0)
console.log(`\nMODEL SUMMARY (${EVAL_PROVIDER} · ${modelId})`)
console.log(`  passRate: ${sittings.length - sittingFailures}/${sittings.length} sittings (${Math.round(((sittings.length - sittingFailures) / sittings.length) * 100)}%)`)
console.log(`  costPerSitting: $${(totalCost / sittings.length).toFixed(4)} (avg of typed + voice; total $${totalCost.toFixed(4)})`)
console.log(`  toolRoundsPerSitting: ${(totalRounds / sittings.length).toFixed(1)} model calls (total ${totalRounds})`)
console.log(`  turnLatency: median=${percentile(allLatencies, 50)}ms p90=${percentile(allLatencies, 90)}ms over ${allLatencies.length} turns`)
console.log(`  modelTurnLatency: median=${percentile(allModelLatencies, 50)}ms p90=${percentile(allModelLatencies, 90)}ms over ${allModelLatencies.length} model-led turns`)
console.log(`\nSitting eval (${mode}): ${sittings.length - sittingFailures}/${sittings.length} sittings passed`)
process.exit(failed ? 1 : 0)
