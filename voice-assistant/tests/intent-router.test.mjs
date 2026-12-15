import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseIntent, extractNote, normalize } from '../src/intent-router.mjs'
import { createContext, createPendingConfirmation } from '../src/context.mjs'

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
