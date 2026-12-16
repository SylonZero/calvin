#!/usr/bin/env node
/**
 * Routing eval harness.
 *
 * Runs the golden utterance set (tools/eval-routing-cases.json) against the
 * configured inference provider (settings file / env, same as the app) and
 * reports intent accuracy, argument accuracy and average latency.
 *
 * Usage:
 *   pnpm eval:routing                 # uses the configured inference settings
 *   pnpm eval:routing -- --min 0.8    # fail below this accuracy
 *   pnpm eval:routing -- --verbose    # print every case
 *
 * Exits 0 when the accuracy meets --min, 1 otherwise, 2 on setup errors.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SettingsStore } from '../libs/infrastructure/config/settings-store.mjs'
import { createInferenceProvider, describeInference } from '../libs/infrastructure/inference/factory.mjs'
import { selectInferredRoute } from '../libs/infrastructure/inference/policy.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const out = { min: 0.8, verbose: false, cases: path.join(ROOT, 'tools', 'eval-routing-cases.json') }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--verbose') out.verbose = true
    else if (a === '--min') out.min = Number(argv[++i])
    else if (a === '--cases') out.cases = path.resolve(argv[++i])
  }
  return out
}

function argsMatch(expected, actual) {
  if (!expected) return true
  for (const [k, v] of Object.entries(expected)) {
    if (JSON.stringify(actual?.[k]) !== JSON.stringify(v)) return false
  }
  return true
}

const opts = parseArgs(process.argv.slice(2))
if (!Number.isFinite(opts.min) || opts.min < 0 || opts.min > 1) {
  console.error('--min must be between 0 and 1')
  process.exit(2)
}

const cases = JSON.parse(fs.readFileSync(opts.cases, 'utf8'))
const store = new SettingsStore({ filePath: process.env.JARVIS_SETTINGS_FILE || null, env: process.env })
const inference = store.inference
const provider = createInferenceProvider(inference, { env: process.env })
if (!provider) {
  console.error(
    `Inference is not enabled for this evaluation (${JSON.stringify(describeInference(inference))}).\n` +
      'Enable it in Settings, or set INFERENCE_ENABLED=1 with INFERENCE_PROVIDER/INFERENCE_MODEL/INFERENCE_BASE_URL, or start the speech service with LOCAL_INFERENCE=1 and point INFERENCE_URL at it.',
  )
  process.exit(2)
}

console.log(`Evaluating ${cases.length} cases with ${provider.label} (${provider.model || 'no model'})…`)
let intentHits = 0
let argHits = 0
let totalMs = 0
const failures = []

for (const c of cases) {
  const started = Date.now()
  let selected
  let error = null
  try {
    const route = await provider.route({ utterance: c.utterance, context: c.context || {} })
    selected = selectInferredRoute(route, c.context || {})
  } catch (err) {
    error = err?.message || String(err)
  }
  const ms = Date.now() - started
  totalMs += ms
  const okIntent = Boolean(selected?.ok) && selected.intent === c.expect.intent
  const okArgs = okIntent && argsMatch(c.expect.args, selected.args)
  if (okIntent) intentHits++
  if (okArgs) argHits++
  if (opts.verbose || !okArgs) {
    const got = error ? `ERROR ${error}` : selected?.ok ? `${selected.intent} ${JSON.stringify(selected.args)} (${selected.confidence.toFixed(2)})` : `rejected: ${selected?.reason}`
    const mark = okArgs ? 'PASS' : 'FAIL'
    console.log(`${mark} ${ms}ms  "${c.utterance}"  → expected ${c.expect.intent}${c.expect.args ? ' ' + JSON.stringify(c.expect.args) : ''} · got ${got}`)
    if (!okArgs) failures.push(c.utterance)
  }
}

const intentAcc = intentHits / cases.length
const argAcc = argHits / cases.length
console.log('')
console.log(`Intent accuracy: ${(intentAcc * 100).toFixed(1)}% (${intentHits}/${cases.length})`)
console.log(`Args accuracy:   ${(argAcc * 100).toFixed(1)}% (${argHits}/${cases.length})`)
console.log(`Avg latency:     ${Math.round(totalMs / cases.length)} ms`)
if (failures.length) console.log(`Missed: ${failures.length} case${failures.length === 1 ? '' : 's'}`)
process.exit(argAcc >= opts.min ? 0 : 1)
