#!/usr/bin/env node
/**
 * Demo script runner — acceptance test for iteration 1.
 *
 * Runs demo/demo-script.json against a live CodePlans MCP endpoint, one
 * Orchestrator session per scripted user, and checks each beat:
 *   - the routed intent
 *   - the CodePlans tools called (every expected tool must appear)
 *   - required tool arguments (e.g. get_my_work carries productId)
 *   - speech includes / excludes phrases
 *   - pending confirmation state and context (product/asset)
 *
 * Usage:
 *   node scripts/run-demo.mjs                 # full script
 *   node scripts/run-demo.mjs --dry           # skip beats that mutate (expect.mutates)
 *   node scripts/run-demo.mjs --session alex  # one session only
 *   node scripts/run-demo.mjs --verbose       # print every tool call
 *   node scripts/run-demo.mjs --json          # machine-readable report
 *
 * Env: CODEPLANS_MCP_URL (default http://localhost:4123/api/mcp/voice/mcp)
 *      CODEPLANS_KEYS_FILE (default codeplans-local/local-api-keys.json)
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { CodePlansClient } from '../libs/infrastructure/mcp-client.mjs'
import { Orchestrator } from '../libs/domain/src/orchestrator.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const args = new Set(process.argv.slice(2))
const DRY = args.has('--dry')
const VERBOSE = args.has('--verbose')
const JSON_OUT = args.has('--json')
const sessionArgIdx = process.argv.indexOf('--session')
const ONLY_SESSION = sessionArgIdx > 0 ? process.argv[sessionArgIdx + 1] : null

const MCP_URL = process.env.CODEPLANS_MCP_URL || 'http://localhost:4123/api/mcp/voice/mcp'
const KEYS_FILE = process.env.CODEPLANS_KEYS_FILE || path.resolve(ROOT, 'codeplans-local', 'local-api-keys.json')

const script = JSON.parse(readFileSync(path.join(ROOT, 'apps', 'calvin-harness', 'demo', 'demo-script.json'), 'utf8'))
const keys = JSON.parse(readFileSync(KEYS_FILE, 'utf8'))

function keyFor(labelFragment) {
  const entry = Object.entries(keys).find(([label]) => label.includes(labelFragment))
  if (!entry) throw new Error(`No key for user matching "${labelFragment}" in ${KEYS_FILE}`)
  const [label, value] = entry
  const [name] = label.split(' (')
  const role = label.includes('(') ? label.split('(')[1].replace(')', '') : ''
  const email = `${name.toLowerCase().replace(/\s+/g, '.')}@codeplans.local`
  return { label, key: value.key, user: { name, email, userId: value.userId, role } }
}

function checkBeat(beat, result) {
  const failures = []
  const expect = beat.expect || {}
  if (expect.intent && result.intent !== expect.intent) failures.push(`intent: expected "${expect.intent}", got "${result.intent}"`)
  const calledTools = result.toolCalls.filter((c) => c.ok).map((c) => c.name)
  for (const tool of expect.tools || []) {
    if (!calledTools.includes(tool)) failures.push(`missing tool call: ${tool} (called: ${calledTools.join(', ') || 'none'})`)
  }
  for (const tool of expect.toolsNotCalled || []) {
    if (calledTools.includes(tool)) failures.push(`tool should not have been called: ${tool}`)
  }
  for (const [tool, argName] of Object.entries(expect.toolsArgs || {})) {
    const call = result.toolCalls.find((c) => c.name === tool && c.ok)
    if (!call) failures.push(`no successful ${tool} call to check args`)
    else if (call.args?.[argName] === undefined) failures.push(`${tool} call missing arg "${argName}"`)
  }
  for (const phrase of expect.speechIncludes || []) {
    if (!result.speech.toLowerCase().includes(phrase.toLowerCase())) failures.push(`speech missing "${phrase}"`)
  }
  for (const phrase of expect.speechExcludes || []) {
    if (result.speech.toLowerCase().includes(phrase.toLowerCase())) failures.push(`speech should not include "${phrase}"`)
  }
  if (expect.pending !== undefined && result.pending !== expect.pending) {
    failures.push(`pending: expected ${expect.pending}, got ${result.pending}`)
  }
  if (expect.state?.product !== undefined && result.state?.product?.name !== expect.state.product) {
    failures.push(`state.product: expected "${expect.state.product}", got "${result.state?.product?.name}"`)
  }
  if (expect.state?.asset !== undefined && result.state?.asset?.name !== expect.state.asset) {
    failures.push(`state.asset: expected "${expect.state.asset}", got "${result.state?.asset?.name}"`)
  }
  return failures
}

const report = { url: MCP_URL, dry: DRY, sessions: [], passed: 0, failed: 0, skipped: 0 }

for (const sessionDef of script.sessions) {
  if (ONLY_SESSION && sessionDef.id !== ONLY_SESSION) continue
  const { key, user } = keyFor(sessionDef.user.split(' ').slice(0, 2).join(' '))
  const client = new CodePlansClient({ url: MCP_URL, apiKey: key })
  const orchestrator = new Orchestrator({ client, user })
  const sessionReport = { id: sessionDef.id, title: sessionDef.title, user: user.name, beats: [] }
  if (!JSON_OUT) console.log(`\n━━━ ${sessionDef.title} (${sessionDef.id}) ━━━`)

  for (const beat of sessionDef.beats) {
    if (DRY && (beat.expect?.mutates || beat.drySkip)) {
      report.skipped++
      sessionReport.beats.push({ id: beat.id, title: beat.title, status: 'skipped (dry)' })
      if (!JSON_OUT) console.log(`  ⏭  ${beat.id} ${beat.title} — skipped (--dry)`)
      continue
    }
    const result = await orchestrator.handle(beat.say)
    const failures = checkBeat(beat, result)
    const status = failures.length ? 'FAIL' : 'PASS'
    if (failures.length) report.failed++
    else report.passed++
    sessionReport.beats.push({
      id: beat.id,
      title: beat.title,
      say: beat.say,
      status,
      failures,
      intent: result.intent,
      speech: result.speech,
      pending: result.pending,
      toolCalls: result.toolCalls.map((c) => ({ name: c.name, args: c.args, ok: c.ok, durationMs: c.durationMs, summary: c.summary })),
    })
    if (!JSON_OUT) {
      const icon = status === 'PASS' ? '✅' : '❌'
      const tools = result.toolCalls.length ? ` [${result.toolCalls.map((c) => `${c.name}${c.ok ? '' : '✗'}`).join(', ')}]` : ''
      console.log(`  ${icon} ${beat.id} ${beat.title}${tools}`)
      console.log(`      you:  ${beat.say}`)
      console.log(`      a:    ${result.speech}`)
      if (VERBOSE) for (const c of result.toolCalls) console.log(`      call: ${c.name}(${JSON.stringify(c.args)}) → ${c.ok ? c.summary : 'ERROR: ' + c.summary} [${c.durationMs}ms]`)
      for (const f of failures) console.log(`      ✗ ${f}`)
    }
  }
  report.sessions.push(sessionReport)
}

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`\n${'═'.repeat(50)}`)
  console.log(`Demo script: ${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped (dry)`)
  if (report.failed) console.log(script.reset ? `\nTo reset the local instance before re-running:\n  ${script.reset}` : '')
}
process.exit(report.failed ? 1 : 0)
