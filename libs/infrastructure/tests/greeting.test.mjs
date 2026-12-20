import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildGreeting, buildSituation, buildDigestCard, buildSessionGreeting } from '../server/greeting.mjs'

test('buildGreeting is time-of-day aware and never says the clock time', () => {
  const now = new Date('2026-12-16T23:40:00Z') // 18:40 in New York, 08:40 in Tokyo
  const ny = buildGreeting({ name: 'Alex Chen', timeZone: 'America/New_York', now })
  assert.equal(ny, 'Good evening, Alex.')
  const tokyo = buildGreeting({ name: 'Alex Chen', timeZone: 'Asia/Tokyo', now })
  assert.equal(tokyo, 'Good morning, Alex.')
  const noName = buildGreeting({ timeZone: 'America/New_York', now })
  assert.equal(noName, 'Good evening.')
  // No clock time or date in the greeting.
  for (const text of [ny, tokyo, noName]) {
    assert.equal(/\d{1,2}:\d{2}|\bam\b|\bpm\b|December|Wednesday/i.test(text), false, `no time/date in: ${text}`)
  }
})

test('buildGreeting falls back gracefully for missing or invalid time zones and appends the situation', () => {
  const now = new Date('2026-12-16T13:05:00Z')
  assert.match(buildGreeting({ name: 'Sam', timeZone: 'Not/AZone', now }), /^Good (morning|afternoon|evening), Sam\.$/)
  assert.match(buildGreeting({ timeZone: null, now }), /^Good (morning|afternoon|evening)\.$/)
  assert.equal(
    buildGreeting({ name: 'Alex', timeZone: 'UTC', now: new Date('2026-12-16T15:00:00Z'), situation: 'One thing needs your decision: API Gateway v2 contract.' }),
    'Good afternoon, Alex. One thing needs your decision: API Gateway v2 contract.',
  )
})

const DESK = {
  connections: { codeplans: 'ok', agent: false, voice: false },
  queue: {
    total: 7,
    rows: [
      { title: 'API Gateway v2 contract', section: 'blocking', line: "Can't go live until you decide" },
      { title: 'Auth sessions', section: 'look_again', line: 'Changed since you approved it' },
      { title: 'Onboarding emails', section: 'requested', line: 'Waiting for your review' },
    ],
  },
  sessions: [],
}

test('buildSituation opens with the decision waiting, what is running, and what is waiting for review', () => {
  assert.equal(
    buildSituation(DESK),
    'One thing needs your decision: API Gateway v2 contract. Nothing is running, and 7 things are waiting for review.',
  )
  const runningDesk = { ...DESK, sessions: [{ status: 'running', title: 'Fix invoice PDF totals' }, { status: 'idle', title: 'Other' }] }
  assert.match(buildSituation(runningDesk), /One thing is running, and 7 things are waiting for review\.$/)
  const quiet = { connections: { codeplans: 'ok' }, queue: { total: 0, rows: [] }, sessions: [] }
  assert.equal(buildSituation(quiet), 'Nothing needs your decision right now. Nothing is running, and nothing is waiting for review.')
  assert.match(buildSituation({ connections: { codeplans: 'down' }, queue: { rows: [] }, sessions: [] }), /spec registry \(CodePlans\) isn't answering/)
})

test('buildDigestCard is the "Since you last looked" card (waiting on you / running / changed / asked)', () => {
  const card = buildDigestCard({ ...DESK, sessions: [{ status: 'running', title: 'Fix invoice PDF totals' }] })
  assert.equal(card.type, 'digest')
  assert.equal(card.kindLabel, 'Since you last looked')
  assert.deepEqual(card.rows.map((r) => r.label), ['Waiting on you', 'Running', 'Changed since you approved', 'Asked by someone'])
  assert.deepEqual(card.rows.map((r) => r.count), [1, 1, 1, 1])
  assert.equal(card.rows[0].detail, 'API Gateway v2 contract')
  assert.equal(card.rows[1].detail, 'Fix invoice PDF totals')
  assert.equal(buildDigestCard({ connections: { codeplans: 'down' } }), null)
})

test('buildSessionGreeting combines the part-of-day hello, situation sentence and digest card', () => {
  const res = buildSessionGreeting({ name: 'Alex Chen', timeZone: 'UTC', now: new Date('2026-12-16T15:00:00Z'), desk: DESK })
  assert.equal(res.speech, 'Good afternoon, Alex. One thing needs your decision: API Gateway v2 contract. Nothing is running, and 7 things are waiting for review.')
  assert.equal(res.card.type, 'digest')
  assert.equal(/\d{1,2}:\d{2}/.test(res.speech), false)
})
