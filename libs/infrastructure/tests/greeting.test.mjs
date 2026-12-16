import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildGreeting } from '../server/greeting.mjs'

test('buildGreeting is time-of-day and timezone aware', () => {
  const now = new Date('2026-12-16T23:40:00Z') // 18:40 in New York, 08:40 in Tokyo
  const ny = buildGreeting({ name: 'Alex Chen', timeZone: 'America/New_York', now })
  assert.equal(ny, "Good evening, Alex. It's 6:40 pm on Wednesday 16 December.")
  const tokyo = buildGreeting({ name: 'Alex Chen', timeZone: 'Asia/Tokyo', now })
  assert.equal(tokyo, "Good morning, Alex. It's 8:40 am on Thursday 17 December.")
  const noName = buildGreeting({ timeZone: 'America/New_York', now })
  assert.equal(noName, "Good evening. It's 6:40 pm on Wednesday 16 December.")
})

test('buildGreeting falls back gracefully for missing or invalid time zones', () => {
  const now = new Date('2026-12-16T13:05:00Z')
  assert.match(buildGreeting({ name: 'Sam', timeZone: 'Not/AZone', now }), /^Good (morning|afternoon|evening), Sam\. It's \d{1,2}:\d{2} (am|pm) on /)
  assert.match(buildGreeting({ timeZone: null, now }), /^Good (morning|afternoon|evening)\. It's /)
})
