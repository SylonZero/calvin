import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Orchestrator } from '../../../libs/domain/src/orchestrator.mjs'
import { ConnectorRegistry, createCodePlansRegistryConnector, createClaudeCodeHarnessConnector } from '../../../libs/infrastructure/connectors/index.mjs'
import { loadRitualsFromDir } from '../../../libs/infrastructure/rituals.mjs'
import { openDatabase, recordDecision, startRitualRun, updateRitualRun, upsertProject, listDecisions } from '../../../libs/infrastructure/db/index.mjs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const RITUALS = loadRitualsFromDir(path.join(ROOT, 'rituals'))

function scriptedProvider(responses) {
  const queue = [...responses]
  return { id: 'scripted', model: 'scripted-model', chatWithTools: async () => queue.shift() || { content: 'ok', toolCalls: [] } }
}

/**
 * Done-when walkthrough: start a project, plan one feature, hand it to Claude
 * Code, review what changed, confirm a design note — no terminal, no help.
 * Runs once by typing and once by voice.
 */
async function runWalkthrough(modality) {
  const voiceCalls = []
  const writeCalls = []
  const harnessCalls = []
  const voice = { async callTool(name, args) { voiceCalls.push(name); return { ok: true } } }
  const write = { async callTool(name, args) { writeCalls.push({ name, args }); return { id: 'new-1', title: args.title } } }
  const harnessAdapter = {
    detect: () => ({ available: true, detail: 'fixture' }),
    listSessions: () => [{ sessionId: 'sess-abcdef12', status: 'done', lastMessage: 'Added the Auth v2 routes.', lastTimestamp: '2026-12-19T20:00:00Z' }],
    getSession: () => ({ sessionId: 'sess-abcdef12', status: 'done', filesTouched: ['/repo/app/src/auth.js'], tools: [{ name: 'Edit' }] }),
    startSession: async (opts) => { harnessCalls.push(opts); return { sessionId: 'sess-new', status: 'running' } },
    resumeSession: async () => ({}),
    stopSession: async () => ({ stopped: true }),
  }
  const connectors = new ConnectorRegistry({
    connectors: [createCodePlansRegistryConnector({ client: voice, writeClient: write }), createClaudeCodeHarnessConnector({ adapter: harnessAdapter, cwd: '/repo/app' })],
  })
  const db = openDatabase()
  const audit = {
    decision: (e) => recordDecision(db.db, e),
    ritualStart: (e) => startRitualRun(db.db, { ritualId: e.ritualId, title: e.title, modality: e.modality })?.id || null,
    ritualUpdate: (e) => updateRitualRun(db.db, e.id, { stepIndex: e.stepIndex, status: e.status, modality: e.modality }),
  }
  upsertProject(db.db, { name: 'My first app', repoPath: '/repo/app', active: true })
  const provider = scriptedProvider([
    { content: '', toolCalls: [{ id: 'c1', name: 'create_spec', args: { title: 'Auth v2', body: '## Overview\n\nAuth v2 replaces sessions.' } }] },
    { content: 'I drafted the Auth v2 spec.', toolCalls: [] },
  ])
  const o = new Orchestrator({ client: voice, user: { name: 'Alex' }, inference: provider, connectors, tier: 'model-led', rituals: RITUALS, audit })
  const say = (text) => o.handle(text, { modality })

  // 1. Start a project
  let res = await say('Start the start-a-project ritual')
  assert.equal(res.intent, 'start_ritual')
  assert.match(res.spoken, /Project setup/)
  res = await say('Stop the ritual')
  assert.equal(res.intent, 'exit_ritual')

  // 2. Plan a feature: draft a spec, read back, confirm
  res = await say('Draft a spec for Auth v2')
  assert.equal(res.intent, 'model_led')
  assert.equal(res.pending, true)
  assert.match(res.spoken, /Say yes to confirm/)
  res = await say('Yes')
  assert.equal(res.intent, 'confirm')
  assert.match(res.spoken, /^Done\./)
  assert.equal(writeCalls.filter((c) => c.name === 'create_spec').length, 1)

  // 3. Hand off to the harness: ritual stages a start_session proposal, yes starts it
  res = await say('Start the hand-off-to-harness ritual')
  assert.equal(res.intent, 'start_ritual')
  res = await say('next step')
  assert.equal(res.intent, 'ritual_next')
  assert.equal(res.pending, true)
  assert.match(res.spoken, /Say yes to confirm/)
  assert.equal(harnessCalls.length, 0, 'nothing starts before yes')
  res = await say('Yes')
  assert.equal(res.intent, 'confirm')
  assert.equal(harnessCalls.length, 1)
  assert.equal(harnessCalls[0].permissionMode, 'default')
  assert.deepEqual(harnessCalls[0].allowedTools, ['Read', 'Edit'])
  res = await say('Stop the ritual')

  // 4. Review what the harness did
  res = await say('Start the review-what-the-harness-did ritual')
  assert.equal(res.intent, 'start_ritual')
  assert.match(res.spoken, /sess-abc/)
  assert.match(res.spoken, /touched 1 file/)
  res = await say('Stop the ritual')

  // 5. Record a design note: read back, confirm
  res = await say('Start the record-a-design-note ritual')
  assert.equal(res.intent, 'start_ritual')
  assert.equal(res.pending, true)
  assert.match(res.spoken, /record design note/)
  res = await say('Yes')
  assert.equal(res.intent, 'confirm')
  assert.equal(writeCalls.filter((c) => c.name === 'record_design_note').length, 1)

  // Audit log: three confirmed writes with this modality, each with its own kind.
  const decisions = listDecisions(db.db)
  assert.equal(decisions.length, 3)
  assert.ok(decisions.every((d) => d.modality === modality))
  assert.deepEqual(decisions.map((d) => d.kind).sort(), ['design_note', 'harness_handoff', 'registry_write'])
  assert.equal(voiceCalls.filter((n) => ['create_spec', 'update_spec', 'create_code_plan', 'create_task', 'record_design_note'].includes(n)).length, 0, 'no write went through the voice endpoint')
  db.close()
}

test('done-when walkthrough passes by typing only', async () => {
  await runWalkthrough('text')
})

test('done-when walkthrough passes by voice only', async () => {
  await runWalkthrough('voice')
})
