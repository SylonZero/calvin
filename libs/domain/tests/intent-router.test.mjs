import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseIntent, extractNote, normalize } from '../src/intent-router.mjs'
import { createContext, createPendingConfirmation, createPendingOffer } from '../src/context.mjs'

const ctx = () => createContext({ user: { name: 'Alex Chen' } })

test('normalize strips punctuation and case', () => {
  assert.equal(normalize("What's on my plate?!"), 'whats on my plate')
})

const cases = [
  ["What's on my plate?", 'my_work', {}],
  ["What's on my plate across all products?", 'my_work', { all: true }],
  ['What needs me?', 'needs_you', {}],
  ["What's in flight?", 'in_flight', {}],
  ["What am I watching?", 'watching', {}],
  ['Switch to Codeplans API', 'switch_product', { query: 'codeplans api' }],
  ['Open API Gateway', 'switch_asset', { query: 'api gateway' }],
  ['Who owns this?', 'who_owns', { query: null }],
  ['Who owns Auth Service?', 'who_owns', { query: 'auth service' }],
  ['What depends on this?', 'dependencies', { query: null }],
  ['Where am I?', 'where_am_i', {}],
  ['List products', 'list_products', {}],
  ['Review queue', 'review_queue', {}],
  ["What's blocking?", 'review_section', { section: 'blocking' }],
  ['Look again', 'review_section', { section: 'look_again' }],
  ['Catch up', 'review_section', { section: 'catch_up' }],
  ['Not yet requested', 'review_section', { section: 'unrequested' }],
  ['Tell me about the first one', 'read_item', { index: 0 }],
  ['Read the second one', 'read_item', { index: 1 }],
  ['Number 3', 'read_item', { index: 2 }],
  ['Plans at risk', 'panel', { panel: 'plansAtRisk' }],
  ['My owned assets', 'panel', { panel: 'ownedAssets' }],
  ['Stale deliveries', 'panel', { panel: 'staleDeliveries' }],
  ['Release readiness', 'panel', { panel: 'releaseReadiness' }],
  ['Switch to architect view', 'switch_lens', { lens: 'architect' }],
  ['Use code owner lens', 'switch_lens', { lens: 'code_owner' }],
  ['Approve it', 'decide', { decision: 'approved' }],
  ['Request changes', 'decide', { decision: 'changes_requested' }],
  ['Request changes because the sunset window is too short', 'decide', { decision: 'changes_requested', note: 'the sunset window is too short' }],
  ['Help', 'help', {}],
  ['Reset', 'reset', {}],
  ['Search for gateway', 'search', { query: 'gateway' }],
]

for (const [text, intent, args] of cases) {
  test(`routes "${text}" → ${intent}`, () => {
    const got = parseIntent(text, ctx())
    assert.equal(got.intent, intent)
    for (const [k, v] of Object.entries(args)) assert.equal(got.args[k], v)
  })
}

test('yes/no only mean confirm/cancel while a confirmation is pending', () => {
  const c = ctx()
  assert.notEqual(parseIntent('Yes', c).intent, 'confirm')
  c.pendingConfirmation = createPendingConfirmation({
    decision: 'approved', subjectType: 'spec', subjectId: 's1', title: 'T', version: 2, readback: 'Confirm?',
  })
  assert.equal(parseIntent('Yes', c).intent, 'confirm')
  assert.equal(parseIntent('Yeah, go ahead', c).intent, 'confirm')
  assert.equal(parseIntent('No', c).intent, 'cancel')
  assert.equal(parseIntent('Cancel', c).intent, 'cancel')
})

test('expired confirmation does not capture yes', () => {
  const c = ctx()
  c.pendingConfirmation = createPendingConfirmation({
    decision: 'approved', subjectType: 'spec', subjectId: 's1', title: 'T', version: 2, readback: 'Confirm?', ttlMs: -1,
  })
  assert.notEqual(parseIntent('Yes', c).intent, 'confirm')
})

test('awaiting note captures "because …" as provide_note', () => {
  const c = ctx()
  c.awaitingNote = { decision: 'changes_requested' }
  const got = parseIntent('Because the v1 sunset window is too short', c)
  assert.equal(got.intent, 'provide_note')
  assert.equal(got.args.note, 'the v1 sunset window is too short')
  assert.equal(got.args.decision, 'changes_requested')
})

test('extractNote understands note:/because/saying', () => {
  assert.equal(extractNote('approve note: ship it'), 'ship it')
  assert.equal(extractNote('request changes because tests are missing'), 'tests are missing')
  assert.equal(extractNote('comment saying looks good to me'), 'looks good to me')
  assert.equal(extractNote('approve it'), null)
})

test('unknown utterances fall through', () => {
  assert.equal(parseIntent('purple monkey dishwasher', ctx()).intent, 'unknown')
  assert.equal(parseIntent('   ', ctx()).intent, 'empty')
})


// ---------- pending offers ----------

function withOffer(extra = {}) {
  const c = ctx()
  c.pendingOffer = createPendingOffer({ intent: 'read_item', args: { index: 0 }, say: 'tell me about the first one', question: 'Want me to go through the first one?', ...extra })
  return c
}

test('a pending offer resolves yes to the offered intent and args', () => {
  for (const yes of ['Yes', 'Yes please', 'Sure', 'Go ahead', 'yeah, go ahead', 'ok']) {
    const got = parseIntent(yes, withOffer())
    assert.equal(got.intent, 'read_item', yes)
    assert.deepEqual(got.args, { index: 0 }, yes)
    assert.equal(got.viaOffer, true, yes)
  }
})

test('a pending offer for a decision resolves yes to decide (the read-back gate still applies)', () => {
  const c = withOffer({ intent: 'decide', args: { decision: 'approved', note: null }, say: 'approve it', question: 'Want me to prepare that approval?' })
  const got = parseIntent('Yes', c)
  assert.equal(got.intent, 'decide')
  assert.deepEqual(got.args, { decision: 'approved', note: null })
  assert.equal(got.viaOffer, true)
})

test('no declines a pending offer and clears it', () => {
  for (const no of ['No', 'Nope', 'No thanks', 'No, thanks']) {
    const c = withOffer()
    const got = parseIntent(no, c)
    assert.equal(got.intent, 'decline_offer', no)
    assert.equal(got.viaOffer, undefined, no)
  }
})

test('a pending decision always takes priority over a pending offer', () => {
  const c = withOffer()
  c.pendingConfirmation = createPendingConfirmation({
    decision: 'approved', subjectType: 'spec', subjectId: 's1', title: 'T', version: 2, readback: 'Confirm?',
  })
  assert.equal(parseIntent('Yes', c).intent, 'confirm')
  assert.equal(parseIntent('No', c).intent, 'cancel')
})

test('an expired offer does not capture yes or no', () => {
  const c = withOffer({ ttlMs: -1 })
  assert.equal(parseIntent('Yes', c).intent, 'affirm')
  assert.equal(parseIntent('No', c).intent, 'decline')
})

test('bare yes or no with nothing pending is affirm/decline, never the previous intent', () => {
  const c = ctx()
  c.lastIntent = { intent: 'review_queue', args: { all: false } }
  assert.equal(parseIntent('Yes', c).intent, 'affirm')
  assert.equal(parseIntent('Sure', c).intent, 'affirm')
  assert.equal(parseIntent('Go ahead', c).intent, 'affirm')
  assert.equal(parseIntent('No', c).intent, 'decline')
  assert.equal(parseIntent('Nope', c).intent, 'decline')
  // A longer command that merely starts with "ok" is not a bare yes.
  assert.equal(parseIntent("ok what's on my plate", c).intent, 'my_work')
})

test('"the second one instead" after an offer for the first picks the second item', () => {
  const c = withOffer()
  c.lastList = { kind: 'reviewQueue', items: [{ title: 'One', subjectType: 'spec', subjectId: 's1' }, { title: 'Two', subjectType: 'spec', subjectId: 's2' }] }
  const got = parseIntent('The second one instead', c)
  assert.equal(got.intent, 'read_item')
  assert.deepEqual(got.args, { index: 1 })
  assert.equal(got.viaOffer, undefined)
  const no = parseIntent('no, the second one instead', c)
  assert.equal(no.intent, 'read_item')
  assert.deepEqual(no.args, { index: 1 })
})

test('deterministic fixes: "waiting for me" is my_work and "read that again" is repeat', () => {
  assert.equal(parseIntent('Give me the rundown on what is waiting for me', ctx()).intent, 'my_work')
  assert.equal(parseIntent('Read that again', ctx()).intent, 'repeat')
  assert.equal(parseIntent('repeat that', ctx()).intent, 'repeat')
  assert.equal(parseIntent('Look again', ctx()).intent, 'review_section')
})
