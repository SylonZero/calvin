import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { currentRitualStep, findRitual, loadRitualsFromDir, parseRitual, parseRituals, ritualAllows, ritualView } from '../rituals.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

test('parseRitual reads front matter and steps from a markdown skill file', () => {
  const r = parseRitual(`---
id: demo
title: Demo ritual
role: Architect
description: A short demo
allowedTools: get_my_work, get_spec, diff_spec
---

## 1. Open the queue
say: What needs me?
tools: get_my_work
exit: Queue open.

## 2. Check the diff
say: What changed since I approved it?
tools: diff_spec
exit: Diff read.
`, { fileName: 'demo.md' })
  assert.equal(r.id, 'demo')
  assert.equal(r.title, 'Demo ritual')
  assert.equal(r.role, 'Architect')
  assert.deepEqual(r.allowedTools, ['get_my_work', 'get_spec', 'diff_spec'])
  assert.equal(r.steps.length, 2)
  assert.deepEqual(r.steps[0], { panel: '', id: 'open-the-queue', title: 'Open the queue', say: 'What needs me?', prompt: 'What needs me?', action: '', tools: ['get_my_work'], exit: 'Queue open.' })
  assert.equal(r.steps[1].tools[0], 'diff_spec')
})

test('parseRituals skips malformed files and loadRitualsFromDir loads the bundled rituals', () => {
  const parsed = parseRituals([{ name: 'ok.md', content: '---\nid: ok\ntitle: Ok\n---\n## 1. Step\nsay: hi\n' }, { name: 'bad.md', content: 'no steps here' }])
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].id, 'ok')

  const rituals = loadRitualsFromDir(path.join(ROOT, 'rituals'))
  assert.deepEqual(rituals.map((r) => r.id).sort(), ['hand-off-to-harness', 'morning-triage', 'plan-a-feature', 'queue-walkthrough', 'record-a-design-note', 'release-check', 'review-what-the-harness-did', 'spec-review', 'start-a-project'])
  for (const r of rituals) {
    assert.ok(r.steps.length >= 1, `${r.id} has steps`)
    assert.ok(r.allowedTools.length > 0, `${r.id} lists allowed tools`)
    assert.ok(r.steps.every((s) => (s.say || s.prompt || s.action) && s.tools.length), `${r.id} steps have a prompt or action plus tools`)
  }
  for (const id of ['spec-review', 'morning-triage', 'release-check']) {
    const r = rituals.find((x) => x.id === id)
    assert.ok(r.steps.length >= 4, `${id} has steps`)
    assert.equal(r.steps[0].action.length > 0, true, `${id} opens with a deterministic action`)
  }
  // The beginner rituals define the done-when path: start a project, plan a feature, hand off, review, design note.
  for (const id of ['start-a-project', 'plan-a-feature', 'hand-off-to-harness', 'review-what-the-harness-did', 'record-a-design-note']) {
    assert.ok(rituals.some((x) => x.id === id), `${id} ritual exists`)
  }
  assert.equal(findRitual(rituals, 'start the spec review ritual').id, 'spec-review')
  assert.equal(findRitual(rituals, 'run morning triage').id, 'morning-triage')
  assert.equal(findRitual(rituals, 'release check').id, 'release-check')
  assert.equal(findRitual(rituals, 'nonsense words'), null)
  // Old and new names both resolve to the same ritual ids (files/ids never changed).
  assert.equal(findRitual(rituals, 'start the morning check-in ritual').id, 'morning-triage')
  assert.equal(findRitual(rituals, 'start the queue walkthrough').id, 'queue-walkthrough')
  assert.equal(findRitual(rituals, 'start a review pass').id, 'queue-walkthrough')
  assert.equal(findRitual(rituals, 'build a feature').id, 'plan-a-feature')
  assert.equal(findRitual(rituals, 'plan a feature').id, 'plan-a-feature')
  assert.equal(findRitual(rituals, 'hand off to the harness').id, 'hand-off-to-harness')
  assert.equal(findRitual(rituals, 'hand off to claude code').id, 'hand-off-to-harness')
  assert.equal(findRitual(rituals, 'review what the harness did').id, 'review-what-the-harness-did')
  assert.equal(findRitual(rituals, 'what did claude code build').id, 'review-what-the-harness-did')
})

test('ritual titles and descriptions are user-facing plain words (no harness, no jargon)', () => {
  const rituals = loadRitualsFromDir(path.join(ROOT, 'rituals'))
  const byId = Object.fromEntries(rituals.map((r) => [r.id, r]))
  assert.equal(byId['morning-triage'].title, 'Morning check-in')
  assert.equal(byId['plan-a-feature'].title, 'Build a feature')
  assert.equal(byId['hand-off-to-harness'].title, 'Hand off to Claude Code')
  assert.equal(byId['queue-walkthrough'].title, 'Review pass')
  assert.equal(byId['record-a-design-note'].title, 'Record a design note')
  assert.equal(byId['release-check'].title, 'Release check')
  assert.equal(byId['start-a-project'].title, 'Start a project')
  for (const r of rituals) {
    const text = [r.title, r.description, ...r.steps.map((s) => `${s.title} ${s.prompt}`)].join('\n')
    assert.equal(/harness/i.test(text), false, `${r.id} user-facing text must not say harness`)
    assert.equal(/\b(read-back|defer|ratify|sitting)\b/i.test(text), false, `${r.id} user-facing text keeps plain words`)
    assert.equal(r.role === 'Beginner' || r.role === 'Code owner' || r.role === 'Eng manager' || r.role === 'Chief of staff', false, `${r.id} role is a friendly lens name`)
  }
})

test('ritualAllows, currentRitualStep and ritualView track progress', () => {
  const r = parseRitual('---\nid: t\ntitle: T\nallowedTools: a, b\n---\n## 1. One\nsay: one\ntools: a\n## 2. Two\nsay: two\ntools: b\n')
  const state = { ...r, steps: r.steps.map((s) => ({ ...s, status: 'todo' })), stepIndex: 0, completed: false }
  assert.equal(ritualAllows(state, 'a'), true)
  assert.equal(ritualAllows(state, 'c'), false)
  assert.equal(currentRitualStep(state).title, 'One')
  assert.deepEqual(ritualView(state).steps.map((s) => s.status), ['now', 'todo'])
  state.stepIndex = 1
  assert.deepEqual(ritualView(state).steps.map((s) => s.status), ['done', 'now'])
  state.completed = true
  assert.equal(currentRitualStep(state), null)
  assert.equal(ritualView(state).completed, true)
})
