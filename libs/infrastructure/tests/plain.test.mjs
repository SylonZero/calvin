import { test } from 'node:test'
import assert from 'node:assert/strict'
import { effortMinutes, plainRowLine, plainSectionLabel, plainWhy } from '../plain.mjs'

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
  assert.deepEqual(plainWhy({ section: 'look_again', subjectType: 'spec', version: 2, why: ['not started', 'required', '1 version changed'] }), ['Your review is required', '1 version changed since you approved'])
  assert.deepEqual(plainWhy({ section: 'blocking', subjectType: 'code_plan', version: 2, why: ['blocks 6 plans and tasks', 'last required reviewer'] }), ['It blocks 6 plans and tasks', 'Your decision is the last one it needs'])
})

test('section labels: unrequested is "No review yet"', () => {
  assert.equal(plainSectionLabel('unrequested'), 'No review yet')
  assert.equal(plainSectionLabel('blocking'), 'Needs your decision')
})

test('effortMinutes maps small/medium/large to minutes for "about N min left"', () => {
  assert.equal(effortMinutes('small'), 5)
  assert.equal(effortMinutes('medium'), 10)
  assert.equal(effortMinutes('large'), 20)
  assert.equal(effortMinutes(null), 5)
})
