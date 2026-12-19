#!/usr/bin/env node
/**
 * Routing eval harness.
 *
 * Runs the golden utterance set (tools/eval-routing-cases.json) against the
 * configured inference provider (settings file / env, same as the app) and
 * reports how the *real pipeline* would route each case:
 *
 *   deterministic router (parseIntent) → model route (provider.route with the
 *   deterministic guess in context) → chooseInferredRoute policy (bands,
 *   generic-intent guard, read_item index guard) → effective intent/args.
 *
 * Reports intent accuracy, argument accuracy, effective accuracy, per-category
 * breakdown, latency (avg / median / p95, plus the first cold call), and the
 * list of misses. `--json` prints the full report as JSON.
 *
 * Usage:
 *   pnpm eval:routing                 # uses the configured inference settings
 *   pnpm eval:routing -- --min 0.8    # fail below this accuracy
 *   pnpm eval:routing -- --verbose    # print every case
 *   pnpm eval:routing -- --json       # machine-readable report
 *
 * Exits 0 when the effective args accuracy meets --min, 1 otherwise, 2 on
 * setup errors.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SettingsStore } from '../libs/infrastructure/config/settings-store.mjs'
import { createInferenceProvider, describeInference } from '../libs/infrastructure/inference/factory.mjs'
import { NEVER_INFERRED, buildInferenceContext, chooseInferredRoute, selectInferredRoute } from '../libs/infrastructure/inference/policy.mjs'
import { parseIntent } from '../libs/domain/src/intent-router.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const out = { min: 0.8, verbose: false, json: false, cases: path.join(ROOT, 'tools', 'eval-routing-cases.json') }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--verbose') out.verbose = true
    else if (a === '--json') out.json = true
    else if (a === '--min') out.min = Number(argv[++i])
    else if (a === '--cases') out.cases = path.resolve(argv[++i])
  }
  return out
}

function normalizeArg(value) {
  if (typeof value === 'string') return value.trim().toLowerCase().replace(/[?.!]+$/, '')
  if (Array.isArray(value)) return value.map(normalizeArg)
  return value
}

/** Compare only the expected arg keys; strings are compared case/punctuation-insensitively. */
function argsMatch(expected, actual) {
  if (!expected) return true
  for (const [k, v] of Object.entries(expected)) {
    const a = actual?.[k]
    if (k === 'until') {
      // Natural-language times ("tomorrow") become ISO timestamps: require a value.
      if (v === null ? a !== null && a !== undefined : !a) return false
      continue
    }
    const want = normalizeArg(v)
    const got = normalizeArg(a)
    // A query that names the full subject ("Billing spec" for "billing") is a
    // match — the skill resolves queries against candidate titles at runtime.
    if (k === 'query' && typeof want === 'string' && typeof got === 'string' && want && got && (got.includes(want) || want.includes(got))) continue
    if (JSON.stringify(want) !== JSON.stringify(got)) return false
  }
  return true
}

function stats(values) {
  if (!values.length) return { avg: 0, median: 0, p95: 0 }
  const sorted = [...values].sort((a, b) => a - b)
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]
  return {
    avg: Math.round(values.reduce((n, v) => n + v, 0) / values.length),
    median: at(0.5),
    p95: at(0.95),
  }
}

const opts = parseArgs(process.argv.slice(2))
if (!Number.isFinite(opts.min) || opts.min < 0 || opts.min > 1) {
  console.error('--min must be between 0 and 1')
  process.exit(2)
}

const cases = JSON.parse(fs.readFileSync(opts.cases, 'utf8'))
const store = new SettingsStore({ filePath: process.env.CALVIN_SETTINGS_FILE || null, env: process.env })
const inference = store.inference
const provider = createInferenceProvider(inference, { env: process.env })
if (!provider) {
  console.error(
    `Inference is not enabled for this evaluation (${JSON.stringify(describeInference(inference))}).\n` +
      'Enable it in Settings, or set INFERENCE_ENABLED=1 with INFERENCE_PROVIDER/INFERENCE_MODEL/INFERENCE_BASE_URL, or start the speech service with LOCAL_INFERENCE=1 and point INFERENCE_URL at it.',
  )
  process.exit(2)
}

if (!opts.json) console.log(`Evaluating ${cases.length} cases with ${provider.label} (${provider.model || 'no model'})…`)

const results = []
const latencies = []

for (const c of cases) {
  const context = c.context || {}
  // Shape the case context like a live session context so the deterministic
  // router sees lastList.items and the model sees the grounded fields.
  const sessionCtx = {
    user: context.user ? { name: context.user } : null,
    lens: context.lens,
    lenses: context.lenses,
    activeProduct: context.product ? { id: '__eval__', name: context.product } : null,
    assetsCache: context.product && context.assets ? { productId: '__eval__', assets: context.assets.map((name) => ({ name })) } : null,
    activeAsset: context.asset ? { name: context.asset } : null,
    focusReview: context.focusReview,
    lastList: context.lastList ? { items: context.lastList.map((t) => ({ title: t })) } : null,
    lastIntent: context.lastIntent || null,
    pendingConfirmation: context.pendingConfirmation
      ? { ...context.pendingConfirmation, expiresAt: Date.now() + 60_000 }
      : null,
    pendingOffer: context.pendingOffer
      ? { ...context.pendingOffer, expiresAt: Date.now() + 60_000 }
      : null,
    history: (context.history || []).map((h) => ({ role: h.role, text: h.text })),
  }
  const deterministic = parseIntent(c.utterance, sessionCtx)
  const routeContext = buildInferenceContext(sessionCtx, { currentUtterance: c.utterance, deterministic })

  let modelIntent = null
  let modelArgs = null
  let modelConfidence = null
  let modelError = null
  let effective = { intent: deterministic.intent, args: deterministic.args || {} }
  let source = 'deterministic'
  let note = ''

  // Gate-owned deterministic intents skip the model entirely, as in the app.
  if (!NEVER_INFERRED.has(deterministic.intent)) {
    const started = Date.now()
    let selected
    try {
      const route = await provider.route({ utterance: c.utterance, context: routeContext })
      selected = selectInferredRoute(route, routeContext)
    } catch (err) {
      modelError = err?.message || String(err)
    }
    const ms = Date.now() - started
    latencies.push(ms)
    if (selected?.ok) {
      modelIntent = selected.intent
      modelArgs = selected.args
      modelConfidence = selected.confidence
      const decision = chooseInferredRoute(deterministic, selected)
      if (decision.accept) {
        effective = { intent: decision.intent, args: decision.args }
        source = 'model'
      } else {
        note = decision.reason
      }
    } else if (selected) {
      note = selected.reason
    } else if (modelError) {
      note = `route failed: ${modelError}`
    }
  } else {
    source = 'gate'
    note = 'deterministic gate-owned intent; model not called'
  }

  const okIntent = effective.intent === c.expect.intent
  const okArgs = okIntent && argsMatch(c.expect.args, effective.args)
  results.push({
    utterance: c.utterance,
    category: c.category || 'general',
    expect: c.expect,
    deterministic: { intent: deterministic.intent, args: deterministic.args || {} },
    model: modelIntent ? { intent: modelIntent, args: modelArgs, confidence: modelConfidence } : null,
    effective,
    source,
    note,
    okIntent,
    okArgs,
    ms: latencies[latencies.length - 1] ?? 0,
  })
}

const total = cases.length
const intentHits = results.filter((r) => r.okIntent).length
const argHits = results.filter((r) => r.okArgs).length
const byCategory = {}
for (const r of results) {
  const cat = (byCategory[r.category] ||= { total: 0, intent: 0, args: 0 })
  cat.total++
  if (r.okIntent) cat.intent++
  if (r.okArgs) cat.args++
}
const lat = stats(latencies)
const report = {
  provider: { label: provider.label, model: provider.model || null },
  cases: total,
  intentAccuracy: intentHits / total,
  argsAccuracy: argHits / total,
  latencyMs: { ...lat, firstCall: results.find((r) => r.ms > 0)?.ms ?? 0 },
  byCategory: Object.fromEntries(Object.entries(byCategory).map(([k, v]) => [k, { total: v.total, intentAccuracy: v.intent / v.total, argsAccuracy: v.args / v.total }])),
  misses: results.filter((r) => !r.okArgs).map((r) => ({ utterance: r.utterance, expect: r.expect, effective: r.effective, source: r.source, note: r.note })),
  results,
}

if (opts.json) {
  console.log(JSON.stringify(report, null, 2))
} else {
  for (const r of results) {
    if (opts.verbose || !r.okArgs) {
      const got = r.model
        ? `${r.effective.intent} ${JSON.stringify(r.effective.args)} (via ${r.source}${r.model.confidence != null ? ', model ' + r.model.confidence.toFixed(2) : ''}${r.note ? '; ' + r.note : ''})`
        : `${r.effective.intent} ${JSON.stringify(r.effective.args)} (via ${r.source}${r.note ? '; ' + r.note : ''})`
      console.log(`${r.okArgs ? 'PASS' : 'FAIL'} ${r.ms}ms [${r.category}] "${r.utterance}" → expected ${r.expect.intent}${r.expect.args ? ' ' + JSON.stringify(r.expect.args) : ''} · got ${got}`)
    }
  }
  console.log('')
  console.log(`Intent accuracy: ${(report.intentAccuracy * 100).toFixed(1)}% (${intentHits}/${total})`)
  console.log(`Args accuracy:   ${(report.argsAccuracy * 100).toFixed(1)}% (${argHits}/${total})`)
  console.log(`Latency:         avg ${lat.avg} ms · median ${lat.median} ms · p95 ${lat.p95} ms · first call ${report.latencyMs.firstCall} ms`)
  console.log('By category:')
  for (const [k, v] of Object.entries(report.byCategory)) {
    console.log(`  ${k.padEnd(14)} intent ${(v.intentAccuracy * 100).toFixed(0)}% · args ${(v.argsAccuracy * 100).toFixed(0)}% (${v.total} case${v.total === 1 ? '' : 's'})`)
  }
  if (report.misses.length) console.log(`Missed: ${report.misses.length} case${report.misses.length === 1 ? '' : 's'}`)
}
process.exit(report.argsAccuracy >= opts.min ? 0 : 1)
