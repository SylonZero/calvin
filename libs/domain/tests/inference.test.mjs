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
          if (args.section) return { items: [{ rank: 1, title: 'API Gateway v2 contract', subjectType: 'spec', subjectId: 's1', version: 2, section: 'blocking', verb: 'Review', canDecide: true, canRatify: true, why: ['architect'] }], total: 1 }
          return {
            total: 1,
            totals: { spec: 1, code_plan: 0 },
            sections: [{ section: 'blocking', label: 'Blocking', count: 1, top: 'API Gateway v2 contract' }],
            suggestedPass: [{ section: 'blocking', count: 1 }],
            next: [{ rank: 1, title: 'API Gateway v2 contract', subjectType: 'spec', subjectId: 's1', version: 2, section: 'blocking', verb: 'Review', canDecide: true, canRatify: true, why: ['architect'], url: '/specs/s1#review' }],
          }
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
function makeInference({ routeResult, respondResult, routeError, respondError, summarizeResult, summarizeError } = {}) {
  const calls = { route: [], respond: [], summarize: [] }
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
    ...(summarizeResult || summarizeError
      ? {
          async summarize(req) {
            calls.summarize.push(req)
            if (summarizeError) throw summarizeError
            return typeof summarizeResult === 'function' ? summarizeResult(req) : summarizeResult
          },
        }
      : {}),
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
  assert.equal(validateInferredRoute({ intent: 'read_item', args: { index: -1 }, confidence: 0.9 }).ok, true, '-1 means the last item')
  assert.equal(validateInferredRoute({ intent: 'read_item', args: { index: -2 }, confidence: 0.9 }).ok, false)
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
  assert.equal(res.speech, 'You have two things waiting on you today, Alex. Want me to go through the first one?')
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
  assert.match(res.speech, /Here is what's waiting on you/)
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
  assert.match(res.speech, /Here is what's waiting on you/)
})

test('confirmation read-backs and decisions never touch inference', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: (req) =>
      req.utterance.includes('first one')
        ? { intent: 'read_item', args: { index: 0 }, confidence: 0.9 }
        : { intent: 'unknown', args: {}, confidence: 0.2 },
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

// ---------- grounded routing, confidence bands, clarify, repeat, propose_decision ----------

test('deterministic router is a prior: a mid-confidence route does not override a known intent', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: { intent: 'review_queue', args: { all: false }, confidence: 0.6, reason: 'guessing' },
    respondResult: null,
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  const res = await o.handle("What's blocking?")
  assert.equal(res.intent, 'review_section', 'deterministic intent stands below the override band')
  assert.equal(res.inference.route, false)
  assert.equal(res.inference.deterministic, 'review_section')
  assert.match(res.inference.reason, /below override confidence/)
})

test('a high-confidence non-generic route overrides a known deterministic intent', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: { intent: 'watching', args: {}, confidence: 0.9, reason: 'asks what they follow' },
    respondResult: null,
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  const res = await o.handle("What's blocking?")
  assert.equal(res.intent, 'watching')
  assert.equal(res.inference.route, true)
  assert.equal(res.inference.deterministic, 'review_section')
})

test('an alternative route is used when the top route fails validation', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: {
      intent: 'confirm',
      args: {},
      confidence: 0.99,
      reason: 'gate-owned',
      alternatives: [{ intent: 'my_work', args: { all: false }, confidence: 0.72, reason: 'work summary' }],
    },
    respondResult: null,
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  const res = await o.handle('Give me the rundown on my day')
  assert.equal(res.intent, 'my_work')
  assert.equal(res.inference.route, true)
  assert.equal(res.inference.alternative, true)
})

test('clarify speaks a deterministic question built from the model options', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: { intent: 'clarify', args: { options: ['review queue', "what's blocking"] }, confidence: 0.6, reason: 'ambiguous' },
    respondResult: { speech: 'SHOULD NOT BE USED' },
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  const res = await o.handle('Do the thing with it')
  assert.equal(res.intent, 'clarify')
  assert.equal(res.speech, "I'm not sure which you mean. Did you mean review queue or what's blocking?")
  assert.equal(res.inference.respond, false, 'clarify questions are not rewritten')
})

test('repeat replays the previous assistant reply', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: (req) =>
      req.utterance.includes('again')
        ? { intent: 'repeat', args: {}, confidence: 0.9, reason: 'repeat' }
        : { intent: 'unknown', args: {}, confidence: 0.2 },
    respondResult: null,
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  const first = await o.handle('What needs me?')
  const again = await o.handle('Read that again')
  assert.equal(again.intent, 'repeat')
  assert.equal(again.speech, first.speech)
})

test('a proposed decision goes through the read-back and confirmation gate, never records directly', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: (req) =>
      req.utterance.includes('feature flag')
        ? { intent: 'propose_decision', args: { decision: 'changes_requested', note: 'the rollout needs a feature flag', query: null }, confidence: 0.86 }
        : req.utterance.includes('ship it')
          ? { intent: 'propose_decision', args: { decision: 'approved', note: null, query: null }, confidence: 0.85 }
          : { intent: 'unknown', args: {}, confidence: 0.2 },
    respondResult: { speech: 'SHOULD NOT BE USED' },
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  await o.handle('Review queue')
  await o.handle('Tell me about the first one')

  const proposal = await o.handle("I'm happy with it, ship it")
  assert.equal(proposal.intent, 'propose_decision')
  assert.equal(proposal.pending, true)
  assert.match(proposal.speech, /^Confirm: Approve "API Gateway v2 contract" — spec, version 2/)
  assert.equal(mcp.calls.some((c) => c.name === 'decide_review' || c.name === 'approve_spec'), false, 'nothing recorded before yes')

  const confirmed = await o.handle('Yes')
  assert.equal(confirmed.intent, 'confirm')
  assert.match(confirmed.speech, /^Recorded\./)
  assert.ok(mcp.calls.some((c) => c.name === 'decide_review' && c.args.decision === 'approved'))
})

test('a proposed decision with a subject query resolves the subject by search', async () => {
  const calls = []
  const client = {
    async callTool(name, args = {}) {
      calls.push({ name, args })
      if (name === 'search') return { results: [{ id: 's1', type: 'spec', title: 'Auth API v2', productName: 'Codeplans API', version: 3 }] }
      if (name === 'get_spec') return { id: 's1', title: 'Auth API v2', body: 'Body', version: 3, status: 'in_review', specType: 'api', productName: 'Codeplans API' }
      if (name === 'get_review') return { current: { id: 'r1', subjectVersion: 3, state: 'open' }, viewer: { canDecide: true } }
      if (name === 'decide_review') return { state: args.decision }
      throw new Error(`Unexpected tool: ${name}`)
    },
  }
  const inference = makeInference({
    routeResult: { intent: 'propose_decision', args: { decision: 'approved', note: null, query: 'Auth API v2' }, confidence: 0.88 },
    respondResult: null,
  })
  const o = new Orchestrator({ client, user: USER, inference })
  const res = await o.handle("I'm good with the auth spec")
  assert.equal(res.pending, true)
  assert.match(res.speech, /^Confirm: Approve "Auth API v2"/)
  assert.ok(calls.some((c) => c.name === 'search' && c.args.query === 'Auth API v2'))
  assert.equal(calls.some((c) => c.name === 'decide_review'), false)
})

test('respond receives the assistant-voice offer (never user-voice suggestions) and the router receives grounded context', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: (req) =>
      req.utterance.includes('plate')
        ? { intent: 'my_work', args: {}, confidence: 0.92, reason: 'work summary' }
        : { intent: 'unknown', args: {}, confidence: 0.2 },
    respondResult: { speech: 'You have one thing waiting — want me to open it?' },
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  await o.handle('Switch to Codeplans API')
  await o.handle('Open API Gateway')
  const res0 = await o.handle('What is on my plate?')

  const routeCtx = inference.calls.route.at(-1).context
  assert.deepEqual(routeCtx.products, [{ name: 'Codeplans API', slug: 'codeplans-api' }])
  assert.deepEqual(routeCtx.assets, ['API Gateway'])
  assert.equal(routeCtx.lastIntent.intent, 'switch_asset')
  assert.ok(Array.isArray(routeCtx.history) && routeCtx.history.length >= 1)
  assert.equal(JSON.stringify(routeCtx).includes('cpk_'), false)

  const respondReq = inference.calls.respond.at(-1)
  assert.equal(respondReq.offer, 'Want me to go through the first one?')
  assert.equal(respondReq.suggestions, undefined, 'user-voice suggestions must never reach the reply prompt')
  assert.ok(res0.suggestions.includes('tell me about the first one'), 'user-voice form stays in the panel')
})

test('propose_decision validation requires a focus or query and rejects gate-owned intents', () => {
  assert.equal(validateInferredRoute({ intent: 'propose_decision', args: { decision: 'approved' }, confidence: 0.9 }, {}).ok, false)
  assert.equal(validateInferredRoute({ intent: 'propose_decision', args: { decision: 'approved' }, confidence: 0.9 }, { focusReview: { title: 'X' } }).ok, true)
  assert.equal(validateInferredRoute({ intent: 'propose_decision', args: { decision: 'nope' }, confidence: 0.9 }, { focusReview: { title: 'X' } }).ok, false)
  assert.equal(validateInferredRoute({ intent: 'clarify', args: { options: ['only one'] }, confidence: 0.9 }).ok, false)
  assert.equal(validateInferredRoute({ intent: 'clarify', args: { options: ['a', 'b'] }, confidence: 0.9 }).ok, true)
  assert.equal(validateInferredRoute({ intent: 'repeat', args: {}, confidence: 0.9 }).ok, true)
})

test('a different-intent override needs 0.9; same-intent arg refinement only 0.8', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: { intent: 'in_flight', args: {}, confidence: 0.85, reason: 'wrong mapping' },
    respondResult: null,
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  const res = await o.handle('What needs me?')
  assert.equal(res.intent, 'needs_you', 'a 0.85 different-intent route must not override needs_you')
  assert.match(res.inference.reason, /below override confidence/)

  const refine = makeInference({
    routeResult: { intent: 'switch_asset', args: { query: 'Auth Service' }, confidence: 0.8 },
    respondResult: null,
  })
  const o2 = new Orchestrator({ client: makeMcpClient(), user: USER, inference: refine })
  await o2.handle('Switch to Codeplans API')
  const refined = await o2.handle('Open the auth thing')
  assert.equal(refined.intent, 'switch_asset')
})

test('clarify rejects duplicate and near-duplicate options', () => {
  assert.equal(validateInferredRoute({ intent: 'clarify', args: { options: ['what needs attention', 'what needs attention'] }, confidence: 0.8 }).ok, false)
  assert.equal(validateInferredRoute({ intent: 'clarify', args: { options: ['what else needs attention', 'what else needs my attention'] }, confidence: 0.8 }).ok, false)
  assert.equal(validateInferredRoute({ intent: 'clarify', args: { options: ['review queue', "what's blocking"] }, confidence: 0.8 }).ok, true)
})

test('read_reply answers from the notification summary and full comment text', async () => {
  const calls = []
  const client = {
    async callTool(name, args = {}) {
      calls.push({ name, args })
      if (name === 'list_notifications') {
        return [
          { id: 'n1', eventType: 'comment.reply', title: 'Sarah Kim replied on API Gateway v2 contract', summary: 'Rate limits look tight — can we raise them?', subjectType: 'spec', subjectId: 's1', url: '/specs/s1', reason: 'thread' },
          { id: 'n2', eventType: 'work_item.assigned', title: 'Alex Chen assigned you Dark mode flash', summary: '', url: '/work-items?item=w1', reason: 'assigned' },
        ]
      }
      if (name === 'list_comments') {
        return [
          { id: 'c1', authorName: 'Alex Chen', body: 'Let us move to /v2', replies: [{ id: 'c2', authorName: 'Sarah Kim', body: 'Rate limits look tight — can we raise them to 200 per minute for enterprise keys?' }] },
        ]
      }
      throw new Error(`Unexpected tool: ${name}`)
    },
  }
  const o = new Orchestrator({ client, user: USER })
  const res = await o.handle("What was Sarah Kim's reply on the contract?")
  assert.equal(res.intent, 'read_reply')
  assert.match(res.speech, /^Sarah Kim replied on API Gateway v2 contract: "Rate limits look tight — can we raise them to 200 per minute for enterprise keys\?"/)
  assert.ok(calls.some((c) => c.name === 'list_notifications'))
  assert.ok(calls.some((c) => c.name === 'list_comments' && c.args.subjectId === 's1'))
})

test('a notification item in the needsYou list surfaces its summary instead of the spec', async () => {
  const calls = []
  const client = {
    async callTool(name, args = {}) {
      calls.push({ name, args })
      if (name === 'get_my_work') {
        return {
          lenses: ['developer', 'code_owner'],
          defaultLens: 'code_owner',
          needsYou: [{ key: 'n:n1', kind: 'notification', verb: 'Reply', title: 'Sarah Kim replied on API Gateway v2 contract', detail: 'Rate limits look tight — can we raise them?', url: '/specs/s1', notificationId: 'n1', reason: 'thread' }],
          inFlight: { taskGroups: [], plans: [], specs: [] },
          watching: [],
          panels: {},
        }
      }
      if (name === 'list_notifications') {
        return [{ id: 'n1', eventType: 'comment.reply', title: 'Sarah Kim replied on API Gateway v2 contract', summary: 'Rate limits look tight — can we raise them?', subjectType: 'spec', subjectId: 's1' }]
      }
      if (name === 'list_comments') return [{ id: 'c2', authorName: 'Sarah Kim', body: 'Rate limits look tight — can we raise them to 200 per minute?', replies: [] }]
      throw new Error(`Unexpected tool: ${name}`)
    },
  }
  const o = new Orchestrator({ client, user: USER })
  await o.handle('What needs me?')
  const res = await o.handle('Tell me about the first one')
  assert.equal(res.intent, 'read_item')
  assert.match(res.speech, /Sarah Kim replied on API Gateway v2 contract/)
  assert.match(res.speech, /Rate limits look tight/)
  assert.equal(calls.some((c) => c.name === 'get_spec'), false, 'must not read the spec instead of the notification')
})

test('"repeat the last one" after a list reads the last list item, not the previous reply', async () => {
  const mcp = makeMcpClient()
  const o = new Orchestrator({ client: mcp, user: USER })
  await o.handle('What needs me?')
  const res = await o.handle('Can you repeat the last one?')
  assert.equal(res.intent, 'read_item')
  assert.match(res.speech, /API Gateway v2 contract/)
  assert.equal(validateInferredRoute({ intent: 'read_item', args: { index: -1 }, confidence: 0.9 }).ok, true)
  assert.equal(validateInferredRoute({ intent: 'read_item', args: { index: -2 }, confidence: 0.9 }).ok, false)
})

test('diff_spec, read_section and defer_item use the new voice tools', async () => {
  const calls = []
  const client = {
    async callTool(name, args = {}) {
      calls.push({ name, args })
      switch (name) {
        case 'get_spec':
          return { id: 's1', title: 'API Gateway v2 contract', body: '## Versioning\n\nAll routes move under /v2.\n\n## Rollout\n\nRollout happens per region, starting with eu-west.', version: 5, status: 'in_review', specType: 'api', productName: 'Codeplans API' }
        case 'get_review':
          return { current: { id: 'r1', subjectVersion: 5, state: 'open' }, viewer: { canDecide: true } }
        case 'diff_spec':
          return { specId: 's1', title: 'API Gateway v2 contract', fromVersion: 3, toVersion: 5, currentVersion: 5, sections: [{ slug: 'versioning', heading: 'Versioning', change: 'changed', linesAdded: 2, linesRemoved: 1 }, { slug: 'rollout', heading: 'Rollout', change: 'added', linesAdded: 4, linesRemoved: 0 }, { slug: 'intro', heading: 'Intro', change: 'unchanged', linesAdded: 0, linesRemoved: 0 }], hunks: [{ slug: 'rollout', heading: 'Rollout', lines: [{ type: 'added', text: 'Rollout happens per region.' }] }], truncated: false }
        case 'get_spec_outline':
          return { specId: 's1', title: 'API Gateway v2 contract', version: 5, currentVersion: 5, sections: [{ slug: 'versioning', heading: 'Versioning', level: 2, lineCount: 3, openComments: 0 }, { slug: 'rollout', heading: 'Rollout', level: 2, lineCount: 4, openComments: 1 }] }
        case 'get_spec_section':
          return { specId: 's1', title: 'API Gateway v2 contract', version: 5, currentVersion: 5, slug: 'rollout', heading: 'Rollout', level: 2, text: 'Rollout happens per region, starting with eu-west.', comments: [{ id: 'c1' }] }
        case 'get_review_queue':
          return { total: 1, next: [{ reviewId: 'r1', title: 'API Gateway v2 contract', subjectType: 'spec', subjectId: 's1', version: 5, section: 'blocking', verb: 'Review', canDecide: true, why: [] }], sections: [], suggestedPass: [] }
        case 'defer_review_item':
          return { deferred: true }
        default:
          throw new Error(`Unexpected tool: ${name}`)
      }
    },
  }
  const o = new Orchestrator({ client, user: USER })
  await o.handle('Review queue')
  await o.handle('Tell me about the first one')

  const diff = await o.handle('What changed since I approved it?')
  assert.equal(diff.intent, 'diff_spec')
  assert.match(diff.speech, /changed from version 3 to version 5/)
  assert.match(diff.speech, /added: Rollout/)
  assert.match(diff.speech, /changed: Versioning/)
  assert.equal(diff.card.type, 'diff')
  assert.ok(calls.some((c) => c.name === 'diff_spec' && c.args.id === 's1'))

  const section = await o.handle('Read me the rollout section')
  assert.equal(section.intent, 'read_section')
  assert.match(section.speech, /Rollout happens per region/)
  assert.match(section.speech, /1 open comment thread/)
  assert.equal(section.card.type, 'section')
  assert.ok(calls.some((c) => c.name === 'get_spec_section' && c.args.slug === 'rollout'))

  const defer = await o.handle('Defer the billing spec until tomorrow')
  assert.equal(defer.intent, 'defer_item')
  assert.equal(defer.pending, true)
  assert.match(defer.speech, /^Confirm: defer "API Gateway v2 contract" until /)
  assert.equal(calls.some((c) => c.name === 'defer_review_item'), false, 'nothing deferred before yes')

  const yes = await o.handle('Yes')
  assert.equal(yes.intent, 'confirm')
  assert.match(yes.speech, /^Deferred\./)
  assert.ok(calls.some((c) => c.name === 'defer_review_item' && c.args.reviewId === 'r1' && typeof c.args.until === 'string'))
})

test('result carries suggestions and a card; contextSummary lists products', async () => {
  const mcp = makeMcpClient()
  const o = new Orchestrator({ client: mcp, user: USER })
  const res = await o.handle('Review queue')
  assert.ok(Array.isArray(res.suggestions) && res.suggestions.includes('tell me about the first one'))
  assert.equal(res.card.type, 'queue')
  assert.ok(res.card.rows.length >= 1)
  await o.handle('Switch to Codeplans API')
  const list = await o.handle('List assets')
  assert.deepEqual(list.state.products, ['Codeplans API'])
})

test('broad generic intents never override a specific deterministic match', async () => {
  for (const [utterance, expected] of [
    ['What am I working on right now?', 'in_flight'],
    ['What am I keeping an eye on?', 'watching'],
    ['Catch me up on what needs ratifying', 'review_section'],
    ["What's blocking everyone?", 'review_section'],
    ["Show me what's in my review queue", 'review_queue'],
  ]) {
    const inference = makeInference({
      routeResult: { intent: utterance.includes('working on') || utterance.includes('eye on') ? 'my_work' : utterance.includes('queue') ? 'panel' : 'needs_you', args: utterance.includes('queue') ? { panel: 'reviewQueue' } : {}, confidence: 0.95 },
      respondResult: null,
    })
    const o = new Orchestrator({ client: makeMcpClient(), user: USER, inference })
    const res = await o.handle(utterance)
    assert.equal(res.intent, expected, utterance)
    assert.equal(res.inference.route, false, utterance)
    assert.match(res.inference.reason, /generic intent/)
  }
})

test('the model cannot change a deterministic read_item index', async () => {
  const inference = makeInference({
    routeResult: (req) =>
      req.utterance.includes('first one')
        ? { intent: 'read_item', args: { index: -1 }, confidence: 0.95 }
        : { intent: 'unknown', args: {}, confidence: 0.2 },
    respondResult: null,
  })
  const o = new Orchestrator({ client: makeMcpClient(), user: USER, inference })
  await o.handle('What needs me?')
  const res = await o.handle('Tell me about the first one')
  assert.equal(res.intent, 'read_item')
  assert.match(res.speech, /API Gateway v2 contract/)
  assert.equal(res.inference.route, false)
  assert.match(res.inference.reason, /deterministic read_item/)
})

test('greeting and comment-with-note are deterministic; router context carries the deterministic guess', async () => {
  const o = new Orchestrator({ client: makeMcpClient(), user: USER })
  const hi = await o.handle('Good morning')
  assert.equal(hi.intent, 'greeting')
  assert.match(hi.speech, /^Hi, Alex\./)

  const mcp = makeMcpClient()
  const inference = makeInference({ routeResult: { intent: 'unknown', args: {}, confidence: 0.2 }, respondResult: null })
  const o2 = new Orchestrator({ client: mcp, user: USER, inference })
  await o2.handle('Review queue')
  await o2.handle('Tell me about the first one')
  const comment = await o2.handle('Add a comment saying we need a feature flag for rollout')
  assert.equal(comment.intent, 'decide')
  assert.equal(comment.pending, true)
  assert.match(comment.speech, /with the note: "we need a feature flag for rollout"/)

  const o3 = new Orchestrator({ client: makeMcpClient(), user: USER, inference })
  await o3.handle("What's blocking?")
  const routeCtx = inference.calls.route.at(-1).context
  assert.equal(routeCtx.deterministic.intent, 'review_section')
  assert.deepEqual(routeCtx.deterministic.args, { section: 'blocking' })
})

test('rituals: start runs the first action, choices flow naturally, tools are guarded, decisions complete the ritual', async () => {
  const { parseRitual } = await import('../../infrastructure/rituals.mjs')
  const ritual = parseRitual(`---
id: mini
title: Mini review
role: Architect
description: A tiny ritual for tests
allowedTools: get_review_queue, get_spec, get_review, diff_spec, approve_spec, decide_review
---
## 1. Pick a spec
action: queue_top
prompt: Which one would you like to review?
tools: get_review_queue, get_spec, get_review
## 2. See what changed
action: diff
tools: diff_spec
## 3. Decide
action: decide
prompt: Approve it, request changes, or comment?
tools: approve_spec, decide_review
`)
  const calls = []
  const client = {
    async callTool(name, args = {}) {
      calls.push({ name, args })
      if (name === 'get_review_queue') return { total: 2, next: [{ rank: 1, title: 'Auth API v2', subjectType: 'spec', subjectId: 's1', version: 5, section: 'look_again', verb: 'Look again', reviewId: 'r1', canDecide: true, why: ['changed'] }, { rank: 2, title: 'Billing spec', subjectType: 'spec', subjectId: 's2', version: 2, section: 'blocking', verb: 'Review', reviewId: 'r2', canDecide: true, why: [] }], sections: [], suggestedPass: [] }
      if (name === 'get_spec') return { id: args.id, title: args.id === 's1' ? 'Auth API v2' : 'Billing spec', body: '## Rollout\n\nSessions roll out per region.', version: 5, status: 'in_review', specType: 'api' }
      if (name === 'get_review') return { current: { id: 'r1', subjectVersion: 5, state: 'open' }, viewer: { canDecide: true } }
      if (name === 'diff_spec') return { specId: 's1', title: 'Auth API v2', fromVersion: 3, toVersion: 5, currentVersion: 5, sections: [{ slug: 'rollout', heading: 'Rollout', change: 'added', linesAdded: 4, linesRemoved: 0 }], hunks: [], truncated: false }
      if (name === 'decide_review') return { state: args.decision }
      throw new Error(`Unexpected tool: ${name}`)
    },
  }
  const o = new Orchestrator({ client, user: USER, rituals: [ritual] })

  // Starting runs step 1's deterministic action straight away: top 3 specs + choices.
  const start = await o.handle('Start the mini review ritual')
  assert.equal(start.intent, 'start_ritual')
  assert.match(start.speech, /^Starting Mini review \(Architect\)\. Here are your top 2 specs: 1\. Auth API v2, look again \(Changed since you approved\); 2\. Billing spec, review \(Needs your decision\)\. Which one would you like to review\?/)
  assert.equal(start.card.type, 'ritual')
  assert.deepEqual(start.card.choices.map((c) => c.utterance), ['the first one', 'the second one'])
  assert.equal(start.state.ritual.steps[0].status, 'now')
  assert.deepEqual(start.suggestions.slice(0, 2), ['the first one', 'the second one'])

  // A tool outside allowedTools is refused before it reaches CodePlans.
  const blocked = await o.handle("What's on my plate?")
  assert.match(blocked.speech, /not allowed in the Mini review ritual/)
  assert.equal(calls.some((c) => c.name === 'get_my_work'), false)

  // Picking a choice reads the spec, then the diff and the decide prompt run automatically.
  const pick = await o.handle('Start with the first one')
  assert.equal(pick.intent, 'read_item')
  assert.match(pick.speech, /Auth API v2, a spec at version 5/)
  assert.match(pick.speech, /Auth API v2 changed from version 3 to version 5/)
  assert.match(pick.speech, /what would you like to do\? Approve it, request changes, or comment\?/)
  assert.equal(pick.state.ritual.steps[0].status, 'done')
  assert.equal(pick.state.ritual.steps[1].status, 'done')
  assert.equal(pick.state.ritual.steps[2].status, 'now')
  assert.deepEqual(pick.card.choices.map((c) => c.utterance).slice(0, 2), ['Approve it', 'Request changes'])

  // Approving goes through the read-back; the spoken yes records it and completes the ritual.
  const approve = await o.handle('Approve it')
  assert.equal(approve.intent, 'decide')
  assert.equal(approve.pending, true)
  assert.match(approve.speech, /^Confirm: Approve "Auth API v2"/)
  const yes = await o.handle('Yes')
  assert.match(yes.speech, /^Recorded\./)
  assert.match(yes.speech, /Ritual complete: Mini review\./)
  assert.equal(yes.state.ritual.completed, true)

  const stop = await o.handle('stop the ritual')
  assert.equal(stop.intent, 'exit_ritual')
  assert.equal(stop.state.ritual, null, 'exit returns home; a completed ritual is not kept as paused')
})

test('a smart review brief is added when inference summarize is available', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: { intent: 'unknown', args: {}, confidence: 0.2 },
    respondResult: null,
    summarizeResult: { summary: 'This spec moves every route under /v2 and keeps /v1 for a year.', points: ['Rollout is new in this version', 'Rate limits are stated per key'] },
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  await o.handle('Review queue')
  const res = await o.handle('Tell me about the first one')
  assert.equal(res.intent, 'read_item')
  assert.match(res.speech, /This spec moves every route under \/v2/)
  assert.match(res.speech, /Key points: Rollout is new in this version; Rate limits are stated per key\./)
  assert.deepEqual(res.card.keyPoints, ['Rollout is new in this version', 'Rate limits are stated per key'])
  assert.equal(res.inference.summarize, true)
  assert.equal(inference.calls.summarize.length, 1)
  assert.equal(inference.calls.summarize[0].title, 'API Gateway v2 contract')
})

// ---------- pending offers with inference ----------

test('the closing question is deterministic: a model-written question is stripped and the offer question appended', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: { intent: 'my_work', args: { all: false }, confidence: 0.92, reason: 'work summary' },
    respondResult: { speech: 'You have one thing waiting. Would you like me to go through the first one?' },
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  const res = await o.handle("What's on my plate?")
  assert.equal(res.inference.respond, true)
  assert.equal(res.speech, 'You have one thing waiting. Want me to go through the first one?')
  assert.equal(inference.calls.respond.at(-1).offer, 'Want me to go through the first one?')
  assert.equal(inference.calls.respond.at(-1).suggestions, undefined)
  assert.equal(res.state.pendingOffer.intent, 'read_item')
})

test('a model reply that is only a question is rejected and the template speech is kept', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: { intent: 'my_work', args: { all: false }, confidence: 0.92, reason: 'work summary' },
    respondResult: { speech: 'Would you like me to go through the first one?' },
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  const res = await o.handle("What's on my plate?")
  assert.equal(res.inference.respond, false)
  assert.match(res.speech, /Here is what's waiting on you/)
  assert.match(res.speech, /Want me to go through the first one\?$/)
})

test('yes after an offer runs the offer and never asks the model to re-route it to the previous intent', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: (req) =>
      req.utterance === 'Yes' || req.utterance === 'Yes'
        ? { intent: 'review_queue', args: { all: false }, confidence: 0.95, reason: 're-run previous' }
        : { intent: 'unknown', args: {}, confidence: 0.2 },
    respondResult: null,
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  const first = await o.handle('Review queue')
  assert.equal(first.state.pendingOffer.intent, 'read_item')
  const routesBefore = inference.calls.route.length
  const queuesBefore = mcp.calls.filter((c) => c.name === 'get_review_queue').length

  const res = await o.handle('Yes')
  assert.equal(res.intent, 'read_item')
  assert.match(res.speech, /API Gateway v2 contract, a spec at version 2/)
  assert.equal(inference.calls.route.length, routesBefore, 'the router must not run for an accepted offer')
  assert.equal(mcp.calls.filter((c) => c.name === 'get_review_queue').length, queuesBefore)
})

test('bare yes with nothing pending is gate-owned: the model cannot route it back to the previous intent', async () => {
  const mcp = makeMcpClient()
  const inference = makeInference({
    routeResult: { intent: 'review_queue', args: { all: false }, confidence: 0.95, reason: 're-run previous' },
    respondResult: { speech: 'SHOULD NOT BE USED' },
  })
  const o = new Orchestrator({ client: mcp, user: USER, inference })
  await o.handle('Review queue')
  o.ctx.pendingOffer = null
  const routesBefore = inference.calls.route.length
  const queuesBefore = mcp.calls.filter((c) => c.name === 'get_review_queue').length

  const res = await o.handle('Yes')
  assert.equal(res.intent, 'affirm')
  assert.equal(inference.calls.route.length, routesBefore, 'gate-owned intent must not call the model')
  assert.equal(mcp.calls.filter((c) => c.name === 'get_review_queue').length, queuesBefore)
  assert.match(res.speech, /^Yes to what\? There's nothing waiting for your confirmation right now\./)
  assert.match(res.speech, /Want me to pull up what's waiting for review\?$/)
})
