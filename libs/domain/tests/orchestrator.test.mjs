import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Orchestrator } from '../src/orchestrator.mjs'

const PRODUCTS = [
  { id: 'p-api', name: 'Codeplans API', slug: 'codeplans-api', description: 'Backend API services', assetCount: 4, activePlanCount: 2, specCount: 1, workItemCount: 4 },
  { id: 'p-web', name: 'Codeplans Platform', slug: 'codeplans-platform', description: 'Core web app', assetCount: 8, activePlanCount: 3, specCount: 3, workItemCount: 12 },
]

const ASSETS = [
  { id: 'a-gw', productId: 'p-api', name: 'API Gateway', type: 'service', layer: 'edge', owners: [{ name: 'Sarah Kim' }], health: 'healthy', techDebtScore: 18, openDebtCount: 1, dependencies: [], description: 'Public-facing API gateway' },
  { id: 'a-worker', productId: 'p-api', name: 'Worker Service', type: 'service', owners: [], health: 'healthy', techDebtScore: 22, dependencies: [] },
]

const NEEDS_YOU = [
  { key: 'review:r1', kind: 'review', verb: 'Review', title: 'API Gateway v2 contract', detail: 'Spec · requested by Sarah Kim · required', reason: 'architect', productName: 'Codeplans API', urgent: true, lenses: ['architect'], section: 'blocking', rank: 1, url: '/specs/s1#review' },
  { key: 'triage:w1', kind: 'triage', verb: 'Triage', title: 'Export plans to CSV', detail: 'feature · low · no owner or plan', reason: 'eng_manager', productName: 'Codeplans Platform', urgent: false, lenses: ['eng_manager'], url: '/work-items?item=w1' },
]

const RQ_ROW = {
  key: 'review:r1', subjectType: 'spec', subjectId: 's1', title: 'API Gateway v2 contract', productId: 'p-api', product: 'Codeplans API',
  section: 'blocking', verb: 'Review', reason: 'architect', lenses: ['architect'], why: ['last required reviewer', 'overdue'], effort: 'small',
  reviewId: 'r1', reviewState: 'open', version: 2, deliveryState: 'in_flight', canDecide: true, canRatify: true, rank: 1,
}

const RQ_SUMMARY = {
  total: 1, totals: { spec: 1, code_plan: 0 },
  sections: [
    { section: 'blocking', label: 'Blocking others', count: 1, top: 'API Gateway v2 contract' },
    { section: 'look_again', label: 'Look again', count: 0, top: null },
    { section: 'catch_up', label: 'Catch up', count: 0, top: null },
  ],
  next: [RQ_ROW],
  suggestedPass: [{ section: 'blocking', count: 1 }],
}

const SPEC = { id: 's1', title: 'API Gateway v2 contract', body: '## Versioning\n\nAll routes move under `/v2`. `/v1` stays for 12 months.', version: 2, status: 'in_review', specType: 'api', productName: 'Codeplans API' }

function makeClient({ canDecide = true, canRatify = true, decided = false } = {}) {
  const calls = []
  const client = {
    calls,
    async callTool(name, args = {}) {
      calls.push({ name, args })
      switch (name) {
        case 'list_products':
          return PRODUCTS
        case 'get_product':
          return { ...PRODUCTS.find((p) => p.slug === args.slug), assets: ASSETS, dependencies: [] }
        case 'get_asset':
          return { ...ASSETS[0], productName: 'Codeplans API', dependencyEdges: [{ direction: 'upstream', assetName: 'Auth Service' }, { direction: 'downstream', assetName: 'Mobile BFF' }] }
        case 'list_product_people':
          return { members: [{ name: 'Alex Chen', responsibility: 'architect', area: 'api' }, { name: 'Sarah Kim', responsibility: 'eng_manager', area: null }], codeOwners: [{ name: 'Sarah Kim', assets: [{ name: 'API Gateway' }] }] }
        case 'get_my_work':
          return {
            lenses: ['developer', 'code_owner', 'architect', 'eng_manager'],
            defaultLens: 'eng_manager',
            needsYou: decided ? NEEDS_YOU.filter((n) => n.kind !== 'review') : NEEDS_YOU,
            inFlight: { taskGroups: [], plans: [], specs: [] },
            watching: [],
            panels: { ownedAssets: [], staleDeliveries: [], reviewQueue: [], coordination: [], unlinkedSpecs: [], plansAtRisk: [], releaseReadiness: [], mergedNotShipped: [] },
          }
        case 'get_review_queue':
          if (args.section) return { items: decided ? [] : [RQ_ROW], total: decided ? 0 : 1 }
          return RQ_SUMMARY
        case 'get_spec':
          return SPEC
        case 'get_review':
          return {
            current: decided ? null : { id: 'r1', subjectVersion: 2, state: 'open', requestedByName: 'Sarah Kim', dueAt: '2026-10-03', note: 'Mainly want eyes on the v1 sunset window.' },
            viewer: { canDecide, canRatify },
          }
        case 'decide_review':
          return { state: args.decision, decision: args.decision }
        default:
          throw new Error(`Unexpected tool in fake client: ${name}`)
      }
    },
  }
  return client
}

const USER = { name: 'Alex Chen', email: 'alex.chen@codeplans.local', role: 'Owner, architect, eng manager' }

async function walkToRead(o) {
  await o.handle('Review queue')
  await o.handle("What's blocking?")
  return o.handle('Tell me about the first one')
}

test('my work summary calls get_my_work and reports bands', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  const res = await o.handle("What's on my plate?")
  assert.equal(res.intent, 'my_work')
  assert.deepEqual(res.toolCalls.map((c) => c.name), ['get_my_work'])
  assert.match(res.speech, /what's waiting on you across all products/)
  assert.match(res.speech, /2 things need you/)
  assert.match(res.detail, /NEEDS YOU \(2\)/)
})

test('switch product then open asset updates session context', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  let res = await o.handle('Switch to Codeplans API')
  assert.equal(res.intent, 'switch_product')
  assert.equal(res.state.product.name, 'Codeplans API')

  res = await o.handle('Open API Gateway')
  assert.equal(res.intent, 'switch_asset')
  assert.equal(res.state.asset.name, 'API Gateway')
  assert.match(res.speech, /Opened API Gateway/)
  assert.match(res.speech, /Sarah Kim/)

  res = await o.handle('Where am I?')
  assert.match(res.speech, /Codeplans API/)
  assert.match(res.speech, /API Gateway/)

  res = await o.handle('What depends on this?')
  assert.match(res.speech, /depends on Auth Service/)
  assert.match(res.speech, /depended on by Mobile BFF/)
})

test('ambiguous product names are clarified, then selectable by ordinal', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  let res = await o.handle('Switch to Codeplans')
  assert.match(res.speech, /found 2 products/)
  assert.equal(res.state.product, null)
  res = await o.handle('The first one')
  assert.equal(res.state.product.name, 'Codeplans API')
})

test('review queue → blocking → read → approve needs confirmation → yes records decide_review', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })

  let res = await o.handle('Review queue')
  assert.equal(res.intent, 'review_queue')
  assert.match(res.speech, /What's waiting for review has 1 item/)
  assert.match(res.speech, /1 needs your decision/)
  assert.match(res.speech, /Start here: 1, API Gateway v2 contract/)

  res = await o.handle("What's blocking?")
  assert.match(res.speech, /API Gateway v2 contract/)
  assert.match(res.speech, /last required reviewer/)

  res = await walkToRead(o)
  assert.equal(res.intent, 'read_item')
  assert.match(res.speech, /API Gateway v2 contract, a spec at version 2/)
  assert.match(res.speech, /You can decide this one/)
  assert.deepEqual(res.toolCalls.map((c) => c.name), ['get_spec', 'get_review'])

  res = await o.handle('Approve it')
  assert.equal(res.intent, 'decide')
  assert.equal(res.pending, true)
  assert.match(res.speech, /Confirm: Approve "API Gateway v2 contract" — spec, version 2/)
  assert.match(res.speech, /Calvin will save this in CodePlans as you, marked as done by Calvin\./)
  assert.equal(/API key|agent-recorded/.test(res.speech), false, 'plain confirmation words')
  assert.match(res.reply, /^Approve "API Gateway v2 contract"\? Say yes to record it, or no to cancel\.$/)
  assert.equal(client.calls.some((c) => c.name === 'decide_review'), false, 'must not mutate before confirmation')

  res = await o.handle('Yes')
  assert.equal(res.intent, 'confirm')
  assert.equal(res.pending, false)
  assert.match(res.speech, /Recorded\. "API Gateway v2 contract" \(version 2\) is now approved/)
  const decision = client.calls.find((c) => c.name === 'decide_review')
  assert.deepEqual(decision.args, { reviewId: 'r1', decision: 'approved', expectedVersion: 2, channel: 'chat' })

  // A voice confirmation is recorded with channel: 'voice'.
  client.calls.length = 0
  await walkToRead(o)
  await o.handle('Approve it', { modality: 'voice' })
  res = await o.handle('Yes', { modality: 'voice' })
  assert.equal(res.intent, 'confirm')
  const voiceDecision = client.calls.find((c) => c.name === 'decide_review')
  assert.equal(voiceDecision.args.channel, 'voice')
})

test('changes_requested requires a note, reads back, and no cancels without mutating', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  await walkToRead(o)

  let res = await o.handle('Request changes')
  assert.equal(res.intent, 'decide')
  assert.match(res.speech, /What note should I attach/)
  assert.equal(res.pending, false)

  res = await o.handle('Because the v1 sunset window is too short')
  assert.equal(res.intent, 'provide_note')
  assert.equal(res.pending, true)
  assert.match(res.speech, /Confirm: Request changes on "API Gateway v2 contract"/)
  assert.match(res.speech, /v1 sunset window is too short/)

  res = await o.handle('No')
  assert.equal(res.intent, 'cancel')
  assert.match(res.speech, /Cancelled\. Nothing was recorded/)
  assert.equal(client.calls.some((c) => c.name === 'decide_review'), false)
})

test('an unrelated command discards a pending confirmation so a later yes cannot record it', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  await walkToRead(o)
  let res = await o.handle('Approve it')
  assert.equal(res.pending, true)

  res = await o.handle("What's in flight?")
  assert.equal(res.intent, 'in_flight')
  assert.equal(res.pending, false)

  res = await o.handle('Yes')
  assert.notEqual(res.intent, 'confirm')
  assert.equal(client.calls.some((c) => c.name === 'decide_review'), false)
})

test('a non-reviewer cannot record an approval', async () => {
  const client = makeClient({ canDecide: false, canRatify: false })
  const o = new Orchestrator({ client, user: USER })
  await walkToRead(o)
  const res = await o.handle('Approve it')
  assert.equal(res.pending, false)
  assert.match(res.speech, /not a reviewer who can decide/)
  assert.equal(client.calls.some((c) => c.name === 'decide_review'), false)
})

test('lens switch filters needsYou to that lens', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  await o.handle("What's on my plate?")
  let res = await o.handle('Switch to architect view')
  assert.equal(res.intent, 'switch_lens')
  assert.match(res.speech, /architect lens/)
  assert.match(res.detail, /NEEDS YOU \(1\)/)

  res = await o.handle('Switch to code owner view')
  assert.match(res.speech, /nothing needs you right now/i)
})

test('lens unavailable to the role is refused', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  await o.handle("What's on my plate?")
  // Simulate a developer-only user by shrinking the returned lenses.
  o.ctx.lenses = ['developer']
  const res = await o.handle('Switch to architect view')
  assert.match(res.speech, /does not have the architect lens/)
})

test('unknown utterance gets a helpful fallback', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  const res = await o.handle('purple monkey dishwasher')
  assert.equal(res.intent, 'unknown')
  assert.match(res.speech, /didn't understand/)
})

test('reset clears context', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  await o.handle('Switch to Codeplans API')
  assert.equal(o.ctx.activeProduct.name, 'Codeplans API')
  const res = await o.handle('Reset')
  assert.equal(res.intent, 'reset')
  assert.equal(o.ctx.activeProduct, null)
  assert.equal(o.ctx.user.name, 'Alex Chen')
})

// ---------- pending offers, closing questions, repeat guard ----------

test('a reply ends with a deterministic offer question; yes runs the offer instead of the previous intent', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })

  let res = await o.handle('Review queue')
  assert.equal(res.intent, 'review_queue')
  assert.match(res.speech, /Want me to go through the first one\?$/)
  assert.equal(res.state.pendingOffer.intent, 'read_item')
  assert.deepEqual(res.state.pendingOffer.args, { index: 0 })
  assert.equal(res.state.pendingOffer.question, 'Want me to go through the first one?')
  const queueCalls = client.calls.filter((c) => c.name === 'get_review_queue').length

  // "Yes" runs the offer: read the first item, not another get_review_queue.
  res = await o.handle('Yes')
  assert.equal(res.intent, 'read_item')
  assert.match(res.speech, /API Gateway v2 contract, a spec at version 2/)
  assert.equal(client.calls.filter((c) => c.name === 'get_review_queue').length, queueCalls, 'yes must not re-run the queue')
})

test('offers are never mutations: yes on an approval offer only reads it back, a second yes records', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  await walkToRead(o)

  let res = await o.handle('Approve it')
  assert.equal(res.intent, 'decide')
  assert.equal(res.pending, true)
  res = await o.handle('No')
  assert.equal(res.intent, 'cancel')
  assert.match(res.speech, /Cancelled\. Nothing was recorded/)
  assert.equal(res.state.pendingOffer, null, 'no offer while a decision was pending')

  // Read the item again, then accept its approval offer.
  res = await o.handle('Read the first one')
  assert.equal(res.intent, 'read_item')
  assert.match(res.speech, /Want me to prepare that approval\?$/)
  assert.equal(res.state.pendingOffer.intent, 'decide')
  const decisionsBefore = client.calls.filter((c) => c.name === 'decide_review').length

  res = await o.handle('Yes')
  assert.equal(res.intent, 'decide')
  assert.equal(res.pending, true)
  assert.match(res.speech, /^Confirm: Approve "API Gateway v2 contract"/)
  assert.equal(client.calls.filter((c) => c.name === 'decide_review').length, decisionsBefore, 'yes on the offer must only read back')

  res = await o.handle('Yes')
  assert.equal(res.intent, 'confirm')
  assert.match(res.speech, /^Recorded\. "API Gateway v2 contract" \(version 2\) is now approved\.$/)
  assert.equal(client.calls.filter((c) => c.name === 'decide_review').length, decisionsBefore + 1)
})

test('no declines a pending offer and clears it without calling any tool', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  await o.handle('Review queue')
  const before = client.calls.length
  const res = await o.handle('No')
  assert.equal(res.intent, 'decline_offer')
  assert.match(res.speech, /^Okay, I will leave it\./)
  assert.equal(client.calls.length, before, 'no must not call any tool')
  assert.equal(res.state.pendingOffer.intent, 'review_queue', 'a fresh offer replaces the declined one')
})

test('bare yes or no with nothing pending asks a short clarifying question and never re-runs the previous intent', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  await o.handle('Review queue')
  const before = client.calls.length
  o.ctx.pendingOffer = null // nothing pending (expired or already answered)

  let res = await o.handle('Yes')
  assert.equal(res.intent, 'affirm')
  assert.match(res.speech, /^Yes to what\? There's nothing waiting for your confirmation right now\./)
  assert.match(res.speech, /Want me to pull up what's waiting for review\?$/)
  assert.equal(client.calls.length, before, 'bare yes must not re-run get_review_queue')
  assert.deepEqual(res.toolCalls, [])

  o.ctx.pendingOffer = null
  res = await o.handle('No')
  assert.equal(res.intent, 'decline')
  assert.match(res.speech, /^There's nothing pending to say no to\./)
  assert.equal(client.calls.length, before)
})

test('a pending decision always takes priority over a pending offer', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  await walkToRead(o)
  let res = await o.handle('Approve it')
  assert.equal(res.pending, true)
  o.ctx.pendingOffer = { intent: 'read_item', args: { index: 0 }, say: 'tell me about the first one', question: 'Want me to go through the first one?', expiresAt: Date.now() + 60_000 }
  res = await o.handle('Yes')
  assert.equal(res.intent, 'confirm')
  assert.match(res.speech, /^Recorded\./)
  assert.equal(o.ctx.pendingOffer, null)
})

test('the second one instead after an offer for the first picks the second item', async () => {
  const base = makeClient()
  const second = { ...RQ_ROW, key: 'review:r2', reviewId: 'r2', subjectId: 's2', title: 'Billing spec', rank: 2 }
  const client = {
    calls: base.calls,
    async callTool(name, args = {}) {
      if (name === 'get_review_queue' && !args.section) return { ...RQ_SUMMARY, total: 2, next: [RQ_ROW, second] }
      if (name === 'get_review_queue') return { items: [RQ_ROW, second], total: 2 }
      if (name === 'get_spec' && args.id === 's2') return { ...SPEC, id: 's2', title: 'Billing spec' }
      return base.callTool(name, args)
    },
  }
  const o = new Orchestrator({ client, user: USER })
  await o.handle('Review queue')
  assert.equal(o.ctx.pendingOffer.intent, 'read_item')
  assert.deepEqual(o.ctx.pendingOffer.args, { index: 0 })
  const res = await o.handle('The second one instead')
  assert.equal(res.intent, 'read_item')
  assert.match(res.speech, /Billing spec, a spec at version 2/)
  assert.equal(o.ctx.pendingOffer.intent, 'decide', 'the first offer is gone; the read item now offers its own next step')
})

test('repeating the same command does not replay the card; it says so briefly and offers the next step', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  const first = await o.handle('Review queue')
  assert.equal(first.intent, 'review_queue')
  const callsAfterFirst = client.calls.length

  const second = await o.handle('Review queue')
  assert.equal(second.intent, 'review_queue')
  assert.equal(client.calls.length, callsAfterFirst, 'the second turn must not call get_review_queue again')
  assert.deepEqual(second.toolCalls, [])
  assert.equal(second.speech, "That's the same as what I just read out. Want me to go through the first one?")
  assert.equal(second.state.pendingOffer.intent, 'read_item')

  const third = await o.handle('Yes')
  assert.equal(third.intent, 'read_item')
  assert.match(third.speech, /API Gateway v2 contract, a spec at version 2/)
})

test('replies only end with a yes/no question when an offer is registered', async () => {
  const o = new Orchestrator({ client: makeClient(), user: USER })
  const res = await o.handle('do the thing with the review')
  assert.equal(res.intent, 'unknown')
  assert.equal(res.state.pendingOffer, null)
  assert.equal(/\?$/.test(res.speech), false)
})

// ---------- one conversation engine: turn contract across modalities ----------

test('the same utterance by voice, text and card yields the same turn', async () => {
  const results = []
  for (const [modality, actionId] of [['voice', null], ['text', null], ['card', 'suggest:0']]) {
    const o = new Orchestrator({ client: makeClient(), user: USER })
    results.push(await o.handle('Review queue', { modality, actionId }))
  }
  const [voice, text, card] = results
  assert.equal(voice.modality, 'voice')
  assert.equal(text.modality, 'text')
  assert.equal(card.modality, 'card')
  assert.equal(card.actionId, 'suggest:0')
  for (const r of results) {
    assert.equal(r.intent, 'review_queue')
    assert.deepEqual(r.actions.map((a) => a.name), ['get_review_queue'])
    assert.equal(r.card.type, 'queue')
    assert.equal(r.reply, r.detail || r.reply)
    assert.equal(typeof r.spoken, 'string')
    assert.ok(r.spoken.endsWith('Want me to go through the first one?'))
    assert.ok(Array.isArray(r.offers) && r.offers[0].intent === 'read_item')
    assert.ok(Array.isArray(r.suggestions) && r.suggestions.includes('tell me about the first one'))
  }
  assert.equal(voice.speech, text.speech)
  assert.equal(text.card.title, voice.card.title)
})

test('the modality is recorded on the user turn in session history', async () => {
  const o = new Orchestrator({ client: makeClient(), user: USER })
  await o.handle('Review queue', { modality: 'card', actionId: 'suggest:0' })
  const userTurn = o.ctx.history.find((h) => h.role === 'user')
  assert.equal(userTurn.modality, 'card')
  assert.equal(userTurn.actionId, 'suggest:0')
  await o.handle('Yes', { modality: 'voice' })
  const last = o.ctx.history.filter((h) => h.role === 'user').at(-1)
  assert.equal(last.modality, 'voice')
})

test('a card click on the confirm button and a typed yes resolve the same pending decision', async () => {
  const o1 = new Orchestrator({ client: makeClient(), user: USER })
  await walkToRead(o1)
  await o1.handle('Approve it')
  const byCard = await o1.handle('Yes', { modality: 'card', actionId: 'confirm' })

  const o2 = new Orchestrator({ client: makeClient(), user: USER })
  await walkToRead(o2)
  await o2.handle('Approve it')
  const byText = await o2.handle('Yes', { modality: 'text' })

  assert.equal(byCard.intent, 'confirm')
  assert.equal(byText.intent, 'confirm')
  assert.equal(byCard.speech, byText.speech)
  assert.equal(byCard.pending, false)
})

test('pasted error text is treated as data, never as a command', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  const pasted = 'TypeError: Cannot read properties of undefined (reading \'map\')\n    at renderQueue (/Users/alex/app/libs/ui/public/app.js:412:19)\n    at showResult (app.js:693:3)'
  const res = await o.handle(pasted, { modality: 'text' })
  assert.equal(res.intent, 'unknown')
  assert.deepEqual(res.toolCalls, [])
  assert.deepEqual(res.actions, [])
  assert.match(res.spoken, /pasted text rather than a command/)
  assert.match(res.reply, /treated it as data and did not run anything/)
  // The path and stack trace are not echoed back in speech.
  assert.equal(res.spoken.includes('/Users/alex'), false)
})

test('a short unknown utterance still gets the helpful fallback', async () => {
  const o = new Orchestrator({ client: makeClient(), user: USER })
  const res = await o.handle('frobnicate the widget')
  assert.equal(res.intent, 'unknown')
  assert.match(res.spoken, /I didn't understand "frobnicate the widget"/)
})

// ---------- audit: confirmed decisions and ritual runs ----------

test('confirmed decisions are audited with their modality and target; cancelled ones are not', async () => {
  const events = []
  const audit = {
    decision: (e) => events.push(e),
    ritualStart: () => 'run-1',
    ritualUpdate: (e) => events.push({ ritual: e }),
  }
  const o = new Orchestrator({ client: makeClient(), user: USER, audit })
  await walkToRead(o)
  await o.handle('Approve it')
  const res = await o.handle('Yes', { modality: 'card', actionId: 'confirm' })
  assert.equal(res.intent, 'confirm')
  const decision = events.find((e) => e.kind)
  assert.ok(decision, 'a decision event was recorded')
  assert.equal(decision.kind, 'review_decision')
  assert.equal(decision.targetRef, 'API Gateway v2 contract')
  assert.equal(decision.modality, 'card')
  assert.ok(decision.confirmedAt)
  assert.match(decision.summary, /^Recorded\./)

  // A cancelled decision is not logged.
  const o2 = new Orchestrator({ client: makeClient(), user: USER, audit })
  await walkToRead(o2)
  await o2.handle('Approve it')
  const before = events.filter((e) => e.kind).length
  await o2.handle('No')
  assert.equal(events.filter((e) => e.kind).length, before)
})

test('a failing audit sink never breaks a turn', async () => {
  const o = new Orchestrator({
    client: makeClient(),
    user: USER,
    audit: {
      decision: () => {
        throw new Error('disk full')
      },
      ritualStart: () => {
        throw new Error('disk full')
      },
      ritualUpdate: () => {
        throw new Error('disk full')
      },
    },
  })
  await walkToRead(o)
  await o.handle('Approve it')
  const res = await o.handle('Yes')
  assert.equal(res.intent, 'confirm')
  assert.match(res.speech, /^Recorded\./)
})

test('ritual runs are audited on start, progress and completion', async () => {
  const { parseRitual } = await import('../../infrastructure/rituals.mjs')
  const ritual = parseRitual(`---
id: mini
title: Mini review
role: Architect
description: tiny
allowedTools: get_review_queue, get_spec, get_review
---
## 1. Pick a spec
action: queue_top
prompt: Which one?
tools: get_review_queue, get_spec, get_review
`)
  const events = []
  let n = 0
  const audit = {
    decision: () => {},
    ritualStart: (e) => {
      events.push({ type: 'start', ...e })
      return `run-${++n}`
    },
    ritualUpdate: (e) => events.push({ type: 'update', ...e }),
  }
  const client = {
    async callTool(name) {
      if (name === 'get_review_queue') return { total: 1, next: [{ rank: 1, title: 'Auth API v2', subjectType: 'spec', subjectId: 's1', version: 5, section: 'look_again', verb: 'Look again', why: [] }], sections: [] }
      if (name === 'get_spec') return { id: 's1', title: 'Auth API v2', body: '## Rollout\n\nx', version: 5, status: 'in_review', specType: 'api' }
      if (name === 'get_review') return { current: { id: 'r1', subjectVersion: 5, state: 'open' }, viewer: { canDecide: true } }
      return {}
    },
  }
  const o = new Orchestrator({ client, user: USER, rituals: [ritual], audit })
  await o.handle('Start the mini review ritual', { modality: 'voice' })
  assert.equal(events[0].type, 'start')
  assert.equal(events[0].modality, 'voice')
  assert.ok(events.some((e) => e.type === 'update' && e.id === 'run-1' && e.modality === 'voice'))
})

// ---------- connector framework ----------

test('with a connector registry every tool call goes through the curated toolset', async () => {
  const { ConnectorRegistry, createCodePlansRegistryConnector } = await import('../../infrastructure/connectors/index.mjs')
  const base = makeClient()
  const registry = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: base })] })
  const o = new Orchestrator({ client: base, user: USER, connectors: registry })
  const res = await o.handle("What's on my plate?")
  assert.equal(res.intent, 'my_work')
  assert.deepEqual(res.actions.map((a) => a.name), ['get_my_work'])

  // A tool outside the curated toolset (or forbidden) is refused before the client.
  const callsBefore = base.calls.length
  const refused = await (async () => {
    try {
      await registry.resolve('registry').callTool('delete_spec', {})
      return null
    } catch (err) {
      return err
    }
  })()
  assert.match(refused.message, /not in the codeplans registry toolset/)
  assert.equal(base.calls.length, callsBefore)
})

test('harness status reads Claude Code sessions from the harness connector and degrades cleanly without one', async () => {
  const { ConnectorRegistry, createClaudeCodeHarnessConnector } = await import('../../infrastructure/connectors/index.mjs')
  const adapter = {
    detect: () => ({ available: true }),
    listSessions: () => [{ sessionId: 'sess-12345678', status: 'done', lastMessage: 'Added the v2 route.', lastTimestamp: '2026-12-19T20:00:00Z' }],
    getSession: () => null,
  }
  const registry = new ConnectorRegistry({ connectors: [createClaudeCodeHarnessConnector({ adapter, cwd: '/repo/app' })] })
  const o = new Orchestrator({ client: makeClient(), user: USER, connectors: registry })
  const res = await o.handle('What is Claude Code doing?')
  assert.equal(res.intent, 'harness_status')
  assert.match(res.spoken, /You have 1 Claude Code session/)
  assert.match(res.spoken, /sess-123 is done/)
  assert.equal(res.card.type, 'queue')

  const bare = new Orchestrator({ client: makeClient(), user: USER })
  const none = await bare.handle('What is Claude Code doing?')
  assert.equal(none.intent, 'harness_status')
  assert.match(none.spoken, /Claude Code is not connected yet/)
})

test('lenses and pattern cards: attributed lens critique and suggest-only pattern cards', async () => {
  const o = new Orchestrator({ client: makeClient(), user: USER })
  await walkToRead(o)
  const lens = await o.handle("Look at this through Kent Beck's lens")
  assert.equal(lens.intent, 'lens_critique')
  assert.match(lens.spoken, /Kent Beck's lens \(Kent Beck, https:\/\/github\.com\/KentBeck\/BPlusTree3\)/)
  assert.match(lens.spoken, /simplest thing that could possibly work/)
  assert.equal(lens.card, null, 'no generic card for a lens critique')
  assert.match(lens.detail, /Kent Beck's lens/)

  const unknown = await o.handle("Look at this through nobody's lens")
  assert.equal(unknown.intent, 'lens_critique')
  assert.match(unknown.spoken, /I have these lenses/)

  const patterns = await o.handle('What patterns fit this?')
  assert.equal(patterns.intent, 'suggest_patterns')
  assert.match(patterns.spoken, /I only suggest/)
  assert.equal(patterns.card, null, 'no generic card for pattern suggestions')
  assert.match(patterns.detail, /Source:/)
})

test('wording: help text and review summaries never use CodePlans queue terms; new phrases route and old ones stay synonyms', async () => {
  const client = makeClient()
  const o = new Orchestrator({ client, user: USER })
  const help = await o.handle('help')
  const rq = await o.handle('Review queue')
  const blocking = await o.handle("What's blocking?")
  const mine = await o.handle("What's on my plate?")

  const output = [
    help.speech,
    help.detail,
    rq.speech,
    rq.detail,
    rq.card?.kindLabel,
    rq.card?.meta,
    ...(rq.card?.rows || []).map((r) => r.sectionLabel || ''),
    blocking.speech,
    blocking.detail,
    blocking.card?.kindLabel,
    ...(blocking.card?.rows || []).map((r) => r.sectionLabel || ''),
    mine.speech,
    mine.card?.kindLabel,
    String(mine.detail || '').split('\n')[0],
  ].join('\n')
  for (const term of [/My Work/i, /review queue/i, /top of the queue/i, /blocking others/i, /look again/i, /catch up/i, /requested of you/i, /not yet requested/i, /\blook_again\b/, /\bcatch_up\b/]) {
    assert.equal(term.test(output), false, `help/review wording must not contain ${term}`)
  }

  // The mockup labels are what Calvin says and shows instead.
  assert.match(rq.speech, /What's waiting for review has 1 item/)
  assert.match(rq.speech, /1 needs your decision/)
  assert.match(rq.speech, /Start here: 1, API Gateway v2 contract/)
  assert.match(rq.detail, /To review — /)
  assert.match(rq.detail, /Needs your decision/)
  assert.match(rq.detail, /\[Needs your decision\]/)
  assert.match(blocking.speech, /under "Needs your decision"/)
  assert.equal(rq.card.kindLabel, 'To review')
  assert.equal(blocking.card.kindLabel, 'Needs your decision')
  assert.equal(mine.card.kindLabel, 'Your desk')
  assert.match(mine.speech, /what's waiting on you/)
  assert.match(mine.speech, /what's waiting for review/)
  assert.match(help.speech, /what's waiting for review/)
  assert.match(help.detail, /what's waiting for review/)

  // The new phrasings route, and the old ones still work as synonyms.
  const routes = [
    ["What's waiting for review?", 'review_queue', null],
    ['what needs my decision?', 'review_section', 'blocking'],
    ['what changed since I approved?', 'review_section', 'look_again'],
    ["what's been asked of me?", 'review_section', 'requested'],
    ['what did someone ask me for?', 'review_section', 'requested'],
    ['review queue', 'review_queue', null],
    ["what's blocking", 'review_section', 'blocking'],
    ['catch up', 'review_section', 'catch_up'],
    ['my work', 'my_work', null],
  ]
  for (const [utterance, intent, section] of routes) {
    const res = await o.handle(utterance)
    assert.equal(res.intent, intent, utterance)
    if (section) assert.equal(o.ctx.lastIntent?.args?.section, section, utterance)
  }
})
