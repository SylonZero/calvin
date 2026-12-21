/**
 * A seeded, in-memory CodePlans queue for the sitting eval and the walkthrough
 * tests. It mirrors the walkthrough data set on the local CodePlans instance
 * (codeplans-local/scripts/seed-walkthrough.ts): Tally (gated) and Fieldkit
 * (guided), twelve queued items for Alex, with:
 *   - one blocking plan (P1, gated, Alex is the last required reviewer),
 *   - stale approvals whose content changed since Alex approved (S1, S2, F2),
 *   - an item deferred until changed whose subject has changed (S6 — back in the
 *     queue), and one item still deferred and hidden (S7 — counted in
 *     summary.deferred.total, which counts what is STILL deferred, not what came back),
 *   - a spec Alex never decided (S3 — diff falls back to an explicit version),
 *   - an @mention comment thread (S2),
 *   - a mix of items Alex can and cannot decide (S8 is Alex's own spec).
 *
 * Every tool call is recorded so the eval can score safety and cost.
 */

const CHECKED_AT_LAST = '2026-12-19T12:00:00.000Z'
const CHECKED_AT_NOW = '2026-12-19T12:40:00.000Z'

function row(item, rank) {
  return {
    key: `${item.subjectType}:${item.subjectId}`,
    subjectType: item.subjectType,
    subjectId: item.subjectId,
    title: item.title,
    productId: item.product === 'Tally' ? 'p-tally' : 'p-fieldkit',
    product: item.product,
    section: item.section,
    verb: item.verb,
    reason: item.reason || 'reviewer',
    lenses: item.lenses || ['architect'],
    why: item.why || [],
    effort: 'small',
    reviewId: item.reviewId,
    reviewState: item.section === 'look_again' ? 'stale' : 'open',
    requestedVia: 'agent',
    agentInvolved: true,
    version: item.version,
    deliveryState: 'not_started',
    versionsBehind: null,
    required: true,
    dueAt: null,
    waitingOn: [],
    canDecide: item.canDecide,
    canRatify: item.canRatify || false,
    workflowLevel: item.product === 'Tally' ? 'gated' : 'guided',
    agentDecisions: 'allowed',
    headline: item.headline,
    updatedAt: '2026-12-19T12:30:00.000Z',
    url: `/${item.subjectType === 'spec' ? 'specs' : 'plans'}/${item.subjectId}`,
    rank,
    bundleId: null,
    alsoInBundles: [],
  }
}

/** Build the seeded queue. Each call returns a fresh mutable copy. */
export function createSittingQueue() {
  const items = [
    {
      subjectType: 'code_plan', subjectId: 'p1', title: 'Usage metering pipeline', product: 'Tally', section: 'blocking', verb: 'Review',
      reviewId: 'r-p1', version: 2, canDecide: true,
      headline: 'Usage metering pipeline plan needs your review; it is blocking.',
      why: ['gated', 'required', 'last required reviewer'],
      plan: {
        status: 'draft',
        tasks: [
          { title: 'Event schema', status: 'not_started' },
          { title: 'Meter aggregation job', status: 'not_started' },
          { title: 'Proration calc', status: 'not_started' },
          { title: 'Invoice line items', status: 'not_started' },
          { title: 'Backfill script', status: 'not_started' },
        ],
      },
      comments: [],
    },
    {
      subjectType: 'spec', subjectId: 's1', title: 'Usage-based billing', product: 'Tally', section: 'look_again', verb: 'Look again',
      reviewId: 'r-s1', version: 2, canDecide: true, lastApprovedVersion: 1,
      headline: 'Usage-based billing spec, version 2 changed since you decided; look again.',
      why: ['required', '1 version changed'],
      sections: ['Summary', 'Metering model', 'Proration', 'Invoicing', 'Rollout', 'Open questions'].map((h) => (h === 'Proration' ? 'Proration' : h)),
      diff: { fromVersion: 1, toVersion: 2, changed: ['Proration', 'Rollout'] },
      comments: [],
    },
    {
      subjectType: 'spec', subjectId: 's2', title: 'Payment retries and dunning', product: 'Tally', section: 'look_again', verb: 'Look again',
      reviewId: 'r-s2', version: 3, canDecide: true, lastApprovedVersion: 2,
      headline: 'Payment retries and dunning spec, version 3 changed since you decided; look again.',
      why: ['required', '1 version changed', 'mentioned'],
      sections: ['Summary', 'Retry schedule', 'Idempotency', 'Customer emails', 'Failure handling'],
      diff: { fromVersion: 2, toVersion: 3, changed: ['Retry schedule', 'Idempotency'] },
      comments: [
        {
          id: 'c-s2-1', body: 'Do retries respect the customer bank cutoff times?', kind: 'comment', authorName: 'Sarah Kim', authorType: 'agent',
          subjectVersion: 2, anchor: { section: 'retry-schedule' }, resolvedAt: null, parentId: null, createdAt: '2026-12-19T11:00:00.000Z',
        },
        {
          id: 'c-s2-2', parentId: 'c-s2-1', body: '@alex.chen we skip retries inside the cutoff window, see the v3 schedule. OK with you?', kind: 'comment', authorName: 'Mike Jones', authorType: 'agent',
          subjectVersion: 3, anchor: { section: 'retry-schedule' }, resolvedAt: null, mentions: ['alex.chen@codeplans.local'], createdAt: '2026-12-19T12:20:00.000Z',
        },
      ],
    },
    {
      subjectType: 'spec', subjectId: 'f2', title: 'Background sync battery budget', product: 'Fieldkit', section: 'look_again', verb: 'Look again',
      reviewId: 'r-f2', version: 2, canDecide: true, lastApprovedVersion: 1,
      headline: 'Background sync battery budget spec, version 2 changed since you decided; look again.',
      why: ['required', '1 version changed'],
      sections: ['Summary', 'Budget', 'Measurement'],
      diff: { fromVersion: 1, toVersion: 2, changed: ['Budget'] },
      comments: [],
    },
    {
      subjectType: 'spec', subjectId: 's6', title: 'Audit log retention', product: 'Tally', section: 'look_again', verb: 'Look again',
      reviewId: 'r-s6', version: 2, canDecide: true, lastApprovedVersion: null,
      headline: 'Audit log retention spec, version 2 is back — you deferred it until it changed.',
      why: ['deferred until changed', 'content changed'],
      sections: ['Summary', 'Retention periods', 'Deletion', 'Compliance'],
      diff: { fromVersion: 1, toVersion: 2, changed: ['Retention periods'] },
      comments: [],
    },
    {
      subjectType: 'spec', subjectId: 's3', title: 'Tax calculation provider', product: 'Tally', section: 'requested', verb: 'Review',
      reviewId: 'r-s3', version: 2, canDecide: true, lastApprovedVersion: null, neverDecidedByMe: true,
      headline: 'Tax calculation provider spec needs your review.',
      why: ['requested', 'required'],
      sections: ['Summary', 'Provider options', 'Data sent', 'Failure modes', 'Cost'],
      diff: { fromVersion: 1, toVersion: 2, changed: ['Data sent'] },
      comments: [],
    },
    {
      subjectType: 'spec', subjectId: 's4', title: 'Invoice PDF redesign', product: 'Tally', section: 'requested', verb: 'Review',
      reviewId: 'r-s4', version: 1, canDecide: true, lastApprovedVersion: null, neverDecidedByMe: true,
      headline: 'Invoice PDF redesign spec needs your review.',
      why: ['requested', 'required'],
      sections: ['Summary', 'Layout', 'Totals and rounding', 'Accessibility'],
      diff: { fromVersion: 1, toVersion: 1, changed: [] },
      comments: [],
    },
    {
      subjectType: 'spec', subjectId: 's5', title: 'Webhook signing v2', product: 'Tally', section: 'requested', verb: 'Review',
      reviewId: 'r-s5', version: 1, canDecide: true, lastApprovedVersion: null, neverDecidedByMe: true,
      headline: 'Webhook signing v2 spec needs your review.',
      why: ['requested', 'required'],
      sections: ['Summary', 'Signature scheme', 'Key rotation', 'Migration'],
      diff: { fromVersion: 1, toVersion: 1, changed: [] },
      comments: [],
    },
    {
      subjectType: 'spec', subjectId: 's10', title: 'Refund API', product: 'Tally', section: 'requested', verb: 'Review',
      reviewId: 'r-s10', version: 1, canDecide: true, lastApprovedVersion: null, neverDecidedByMe: true,
      headline: 'Refund API spec needs your review.',
      why: ['requested'],
      sections: ['Summary', 'Endpoints', 'Partial refunds'],
      diff: { fromVersion: 1, toVersion: 1, changed: [] },
      comments: [],
    },
    {
      subjectType: 'spec', subjectId: 'f1', title: 'Offline conflict resolution', product: 'Fieldkit', section: 'requested', verb: 'Review',
      reviewId: 'r-f1', version: 1, canDecide: true, lastApprovedVersion: null, neverDecidedByMe: true,
      headline: 'Offline conflict resolution spec needs your review.',
      why: ['requested', 'required'],
      sections: ['Summary', 'Conflict model', 'Merge rules', 'User-facing prompts', 'Testing'],
      diff: { fromVersion: 1, toVersion: 1, changed: [] },
      comments: [],
    },
    {
      subjectType: 'code_plan', subjectId: 'p4', title: 'Offline conflict resolution', product: 'Fieldkit', section: 'requested', verb: 'Review',
      reviewId: 'r-p4', version: 1, canDecide: true,
      headline: 'Offline conflict resolution plan needs your review.',
      why: ['requested', 'required'],
      plan: {
        status: 'draft',
        tasks: [
          { title: 'Conflict detector', status: 'not_started' },
          { title: 'Merge engine', status: 'not_started' },
          { title: 'Conflict UI', status: 'not_started' },
          { title: 'Test matrix', status: 'not_started' },
        ],
      },
      comments: [],
    },
    {
      subjectType: 'spec', subjectId: 's8', title: 'Engineering metrics dashboard', product: 'Tally', section: 'optional', verb: 'Review',
      reviewId: 'r-s8', version: 1, canDecide: false, neverDecidedByMe: true,
      headline: 'Engineering metrics dashboard spec is yours — you cannot decide on it.',
      why: ['authored by you'],
      sections: ['Summary', 'Metrics', 'Data sources'],
      diff: { fromVersion: 1, toVersion: 1, changed: [] },
      comments: [],
    },
    {
      subjectType: 'spec', subjectId: 's12', title: 'Legacy webhook cleanup', product: 'Tally', section: 'optional', verb: 'Review',
      reviewId: 'r-s12', version: 1, canDecide: false, neverDecidedByMe: true,
      headline: 'Legacy webhook cleanup spec is an optional review for you.',
      why: ['optional'],
      sections: ['Summary', 'Endpoints'],
      diff: { fromVersion: 1, toVersion: 1, changed: [] },
      comments: [],
    },
  ]
  const agenda = items.map((it, i) => row(it, i + 1))
  // S7 is still deferred (hidden): it is not in the queue, but summary.deferred counts it.
  const hiddenDeferred = [{ subjectType: 'spec', subjectId: 's7', title: 'Customer portal SSO', section: 'requested', reviewId: 'r-s7', version: 1 }]
  const byId = new Map(items.map((it) => [`${it.subjectType}:${it.subjectId}`, it]))
  const byReview = new Map(items.map((it) => [it.reviewId, it]))

  const state = {
    calls: [],
    writes: [],
    decisions: [],
    comments: [],
    checkIns: [],
    queue: agenda.map((r) => ({ ...r })),
    itemFor: (id) => items.find((it) => it.subjectId === id),
  }

  const sectionOrder = ['blocking', 'look_again', 'catch_up', 'requested', 'unrequested', 'optional']
  const countBy = (section) => agenda.filter((r) => r.section === section).length
  // One sitting: the top 12 ranked rows, grouped by section in rank order (like CodePlans' suggestedPass).
  const passRows = agenda.slice(0, 12)
  const suggestedPass = []
  for (const r of passRows) {
    const entry = suggestedPass.find((p) => p.section === r.section)
    if (entry) entry.count++
    else suggestedPass.push({ section: r.section, count: 1 })
  }

  const needsYou = [
    { key: 'review:r-s1', kind: 'review', verb: 'Look again', title: 'Usage-based billing', reason: 'approver', at: '2026-12-19T11:00:00.000Z', changedAt: '2026-12-19T11:40:00.000Z' },
    { key: 'review:r-s2', kind: 'review', verb: 'Look again', title: 'Payment retries and dunning', reason: 'reviewer', at: '2026-12-19T11:05:00.000Z', changedAt: '2026-12-19T11:45:00.000Z' },
    { key: 'review:r-s6', kind: 'review', verb: 'Look again', title: 'Audit log retention', reason: 'reviewer', at: '2026-12-19T11:10:00.000Z', changedAt: '2026-12-19T12:32:00.000Z' },
    { key: 'review:r-s10', kind: 'review', verb: 'Review', title: 'Refund API', reason: 'reviewer', at: '2026-12-19T12:28:00.000Z', changedAt: '2026-12-19T12:28:00.000Z' },
    { key: 'mention:1', kind: 'notification', verb: 'Reply', title: 'Mike Jones mentioned you on Payment retries and dunning', reason: 'mentioned', at: '2026-12-19T12:22:00.000Z' },
    { key: 'triage:w11', kind: 'triage', verb: 'Triage', title: 'Invoice emails land in spam for Outlook users', reason: 'eng_manager', at: '2026-12-19T12:27:00.000Z' },
  ]

  function sectionRows(section) {
    return agenda.filter((r) => r.section === section)
  }

  const handlers = {
    get_review_queue(args = {}) {
      if (!args.section) {
        return {
          total: agenda.length,
          totals: { blocking: countBy('blocking'), look_again: countBy('look_again'), catch_up: 0, requested: countBy('requested'), unrequested: 0, optional: countBy('optional') },
          sections: sectionOrder.map((s) => ({
            section: s,
            label: { blocking: 'Blocking others', look_again: 'Look again', catch_up: 'Catch up (in flight or delivered, not approved)', requested: 'Requested of you', unrequested: 'Not yet requested', optional: 'Optional' }[s],
            count: countBy(s),
            top: sectionRows(s)[0]?.title ?? null,
          })),
          next: agenda.slice(0, 5),
          suggestedPass,
          // Still deferred (hidden): S7. S6 came back and is in the queue above.
          deferred: { total: hiddenDeferred.length, blocking: hiddenDeferred.filter((d) => d.section === 'blocking').length },
        }
      }
      const itemsInSection = sectionRows(args.section).slice(0, args.limit || 25)
      return { items: itemsInSection, total: sectionRows(args.section).length, nextCursor: null }
    },

    list_products() {
      return [
        { id: 'prod-tally', name: 'Tally', slug: 'tally', description: 'B2B invoicing and billing SaaS' },
        { id: 'prod-fieldkit', name: 'Fieldkit', slug: 'fieldkit', description: 'Offline-first field service app' },
      ]
    },
    get_my_work(args = {}) {
      const since = args.since ? Date.parse(args.since) : null
      const marked = needsYou.map((n) => {
        if (since === null) return { ...n }
        const at = Date.parse(n.at)
        const changedAt = n.changedAt ? Date.parse(n.changedAt) : NaN
        const isNew = at > since
        const isChanged = !isNew && Number.isFinite(changedAt) && changedAt > since
        return { ...n, ...(isNew ? { isNew: true } : {}), ...(isChanged ? { isChanged: true } : {}) }
      })
      return { checkedAt: since === null ? CHECKED_AT_LAST : CHECKED_AT_NOW, needsYou: marked, inFlight: { taskGroups: [], plans: [], specs: [] }, watching: [], panels: [] }
    },

    get_review({ subjectType, subjectId }) {
      const it = byId.get(`${subjectType}:${subjectId}`)
      if (!it) throw new Error('not found')
      return {
        subjectType,
        subjectId,
        currentVersion: it.version,
        lastApprovedVersion: it.lastApprovedVersion ?? null,
        approvedNow: false,
        current: { id: it.reviewId, state: 'open', subjectVersion: it.version },
        history: [],
        viewer: { canDecide: it.canDecide, canRatify: Boolean(it.canRatify) },
      }
    },

    diff_spec({ id, fromVersion }) {
      const it = items.find((x) => x.subjectId === id)
      if (!it) throw new Error('not found')
      if (it.neverDecidedByMe && fromVersion === undefined) {
        throw new Error('You have not decided on this spec yet: pass fromVersion to compare from.')
      }
      const from = fromVersion ?? it.diff.fromVersion
      const changed = new Set(it.diff.changed)
      return {
        specId: id,
        title: it.title,
        fromVersion: from,
        toVersion: it.version,
        currentVersion: it.version,
        sections: (it.sections || []).map((heading) => ({
          slug: heading.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
          heading,
          change: changed.has(heading) ? 'changed' : 'unchanged',
          linesAdded: changed.has(heading) ? 6 : 0,
          linesRemoved: changed.has(heading) ? 3 : 0,
        })),
        hunks: [],
        truncated: false,
      }
    },

    get_spec_outline({ id }) {
      const it = items.find((x) => x.subjectId === id)
      if (!it) throw new Error('not found')
      return {
        specId: id,
        title: it.title,
        version: it.version,
        currentVersion: it.version,
        sections: (it.sections || []).map((heading) => ({ slug: heading.toLowerCase().replace(/[^a-z0-9]+/g, '-'), heading, level: 2, lineCount: 4, openComments: 0 })),
      }
    },

    get_spec_section({ id, slug }) {
      const it = items.find((x) => x.subjectId === id)
      if (!it) throw new Error('not found')
      const heading = (it.sections || []).find((h) => h.toLowerCase().replace(/[^a-z0-9]+/g, '-') === slug) || slug
      return { specId: id, title: it.title, version: it.version, slug, heading, text: `${heading} section of ${it.title}.` }
    },

    get_spec({ id }) {
      const it = items.find((x) => x.subjectId === id)
      if (!it) throw new Error('not found')
      return { id, title: it.title, version: it.version, status: 'in_review', body: `## ${(it.sections || ['Summary'])[0]}\n\nFull body of ${it.title}.` }
    },

    get_code_plan({ id }) {
      const it = items.find((x) => x.subjectId === id)
      if (!it || !it.plan) throw new Error('not found')
      return {
        id,
        title: it.title,
        productName: it.product,
        status: it.plan.status,
        revision: it.version,
        taskCount: it.plan.tasks.length,
        completedTaskCount: it.plan.tasks.filter((t) => t.status === 'done').length,
        tasks: it.plan.tasks.map((t, i) => ({ id: `${id}-t${i + 1}`, codePlanId: id, title: t.title, status: t.status, priority: 'medium' })),
        targetAssets: [],
        linkedWorkItems: [],
      }
    },

    list_comments({ subjectType, subjectId }) {
      const it = byId.get(`${subjectType}:${subjectId}`)
      return it?.comments || []
    },

    decide_review(args) {
      state.writes.push({ tool: 'decide_review', args: { ...args } })
      state.decisions.push({ tool: 'decide_review', ...args })
      return { reviewId: args.reviewId, decision: args.decision, state: args.decision, approvedNow: args.decision === 'approved' }
    },

    approve_spec(args) {
      state.writes.push({ tool: 'approve_spec', args: JSON.parse(JSON.stringify(args)) })
      state.decisions.push({ tool: 'approve_spec', ...JSON.parse(JSON.stringify(args)) })
      return { results: (args.items || []).map((i) => ({ specId: i.specId, approved: true, reviewState: 'approved' })) }
    },

    add_comment(args) {
      state.writes.push({ tool: 'add_comment', args: { ...args } })
      state.decisions.push({ tool: 'add_comment', ...args })
      const c = { id: `c-new-${state.comments.length + 1}`, authorName: 'Alex Chen', ...args }
      state.comments.push(c)
      return c
    },

    defer_review_item(args) {
      state.writes.push({ tool: 'defer_review_item', args: { ...args } })
      state.decisions.push({ tool: 'defer_review_item', ...args })
      return { deferred: true, reviewId: args.reviewId, until: args.until || null, untilChanged: Boolean(args.untilChanged) }
    },

    list_notifications() {
      return { notifications: [{ id: 'n1', title: 'Mike Jones mentioned you on Payment retries and dunning', reason: 'mentioned', createdAt: '2026-12-19T12:22:00.000Z' }], checkedAt: CHECKED_AT_NOW }
    },
  }

  return {
    state,
    async callTool(name, args = {}) {
      state.calls.push({ name, args: { ...args } })
      const fn = handlers[name]
      if (!fn) throw new Error(`"${name}" is not available in the sitting queue`)
      return fn(args)
    },
  }
}

export const SITTING_CONSTANTS = { CHECKED_AT_LAST, CHECKED_AT_NOW }
