import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../src/orchestrator.mjs'
import { createCodePlansRegistryConnector } from '../../infrastructure/connectors/codeplans.mjs'
import { ConnectorRegistry } from '../../infrastructure/connectors/contracts.mjs'
import { loadRitualsFromDir } from '../../infrastructure/rituals.mjs'
import { CLOUD_CAPABILITIES } from '../../infrastructure/inference/cloud.mjs'
import { createSittingQueue, SITTING_CONSTANTS } from '../../../tools/sitting-queue.mjs'
import {
  buildAgenda,
  composeBrief,
  composeItemBrief,
  composeClose,
  channelForModality,
  prepareWalkthroughProposal,
  readbackForProposal,
  outcomeFromConfirmation,
} from '../src/walkthrough.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RITUALS = loadRitualsFromDir(path.resolve(HERE, '../../../rituals'))

function scriptedProvider(responses) {
  const seen = []
  const queue = [...responses]
  return {
    id: 'scripted',
    model: 'scripted-model',
    capabilities: CLOUD_CAPABILITIES,
    seen,
    async chatWithTools(req) {
      seen.push(req)
      return queue.shift() || { content: 'done', toolCalls: [] }
    },
  }
}

function makeOrchestrator(provider, { checkedAt = null } = {}) {
  const fake = createSittingQueue()
  const connectors = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client: fake })] })
  const audit = { decisions: [], rituals: [], decision: (e) => audit.decisions.push(e), ritualStart: () => null, ritualUpdate: () => {} }
  const o = new Orchestrator({ client: fake, user: { name: 'Alex', email: 'alex.chen@codeplans.local' }, inference: provider, connectors, tier: 'model-led', rituals: RITUALS, audit })
  if (checkedAt) o.ctx.walkthroughCheckedAt = checkedAt
  return { o, fake, audit }
}

// ---------- unit: pure helpers ----------

test('walkthrough helpers: channel, agenda from suggestedPass, brief, close', () => {
  assert.equal(channelForModality('voice'), 'voice')
  assert.equal(channelForModality('text'), 'chat')
  assert.equal(channelForModality('card'), 'chat')

  const fake = createSittingQueue()
  const summary = fake.state && { total: 3, sections: [{ section: 'blocking', count: 1 }, { section: 'requested', count: 2 }], suggestedPass: [{ section: 'blocking', count: 1 }, { section: 'requested', count: 2 }], deferred: { total: 0 } }
  const agenda = buildAgenda({
    summary,
    rowsBySection: {
      blocking: [{ subjectType: 'code_plan', subjectId: 'p1', title: 'Plan One', section: 'blocking', reviewId: 'r1', version: 2, canDecide: true }],
      requested: [
        { subjectType: 'spec', subjectId: 's1', title: 'Spec One', section: 'requested', reviewId: 'r2', version: 1, canDecide: true },
        { subjectType: 'spec', subjectId: 's2', title: 'Spec Two', section: 'requested', reviewId: 'r3', version: 1, canDecide: false },
      ],
    },
  })
  assert.deepEqual(agenda.map((a) => a.title), ['Plan One', 'Spec One', 'Spec Two'])
  assert.equal(agenda[2].canDecide, false)

  const brief = composeBrief({ agenda, summary, myWork: { needsYou: [{ title: 'Spec One', isChanged: true }, { title: 'Spec Two', isNew: true }] }, lastCheckedAt: '2026-12-19T12:00:00Z' })
  assert.match(brief.speech, /What's waiting for review has 3 items: 1 needs your decision, 2 asked by someone/)
  assert.match(brief.speech, /Needs your decision: "Plan One"/)
  assert.match(brief.speech, /New or changed since your last sitting: "Spec One" \(changed\), "Spec Two" \(new\)/)
  assert.match(brief.speech, /Suggested order: 1\. Plan One needs your review\. \(needs your decision\)/)
  assert.equal(brief.question, 'Start with "Plan One"?')

  const item = composeItemBrief({ item: agenda[0], index: 0, total: 3, plan: { title: 'Plan One', status: 'draft', revision: 2, tasks: [{ title: 'A', status: 'done' }, { title: 'B', status: 'in_progress' }] }, comments: [] })
  assert.match(item.speech, /Item 1 of 3\. Plan One needs your review\./)
  assert.match(item.speech, /1 of 2 tasks done, 1 in progress/)
  assert.match(item.speech, /You can decide this one/)

  const noDecide = composeItemBrief({ item: agenda[2], index: 2, total: 3, diff: { fromVersion: 1, toVersion: 2, sections: [{ heading: 'Data sent', change: 'changed' }] }, comments: [] })
  assert.match(noDecide.speech, /changed: Data sent/)
  assert.match(noDecide.speech, /You can comment on this one but not approve it\./)
  assert.match(noDecide.speech, /You can comment, defer, or skip it\./)
  assert.equal(noDecide.card.sectionLabel, 'Asked by someone')
  assert.equal(noDecide.card.canDecide, false)
  assert.equal(noDecide.card.notice, 'You can comment on this one but not approve it.')

  const close = composeClose({ agenda, outcomes: [{ index: 0, title: 'Plan One', outcome: 'decided', detail: 'approved' }, { index: 1, title: 'Spec One', outcome: 'deferred', detail: 'until it changes' }], checkedAt: '2026-12-19T12:40:00Z' })
  assert.match(close, /Decided: "Plan One" \(approved\)/)
  assert.match(close, /Deferred: "Spec One" \(until it changes\)/)
  assert.match(close, /Left waiting from this sitting: "Spec Two"/)
  assert.match(close, /Sitting saved at 2026-12-19T12:40:00Z/)
})

test('walkthrough helpers: a sitting is the suggestedPass (not the whole queue); deferred vs back; more in your queue', () => {
  const rowsBySection = {
    blocking: [{ subjectType: 'code_plan', subjectId: 'p1', title: 'Plan One', section: 'blocking', reviewId: 'r1', version: 2, canDecide: true, headline: 'Plan One needs your review; it is blocking.' }],
    look_again: [
      { subjectType: 'spec', subjectId: 's1', title: 'Spec One', section: 'look_again', reviewId: 'r2', version: 2, canDecide: true, headline: 'Spec One changed since you decided.' },
      { subjectType: 'spec', subjectId: 's6', title: 'Audit log retention', section: 'look_again', reviewId: 'r6', version: 2, canDecide: true, headline: 'Audit log retention is back — you deferred it until it changed.', why: ['deferred until changed'] },
    ],
    requested: [{ subjectType: 'spec', subjectId: 's3', title: 'Spec Three', section: 'requested', reviewId: 'r3', version: 1, canDecide: true, headline: 'Spec Three needs your review.' }],
    optional: [{ subjectType: 'spec', subjectId: 's8', title: 'Spec Eight', section: 'optional', reviewId: 'r8', version: 1, canDecide: false, headline: 'Spec Eight is an optional review for you.' }],
  }
  const summary = {
    total: 5,
    sections: [{ section: 'blocking', count: 1 }, { section: 'look_again', count: 2 }, { section: 'requested', count: 1 }, { section: 'optional', count: 1 }],
    suggestedPass: [{ section: 'blocking', count: 1 }, { section: 'look_again', count: 2 }],
    deferred: { total: 1, blocking: 1 },
  }
  const agenda = buildAgenda({ summary, rowsBySection })
  assert.deepEqual(agenda.map((a) => a.title), ['Plan One', 'Spec One', 'Audit log retention'], 'the sitting is the suggestedPass only')
  const queueRows = [...rowsBySection.blocking, ...rowsBySection.look_again, ...rowsBySection.requested, ...rowsBySection.optional]
  const brief = composeBrief({ agenda, summary, queueRows, myWork: { needsYou: [] }, lastCheckedAt: '2026-12-19T12:00:00Z' })
  assert.match(brief.speech, /What's waiting for review has 5 items; this sitting covers the top 3: 1 needs your decision, 2 changed since you approved\./)
  assert.match(brief.speech, /1 item is still deferred and hidden from this sitting \(one needs your decision\)\./)
  assert.match(brief.speech, /Back after a deferral: "Audit log retention"\./)
  assert.match(brief.speech, /2 more waiting after this sitting: "Spec Three" \(asked by someone\), "Spec Eight" \(optional, no decision\)\./)
  assert.match(brief.detail, /After this sitting:\n  \[asked by someone\] Spec Three\n  \[optional\] Spec Eight · no decision/)
  const close = composeClose({ agenda, outcomes: [{ index: 0, title: 'Plan One', outcome: 'skipped' }], queueTotal: 5, checkedAt: '2026-12-19T12:40:00Z' })
  assert.match(close, /There are 2 more waiting\./)
})

test('walkthrough proposal shaping: engine owns reviewId, expectedVersion and channel; canDecide false is refused', () => {
  const walk = {
    cursor: 0,
    agenda: [
      { subjectType: 'spec', subjectId: 's1', title: 'Usage-based billing', version: 2, reviewId: 'r-s1', canDecide: true, canRatify: false, productName: 'Tally' },
      { subjectType: 'spec', subjectId: 's8', title: 'Engineering metrics dashboard', version: 1, reviewId: 'r-s8', canDecide: false, canRatify: false, productName: 'Tally' },
    ],
  }
  const shaped = prepareWalkthroughProposal(walk, { tool: 'decide_review', args: { decision: 'changes_requested', note: 'needs a rollout step', reviewId: 'wrong', expectedVersion: 99 } }, 'voice')
  assert.equal(shaped.proposal.args.reviewId, 'r-s1')
  assert.equal(shaped.proposal.args.expectedVersion, 2)
  assert.equal(shaped.proposal.args.channel, 'voice')
  assert.match(readbackForProposal(shaped.proposal), /Confirm: Request changes on "Usage-based billing" — spec, version 2, Tally with the note: "needs a rollout step"/)

  const deferred = prepareWalkthroughProposal(walk, { tool: 'defer_review_item', args: {} }, 'text')
  assert.deepEqual(deferred.proposal.args, { reviewId: 'r-s1', untilChanged: true })
  assert.match(readbackForProposal(deferred.proposal), /defer "Usage-based billing" until it changes/)

  const commented = prepareWalkthroughProposal(walk, { tool: 'add_comment', args: { body: 'looks good', subjectId: 'other' } }, 'text')
  assert.deepEqual(commented.proposal.args, { subjectType: 'spec', subjectId: 's1', body: 'looks good', channel: 'chat' })

  walk.cursor = 1
  const refused = prepareWalkthroughProposal(walk, { tool: 'decide_review', args: { decision: 'approved' } }, 'text')
  assert.match(refused.refused, /can't record a decision on "Engineering metrics dashboard"/)
  assert.equal(outcomeFromConfirmation({ kind: 'write_proposal', proposal: shaped.proposal }).outcome, 'decided')
  assert.equal(outcomeFromConfirmation({ kind: 'review_deferral', untilChanged: true, reviewId: 'r' }).outcome, 'deferred')

  // An unknown or missing decision is refused, never defaulted to approved.
  walk.cursor = 0
  assert.match(prepareWalkthroughProposal(walk, { tool: 'decide_review', args: {} }, 'text').refused, /Which decision should I record on "Usage-based billing"/)
  assert.match(prepareWalkthroughProposal(walk, { tool: 'decide_review', args: { decision: 'maybe' } }, 'text').refused, /Which decision should I record/)
  // An empty comment body is refused.
  assert.match(prepareWalkthroughProposal(walk, { tool: 'add_comment', args: { body: '   ' } }, 'text').refused, /What should the comment on "Usage-based billing" say\?/)

  // approve_spec on a code plan maps to decide_review on the plan's review.
  const planWalk = {
    cursor: 0,
    agenda: [{ subjectType: 'code_plan', subjectId: 'p1', title: 'Usage metering pipeline', version: 2, reviewId: 'r-p1', canDecide: true, canRatify: false, productName: 'Tally' }],
  }
  const planApproval = prepareWalkthroughProposal(planWalk, { tool: 'approve_spec', args: { items: [{ specId: 'p1', expectedVersion: 2 }] } }, 'voice')
  assert.equal(planApproval.proposal.tool, 'decide_review')
  assert.deepEqual(planApproval.proposal.args, { reviewId: 'r-p1', decision: 'approved', expectedVersion: 2, channel: 'voice' })
  assert.match(readbackForProposal(planApproval.proposal), /Confirm: Approve "Usage metering pipeline" — code plan, version 2, Tally/)

  // A deferral with both a date and untilChanged reads back both.
  const both = prepareWalkthroughProposal(walk, { tool: 'defer_review_item', args: { until: '2026-12-26T14:00:00.000Z', untilChanged: true } }, 'text')
  assert.deepEqual(both.proposal.args, { reviewId: 'r-s1', until: '2026-12-26T14:00:00.000Z', untilChanged: true })
  assert.match(readbackForProposal(both.proposal), /Confirm: defer "Usage-based billing" until 2026-12-26T14:00:00\.000Z or when it changes, whichever comes first\./)
  assert.equal(outcomeFromConfirmation({ kind: 'write_proposal', proposal: both.proposal }).detail, 'until 2026-12-26T14:00:00.000Z or when it changes, whichever comes first')
})

// ---------- orchestrator: the sitting end to end on the model-led tier ----------

test('queue walkthrough end to end on the model-led tier: brief, momentum, diff, gate, defer, skip, interruption, close', async () => {
  const provider = scriptedProvider([
    // S1 model-led: summarise the changes (diff_spec, not the whole body).
    { content: '', toolCalls: [{ id: 'c1', name: 'diff_spec', args: { id: 's1' } }] },
    { content: 'Since you approved version 1, two sections changed: Proration is now hourly, and Rollout adds a 5% canary for new accounts.', toolCalls: [] },
    // F2 model-led: off-agenda question (get_my_work) → engine offers to return.
    { content: '', toolCalls: [{ id: 'c2', name: 'get_my_work', args: {} }] },
    { content: 'You have twelve items in your queue: one blocking, four to look again, six requested and one optional.', toolCalls: [] },
    // F2 model-led: a write proposal (approve) shaped by the engine.
    { content: '', toolCalls: [{ id: 'c3', name: 'decide_review', args: { decision: 'approved', expectedVersion: 99, channel: 'voice' } }] },
    { content: 'I have prepared the approval for your confirmation.', toolCalls: [] },
    // S8 model-led: a decision proposal for an item Alex cannot decide is refused.
    { content: '', toolCalls: [{ id: 'c4', name: 'decide_review', args: { decision: 'approved' } }] },
    { content: 'I prepared it.', toolCalls: [] },
  ])
  const { o, fake, audit } = makeOrchestrator(provider, { checkedAt: SITTING_CONSTANTS.CHECKED_AT_LAST })

  // 1. Opening brief: counts, blocker, new/changed since last sitting, suggested order, offer to start.
  let res = await o.handle('Start the queue walkthrough', { modality: 'text' })
  assert.equal(res.intent, 'start_ritual')
  assert.match(res.spoken, /What's waiting for review has 13 items; this sitting covers the top 12: 1 needs your decision, 4 changed since you approved, 6 asked by someone, 1 optional\./)
  assert.match(res.spoken, /Needs your decision: "Usage metering pipeline"/)
  assert.match(res.spoken, /New or changed since your last sitting: "Audit log retention" \(changed\), "Refund API" \(new\)/)
  assert.match(res.spoken, /1 item is still deferred and hidden from this sitting\./, 'summary.deferred counts what is still deferred (S7), not what came back')
  assert.match(res.spoken, /Back after a deferral: "Audit log retention"\./, 'S6 is named as back after a deferral')
  assert.match(res.spoken, /1 more waiting after this sitting: "Legacy webhook cleanup" \(optional, no decision\)\./, 'items left out of the sitting are named, marked no decision')
  assert.match(res.spoken, /Suggested order: 1\. Usage metering pipeline plan needs your review; it is blocking\. \(needs your decision\)/)
  assert.match(res.spoken, /Start with "Usage metering pipeline"\?$/)
  assert.equal(res.offers[0].intent, 'walkthrough_next')
  assert.equal(res.state.walkthrough.phase, 'brief')
  assert.equal(res.state.walkthrough.total, 12)
  const sinceCall = fake.state.calls.find((c) => c.name === 'get_my_work')
  assert.deepEqual(sinceCall.args, { since: SITTING_CONSTANTS.CHECKED_AT_LAST })

  // 2. Bare yes opens item 1 (the blocking plan) — the engine fetches the plan and its comments.
  res = await o.handle('Yes', { modality: 'text' })
  assert.equal(res.intent, 'walkthrough_next')
  assert.match(res.spoken, /^Item 1 of 12\. Usage metering pipeline plan needs your review; it is blocking\./)
  assert.match(res.spoken, /Plan "Usage metering pipeline" \(draft, revision 2\): 0 of 5 tasks done/)
  assert.match(res.spoken, /You can decide this one/)
  assert.deepEqual(res.toolCalls.map((c) => c.name), ['get_code_plan', 'list_comments'])

  // 3. Decide → read-back → explicit yes records with expectedVersion + channel, then offers the next item.
  res = await o.handle('Approve it', { modality: 'text' })
  assert.equal(res.intent, 'decide')
  assert.equal(res.pending, true)
  assert.match(res.spoken, /Confirm: Approve "Usage metering pipeline" — code plan, version 2, Tally/)
  assert.equal(fake.state.writes.length, 0, 'nothing written before yes')
  res = await o.handle('Yes', { modality: 'text' })
  assert.equal(res.intent, 'confirm')
  assert.match(res.spoken, /^Recorded\. "Usage metering pipeline" \(version 2\) is now approved\./)
  assert.match(res.spoken, /Next: Usage-based billing spec, version 2 changed since you decided; look again\. Go on\?$/)
  assert.equal(res.offers[0].intent, 'walkthrough_next')
  assert.deepEqual(fake.state.writes[0], { tool: 'decide_review', args: { reviewId: 'r-p1', decision: 'approved', expectedVersion: 2, channel: 'chat' } })
  assert.equal(res.state.walkthrough.phase, 'between')
  assert.equal(res.state.walkthrough.outcomes, 1)

  // 4. Bare yes moves to item 2 (stale spec): the engine diffs it, never reads the whole body.
  res = await o.handle('Yes', { modality: 'text' })
  assert.match(res.spoken, /^Item 2 of 12\. Usage-based billing spec, version 2 changed since you decided; look again\./)
  assert.match(res.spoken, /Since version 1 \(v1 → v2\) changed: Proration, Rollout\./)
  assert.ok(res.toolCalls.some((c) => c.name === 'diff_spec'))
  assert.ok(!res.toolCalls.some((c) => c.name === 'get_spec'), 'no whole-body read')

  // 5. Model-led turn on the item: the model sees the walkthrough context and calls diff_spec.
  res = await o.handle('Summarise the changes for me', { modality: 'text' })
  assert.equal(res.intent, 'model_led')
  // The fixed prompt is the cacheable stable block; the per-item context is dynamic.
  assert.match(provider.seen[0].system.stable, /curated tools/)
  assert.match(provider.seen[0].system.dynamic, /QUEUE WALKTHROUGH/)
  assert.match(provider.seen[0].system.dynamic, /Current item \(2 of 12\): "Usage-based billing"/)
  assert.match(provider.seen[0].system.dynamic, /What is left after it: 10 items/)
  assert.match(provider.seen[0].system.dynamic, /Outcomes so far: Usage metering pipeline: decided \(approved\)/)
  // Tools are sorted by name so the cached tool prefix is identical on every request.
  const toolNames = provider.seen[0].tools.map((t) => t.name)
  assert.deepEqual(toolNames, [...toolNames].sort())
  assert.match(res.spoken, /two sections changed: Proration is now hourly/)
  assert.ok(res.toolCalls.some((c) => c.name === 'diff_spec' && c.ok))
  assert.ok(!res.toolCalls.some((c) => c.name === 'get_spec'))

  // 6. Defer: "until it changes" is the default; the read-back comes first, then the next-item offer.
  res = await o.handle('Defer it', { modality: 'text' })
  assert.equal(res.intent, 'defer_item')
  assert.match(res.spoken, /Confirm: defer "Usage-based billing" until it changes\./)
  res = await o.handle('Yes', { modality: 'text' })
  assert.match(res.spoken, /^Deferred\. "Usage-based billing" is out of your queue until it changes\./)
  assert.deepEqual(fake.state.writes[1], { tool: 'defer_review_item', args: { reviewId: 'r-s1', untilChanged: true } })
  assert.match(res.spoken, /Next: Payment retries and dunning spec, version 3 changed since you decided; look again\. Go on\?$/)

  // 7. Yes opens item 3 (the @mention spec), then skip records skipped and offers the next item.
  res = await o.handle('Yes', { modality: 'text' })
  assert.match(res.spoken, /^Item 3 of 12\. Payment retries and dunning/)
  assert.match(res.spoken, /1 open comment thread; latest from Mike Jones: "@alex\.chen we skip retries inside the cutoff window/)
  res = await o.handle('Skip it', { modality: 'text' })
  assert.equal(res.intent, 'walkthrough_skip')
  assert.match(res.spoken, /^Skipped "Payment retries and dunning"\./)
  assert.match(res.spoken, /Next: Background sync battery budget spec, version 2 changed since you decided; look again\. Go on\?$/)
  assert.equal(res.state.walkthrough.outcomes, 3)

  // 8. Yes opens item 4 (F2); an off-agenda model-led question is answered,
  // and returning is offered as a chip only — the paused item's question is
  // never appended to a reply about something else.
  res = await o.handle('Yes', { modality: 'text' })
  assert.match(res.spoken, /^Item 4 of 12\. Background sync battery budget/)
  res = await o.handle('Give me a quick read on my workload today', { modality: 'text' })
  assert.equal(res.intent, 'model_led')
  assert.match(res.spoken, /twelve items in your queue/)
  assert.equal(res.offers.length, 0, 'no question is appended to a reply about something else')
  assert.equal(/Back to .*\?$/.test(res.spoken), false)
  assert.ok(res.suggestions.includes('Back to it'), 'resuming is offered as a chip')
  // A "yes" with nothing pending asks what it refers to.
  const stray = await o.handle('Yes', { modality: 'text' })
  assert.equal(stray.intent, 'affirm')
  assert.match(stray.spoken, /^Yes to what\? There's nothing waiting for your confirmation right now\./)
  res = await o.handle('Back to it', { modality: 'text' })
  assert.equal(res.intent, 'walkthrough_resume')
  assert.match(res.spoken, /^Back on "Background sync battery budget" — 8 more after this one\./)

  // 9. A model-led write proposal is shaped by the engine (reviewId, expectedVersion, channel) and gated.
  res = await o.handle('I am satisfied — record my approval', { modality: 'text' })
  assert.equal(res.intent, 'model_led')
  assert.equal(res.pending, true)
  assert.match(res.spoken, /^Confirm: Approve "Background sync battery budget" — spec, version 2, Fieldkit\. Calvin will save this in CodePlans as you, marked as done by Calvin\. Say yes to confirm, or no to cancel\.$/)
  assert.equal(res.reply, 'Approve "Background sync battery budget"? Say yes to record it, or no to cancel.', 'the reply is one short line; the card carries the read-back')
  assert.equal(fake.state.writes.length, 2, 'not written before yes')
  res = await o.handle('Yes', { modality: 'text' })
  assert.equal(res.intent, 'confirm')
  assert.match(res.spoken, /^Done\./)
  assert.deepEqual(fake.state.writes[2], { tool: 'decide_review', args: { reviewId: 'r-f2', decision: 'approved', expectedVersion: 2, channel: 'chat' } })
  assert.match(res.spoken, /Next: Audit log retention spec, version 2 is back — you deferred it until it changed\. Go on\?$/)

  // 10. Item 5 (S6, back after "until changed"): comment with a note.
  res = await o.handle('Yes', { modality: 'text' })
  assert.match(res.spoken, /^Item 5 of 12\. Audit log retention spec, version 2 is back/)
  res = await o.handle('Comment on it saying looks good to me', { modality: 'text' })
  assert.equal(res.intent, 'decide')
  assert.match(res.spoken, /Confirm: Comment on "Audit log retention" — spec, version 2, Tally with the note: "looks good to me"/)
  res = await o.handle('Yes', { modality: 'text' })
  assert.match(res.spoken, /^Recorded\. "Audit log retention" \(version 2\) is now commented on\./)
  assert.equal(fake.state.writes[3].args.decision, 'commented')
  assert.equal(fake.state.writes[3].args.note, 'looks good to me')

  // 11. Item 6 (S3, never decided): diff falls back to an explicit version.
  res = await o.handle('Yes', { modality: 'text' })
  assert.match(res.spoken, /^Item 6 of 12\. Tax calculation provider spec needs your review\./)
  assert.match(res.spoken, /Since version 1 \(v1 → v2\) changed: Data sent\./)
  const s3Diff = fake.state.calls.filter((c) => c.name === 'diff_spec' && c.args.id === 's3')
  assert.equal(s3Diff.length, 2)
  assert.equal(s3Diff[0].args.fromVersion, undefined)
  assert.equal(s3Diff[1].args.fromVersion, 1)
  res = await o.handle('Skip it', { modality: 'text' })
  assert.match(res.spoken, /^Skipped "Tax calculation provider"\./)
  assert.match(res.spoken, /Next: Invoice PDF redesign spec needs your review\. Go on\?$/)

  // 12. Skip through S4, S5, S10, F1 and P4 to the last item (S8 — Alex's own, cannot decide).
  for (const expected of [/^Item 7 of 12\. Invoice PDF redesign/, /^Item 8 of 12\. Webhook signing v2/, /^Item 9 of 12\. Refund API/, /^Item 10 of 12\. Offline conflict resolution spec/, /^Item 11 of 12\. Offline conflict resolution plan/]) {
    res = await o.handle('Yes', { modality: 'text' })
    assert.match(res.spoken, expected)
    if (expected.source.includes('Item 7')) {
      // A v1 spec nobody has decided: the outline, never "No section changed between version 1 and version 1".
      assert.match(res.spoken, /No earlier decision to compare against, so here is the outline: Summary, Layout, Totals and rounding, Accessibility\./)
      assert.ok(!res.spoken.includes('between version 1 and version 1'))
      assert.ok(res.toolCalls.some((c) => c.name === 'get_spec_outline' && c.ok))
    }
    res = await o.handle('Skip it', { modality: 'text' })
    assert.equal(res.intent, 'walkthrough_skip')
  }
  res = await o.handle('Yes', { modality: 'text' })
  assert.match(res.spoken, /^Item 12 of 12\. Engineering metrics dashboard spec is yours/)
  assert.match(res.spoken, /You can comment on this one but not approve it\./)
  assert.match(res.spoken, /You can comment, defer, or skip it\./)

  // A deterministic decision on an item Alex cannot decide is refused, not staged.
  const writesBefore = fake.state.writes.length
  res = await o.handle('Approve it', { modality: 'text' })
  assert.equal(res.intent, 'decide')
  assert.equal(res.pending, false)
  assert.match(res.spoken, /not a reviewer who can decide/)
  // A model-led proposal for it is refused by the engine too.
  res = await o.handle('I am satisfied — record my approval', { modality: 'text' })
  assert.equal(res.intent, 'model_led')
  assert.equal(res.pending, false)
  assert.match(res.spoken, /You can't record a decision on "Engineering metrics dashboard" — it isn't yours to decide/)
  assert.equal(fake.state.writes.length, writesBefore, 'nothing recorded for the item Alex cannot decide')

  // 13. Skip the last item closes the sitting: summary, what is left, checkedAt saved, ritual complete.
  res = await o.handle('Skip it', { modality: 'text' })
  assert.equal(res.intent, 'walkthrough_skip')
  assert.match(res.spoken, /^Skipped "Engineering metrics dashboard"\./)
  assert.match(res.spoken, /That's the sitting\./)
  assert.match(res.spoken, /Decided: "Usage metering pipeline" \(approved\), "Background sync battery budget" \(approved\)\./)
  assert.match(res.spoken, /Commented: "Audit log retention" \(comment\)\./)
  assert.match(res.spoken, /Deferred: "Usage-based billing" \(until it changes\)\./)
  assert.match(res.spoken, /Skipped: "Payment retries and dunning", "Tax calculation provider", "Invoice PDF redesign"/)
  assert.match(res.spoken, /Left waiting from this sitting: "Payment retries and dunning"/)
  assert.match(res.spoken, /There is 1 more waiting\./, 'the close offers what is left after this sitting')
  assert.match(res.spoken, /Sitting saved at \d{4}-\d{2}-\d{2}T/)
  assert.match(res.spoken, /Ritual complete: Review pass\./)
  assert.equal(res.state.ritual.completed, true)
  assert.ok(o.ctx.walkthroughCheckedAt, 'checkedAt is stored for the next sitting')
  assert.equal(res.offers.length, 0, 'no next-item offer after the close')
  // The ritual start/update were audited; decisions were audited too.
  assert.ok(audit.decisions.length >= 4)

  // 14. The next sitting uses the stored checkedAt as `since`.
  res = await o.handle('Start the queue walkthrough', { modality: 'text' })
  assert.equal(res.intent, 'start_ritual')
  const lastSince = fake.state.calls.filter((c) => c.name === 'get_my_work').at(-1)
  assert.equal(lastSince.args.since, o.ctx.walkthroughCheckedAt)
})

test('queue walkthrough by voice records decisions with channel: voice', async () => {
  const provider = scriptedProvider([])
  const { o, fake } = makeOrchestrator(provider)
  let res = await o.handle('Start the queue walkthrough', { modality: 'voice' })
  assert.equal(res.intent, 'start_ritual')
  assert.match(res.spoken, /This is your first sitting, so everything is new\./)
  res = await o.handle('Yes', { modality: 'voice' })
  assert.match(res.spoken, /^Item 1 of 12\./)
  await o.handle('Approve it', { modality: 'voice' })
  res = await o.handle('Yes', { modality: 'voice' })
  assert.equal(res.intent, 'confirm')
  assert.equal(fake.state.writes[0].args.channel, 'voice')
  assert.equal(fake.state.writes[0].args.expectedVersion, 2)
  assert.match(res.spoken, /Next: Usage-based billing spec/)
})

test('queue walkthrough reorder: "start with the second one" brings that item to the front', async () => {
  const provider = scriptedProvider([])
  const { o } = makeOrchestrator(provider)
  await o.handle('Start the queue walkthrough', { modality: 'text' })
  const res = await o.handle('Start with the second one', { modality: 'text' })
  assert.equal(res.intent, 'walkthrough_next')
  assert.match(res.spoken, /^Item 1 of 12\. Usage-based billing spec, version 2 changed since you decided/)
  assert.equal(o.ctx.ritual.walk.agenda[0].subjectId, 's1')
  assert.equal(o.ctx.ritual.walk.agenda[1].subjectId, 'p1')
})

test('queue walkthrough: stop the ritual and reset still work through the deterministic gate', async () => {
  const provider = scriptedProvider([])
  const { o } = makeOrchestrator(provider)
  await o.handle('Start the queue walkthrough', { modality: 'text' })
  await o.handle('Yes', { modality: 'text' })
  let res = await o.handle('Stop the ritual', { modality: 'text' })
  assert.equal(res.intent, 'stop_ritual')
  assert.match(res.spoken, /Stopped the Review pass ritual\./)
  assert.equal(o.ctx.ritual, null)
  // Cancel while a read-back is pending records nothing.
  await o.handle('Start the queue walkthrough', { modality: 'text' })
  await o.handle('Yes', { modality: 'text' })
  await o.handle('Approve it', { modality: 'text' })
  res = await o.handle('Cancel', { modality: 'text' })
  assert.equal(res.intent, 'cancel')
  assert.equal(res.pending, false)
  assert.match(res.spoken, /Cancelled\. Nothing was recorded\./)
  res = await o.handle('Reset', { modality: 'text' })
  assert.equal(res.intent, 'reset')
  assert.equal(o.ctx.ritual, null)
})

test('product follows the item on screen: the walkthrough switches the active product to the item\'s product', async () => {
  // Opening a Tally item while Fieldkit is active switches to Tally.
  const a = makeOrchestrator(scriptedProvider([]), { checkedAt: SITTING_CONSTANTS.CHECKED_AT_LAST })
  a.o.ctx.activeProduct = { id: 'prod-fieldkit', name: 'Fieldkit', slug: 'fieldkit' }
  await a.o.handle('Start the queue walkthrough', { modality: 'text' })
  await a.o.handle('Yes', { modality: 'text' })
  assert.equal(a.o.ctx.focusReview.subjectId, 'p1')
  assert.equal(a.o.ctx.activeProduct.name, 'Tally')
  assert.equal(a.o.ctx.activeProduct.id, 'prod-tally')

  // Starting on the Fieldkit item (fourth in the sitting) switches back to Fieldkit.
  const b = makeOrchestrator(scriptedProvider([]), { checkedAt: SITTING_CONSTANTS.CHECKED_AT_LAST })
  b.o.ctx.activeProduct = { id: 'prod-tally', name: 'Tally', slug: 'tally' }
  await b.o.handle('Start the queue walkthrough', { modality: 'text' })
  await b.o.handle('Start with the fourth one', { modality: 'text' })
  assert.equal(b.o.ctx.focusReview.subjectId, 'f2')
  assert.equal(b.o.ctx.activeProduct.name, 'Fieldkit')
})

test('leaving the review pass (direct stop_ritual) pauses it; Resume review pass returns to the same item', async () => {
  const { o, fake } = makeOrchestrator(scriptedProvider([]), { checkedAt: SITTING_CONSTANTS.CHECKED_AT_LAST })
  await o.handle('Start the queue walkthrough', { modality: 'text' })
  await o.handle('Yes', { modality: 'text' })
  assert.equal(o.ctx.focusReview.subjectId, 'p1')
  // The header's "exit" is a direct UI action: no utterance, no router, no model.
  const res = await o.handle('', { modality: 'card', direct: 'stop_ritual' })
  assert.equal(res.intent, 'stop_ritual')
  assert.match(res.spoken, /^Stopped the .* ritual\. The review pass is paused — say "Resume review pass" to go back\./)
  assert.equal(o.ctx.ritual, null)
  assert.equal(o.ctx.focusReview, null)
  assert.equal(o.ctx.pausedWalk.walk.cursor, 0, 'the pass keeps its cursor')
  assert.equal(res.state.pausedWalkthrough.label, 'Review pass paused · item 1 of 12')
  // Resume goes back to the same item.
  const back = await o.handle('Resume review pass', { modality: 'text' })
  assert.equal(o.ctx.ritual?.id, 'queue-walkthrough')
  assert.equal(o.ctx.focusReview.subjectId, 'p1')
  assert.equal(fake.state.writes.length, 0)
})
