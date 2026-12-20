import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDatabase, createForemanStore, createMemoryForemanStore } from '../db/index.mjs'

test('migration creates foreman_events and the SQLite store round-trips an event', () => {
  const { db, sqlite, close } = openDatabase()
  const table = sqlite.prepare("select name from sqlite_master where type='table' and name='foreman_events'").get()
  assert.equal(table?.name, 'foreman_events')
  const store = createForemanStore(db, { now: () => '2026-12-20T07:00:00.000Z' })

  const row = store.upsert({
    kind: 'harness_finished',
    ref: 'sess-1',
    status: 'queued',
    firedAt: '2026-12-20T07:00:00.000Z',
    payload: { question: 'Claude Code finished the login task, 3 files changed. Want the summary?', intent: 'harness_status', args: { sessionId: 'sess-1' } },
  })
  assert.ok(row.id)
  assert.equal(row.kind, 'harness_finished')
  assert.equal(row.ref, 'sess-1')
  assert.equal(row.status, 'queued')
  assert.equal(row.payload.question, 'Claude Code finished the login task, 3 files changed. Want the summary?')
  assert.deepEqual(row.payload.args, { sessionId: 'sess-1' })

  // (kind, ref) is the dedupe key: upserting the same pair updates the same row.
  const again = store.upsert({ kind: 'harness_finished', ref: 'sess-1', status: 'offered', payload: { question: 'q2' } })
  assert.equal(again.id, row.id)
  assert.equal(again.status, 'offered')
  assert.equal(store.list({ kind: 'harness_finished' }).length, 1)

  // Snooze and resolve update status/timestamps in place.
  const snoozed = store.update(row.id, { status: 'snoozed', snoozedUntil: '2026-12-20T07:30:00.000Z' })
  assert.equal(snoozed.status, 'snoozed')
  assert.equal(snoozed.snoozedUntil, '2026-12-20T07:30:00.000Z')
  const accepted = store.update(row.id, { status: 'accepted', snoozedUntil: null, payload: { ...snoozed.payload, resolvedAt: '2026-12-20T07:05:00.000Z' } })
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.snoozedUntil, null)
  assert.equal(accepted.payload.resolvedAt, '2026-12-20T07:05:00.000Z')
  assert.equal(store.getById(row.id).status, 'accepted')
  assert.equal(store.get('harness_finished', 'sess-1').id, row.id)
  assert.equal(store.get('harness_finished', 'missing'), null)
  assert.equal(store.update('missing', { status: 'declined' }), null)
  close()
})

test('foreman events survive a database reopen so a restart never fires them again', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-foreman-db-'))
  const file = path.join(dir, 'calvin.db')
  const first = openDatabase({ file })
  const store1 = createForemanStore(first.db)
  store1.upsert({
    kind: 'blocking_review',
    ref: 's1',
    status: 'offered',
    firedAt: '2026-12-20T07:00:00.000Z',
    payload: { question: '"API Gateway v2 contract" now needs your decision. Want to see what needs your decision?' },
  })
  store1.upsert({ kind: 'handoff', ref: 'sess-9', status: 'watching', payload: { task: 'the login task' } })
  first.close()

  const second = openDatabase({ file })
  const store2 = createForemanStore(second.db)
  assert.equal(store2.get('blocking_review', 's1').status, 'offered')
  assert.equal(store2.get('blocking_review', 's1').payload.question, '"API Gateway v2 contract" now needs your decision. Want to see what needs your decision?')
  assert.equal(store2.get('handoff', 'sess-9').status, 'watching')
  assert.equal(store2.list().length, 2)
  second.close()
})

test('the in-memory store has the same shape for tests and no-database dev mode', () => {
  let now = '2026-12-20T07:00:00.000Z'
  const store = createMemoryForemanStore({ now: () => now })
  assert.equal(store.persistent, false)
  const row = store.upsert({ kind: 'scheduled_ritual', ref: 'morning-triage:2026-12-20', status: 'queued', payload: { intent: 'start_ritual' } })
  assert.equal(store.get('scheduled_ritual', 'morning-triage:2026-12-20').id, row.id)
  now = '2026-12-20T07:05:00.000Z'
  const updated = store.update(row.id, { status: 'snoozed', snoozedUntil: '2026-12-20T07:35:00.000Z' })
  assert.equal(updated.status, 'snoozed')
  assert.equal(updated.updatedAt, '2026-12-20T07:05:00.000Z')
  assert.equal(store.list({ status: 'snoozed' }).length, 1)
  assert.equal(store.list({ status: 'queued' }).length, 0)
  // Mutating the returned payload never mutates the store.
  updated.payload.intent = 'tampered'
  assert.equal(store.getById(row.id).payload.intent, 'start_ritual')
})
