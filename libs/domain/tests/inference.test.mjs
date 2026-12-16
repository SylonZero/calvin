import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Orchestrator } from '../src/orchestrator.mjs'
import { LocalInferenceClient } from '../../infrastructure/inference/client.mjs'
import {
  acceptHumanizedSpeech,
  buildInferenceContext,
  validateInferredRoute,
} from '../../infrastructure/inference/policy.mjs'

const USER = { name: 'Alex Chen', email: 'alex.chen@codeplans.local', role: 'Owner, architect, eng manager' }

function makeMcpClient() {
  const calls = []
  return {
    calls,
    async callTool(name, args = {}) {
      calls.push({ name, args })
      switch (name) {
        case 'list_products':
          return [{ id: 'p-api', name: 'Codeplans API', slug: 'codeplans-api', description: 'Backend API', assetCount: 4, activePlanCount: 2 }]
        case 'get_product':
          return { id: 'p-api', name: 'Codeplans API', slug: 'codeplans-api', assets: [{ id: 'a-gw', productId: 'p-api', name: 'API Gateway', type: 'service', owners: [{ name: 'Sarah Kim' }], health: 'healthy', techDebtScore: 18, dependencies: [] }], dependencies: [] }
        case 'get_my_work':
          return {
            lenses: ['developer', 'code_owner', 'architect', 'eng_manager'],
            defaultLens: 'eng_manager',
            needsYou: [{ key: 'review:r1', kind: 'review', verb: 'Review', title: 'API Gateway v2 contract', detail: 'Spec · requested by Sarah Kim', reason: 'architect', productName: 'Codeplans API', urgent: true, lenses: ['architect'], section: 'blocking', rank: 1, url: '/specs/s1#review' }],
            inFlight: { taskGroups: [], plans: [], specs: [] },
            watching: [],
            panels: { ownedAssets: [], staleDeliveries: [], reviewQueue: [], coordination: [], unlinkedSpecs: [], plansAtRisk: [], releaseReadiness: [], mergedNotShipped: [] },
          }
        case 'get_review_queue':
          if (args.section) return { items: [], total: 0 }
          return { total: 0, totals: { spec: 0, code_plan: 0 }, sections: [], next: [], suggestedPass: [] }
        case 'get_spec':
          return { id: 's1', title: 'API Gateway v2 contract', body: '## Versioning\n\nAll routes move under /v2.', version: 2, status: 'in_review', specType: 'api', productName: 'Codeplans API' }
        case 'get_review':
          return { current: { id: 'r1', subjectVersion: 2, state: 'open', requestedByName: 'Sarah Kim' }, viewer: { canDecide: true, canRatify: true } }
        case 'decide_review':
          return { state: args.decision, decision: args.decision }
        default:
          throw new Error(`Unexpected tool: ${name}`)
      }
    },
  }
}

/** Fake inference client: scriptable route/respond with call tracking. */
function makeInference({ routeResult, respondResult, routeError, respondError } = {}) {
  const calls = { route: [], respond: [] }
  return {
    calls,
    model: 'test-model',
    async route(req) {
      calls.route.push(req)
      if (routeError) throw routeError
      return typeof routeResult === 'function' ? routeResult(req) : routeResult
    },
    async respond(req) {
      calls.respond.push(req)
      if (respondError) throw respondError
      return typeof respondResult === 'function' ? respondResult(req) : respondResult
    },
  }
}

// ---------- validation policy ----------

test('validateInferredRoute accepts a well-formed route', () => {
  const r = validateInferredRoute({ intent: 'switch_product', args: { query: 'Codeplans API' }, confidence: 0.9, reason: 'product switch' })
  assert.deepEqual(r, { ok: true, intent: 'switch_product', args: { query: 'Codeplans API' }, confidence: 0.9, reason: 'product switch' })
})

test('validateInferredRoute validates args per intent', () => {
  assert.equal(validateInferredRoute({ intent: 'review_section', args: { section: 'blocking' }, confidence: 0.9 }).ok, true)
  assert.equal(validateInferredRoute({ intent: 'review_section', args: { section: 'nonsense' }, confidence: 0.9 }).ok, false)
  assert.equal(validateInferredRoute({ intent: 'panel', args: { panel: 'plansAtRisk' }, confidence: 0.9 }).ok, true)
  assert.equal(validateInferredRoute({ intent: 'panel', args: { panel: 'rawJson' }, confidence: 0.9 }).ok, false)
  assert.equal(validateInferredRoute({ intent: 'switch_lens', args: { lens: 'architect' }, confidence: 0.9 }).ok, true)
  assert.equal(validateInferredRoute({ intent: 'switch_lens', args: { lens: 'architect' }, confidence: 0.9 }, { lenses: ['developer'] }).ok, false)
  assert.equal(validateInferredRoute({ intent: 'read_item', args: { index: 2 }, confidence: 0.9 }).ok, true)
  assert.equal(validateInferredRoute({ intent: 'read_item', args: { index: -1 }, confidence: 0.9 }).ok, false)
  assert.equal(validateInferredRoute({ intent: 'switch_asset', args: { query: '' }, confidence: 0.9 }).ok, false)
  assert.equal(validateInferredRoute({ intent: 'my_work', args: { all: true }, confidence: 0.9 }).args.all, true)
})

test('validateInferredRoute rejects low confidence and gate-owned intents', () => {
  assert.equal(validateInferredRoute({ intent: 'my_work', args: {}, confidence: 0.3 }).ok, false)
  for (const intent of ['confirm', 'cancel', 'decide', 'provide_note', 'reset', 'help', 'empty', 'unknown']) {
    assert.equal(validateInferredRoute({ intent, args: {}, confidence: 0.99 }).ok, false, `${intent} must not be inferable`)
  }
})

test('acceptHumanizedSpeech cleans markdown and rejects structured or long text', () => {
  assert.equal(acceptHumanizedSpeech('**You have 2 things waiting.**'), 'You have 2 things waiting.')
  assert.equal(acceptHumanizedSpeech('"Nice and short."'), 'Nice and short.')
  assert.equal(acceptHumanizedSpeech('{"intent":"my_work"}'), null)
  assert.equal(acceptHumanizedSpeech(''), null)
  assert.equal(acceptHumanizedSpeech('x'.repeat(700)), null)
  assert.equal(acceptHumanizedSpeech('   '), null)
})

test('buildInferenceContext carries compact session context without secrets', () => {
  const ctx = {
    user: { name: 'Alex Chen' },
    defaultLens: 'eng_manager',
    lenses: ['developer', 'architect'],
    activeProduct: { name: 'Codeplans API' },
    activeAsset: { name: 'API Gateway' },
    focusReview: { title: 'API Gateway v2 contract', subjectType: 'spec', version: 2 },
    lastList: { items: [{ title: 'One' }, { title: 'Two' }] },
    pendingConfirmation: null,
    apiKey: 'cpk_secret',
  }
  const out = buildInferenceContext(ctx)
  assert.equal(out.product, 'Codeplans API')
  assert.equal(out.lens, 'eng_manager')
  assert.deepEqual(out.lastList, ['One', 'Two'])
  assert.equal(JSON.stringify(out).includes('cpk_'), false)
})

// ---------- orchestrator integration ----------

test('inference routes a free-form utterance and humanizes the reply', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: { intent: 'my_work', args: { all: true }, confidence: 0.92, reason: 'asks for a work rundown' },
    respondResult: { speech: 'You have two things waiting on you today, Alex.' },
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  const res = await o.handle('Give me the rundown on what is waiting for me')

  assert.equal(res.intent, 'my_work')
  assert.equal(inference.calls.route.length, 1)
  assert.equal(inference.calls.route[0].context.product, null)
  assert.equal(res.speech, 'You have two things waiting on you today, Alex.')
  assert.equal(res.inference.used, true)
  assert.equal(res.inference.route, true)
  assert.equal(res.inference.respond, true)
  assert.match(res.detail, /NEEDS YOU/) // raw detail untouched
})

test('a rejected inference route falls back to the deterministic router', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: { intent: 'confirm', args: {}, confidence: 0.99 },
    respondResult: null,
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  const res = await o.handle('What needs me?')
  assert.equal(res.intent, 'needs_you')
  assert.equal(res.inference.route, false)
  assert.equal(res.inference.used, false)
  assert.match(res.speech, /1 thing needs you/)
})

test('an inference route failure falls back silently', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({ routeError: new Error('timeout') })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  const res = await o.handle('What needs me?')
  assert.equal(res.intent, 'needs_you')
  assert.equal(res.inference.route, false)
  assert.match(res.inference.reason, /route failed/)
})

test('a malformed humanized reply keeps the template speech', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: { intent: 'my_work', args: {}, confidence: 0.9 },
    respondResult: { speech: '{"speech":"structured junk"}' },
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  const res = await o.handle('What is on my plate?')
  assert.equal(res.inference.respond, false)
  assert.match(res.speech, /Here is your My Work/)
})

test('a respond failure keeps the template speech', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: { intent: 'my_work', args: {}, confidence: 0.9 },
    respondError: new Error('HTTP 503'),
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  const res = await o.handle('What is on my plate?')
  assert.equal(res.inference.route, true)
  assert.equal(res.inference.respond, false)
  assert.equal(res.inference.used, true)
  assert.match(res.speech, /Here is your My Work/)
})

test('confirmation read-backs and decisions never touch inference', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: (req) =>
      req.utterance.includes('first one')
        ? { intent: 'read_item', args: { index: 0 }, confidence: 0.9 }
        : { intent: 'my_work', args: {}, confidence: 0.99 },
    respondResult: { speech: 'SHOULD NOT BE USED' },
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })

  await o.handle('Review queue')
  await o.handle("What's blocking?")
  await o.handle('Tell me about the first one')
  // "Tell me about the first one" is read_item → inference may run; reset counts.
  const beforeDecide = { route: inference.calls.route.length, respond: inference.calls.respond.length }

  const readback = await o.handle('Approve it')
  assert.equal(readback.intent, 'decide')
  assert.match(readback.speech, /^Confirm: Approve "API Gateway v2 contract" — spec, version 2/)
  assert.equal(inference.calls.route.length, beforeDecide.route, 'route must not run for decide')
  assert.equal(inference.calls.respond.length, beforeDecide.respond, 'respond must not run for decide')

  const confirm = await o.handle('Yes')
  assert.equal(confirm.intent, 'confirm')
  assert.match(confirm.speech, /^Recorded\. "API Gateway v2 contract" \(version 2\) is now approved\.$/)
  assert.equal(inference.calls.route.length, beforeDecide.route, 'route must not run for confirm')
  assert.equal(inference.calls.respond.length, beforeDecide.respond, 'respond must not run for confirm')
})

test('without an inference client the response carries inference: null', async () => {
  const mcp = makeMcpClient()
  const o = new Orchestrator({ client: mcp, user: USER })
  const res = await o.handle('What needs me?')
  assert.equal(res.inference, null)
  assert.match(res.speech, /1 thing needs you/)
})

// ---------- HTTP client ----------

test('LocalInferenceClient posts to /infer/route and /infer/respond and surfaces errors', async (t) => {
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const json = JSON.parse(body || '{}')
      seen.push({ path: req.url, body: json })
      if (json.utterance === 'fail') {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ detail: 'disabled' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (req.url === '/infer/route') res.end(JSON.stringify({ ok: true, intent: 'my_work', args: {}, confidence: 0.8, reason: 'x' }))
      else res.end(JSON.stringify({ ok: true, speech: 'A natural reply.' }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const client = new LocalInferenceClient({ url: `http://127.0.0.1:${server.address().port}`, model: 'test-model' })

  const route = await client.route({ utterance: 'what now', context: { product: 'X' } })
  assert.equal(route.intent, 'my_work')
  const reply = await client.respond({ utterance: 'what now', intent: 'my_work', templateSpeech: 'draft', detail: 'd', state: {} })
  assert.equal(reply.speech, 'A natural reply.')
  assert.deepEqual(seen.map((s) => s.path), ['/infer/route', '/infer/respond'])

  await assert.rejects(() => client.route({ utterance: 'fail', context: {} }), /HTTP 503/)
})
