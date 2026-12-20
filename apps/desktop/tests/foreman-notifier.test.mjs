import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createForemanNotifier } from '../lib/foreman-notifier.mjs'

test('notifies once per pending foreman event while the window is unfocused', async () => {
  const shown = []
  let focused = false
  let pending = { id: 'e1', kind: 'harness_finished', ref: 'sess-1', question: 'Claude Code finished the login task, 3 files changed. Want the summary?' }
  const notifier = createForemanNotifier({
    fetchPending: async () => ({ enabled: true, pending }),
    isFocused: () => focused,
    showNotification: (n) => shown.push(n),
  })

  const first = await notifier.poll()
  assert.equal(first.id, 'e1')
  assert.equal(shown.length, 1)
  assert.equal(shown[0].title, 'Calvin')
  assert.equal(shown[0].body, pending.question)
  assert.equal(shown[0].pending.id, 'e1')

  // Same event on the next poll: no duplicate notification.
  assert.equal(await notifier.poll(), null)
  assert.equal(shown.length, 1)

  // A different event notifies.
  pending.id = 'e2'
  pending.question = 'Morning check-in is due — want to run it?'
  assert.equal((await notifier.poll()).id, 'e2')
  assert.equal(shown.length, 2)
  assert.equal(shown[1].body, 'Morning check-in is due — want to run it?')

  // Focused window: no OS notification.
  focused = true
  pending.id = 'e3'
  assert.equal(await notifier.poll(), null)
  assert.equal(shown.length, 2)

  // Nothing pending: no notification.
  focused = false
  pending = null
  assert.equal(await notifier.poll(), null)
  assert.equal(shown.length, 2)
})

test('a failing poll never throws and a missing question falls back to the body', async () => {
  const shown = []
  const broken = createForemanNotifier({
    fetchPending: async () => {
      throw new Error('orchestrator down')
    },
    isFocused: () => false,
    showNotification: (n) => shown.push(n),
  })
  assert.equal(await broken.poll(), null)
  assert.equal(shown.length, 0)

  const bodyOnly = createForemanNotifier({
    fetchPending: async () => ({ pending: { id: 'e9', body: 'Your scheduled morning triage is due.' } }),
    isFocused: () => false,
    showNotification: (n) => shown.push(n),
  })
  await bodyOnly.poll()
  assert.equal(shown[0].body, 'Your scheduled morning triage is due.')
})

test('start registers one interval and stop clears it', () => {
  let registered = null
  let cleared = null
  const notifier = createForemanNotifier({
    fetchPending: async () => ({ pending: null }),
    intervalMs: 5000,
    setIntervalImpl: (fn, ms) => {
      registered = { fn, ms }
      return { id: 'timer-1' }
    },
    clearIntervalImpl: (timer) => {
      cleared = timer
    },
  })
  notifier.start()
  notifier.start() // idempotent
  assert.equal(registered.ms, 5000)
  notifier.stop()
  assert.deepEqual(cleared, { id: 'timer-1' })
})
