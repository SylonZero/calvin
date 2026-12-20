import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDatabase, createMemoryStore, createSessionSearch, decisionSearchText, MEMORY_CAPS, findOverlapFact, factsInForce, listMemories } from '../db/index.mjs'
import { createLearnedRitualStore, learnedRitualsDir } from '../learned-rituals.mjs'

function clock(start = '2026-12-20T08:00:00.000Z') {
  let t = Date.parse(start)
  const now = () => new Date(t).toISOString()
  now.advance = (ms) => {
    t += ms
  }
  return now
}

test('memory: propose/accept stores a fact in force; cap is 30 user and 50 per project', () => {
  const { db, close } = openDatabase()
  const now = clock()
  const memory = createMemoryStore(db, { now })
  assert.equal(MEMORY_CAPS.user, 30)
  assert.equal(MEMORY_CAPS.project, 50)

  const res = memory.remember({ scope: 'user', text: "I'm new to TypeScript", sourceKind: 'turn', sourceRef: 's-1' })
  assert.equal(res.ok, true)
  assert.equal(res.fact.text, "I'm new to TypeScript")
  assert.equal(res.fact.validFrom, now())
  assert.equal(res.fact.validTo, null)
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 1)

  // Fill the user cap; the 31st distinct fact is refused with a plain message.
  for (let i = 0; i < 29; i++) {
    const r = memory.remember({ scope: 'user', text: `zq${i}k xr${i}m` })
    assert.equal(r.ok, true, `fact ${i} accepted`)
  }
  assert.equal(memory.count({ scope: 'user' }), 30)
  const refused = memory.remember({ scope: 'user', text: 'qq9z ww9y' })
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, 'cap')
  assert.match(refused.error, /30/)
  assert.equal(memory.count({ scope: 'user' }), 30, 'nothing was written at the cap')

  // Project facts are counted per project and are separate from user facts.
  for (let i = 0; i < 50; i++) {
    assert.equal(memory.remember({ scope: 'project', projectId: 'p-1', text: `alpha${i} beta${i}` }).ok, true)
  }
  assert.equal(memory.count({ scope: 'project', projectId: 'p-1' }), 50)
  assert.equal(memory.remember({ scope: 'project', projectId: 'p-1', text: 'gamma9 delta9' }).ok, false)
  assert.equal(memory.remember({ scope: 'project', projectId: 'p-2', text: 'Other project uses pnpm' }).ok, true)
  close()
})

test('memory: supersede and forget close the old row (validTo + supersededBy), nothing is deleted', () => {
  const { db, close } = openDatabase()
  const now = clock()
  const memory = createMemoryStore(db, { now })
  const first = memory.remember({ scope: 'user', text: 'We use pnpm workspaces' }).fact
  now.advance(60_000)

  // A contradicting fact is detected and supersedes the old one.
  const overlap = memory.findOverlap({ scope: 'user', text: 'We use npm workspaces instead' })
  assert.equal(overlap.id, first.id)
  const second = memory.remember({ scope: 'user', text: 'We use npm workspaces instead' })
  assert.equal(second.ok, true)
  assert.equal(second.superseded.id, first.id)
  assert.equal(second.superseded.validTo, now())
  assert.equal(second.superseded.supersededBy, second.fact.id)

  const inForce = factsInForce(db, { scope: 'user', now: now() })
  assert.deepEqual(inForce.map((f) => f.text), ['We use npm workspaces instead'])
  const all = listMemories(db, { scope: 'user', includeClosed: true, now: now() })
  assert.equal(all.length, 2, 'the old row is kept, closed — not deleted')
  assert.equal(all.find((f) => f.id === first.id).validTo, now())

  // Forget closes the current fact too; the row remains.
  now.advance(60_000)
  const forgotten = memory.forget({ id: second.fact.id })
  assert.equal(forgotten.ok, true)
  assert.equal(forgotten.fact.validTo, now())
  assert.equal(memory.factsInForce({ scope: 'user' }).length, 0)
  assert.equal(listMemories(db, { scope: 'user', includeClosed: true }).length, 2)

  // Edit changes text in place (explicit Settings edit).
  const third = memory.remember({ scope: 'user', text: 'Use two-space indent' }).fact
  const edited = memory.edit({ id: third.id, text: 'Use four-space indent' })
  assert.equal(edited.ok, true)
  assert.equal(memory.factsInForce({ scope: 'user' })[0].text, 'Use four-space indent')

  // Cap does not block a supersede (it replaces an existing fact).
  for (let i = 0; i < 29; i++) memory.remember({ scope: 'user', text: `topic${i} value${i}` })
  assert.equal(memory.count({ scope: 'user' }), 30)
  const replaced = memory.remember({ scope: 'user', text: 'Use two-space indent instead' })
  assert.equal(replaced.ok, true, 'a contradicting fact at the cap supersedes instead of failing')
  assert.equal(replaced.superseded.text, 'Use four-space indent')
  close()
})

test('findOverlapFact matches facts that share subject tokens and ignores unrelated ones', () => {
  const facts = [{ id: 'a', text: 'We use pnpm workspaces' }, { id: 'b', text: 'The deploy window is Friday' }]
  assert.equal(findOverlapFact(facts, 'We use npm workspaces instead')?.id, 'a')
  assert.equal(findOverlapFact(facts, 'I prefer dark mode') ?? null, null)
})

test('FTS5 session search indexes plans, hand-offs, design notes, ritual runs and decisions with dates', () => {
  const { db, close } = openDatabase()
  const now = clock()
  const search = createSessionSearch(db, { now })
  search.index({ kind: 'turn', text: 'What did we decide about auth last week?\nWe agreed on OAuth device flow for the CLI.', ref: 'sess-1', at: '2026-12-13T10:00:00.000Z' })
  search.index({ kind: 'decision', text: decisionSearchText({ kind: 'review_decision', summary: 'Recorded. Approved the API Gateway v2 contract auth section.', targetRef: 'API Gateway v2 contract' }), ref: 'API Gateway v2 contract', at: '2026-12-14T11:00:00.000Z' })
  search.index({ kind: 'decision', text: decisionSearchText({ kind: 'harness_handoff', summary: 'Done. Started a Claude Code session for the metering pipeline.', targetRef: 'Hand off: Metering pipeline' }), ref: 'Hand off: Metering pipeline', at: '2026-12-15T14:00:00.000Z' })
  search.index({ kind: 'decision', text: decisionSearchText({ kind: 'design_note', summary: 'Done. Recorded a design note on API Gateway.', targetRef: 'What changed: API Gateway' }), ref: 'What changed: API Gateway', at: '2026-12-15T15:00:00.000Z' })
  search.index({ kind: 'ritual', text: 'Ritual completed: Plan a feature (step 3)', ref: 'run-1', at: '2026-12-15T09:00:00.000Z' })
  search.index({ kind: 'turn', text: 'What did we plan for billing?\nWe agreed to start with usage metering.', ref: 'sess-2', at: '2026-12-16T09:00:00.000Z' })

  const res = search.search('auth', { limit: 5 })
  assert.ok(res.matches.length >= 2)
  assert.ok(res.matches.every((m) => /auth/i.test(m.text)))
  assert.ok(res.matches.every((m) => typeof m.at === 'string' && m.at.length >= 10), 'matches carry their dates')
  assert.ok(res.matches.some((m) => m.kind === 'decision' && m.ref === 'API Gateway v2 contract'))

  // Decision kinds are indexed in plain words, never as raw kind names.
  assert.equal(decisionSearchText({ kind: 'harness_handoff', summary: 'Done. Handed off.', targetRef: 'Hand off: Metering' }), 'Hand-off: Done. Handed off. (Hand off: Metering)')
  assert.equal(decisionSearchText({ kind: 'design_note', summary: 'Done. Noted.', targetRef: 'What changed: API' }), 'Design note: Done. Noted. (What changed: API)')
  assert.equal(decisionSearchText({ kind: 'review_decision', summary: 'Recorded. Approved.' }), 'Decision: Recorded. Approved.')
  const handoff = search.search('metering', { limit: 10 })
  assert.ok(handoff.matches.some((m) => m.kind === 'decision' && /^Hand-off: /.test(m.text)))
  const note = search.search('design note', { limit: 10 })
  assert.ok(note.matches.some((m) => m.kind === 'decision' && /^Design note: /.test(m.text)))

  // Multi-word queries OR their tokens and still rank by relevance.
  const multi = search.search('auth metering', { limit: 5 })
  assert.ok(multi.matches.length >= 3)
  // Empty / punctuation-only queries return nothing rather than throwing.
  assert.deepEqual(search.search('   ').matches, [])
  assert.deepEqual(search.search('!!!').matches, [])
  close()
})

test('learned ritual store writes markdown to userData, marks it learned, and keeps the previous version', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-learned-rituals-'))
  const now = clock()
  const store = createLearnedRitualStore({ dir, now })
  const md = `---
id: plan-check
title: Plan check
role: Learned
description: Learned from a planning session
allowedTools: get_spec, create_spec
---

## 1. Read the spec
prompt: Which spec are we planning from?
tools: get_spec
exit: The spec has been read.
`
  const saved = store.save({ id: 'plan-check', markdown: md })
  assert.equal(saved.versionPath, null)
  const list = store.list()
  assert.equal(list.length, 1)
  assert.equal(list[0].id, 'plan-check')
  assert.equal(list[0].learned, true)
  assert.equal(list[0].steps.length, 1)

  now.advance(1000)
  const improved = md.replace('Which spec are we planning from?', 'Which spec are we planning from right now?')
  const saved2 = store.save({ id: 'plan-check', markdown: improved })
  assert.ok(saved2.versionPath && fs.existsSync(saved2.versionPath))
  assert.match(fs.readFileSync(saved2.versionPath, 'utf8'), /Which spec are we planning from\?/, 'the previous version is kept')
  assert.match(store.read('plan-check'), /Which spec are we planning from right now\?/)

  // Env override for tests and userData fallback.
  assert.equal(learnedRitualsDir({ env: { CALVIN_LEARNED_RITUALS_DIR: '/tmp/custom-rituals' } }), '/tmp/custom-rituals')
  assert.equal(learnedRitualsDir({ env: {}, settingsFile: '/data/calvin/config.json' }), '/data/calvin/learned-rituals')
})
