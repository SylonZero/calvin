import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../src/orchestrator.mjs'
import { parseIntent } from '../src/intent-router.mjs'
import { suggestionEntries } from '../src/suggestions.mjs'
import { createClaudeCodeHarnessConnector } from '../../infrastructure/connectors/claude-code.mjs'
import { createCodePlansRegistryConnector } from '../../infrastructure/connectors/codeplans.mjs'
import { ConnectorRegistry } from '../../infrastructure/connectors/contracts.mjs'
import { loadRitualsFromDir } from '../../infrastructure/rituals.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RITUALS = loadRitualsFromDir(path.resolve(HERE, '../../../rituals'))

/** A one-item queue (a code plan Claude Code is building) that can be marked running. */
function fakeReviewClient({ running = false } = {}) {
  const calls = []
  const row = {
    key: 'code_plan:p1',
    subjectType: 'code_plan',
    subjectId: 'p1',
    title: 'Fix invoice PDF totals',
    product: 'Tally',
    section: 'blocking',
    verb: 'Review',
    why: ['Claude Code is already working on it'],
    effort: 'small',
    reviewId: 'r-p1',
    reviewState: 'open',
    version: 1,
    canDecide: true,
    canRatify: false,
    rank: 1,
    running,
  }
  const summary = {
    total: 1,
    totals: { spec: 0, code_plan: 1 },
    sections: [{ section: 'blocking', label: 'Blocking', count: 1, top: row.title }],
    suggestedPass: [{ section: 'blocking', count: 1 }],
    next: [row],
  }
  return {
    calls,
    async callTool(name, args = {}) {
      calls.push({ name, args })
      if (name === 'get_review_queue') return args.section ? { items: [row], total: 1 } : summary
      if (name === 'get_code_plan') {
        return { id: 'p1', title: row.title, status: 'draft', revision: 1, description: 'Fix totals', tasks: [{ title: 'Round once', status: 'in_progress' }] }
      }
      if (name === 'get_review') return { current: { id: 'r-p1', subjectVersion: 1, state: 'open' }, viewer: { canDecide: true, canRatify: false } }
      if (name === 'list_comments') return []
      if (name === 'decide_review') return { state: args.decision, decision: args.decision }
      return {}
    },
  }
}

// ---------- story fix 3: loop chips route to the right rituals ----------

test('"Start a review pass" starts the queue walkthrough ritual', () => {
  const res = parseIntent('Start a review pass')
  assert.equal(res.intent, 'start_ritual')
  assert.equal(res.args.query, 'queue walkthrough')
  assert.equal(parseIntent('review pass').intent, 'start_ritual')
  assert.equal(parseIntent('run the review pass').intent, 'start_ritual')
})

test('"Record the design note" starts the design-note ritual; a longer sentence is not hijacked', () => {
  const res = parseIntent('Record the design note')
  assert.equal(res.intent, 'start_ritual')
  assert.equal(res.args.query, 'record a design note')
  assert.equal(parseIntent('record a design note').args.query, 'record a design note')
  // "Record a design note about what changed in X" keeps normal routing (model-led / search).
  const longer = parseIntent('Record a design note about what changed in the API Gateway')
  assert.notEqual(longer.intent, 'start_ritual')
})

test('"Look at this as <lens>" switches lens; "Snooze it for an hour" snoozes a foreman offer for 60 minutes', () => {
  assert.deepEqual(parseIntent('Look at this as architect'), { intent: 'switch_lens', args: { lens: 'architect' } })
  assert.deepEqual(parseIntent('Look at this as engineering manager'), { intent: 'switch_lens', args: { lens: 'eng_manager' } })
  const offerCtx = { pendingOffer: { intent: 'harness_status', args: {}, question: 'x', expiresAt: Date.now() + 60000 }, foremanOffer: { id: 'e1' } }
  assert.deepEqual(parseIntent('Snooze it for an hour', offerCtx), { intent: 'foreman_snooze', args: { minutes: 60 } })
  assert.deepEqual(parseIntent('Snooze for 30 minutes', offerCtx), { intent: 'foreman_snooze', args: { minutes: 30 } })
})

test('the old CodePlans phrases still route as synonyms', () => {
  assert.equal(parseIntent('review queue').intent, 'review_queue')
  assert.equal(parseIntent('my work').intent, 'my_work')
  assert.equal(parseIntent('catch up').intent, 'review_section')
  assert.equal(parseIntent("what's waiting for review").intent, 'review_queue')
})

test('after "Understand the change" (review-what-the-harness-did completes) the chips offer the design note and a review pass', async () => {
  const harnessAdapter = {
    detect: () => ({ available: true, detail: 'fixture harness' }),
    listSessions: () => [{ sessionId: 'sess-abcdef12', status: 'done', lastMessage: 'Fixed the invoice PDF totals.', lastTimestamp: '2026-12-19T20:00:00Z' }],
    getSession: () => ({ sessionId: 'sess-abcdef12', status: 'done', filesTouched: ['/repo/app/invoice.js'], tools: [{ name: 'Edit' }] }),
  }
  const client = fakeReviewClient()
  const connectors = new ConnectorRegistry({
    connectors: [
      createCodePlansRegistryConnector({ client }),
      createClaudeCodeHarnessConnector({ adapter: harnessAdapter, cwd: '/repo/app' }),
    ],
  })
  const o = new Orchestrator({ client, user: { name: 'Alex' }, rituals: RITUALS, connectors, tier: 'routed' })
  const res = await o.handle('Start the review-what-the-harness-did ritual', { modality: 'text' })
  assert.equal(res.intent, 'start_ritual')
  assert.equal(res.state.ritual.completed, true)
  assert.ok(res.suggestions.includes('Record the design note'), `suggestions: ${res.suggestions.join(' | ')}`)
  assert.ok(res.suggestions.includes('Start a review pass'), `suggestions: ${res.suggestions.join(' | ')}`)

  // A harness status turn offers the same two next steps.
  const status = await o.handle("What's Claude Code doing?", { modality: 'text' })
  assert.equal(status.intent, 'harness_status')
  assert.ok(status.suggestions.includes('Record the design note'))
  assert.ok(status.suggestions.includes('Start a review pass'))
})

test('story fix 1: the design note recorded after "Understand the change" is titled after the reviewed session', async () => {
  const harnessAdapter = {
    detect: () => ({ available: true, detail: 'fixture harness' }),
    listSessions: () => [{ sessionId: 'sess-abcdef12', status: 'done', lastMessage: 'Fixed the invoice PDF totals and tests pass.', lastTimestamp: '2026-12-19T20:00:00Z' }],
    getSession: () => ({ sessionId: 'sess-abcdef12', status: 'done', filesTouched: ['/repo/app/invoice.js'], tools: [{ name: 'Edit' }] }),
  }
  const client = fakeReviewClient()
  const write = { async callTool(name, args) { return { ok: true, id: 'note-1', title: args.title } } }
  const connectors = new ConnectorRegistry({
    connectors: [
      createCodePlansRegistryConnector({ client, writeClient: write }),
      createClaudeCodeHarnessConnector({ adapter: harnessAdapter, cwd: '/repo/app' }),
    ],
  })
  const decisions = []
  const o = new Orchestrator({ client, user: { name: 'Alex' }, rituals: RITUALS, connectors, tier: 'routed', audit: { decision: (e) => decisions.push(e) } })
  const reviewed = await o.handle('Start the review-what-the-harness-did ritual', { modality: 'text' })
  assert.ok(reviewed.suggestions.includes('Record the design note'))
  const note = await o.handle('Record the design note', { modality: 'text' })
  assert.equal(note.intent, 'start_ritual')
  assert.equal(note.pending, true)
  assert.match(note.spoken, /What changed: Fixed the invoice PDF totals and tests pass\./)
  const yes = await o.handle('Yes', { modality: 'text' })
  assert.match(yes.spoken, /^Done\./)
  assert.equal(decisions.at(-1)?.kind, 'design_note')
  assert.equal(decisions.at(-1)?.targetRef, 'What changed: Fixed the invoice PDF totals and tests pass.')
})

test('suggestions for unrelated intents after the ritual are not stuck on the harness chips', () => {
  const ctx = { ritual: { id: 'review-what-the-harness-did', completed: true, steps: [], stepIndex: 0 } }
  const entries = suggestionEntries('my_work', ctx, {})
  assert.ok(!entries.some((e) => e.say === 'Record the design note'))
})

// ---------- story fix 2: no approving a subject while Claude Code is still working on it ----------

test('prepareDecision refuses an approval while a harness session is running on the subject', async () => {
  const client = fakeReviewClient({ running: true })
  const o = new Orchestrator({ client, user: { name: 'Alex' }, rituals: RITUALS, tier: 'routed' })
  await o.handle('Review queue', { modality: 'text' })
  const read = await o.handle('Tell me about the first one', { modality: 'text' })
  assert.equal(read.state.focus.running, true)
  assert.equal(o.ctx.focusReview.running, true)

  const approve = await o.handle('Approve it', { modality: 'text' })
  assert.equal(approve.intent, 'decide')
  assert.equal(approve.pending, false, 'no confirmation read-back is staged')
  assert.match(approve.spoken, /Claude Code is still working on "Fix invoice PDF totals" — I can't record an approval for it until the session finishes\./)
  assert.equal(client.calls.filter((c) => c.name === 'decide_review').length, 0, 'nothing is written')
  assert.equal(o.ctx.pendingConfirmation, null)

  // A comment is still allowed while the session runs (only approval is blocked).
  const comment = await o.handle('Comment on it saying check the rounding', { modality: 'text' })
  assert.equal(comment.intent, 'decide')
  assert.equal(comment.pending, true)
})

test('the review-pass walkthrough also refuses approving a running subject', async () => {
  const client = fakeReviewClient({ running: true })
  const o = new Orchestrator({ client, user: { name: 'Alex' }, rituals: RITUALS, tier: 'routed' })
  let res = await o.handle('Start the queue walkthrough', { modality: 'text' })
  assert.equal(res.intent, 'start_ritual')
  res = await o.handle('Yes', { modality: 'text' })
  assert.equal(res.intent, 'walkthrough_next')
  assert.equal(o.ctx.focusReview.running, true)
  const approve = await o.handle('Approve it', { modality: 'text' })
  assert.equal(approve.pending, false)
  assert.match(approve.spoken, /still working on "Fix invoice PDF totals"/)
  assert.equal(client.calls.filter((c) => c.name === 'decide_review').length, 0)
})

test('a finished subject can still be approved normally', async () => {
  const client = fakeReviewClient({ running: false })
  const o = new Orchestrator({ client, user: { name: 'Alex' }, rituals: RITUALS, tier: 'routed' })
  await o.handle('Review queue', { modality: 'text' })
  await o.handle('Tell me about the first one', { modality: 'text' })
  const approve = await o.handle('Approve it', { modality: 'text' })
  assert.equal(approve.pending, true)
  assert.match(approve.spoken, /^Confirm: Approve "Fix invoice PDF totals"/)
})
