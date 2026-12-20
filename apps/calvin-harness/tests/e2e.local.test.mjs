import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CodePlansClient } from '../../../libs/infrastructure/mcp-client.mjs'
import { Orchestrator } from '../../../libs/domain/src/orchestrator.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const MCP_URL = process.env.CODEPLANS_MCP_URL || 'http://localhost:4123/api/mcp/voice/mcp'
const KEYS_FILE = process.env.CODEPLANS_KEYS_FILE || path.resolve(ROOT, '..', '..', 'codeplans-local', 'local-api-keys.json')

async function localReady() {
  if (!existsSync(KEYS_FILE)) return false
  try {
    const res = await fetch(MCP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    return res.status === 401 || res.ok
  } catch {
    return false
  }
}

const ready = await localReady()
const skip = ready ? false : `local CodePlans not reachable at ${MCP_URL} (or keys file missing)`

function userClient(fragment) {
  const keys = JSON.parse(readFileSync(KEYS_FILE, 'utf8'))
  const entry = Object.entries(keys).find(([label]) => label.includes(fragment))
  if (!entry) throw new Error(`No key matching ${fragment}`)
  const [label, value] = entry
  const [name] = label.split(' (')
  const role = label.includes('(') ? label.split('(')[1].replace(')', '') : ''
  return {
    client: new CodePlansClient({ url: MCP_URL, apiKey: value.key }),
    user: { name, email: value.email, userId: value.userId, role },
  }
}

test('local instance: Alex can read My Work and review queue (read-only)', { skip }, async () => {
  const { client, user } = userClient('Alex')
  const o = new Orchestrator({ client, user })
  const work = await o.handle("What's on my plate?")
  assert.equal(work.intent, 'my_work')
  assert.deepEqual(work.toolCalls.map((c) => c.name), ['get_my_work'])
  assert.match(work.speech, /what's waiting on you/)

  const rq = await o.handle('Review queue')
  assert.equal(rq.intent, 'review_queue')
  assert.match(rq.speech, /What's waiting for review/)

  const blocking = await o.handle("What's blocking?")
  assert.equal(blocking.intent, 'review_section')
})

test('local instance: product and asset switching', { skip }, async () => {
  const { client, user } = userClient('Alex')
  const o = new Orchestrator({ client, user })
  // The local instance carries the walkthrough data set (Tally and Fieldkit).
  const sw = await o.handle('Switch to Tally')
  assert.equal(sw.state.product?.name, 'Tally')
  const open = await o.handle('Open billing-api')
  assert.equal(open.state.asset?.name, 'billing-api')
})

test('local instance: Mike is in the code owner lens and cannot use architect lens', { skip }, async () => {
  const { client, user } = userClient('Mike')
  const o = new Orchestrator({ client, user })
  const work = await o.handle("What's on my plate?")
  assert.match(work.speech, /code owner lens/)
  const lens = await o.handle('Switch to architect view')
  assert.match(lens.speech, /does not have the architect lens/)
})
