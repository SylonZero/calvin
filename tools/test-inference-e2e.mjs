#!/usr/bin/env node
/**
 * Headless integration check for optional local inference (v0.2.0).
 *
 * Starts the voice sidecar with LOCAL_INFERENCE=1 and the Node orchestrator
 * with INFERENCE_ENABLED=1 on spare ports (4397/4398), talks to the local
 * CodePlans instance (:4123) as Alex Chen, and checks:
 *   1. a free-form utterance is routed by the model to a valid intent and the
 *      reply is humanized (inference.used = true, speech differs from template)
 *   2. the deterministic path still answers normal utterances
 *   3. the review decision read-back is template-exact and never touches inference
 *
 * Requires: local CodePlans on :4123 with demo keys, and the voice venv
 * (first run downloads the MLX model, ~1.8 GB).
 *
 * Usage: node tools/test-inference-e2e.mjs
 * Env: INFERENCE_MODEL (default mlx-community/Qwen2.5-3B-Instruct-4bit)
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const VOICE_DIR = path.join(ROOT, 'services', 'voice')
const APP_DIR = path.join(ROOT, 'apps', 'calvin-harness')
const PYTHON = path.join(VOICE_DIR, '.venv', 'bin', 'python')
const KEYS_FILE = process.env.CODEPLANS_KEYS_FILE || path.resolve(ROOT, 'codeplans-local', 'local-api-keys.json')
const MCP_URL = process.env.CODEPLANS_MCP_URL || 'http://localhost:4123/api/mcp/voice/mcp'
const MODEL = process.env.INFERENCE_MODEL || 'mlx-community/Qwen2.5-3B-Instruct-4bit'
const NODE_PORT = Number(process.env.INFERENCE_E2E_NODE_PORT || 4397)
const VOICE_PORT = Number(process.env.INFERENCE_E2E_VOICE_PORT || 4398)

const children = []
function cleanup() {
  for (const c of children) {
    try {
      c.kill('SIGTERM')
    } catch {
      /* ignore */
    }
  }
}
process.on('exit', cleanup)
process.on('SIGINT', () => process.exit(130))

async function waitFor(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return res
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 400))
  }
  throw new Error(`timed out waiting for ${label} at ${url}`)
}

async function postJson(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}: ${JSON.stringify(data)}`)
  return data
}

if (!existsSync(PYTHON)) {
  console.error(`Voice venv not found at ${PYTHON}. Run: pnpm setup:voice`)
  process.exit(1)
}

const voiceLog = []
const voice = spawn(PYTHON, [path.join(VOICE_DIR, 'server.py')], {
  cwd: VOICE_DIR,
  env: { ...process.env, VOICE_PORT: String(VOICE_PORT), NODE_URL: `http://localhost:${NODE_PORT}`, LOCAL_INFERENCE: '1', INFERENCE_MODEL: MODEL, PYTHONUNBUFFERED: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
children.push(voice)
voice.stdout.on('data', (d) => voiceLog.push(String(d)))
voice.stderr.on('data', (d) => voiceLog.push(String(d)))

const node = spawn(process.execPath, [path.join(APP_DIR, 'src', 'server.mjs')], {
  cwd: APP_DIR,
  env: {
    ...process.env,
    PORT: String(NODE_PORT),
    VOICE_PORT: String(VOICE_PORT),
    VOICE_WS_URL: `ws://localhost:${VOICE_PORT}`,
    CODEPLANS_MCP_URL: MCP_URL,
    CODEPLANS_KEYS_FILE: KEYS_FILE,
    INFERENCE_ENABLED: '1',
    INFERENCE_URL: `http://127.0.0.1:${VOICE_PORT}`,
    INFERENCE_MODEL: MODEL,
    INFERENCE_TIMEOUT_MS: process.env.INFERENCE_TIMEOUT_MS || '120000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
children.push(node)
node.stdout.on('data', (d) => process.stdout.write(`[node] ${d}`))
node.stderr.on('data', (d) => process.stderr.write(`[node] ${d}`))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

try {
  await waitFor(`http://127.0.0.1:${VOICE_PORT}/health`, 30000, 'voice sidecar')
  await waitFor(`http://127.0.0.1:${NODE_PORT}/api/config`, 30000, 'orchestrator')
  const cfg = await (await fetch(`http://127.0.0.1:${NODE_PORT}/api/config`)).json()
  check('config reports inference enabled', cfg.inference?.enabled === true, cfg.inference?.model)

  const ses = await postJson(`http://127.0.0.1:${NODE_PORT}/api/session`, { userId: 'alex-chen' })
  const say = (text) => postJson(`http://127.0.0.1:${NODE_PORT}/api/turn`, { sessionId: ses.sessionId, modality: 'text', text })

  // 1. Free-form utterance the deterministic router cannot parse.
  const freeform = await say('Give me a quick overview of my workload')
  check('free-form utterance routed to my_work', freeform.intent === 'my_work', `intent=${freeform.intent} confidence=${freeform.inference?.confidence}`)
  check('free-form reply used local inference', freeform.inference?.used === true, `route=${freeform.inference?.route} respond=${freeform.inference?.respond} ms=${freeform.inference?.routeMs}/${freeform.inference?.respondMs}`)
  check('humanized speech differs from template', Boolean(freeform.templateSpeech) && freeform.speech !== freeform.templateSpeech)
  console.log(`      template: ${freeform.templateSpeech}`)
  console.log(`      speech:   ${freeform.speech}`)

  // 2. Normal deterministic utterance still works and may be humanized.
  const needs = await say('What needs me?')
  check('deterministic intent still resolved', needs.intent === 'needs_you', `intent=${needs.intent} inference=${JSON.stringify(needs.inference)}`)
  console.log(`      speech:   ${needs.speech}`)

  // 3. Confirmation gate stays template-exact and never calls inference.
  await say('Review queue')
  await say("What's blocking?")
  const read = await say('Tell me about the first one')
  check('subject read sets focus', read.intent === 'read_item')
  const decide = await say('Approve it')
  check('decide read-back is template-exact', decide.intent === 'decide' && decide.pending === true && /^Confirm: Approve "API Gateway v2 contract" — spec, version 2/.test(decide.speech), decide.speech.slice(0, 80))
  check('decide never uses inference', !decide.inference || decide.inference.used === false, JSON.stringify(decide.inference))
  const cancel = await say('No')
  check('cancel records nothing', cancel.intent === 'cancel' && /Cancelled/.test(cancel.speech) && (!cancel.inference || cancel.inference.used === false))
} catch (err) {
  check('integration run', false, err.message)
  console.log('--- voice log tail ---\n' + voiceLog.join('').slice(-1500))
} finally {
  cleanup()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`)
setTimeout(() => process.exit(failed.length ? 1 : 0), 1200)
