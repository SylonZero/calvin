import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../src/orchestrator.mjs'
import { loadRitualsFromDir } from '../../infrastructure/rituals.mjs'
import { parseIntent } from '../src/intent-router.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RITUALS = loadRitualsFromDir(path.resolve(HERE, '../../../rituals'))

/** A seeded seven-item queue: one plan (approve), stale specs, requested, catch-up, optional. */
function sevenItemQueue() {
  const rows = [
    { subjectType: 'code_plan', subjectId: 'p1', title: 'API Gateway v2 contract', product: 'Payments', section: 'blocking', verb: 'Review', reviewId: 'r-p1', version: 2, canDecide: true, why: ['gated', 'required', 'last required reviewer'], effort: 'medium', headline: 'API Gateway v2 contract plan needs your review; it is blocking.', tasks: [{ title: 'Route table', status: 'in_progress' }, { title: 'Versioning tests', status: 'not_started' }] },
    { subjectType: 'spec', subjectId: 's1', title: 'Invoice CSV export', product: 'Payments', section: 'look_again', verb: 'Look again', reviewId: 'r-s1', version: 2, canDecide: true, why: ['required', '1 version changed'], effort: 'small', headline: 'Invoice CSV export spec, version 2 changed since you decided; look again.', sections: ['Summary', 'Columns', 'Encoding'], diff: { fromVersion: 1, toVersion: 2, changed: ['Columns', 'Encoding'] } },
    { subjectType: 'spec', subjectId: 's2', title: 'Refund rules', product: 'Payments', section: 'requested', verb: 'Review', reviewId: 'r-s2', version: 1, canDecide: true, why: ['required'], effort: 'small', headline: 'Refund rules spec needs your review.', sections: ['Summary', 'Rules'] },
    { subjectType: 'spec', subjectId: 's3', title: 'Webhook retries', product: 'Payments', section: 'catch_up', verb: 'Ratify', reviewId: 'r-s3', version: 1, canDecide: true, why: ['required'], effort: 'small', headline: 'Webhook retries spec is in flight or delivered with no approval; request review.', sections: ['Summary'] },
    { subjectType: 'spec', subjectId: 's4', title: 'Payout schedule', product: 'Payments', section: 'requested', verb: 'Review', reviewId: 'r-s4', version: 1, canDecide: true, why: ['required'], effort: 'large', headline: 'Payout schedule spec needs your review.', sections: ['Summary'] },
    { subjectType: 'spec', subjectId: 's5', title: 'Tax notes', product: 'Payments', section: 'optional', verb: 'Review', reviewId: 'r-s5', version: 1, canDecide: true, why: [], effort: 'small', headline: 'Tax notes is an optional review for you.', sections: ['Summary'] },
    { subjectType: 'spec', subjectId: 's6', title: 'Dunning emails', product: 'Payments', section: 'unrequested', verb: 'Review', reviewId: 'r-s6', version: 1, canDecide: true, why: [], effort: 'small', headline: 'Dunning emails spec has no review yet.', sections: ['Summary'] },
  ]
  const summary = {
    total: 7,
    totals: { spec: 6, code_plan: 1 },
    sections: ['blocking', 'look_again', 'requested', 'catch_up', 'optional', 'unrequested'].map((section) => ({ section, count: rows.filter((r) => r.section === section).length })),
    suggestedPass: ['blocking', 'look_again', 'requested', 'catch_up', 'optional', 'unrequested'].map((section) => ({ section, count: rows.filter((r) => r.section === section).length })),
    next: rows,
  }
  const bySection = (section) => rows.filter((r) => r.section === section)
  const writes = []
  const calls = []
  const client = {
    writes,
    calls,
    async callTool(name, args = {}) {
      calls.push({ name, args })
      if (name === 'get_review_queue') {
        if (args.section) return { items: bySection(args.section), total: bySection(args.section).length }
        return summary
      }
      if (name === 'get_my_work') return { needsYou: [], inFlight: { taskGroups: [], plans: [], specs: [] }, watching: [], checkedAt: '2026-12-20T08:00:00.000Z' }
      if (name === 'get_code_plan') {
        const r = rows.find((x) => x.subjectId === args.id)
        return { id: r.subjectId, title: r.title, status: 'draft', revision: r.version, description: 'Routes move under /v2.', tasks: r.tasks || [] }
      }
      if (name === 'get_spec') {
        const r = rows.find((x) => x.subjectId === args.id)
        return { id: r.subjectId, title: r.title, version: r.version, status: 'in_review', body: '## Summary\n\nPlain words.', productName: r.product }
      }
      if (name === 'get_review') {
        const r = rows.find((x) => x.reviewId === args.reviewId || x.subjectId === args.subjectId)
        return { current: { id: r?.reviewId || null, subjectVersion: r?.version || 1, state: 'open' }, viewer: { canDecide: true, canRatify: false } }
      }
      if (name === 'diff_spec') {
        const r = rows.find((x) => x.subjectId === args.id)
        const d = r?.diff || { fromVersion: 1, toVersion: r?.version || 1, changed: [] }
        return { specId: args.id, title: r?.title || '', fromVersion: d.fromVersion, toVersion: d.toVersion, sections: (r?.sections || []).map((h) => ({ heading: h, change: d.changed.includes(h) ? 'changed' : 'unchanged' })), hunks: [] }
      }
      if (name === 'get_spec_outline') {
        const r = rows.find((x) => x.subjectId === args.id)
        return { id: args.id, title: r?.title || '', sections: (r?.sections || ['Summary']).map((h) => ({ heading: h, slug: h.toLowerCase().replace(/\s+/g, '-') })) }
      }
      if (name === 'list_comments') return []
      if (name === 'decide_review' || name === 'defer_review_item' || name === 'add_comment' || name === 'approve_spec') {
        writes.push({ name, args })
        return { ok: true, state: args.decision || 'ok' }
      }
      return {}
    },
  }
  return client
}

test('review pass e2e: start goes straight to item 1, approve, next, tomorrow, … through 7 of 7 handled', async () => {
  const client = sevenItemQueue()
  const o = new Orchestrator({ client, user: { name: 'Alex' }, rituals: RITUALS, tier: 'routed' })
  const say = (text) => o.handle(text, { modality: 'text' })

  // Start a review pass → straight to item 1 (no confirmation prompt).
  let res = await say('Start a review pass')
  assert.equal(res.intent, 'start_ritual')
  assert.equal(res.state.ritual.id, 'queue-walkthrough')
  assert.equal(res.state.walkthrough.phase, 'item')
  assert.equal(res.state.walkthrough.cursor, 0)
  assert.equal(res.state.walkthrough.total, 7)
  assert.equal(res.state.focus.title, 'API Gateway v2 contract')
  assert.equal(res.card.type, 'review_item')
  assert.equal(res.card.index, 0)
  assert.equal(res.card.total, 7)
  assert.equal(res.card.subjectLabel, 'Code plan')
  assert.equal(res.card.sectionLabel, 'Needs your decision')
  assert.deepEqual(res.card.why, ['This product is gated', 'Your review is required', 'Your decision is the last one it needs'])
  assert.deepEqual(res.card.changed, ['Route table — in progress', 'Versioning tests — not started'])
  assert.equal(res.card.remainingMin, 55)
  assert.match(res.spoken, /^7 things, about 55 minutes\. Item 1 of 7\./)
  assert.deepEqual(res.state.walkthrough.agenda.map((a) => a.title), ['API Gateway v2 contract', 'Invoice CSV export', 'Refund rules', 'Payout schedule', 'Webhook retries', 'Tax notes', 'Dunning emails'])
  assert.deepEqual(res.state.walkthrough.agenda.map((a) => a.sectionLabel), ['Needs your decision', 'Changed since you approved', 'Asked by someone', 'Asked by someone', 'New since you last looked', 'Optional', 'No review yet'])

  // "tell me more" on the plan reads the plan and keeps the item in focus.
  res = await say('tell me more')
  assert.equal(res.intent, 'read_focus')
  assert.equal(res.card.type, 'plan')
  assert.equal(res.state.focus.title, 'API Gateway v2 contract')
  assert.equal(o.ctx.focusReview.reviewId, 'r-p1')
  assert.equal(o.ctx.focusReview.canDecide, true)

  // Approve item 1 → read-back → explicit yes records it, then item 2 is offered.
  res = await say('Approve it')
  assert.equal(res.intent, 'decide')
  assert.equal(res.pending, true)
  assert.match(res.spoken, /^Confirm: Approve "API Gateway v2 contract"/)
  assert.equal(client.writes.length, 0)
  res = await say('Yes')
  assert.equal(res.intent, 'confirm')
  assert.match(res.spoken, /^Recorded\. "API Gateway v2 contract"/)
  assert.equal(client.writes.length, 1)
  assert.deepEqual(client.writes[0].args, { reviewId: 'r-p1', decision: 'approved', expectedVersion: 2, channel: 'chat' })
  assert.equal(res.state.walkthrough.phase, 'between')
  assert.equal(res.state.walkthrough.outcomes, 1)
  assert.equal(res.offers[0].intent, 'walkthrough_next')

  // "Next one" opens item 2 (spec) in focus.
  res = await say('Next one')
  assert.equal(res.intent, 'walkthrough_next')
  assert.equal(res.state.walkthrough.phase, 'item')
  assert.equal(res.state.walkthrough.cursor, 1)
  assert.equal(res.state.focus.title, 'Invoice CSV export')
  assert.equal(res.card.type, 'review_item')
  assert.equal(res.card.index, 1)
  assert.deepEqual(res.card.changed, ['Columns (changed)', 'Encoding (changed)'])

  // "What changed exactly?" diffs the focused spec and keeps it in focus.
  res = await say('What changed exactly?')
  assert.equal(res.intent, 'diff_spec')
  assert.equal(res.card.type, 'diff')
  assert.equal(res.state.focus.title, 'Invoice CSV export')
  assert.equal(o.ctx.focusReview.title, 'Invoice CSV export')

  // "Do it tomorrow" defers the focused item until tomorrow.
  res = await say('Do it tomorrow')
  assert.equal(res.intent, 'defer_item')
  assert.equal(res.pending, true)
  assert.match(res.spoken, /^Confirm: defer "Invoice CSV export" until /)
  res = await say('Yes')
  assert.equal(res.intent, 'confirm')
  assert.match(res.spoken, /^Deferred\. "Invoice CSV export"/)
  assert.equal(client.writes[1].name, 'defer_review_item')
  assert.equal(typeof client.writes[1].args.until, 'string')
  assert.equal(client.writes[1].args.untilChanged, undefined, 'a date deferral is not "until it changes"')
  assert.equal(res.state.walkthrough.outcomes, 2)

  // Item 3: "Next one" skips it (short action), then item 4 opens.
  res = await say('Next one')
  assert.equal(res.state.focus.title, 'Refund rules')
  res = await say('Next one')
  assert.equal(res.intent, 'walkthrough_skip')
  assert.match(res.spoken, /^Skipped "Refund rules"\./)
  assert.equal(res.state.walkthrough.outcomes, 3)
  // Item 4 (Payout schedule): approve.
  res = await say('Next one')
  assert.equal(res.state.focus.title, 'Payout schedule')
  res = await say('Approve it')
  assert.equal(res.pending, true)
  res = await say('Yes')
  assert.match(res.spoken, /^Recorded\. "Payout schedule"/)
  assert.equal(res.state.walkthrough.outcomes, 4)

  // Item 5 (Webhook retries): defer until tomorrow.
  res = await say('Next one')
  assert.equal(res.state.focus.title, 'Webhook retries')
  res = await say('Do it tomorrow')
  assert.equal(res.pending, true)
  res = await say('Yes')
  assert.match(res.spoken, /^Deferred\. "Webhook retries"/)
  assert.equal(res.state.walkthrough.outcomes, 5)

  // Item 6: skip.
  res = await say('Next one')
  assert.equal(res.state.focus.title, 'Tax notes')
  res = await say('Next one')
  assert.equal(res.state.walkthrough.outcomes, 6)

  // Item 7 (last): skip closes the pass.
  res = await say('Next one')
  assert.equal(res.state.focus.title, 'Dunning emails')
  res = await say('Next one')
  assert.equal(res.intent, 'walkthrough_skip')
  assert.match(res.spoken, /^Skipped "Dunning emails"\./)
  assert.match(res.spoken, /That's the sitting\./)
  assert.match(res.spoken, /Ritual complete: Review pass\./)
  assert.equal(res.state.walkthrough.phase, 'closed')
  assert.equal(res.state.walkthrough.outcomes, 7)
  assert.equal(res.state.walkthrough.results.length, 7)
  assert.deepEqual(res.state.walkthrough.results.map((r) => r.outcome), ['decided', 'deferred', 'skipped', 'decided', 'deferred', 'skipped', 'skipped'])
  assert.equal(res.state.ritual.completed, true)
  assert.equal(res.offers.length, 0, 'no next-item offer after the close')

  // The UI header text for the closed pass: "Complete · 7 of 7 handled".
  const total = res.state.walkthrough.total
  const handled = res.state.walkthrough.outcomes
  assert.equal(`Review pass · Complete · ${handled} of ${total} handled`, 'Review pass · Complete · 7 of 7 handled')
})

test('review pass chips route: "Do it tomorrow" beats a closing offer, "What changed exactly?" diffs, "Next one" advances', () => {
  assert.deepEqual(parseIntent('Do it tomorrow', { ritual: { walk: { phase: 'item', agenda: [{ subjectType: 'spec' }], cursor: 0 } } }), { intent: 'defer_item', args: { query: null, until: 'tomorrow' } })
  assert.deepEqual(parseIntent('What changed exactly?', { ritual: { walk: { phase: 'item', agenda: [{ subjectType: 'spec' }], cursor: 0 } } }), { intent: 'diff_spec', args: { query: null } })
  assert.deepEqual(parseIntent('What changed exactly?', { ritual: { walk: { phase: 'item', agenda: [{ subjectType: 'code_plan' }], cursor: 0 } } }), { intent: 'read_focus', args: {} })
  assert.deepEqual(parseIntent('Next one', { ritual: { walk: { phase: 'item', agenda: [{ subjectType: 'spec' }], cursor: 0 } } }), { intent: 'walkthrough_skip', args: {} })
  assert.equal(parseIntent('Start a review pass').args.start, true)
})
