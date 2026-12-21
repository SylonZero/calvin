import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../src/orchestrator.mjs'
import { createCodePlansRegistryConnector } from '../../infrastructure/connectors/codeplans.mjs'
import { ConnectorRegistry } from '../../infrastructure/connectors/contracts.mjs'
import { loadRitualsFromDir, ritualAllows } from '../../infrastructure/rituals.mjs'
import { createSittingQueue, SITTING_CONSTANTS } from '../../../tools/sitting-queue.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RITUALS = loadRitualsFromDir(path.resolve(HERE, '../../../rituals'))

function makeOrchestrator() {
  const fake = createSittingQueue()
  const connectors = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: fake })] })
  const audit = { decisions: [], decision: (e) => audit.decisions.push(e), ritualStart: () => null, ritualUpdate: () => {} }
  const o = new Orchestrator({ client: fake, user: { name: 'Alex', email: 'alex.chen@codeplans.local' }, inference: null, connectors, tier: 'routed', rituals: RITUALS, audit })
  o.ctx.walkthroughCheckedAt = SITTING_CONSTANTS.CHECKED_AT_LAST
  return { o, fake, audit }
}

test('morning check-in allows the decision tools a spec opened from it needs', () => {
  const r = RITUALS.find((x) => x.id === 'morning-triage')
  assert.ok(r)
  const state = { allowedTools: r.allowedTools }
  for (const tool of ['decide_review', 'approve_spec', 'add_comment', 'get_code_plan', 'list_comments']) {
    assert.equal(ritualAllows(state, tool), true, `${tool} is allowed during Morning check-in`)
  }
})

test('morning check-in: pick a spec, Approve it, Yes — the decision is recorded (no "not allowed in the ritual" error)', async () => {
  const { o, fake, audit } = makeOrchestrator()
  // Start the check-in: it lists what is new and what is blocking.
  let res = await o.handle('Start the morning triage', { modality: 'text' })
  assert.equal(res.intent, 'start_ritual')
  assert.equal(o.ctx.ritual.id, 'morning-triage')
  // Open the first item (Usage-based billing, a Tally spec).
  res = await o.handle('Next', { modality: 'text' })
  assert.equal(o.ctx.focusReview.subjectId, 's1')
  assert.equal(o.ctx.focusReview.title, 'Usage-based billing')
  // Approve → read-back → explicit yes records the decision.
  res = await o.handle('Approve it', { modality: 'text' })
  assert.equal(res.intent, 'decide')
  assert.equal(res.pending, true)
  assert.match(res.spoken, /^Confirm: Approve "Usage-based billing" — spec, version 2, Tally\./)
  assert.equal(fake.state.writes.length, 0, 'nothing written before yes')
  res = await o.handle('Yes', { modality: 'text' })
  assert.equal(res.intent, 'confirm')
  assert.equal(res.spoken.includes('is not allowed in the'), false, 'the ritual no longer blocks the decision')
  assert.match(res.spoken, /^Recorded\. "Usage-based billing" \(version 2\) is now approved\./)
  assert.equal(fake.state.writes[0].tool, 'decide_review')
  assert.equal(fake.state.writes[0].args.decision, 'approved')
  assert.equal(audit.decisions.length, 1)
})
