import { test } from 'node:test'
import assert from 'node:assert/strict'
import { effortMinutes, plainRowLine, plainSectionLabel, plainSectionLabelFor, plainWhy } from '../plain.mjs'

test('plainRowLine writes one plain line per row from the data, never the raw CodePlans headline', () => {
  assert.equal(
    plainRowLine({ subjectType: 'code_plan', version: 2, section: 'catch_up', running: true, headline: 'plan, version 2 is in flight or delivered with no approval; request review' }),
    'Code plan v2 is being built but nobody has approved it',
  )
  assert.equal(
    plainRowLine({ subjectType: 'code_plan', version: 2, section: 'catch_up', running: false, deliveryState: 'delivered' }),
    'Code plan v2 is built but nobody has approved it',
  )
  assert.equal(plainRowLine({ subjectType: 'spec', version: 1, section: 'unrequested', headline: 'ratify' }), 'Spec v1 has no review yet')
  assert.equal(plainRowLine({ subjectType: 'spec', version: 5, section: 'look_again' }), 'Changed since you approved it')
  assert.equal(plainRowLine({ subjectType: 'spec', version: 5, section: 'look_again', versionsBehind: 2 }), 'Changed since you approved it · 2 versions behind')
  assert.equal(plainRowLine({ subjectType: 'code_plan', version: 2, section: 'blocking', required: true }), "Can't go live until you decide")
  assert.equal(plainRowLine({ subjectType: 'spec', version: 1, section: 'requested', requestedByName: 'Priya' }), 'Asked of you by Priya')
  assert.equal(plainRowLine({ subjectType: 'spec', version: 1, section: 'requested' }), 'Waiting for your review')
  assert.equal(plainRowLine({ subjectType: 'spec', version: 1, section: 'optional' }), 'Optional review')
})

test('plainWhy turns reason tags into plain reasons', () => {
  assert.deepEqual(plainWhy({ section: 'blocking', subjectType: 'code_plan', version: 2, why: ['gated', 'required', 'last required reviewer'] }), [
    'This product is gated',
    'Your review is required',
    'Your decision is the last one it needs',
  ])
  assert.deepEqual(plainWhy({ section: 'look_again', subjectType: 'spec', version: 2, why: ['1 version changed'] }), ['1 version changed since you approved'])
  assert.deepEqual(plainWhy({ section: 'unrequested', subjectType: 'spec', version: 1, why: [] }), ['Spec v1 has no review yet'])
  assert.deepEqual(plainWhy({ section: 'look_again', subjectType: 'spec', version: 2, why: ['not started', 'required', '1 version changed'] }), ['No work has started on it yet', 'Your review is required', '1 version changed since you approved'])
  assert.deepEqual(plainWhy({ section: 'blocking', subjectType: 'code_plan', version: 2, why: ['blocks 6 plans and tasks', 'last required reviewer'] }), ['It blocks 6 plans and tasks', 'Your decision is the last one it needs'])
})

test('plainWhy maps every CodePlans reason tag to a plain phrase — no raw tag ever reaches the card', () => {
  // Every tag lib/review-rank.ts can emit in CodePlans.
  const rawTags = [
    'blocks 6 plans and tasks',
    'blocks 1 activation or task',
    'last required reviewer',
    'overdue',
    'due within 3 days',
    'work in flight',
    'already delivered',
    'not started',
    'required',
    'optional',
    '1 version changed',
    '3 versions changed',
    'critical work item linked',
    'high work item linked',
    'waiting 9 days',
    'waiting 1 day',
    'deferred until changed',
    'mentioned',
    'gated',
    'some future tag nobody mapped yet',
  ]
  const why = plainWhy({ section: 'requested', subjectType: 'spec', version: 2, why: rawTags })
  assert.equal(why.length, rawTags.length - 1, 'every known tag maps; an unknown tag is dropped, never shown raw')
  for (const raw of rawTags.slice(0, -1)) {
    assert.equal(why.includes(raw), false, `raw tag "${raw}" must not reach the card`)
  }
  for (const phrase of why) {
    assert.match(phrase, /^[A-Z0-9]/, `plain phrase starts with a capital or a number: "${phrase}"`)
    assert.equal(phrase.includes('_'), false, `no raw tag text: "${phrase}"`)
  }
  assert.ok(why.includes("It's past its review date"))
  assert.ok(why.includes('Code is already being built against it'))
  assert.ok(why.includes('Your review is required'))
  assert.ok(why.includes("It's been waiting 9 days"))
  assert.ok(why.includes('It blocks 1 activation or task'))
})

test('section labels: unrequested is "No review yet"', () => {
  assert.equal(plainSectionLabel('unrequested'), 'No review yet')
  assert.equal(plainSectionLabel('blocking'), 'Needs your decision')
})

test('a blocking row the user cannot decide is "Waiting on your comment", not "Needs your decision"', () => {
  const row = { section: 'blocking', subjectType: 'spec', version: 2, canDecide: false, canRatify: false, required: true }
  assert.equal(plainSectionLabelFor(row), 'Waiting on your comment')
  assert.equal(plainRowLine(row), 'Waiting on your comment')
  assert.equal(plainSectionLabelFor({ ...row, canDecide: true }), 'Needs your decision')
  assert.equal(plainRowLine({ ...row, canDecide: true, canRatify: false }), "Can't go live until you decide")
  // A ratifier can still approve, so it keeps the decision label.
  assert.equal(plainSectionLabelFor({ ...row, canRatify: true }), 'Needs your decision')
})

test('effortMinutes maps small/medium/large to minutes for "about N min left"', () => {
  assert.equal(effortMinutes('small'), 5)
  assert.equal(effortMinutes('medium'), 10)
  assert.equal(effortMinutes('large'), 20)
  assert.equal(effortMinutes(null), 5)
})
