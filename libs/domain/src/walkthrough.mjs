/**
 * Queue walkthrough — a chief-of-staff sitting through the review queue.
 *
 * The engine (this module plus the orchestrator) owns the sitting's state:
 * the agenda built from get_review_queue's suggestedPass, the cursor, the
 * outcomes per item, and checkedAt for "since last time". The model-led tier
 * handles the conversation for one item at a time; its context and its write
 * proposals are shaped here so the gate stays deterministic.
 */

import { effortMinutes, plainRowLine, plainSectionLabel, plainSectionLabelFor, plainWhy } from '../../infrastructure/plain.mjs'

export const SECTION_LABELS = {
  blocking: 'needs your decision',
  look_again: 'changed since you approved',
  catch_up: 'new since you last looked',
  requested: 'asked by someone',
  unrequested: 'no review yet',
  optional: 'optional',
}

/** Count form for the brief ("2 need your decision", "1 needs your decision"). */
export function sectionCountLabel(section, count) {
  if (section === 'blocking') return count === 1 ? 'needs your decision' : 'need your decision'
  return sectionLabel(section)
}

/** Can the user record a decision on this item (approve / request changes)? */
export function itemCanDecide(item) {
  return Boolean(item && (item.canDecide || item.canRatify))
}

/**
 * Section label for one item: a blocking item the user cannot decide is
 * "waiting on your comment", never "needs your decision".
 */
export function sectionLabelFor(item) {
  const sec = String(item?.section || '')
  if (sec === 'blocking' && !itemCanDecide(item)) return 'waiting on your comment'
  return sectionLabel(sec)
}

/** Count form of sectionLabelFor ("1 needs your decision", "2 waiting on your comment"). */
export function sectionCountLabelFor(item) {
  const sec = String(item?.section || '')
  if (sec === 'blocking' && itemCanDecide(item)) return 'needs your decision'
  return sectionLabelFor(item)
}

/** Plain card form of sectionLabelFor ("Needs your decision" / "Waiting on your comment"). */
export function cardSectionLabelFor(item) {
  return plainSectionLabelFor(item)
}

export const AGENDA_SECTIONS = ['blocking', 'look_again', 'catch_up', 'requested', 'unrequested', 'optional']


/** How a recorded decision is tagged: voice turns → voice, typed/card turns → chat. */
export function channelForModality(modality) {
  return modality === 'voice' ? 'voice' : 'chat'
}

/** Human label for a section ("look_again" → "changed since you approved"). */
export function sectionLabel(section) {
  return SECTION_LABELS[section] || String(section || '').replace(/_/g, ' ')
}

/** Normalise one queue row into an agenda item (engine-owned shape). */
export function normalizeAgendaRow(row) {
  const subjectType = row.subjectType === 'code_plan' ? 'code_plan' : 'spec'
  const title = row.title || 'Untitled'
  return {
    key: row.key || `${subjectType}:${row.subjectId}`,
    subjectType,
    subjectId: row.subjectId,
    title,
    headline: row.headline || `${title} needs your review.`,
    line: row.line || plainRowLine(row),
    section: row.section || 'requested',
    verb: row.verb || 'Review',
    reviewId: row.reviewId || null,
    version: row.version ?? null,
    canDecide: Boolean(row.canDecide),
    canRatify: Boolean(row.canRatify),
    // True while a harness session is still running for this subject (the
    // review pass must not approve it until the session finishes).
    running: Boolean(row.running),
    required: Boolean(row.required),
    rank: row.rank ?? null,
    productName: row.product || row.productName || null,
    why: Array.isArray(row.why) ? row.why : [],
    deliveryState: row.deliveryState || null,
    workflowLevel: row.workflowLevel || null,
    effort: row.effort ?? null,
    versionsBehind: row.versionsBehind ?? null,
  }
}

/** Minutes left in the sitting from the cursor onward (unhandled items only). */
export function remainingMinutes(walk) {
  const agenda = walk?.agenda || []
  const done = new Set((walk?.outcomes || []).map((o) => o.index))
  const from = walk?.phase === 'closed' ? agenda.length : Math.max(0, Number(walk?.cursor) || 0)
  let total = 0
  for (let i = from; i < agenda.length; i++) {
    if (done.has(i)) continue
    total += effortMinutes(agenda[i].effort)
  }
  return total
}

/** About one sitting's worth of items (CodePlans' suggestedPass is the top 12 by rank). */
export const SITTING_SIZE = 12

/**
 * Build the agenda for one sitting: the server's suggestedPass (count per
 * section, rows already in rank order) — the top of the queue, not the whole
 * queue. Without a suggestedPass, take one sitting's worth in section order.
 */
export function buildAgenda({ summary, rowsBySection = {} }) {
  const seen = new Set()
  const agenda = []
  const add = (row) => {
    const item = normalizeAgendaRow(row)
    if (!item.subjectId || seen.has(item.key)) return
    seen.add(item.key)
    agenda.push(item)
  }
  const pass = Array.isArray(summary?.suggestedPass) && summary.suggestedPass.length ? summary.suggestedPass : null
  if (pass) {
    for (const p of pass) {
      const rows = rowsBySection[p.section] || []
      const take = Number.isFinite(p.count) ? p.count : rows.length
      for (const r of rows.slice(0, take)) add(r)
    }
    return agenda
  }
  for (const s of AGENDA_SECTIONS) {
    for (const r of rowsBySection[s] || []) {
      if (agenda.length >= SITTING_SIZE) return agenda
      add(r)
    }
  }
  return agenda
}

function listTitles(titles, max = 3) {
  const shown = titles.slice(0, max).map((t) => `"${t}"`)
  if (titles.length > max) shown.push(`and ${titles.length - max} more`)
  return shown.join(', ')
}

/**
 * Deterministic opening brief: counts for the sitting, the blocker, what is
 * new or changed since the last sitting, items still deferred (hidden), items
 * that came back from a deferral, what is left after this sitting, and the
 * suggested order.
 */
export function composeBrief({ agenda, summary, myWork, lastCheckedAt = null, queueRows = [] }) {
  const total = agenda.length
  const queueTotal = Number(summary?.total ?? Math.max(total, queueRows.length))
  const counts = {}
  for (const it of agenda) {
    const key = sectionLabelFor(it)
    counts[key] = (counts[key] || 0) + 1
  }
  // Keep the section order: each agenda item's label is already in plain words.
  const countKeys = [...new Set(agenda.map((it) => sectionLabelFor(it)))]
  const countParts = countKeys.map((k) => `${counts[k]} ${k === 'needs your decision' && counts[k] > 1 ? 'need your decision' : k}`)
  const lines = []
  if (queueTotal > total) {
    lines.push(`What's waiting for review has ${queueTotal} item${queueTotal === 1 ? '' : 's'}; this sitting covers the top ${total}${countParts.length ? `: ${countParts.join(', ')}` : ''}.`)
  } else {
    lines.push(`What's waiting for review has ${total} item${total === 1 ? '' : 's'}${countParts.length ? `: ${countParts.join(', ')}` : ''}.`)
  }

  const blockers = agenda.filter((it) => it.section === 'blocking' && itemCanDecide(it))
  const waitingComment = agenda.filter((it) => it.section === 'blocking' && !itemCanDecide(it))
  if (blockers.length) lines.push(`Needs your decision: ${listTitles(blockers.map((b) => b.title))}.`)
  else lines.push('Nothing needs your decision right now.')
  if (waitingComment.length) {
    lines.push(`Waiting on your comment (you can comment on ${waitingComment.length === 1 ? 'this one' : 'these'} but not approve): ${listTitles(waitingComment.map((b) => b.title))}.`)
  }

  const needs = Array.isArray(myWork?.needsYou) ? myWork.needsYou : []
  const changed = needs.filter((n) => n.isNew || n.isChanged)
  const changedTitles = new Set(needs.filter((n) => n.isChanged).map((n) => n.title))
  if (!lastCheckedAt) {
    lines.push('This is your first sitting, so everything is new.')
  } else if (changed.length) {
    const names = changed.slice(0, 4).map((n) => `"${n.title}" (${n.isNew ? 'new' : 'changed'})`)
    lines.push(`New or changed since your last sitting: ${names.join(', ')}${changed.length > 4 ? ` and ${changed.length - 4} more` : ''}.`)
  } else {
    lines.push('Nothing is new since your last sitting.')
  }

  // summary.deferred counts items STILL deferred (hidden from the queue), not
  // items that came back. Items that came back show it on their row (why or
  // headline mentions the deferral) or are marked changed in My Work.
  const deferredTotal = Number(summary?.deferred?.total || 0)
  if (deferredTotal > 0) {
    lines.push(`${deferredTotal} item${deferredTotal === 1 ? ' is' : 's are'} still deferred and hidden from this sitting${summary?.deferred?.blocking ? ' (one needs your decision)' : ''}.`)
  }
  const cameBack = agenda.filter(
    (it) => /deferr/i.test(it.headline) || (it.why || []).some((w) => /deferr/i.test(String(w))) || (changedTitles.has(it.title) && ['look_again', 'blocking'].includes(it.section)),
  )
  if (cameBack.length) lines.push(`Back after a deferral: ${listTitles(cameBack.map((it) => it.title))}.`)

  // Items in the queue that this sitting leaves out (the suggestedPass is one sitting's worth).
  const inAgenda = new Set(agenda.map((it) => it.key))
  const leftOut = (Array.isArray(queueRows) ? queueRows : []).filter((r) => r?.subjectId && !inAgenda.has(r.key || `${r.subjectType === 'code_plan' ? 'code_plan' : 'spec'}:${r.subjectId}`))
  if (leftOut.length) {
    const names = leftOut.slice(0, 4).map((r) => `"${r.title}" (${sectionLabelFor(r)}${r.canDecide || r.canRatify ? '' : ', no decision'})`)
    lines.push(`${leftOut.length} more waiting after this sitting: ${names.join(', ')}${leftOut.length > 4 ? ` and ${leftOut.length - 4} more` : ''}.`)
  }

  if (total) {
    const order = agenda.slice(0, 5).map((it, i) => `${i + 1}. ${it.headline} (${sectionLabelFor(it)})`)
    lines.push(`Suggested order: ${order.join(' ')}${total > 5 ? ` And ${total - 5} more after those.` : ''}`)
  }

  const first = agenda[0]
  const question = first ? `Start with "${first.title}"?` : null
  const speech = lines.join(' ')
  const detail = [
    ...agenda.map((it, i) => `${i + 1}. [${sectionLabelFor(it)}] ${it.title}${it.productName ? ` · ${it.productName}` : ''}${itemCanDecide(it) ? '' : ' · no decision'}`),
    ...(leftOut.length ? ['', 'After this sitting:', ...leftOut.map((r) => `  [${sectionLabelFor(r)}] ${r.title}${r.canDecide || r.canRatify ? '' : ' · no decision'}`)] : []),
    '',
    `checkedAt: ${myWork?.checkedAt || '—'}`,
  ].join('\n')
  return { speech, question, detail, counts, blockers, changed: changed.map((c) => c.title), cameBack: cameBack.map((it) => it.title), leftOut: leftOut.map((r) => r.title), queueTotal }
}

/** Deterministic brief for the current item: headline, what changed, comments, decision prompt. */
export function composeItemBrief({ item, index, total, diff = null, diffError = null, outline = null, plan = null, comments = [], remainingMin = null }) {
  const canDecide = itemCanDecide(item)
  const lines = [`Item ${index + 1} of ${total}. ${item.headline}`]
  // Say this up front: never let the user think they can approve something
  // their role cannot decide.
  if (!canDecide) lines.push('You can comment on this one but not approve it.')

  if (item.subjectType === 'spec') {
    if (diff && Array.isArray(diff.sections)) {
      const changed = diff.sections.filter((s) => s.change === 'changed').map((s) => s.heading)
      const added = diff.sections.filter((s) => s.change === 'added').map((s) => s.heading)
      const removed = diff.sections.filter((s) => s.change === 'removed').map((s) => s.heading)
      const parts = []
      if (changed.length) parts.push(`changed: ${changed.join(', ')}`)
      if (added.length) parts.push(`added: ${added.join(', ')}`)
      if (removed.length) parts.push(`removed: ${removed.join(', ')}`)
      lines.push(
        parts.length
          ? `Since version ${diff.fromVersion} (v${diff.fromVersion} → v${diff.toVersion}) ${parts.join('; ')}.`
          : `No section changed between version ${diff.fromVersion} and version ${diff.toVersion}.`,
      )
    } else if (outline && Array.isArray(outline.sections)) {
      lines.push(`No earlier decision to compare against, so here is the outline: ${outline.sections.map((s) => s.heading).join(', ')}.`)
    } else if (diffError) {
      lines.push("I couldn't compare versions for this one.")
    }
  } else if (plan) {
    const tasks = Array.isArray(plan.tasks) ? plan.tasks : []
    const done = tasks.filter((t) => t.status === 'done').length
    const inProgress = tasks.filter((t) => t.status === 'in_progress').length
    const notStarted = tasks.filter((t) => t.status === 'not_started').length
    const open = tasks.filter((t) => t.status !== 'done').slice(0, 3).map((t) => t.title)
    lines.push(
      `Plan "${plan.title}" (${plan.status}, revision ${plan.revision ?? '?'}): ${done} of ${tasks.length} task${tasks.length === 1 ? '' : 's'} done${inProgress ? `, ${inProgress} in progress` : ''}${notStarted ? `, ${notStarted} not started` : ''}.${open.length ? ` Open: ${open.join(', ')}.` : ''}`,
    )
  } else {
    lines.push("I couldn't read the plan's tasks.")
  }

  const allComments = Array.isArray(comments) ? comments.filter((c) => !c.resolvedAt) : []
  const threads = allComments.filter((c) => !c.parentId)
  if (threads.length) {
    // Surface the latest activity in the open threads (a reply counts).
    const latest = [...allComments].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] || threads[0]
    const body = String(latest.body || '').replace(/\s+/g, ' ')
    lines.push(`${threads.length} open comment thread${threads.length === 1 ? '' : 's'}; latest from ${latest.authorName || 'someone'}: "${body.slice(0, 90)}${body.length > 90 ? '…' : ''}".`)
  }

  lines.push(
    canDecide
      ? 'You can decide this one: approve it, request changes, comment, defer, or skip.'
      : 'You can comment, defer, or skip it.',
  )

  const speech = lines.join(' ')
  const detail = [
    `${item.title} · ${item.subjectType === 'spec' ? 'spec' : 'code plan'} · ${sectionLabelFor(item)}${item.productName ? ` · ${item.productName}` : ''} · version ${item.version ?? '?'}`,
    `reviewId: ${item.reviewId || '—'} · canDecide: ${item.canDecide}${item.canRatify ? ' · canRatify: true' : ''}`,
    ...(diff?.sections || []).map((s) => `  [${s.change}] ${s.heading}`),
    ...(plan ? (plan.tasks || []).map((t) => `  [${t.status}] ${t.title}`) : []),
  ].join('\n')
  const changed = [
    ...(diff?.sections || []).filter((s) => s.change !== 'unchanged').map((s) => `${s.heading} (${s.change})`),
    ...(plan ? (plan.tasks || []).map((t) => `${t.title} — ${String(t.status || '').replace(/_/g, ' ') || 'not started'}`) : []),
  ]
  if (!changed.length && item.subjectType === 'spec' && outline?.sections?.length) {
    changed.push(...outline.sections.slice(0, 6).map((s) => s.heading))
  }
  const card = {
    type: 'review_item',
    kindLabel: `Review pass · Item ${index + 1} of ${total}`,
    title: item.title,
    subjectLabel: item.subjectType === 'spec' ? 'Spec' : 'Code plan',
    sectionLabel: cardSectionLabelFor(item),
    section: item.section,
    meta: `${item.productName ? `${item.productName} · ` : ''}version ${item.version ?? '—'}${canDecide ? '' : ' · you can comment, not approve'}`,
    version: item.version ?? null,
    reviewId: item.reviewId || null,
    index,
    total,
    canDecide,
    canRatify: Boolean(item.canRatify),
    notice: canDecide ? null : 'You can comment on this one but not approve it.',
    running: Boolean(item.running),
    why: plainWhy(item),
    changed: changed.slice(0, 8),
    planSummary: plan ? (() => { const ts = plan.tasks || []; return `${ts.filter((t) => t.status === 'done').length} of ${ts.length} task${ts.length === 1 ? '' : 's'} done` })() : null,
    remainingMin,
  }
  return { speech, detail, card }
}

/** The walkthrough instructions + state handed to the model-led tier for the current item. */
export function walkthroughModelContext(walk, ctx = {}) {
  const item = walk?.agenda?.[walk.cursor]
  if (!item) return ''
  const left = walk.agenda.slice(walk.cursor + 1)
  const outcomes = (walk.outcomes || []).map((o) => `${o.title}: ${o.outcome}${o.detail ? ` (${o.detail})` : ''}`)
  const brief = walk.currentBrief?.speech ? `Item brief already spoken to the user: ${String(walk.currentBrief.speech).slice(0, 1400)}` : ''
  return [
    'QUEUE WALKTHROUGH — you are guiding the builder through what is waiting for review, one item at a time. The application owns the agenda, the cursor, the outcomes and the next-item offer; you handle the conversation for the current item only.',
    '',
    `Current item (${walk.cursor + 1} of ${walk.agenda.length}): "${item.title}" — ${item.subjectType === 'spec' ? 'spec' : 'code plan'} (id ${item.subjectId})${item.productName ? `, ${item.productName}` : ''}, ${sectionLabel(item.section)}, version ${item.version ?? '?'}, reviewId ${item.reviewId || 'none'}.`,
    brief,
    `What is left after it: ${left.length ? `${left.length} item${left.length === 1 ? '' : 's'} — next: ${left.slice(0, 2).map((i) => i.headline).join('; ')}` : 'nothing, this is the last item.'}`,
    `Outcomes so far: ${outcomes.length ? outcomes.join('; ') : 'none yet'}.`,
    `Can the user decide this item? ${item.canDecide || item.canRatify ? 'yes' : 'NO — never offer, propose or stage a decision on it; they can comment, defer or skip'}.`,
    '',
    'How to handle this item:',
    '- Say the headline and summarise what changed from the item brief above. For specs rely on diff_spec (never read the whole body); for plans use get_code_plan. Surface open comments with list_comments. Read a section only when the user asks (get_spec_outline, get_spec_section).',
    '- Ask for a decision: approve, request changes, comment, defer, or skip.',
    `- Use the right id: diff_spec, get_spec_outline, get_spec_section and list_comments (subjectType "${item.subjectType}") take the item id ${item.subjectId} — not the reviewId. decide_review (reviewId ${item.reviewId || '—'}, expectedVersion ${item.version ?? '?'}), add_comment and defer_review_item use the reviewId. approve_spec is for specs only.`,
    '- To record anything, call the write tool: decide_review (reviewId, expectedVersion, decision), approve_spec, add_comment, or defer_review_item (untilChanged: true for "not now"). The application reads it back and asks for an explicit yes; never claim it is recorded.',
    '- Never record or propose anything the user did not state. Never offer a decision when the user cannot decide the item.',
    `- If the user asks something off-agenda, answer briefly from the tools. Do not end with a question about returning to "${item.title}" — the application offers "Back to it" as a chip.`,
    '- Reply in 2 to 4 short spoken sentences. The application adds the closing question and the next-item offer itself.',
  ]
    .filter((l) => l !== undefined)
    .join('\n')
}

/**
 * Shape a model-led write proposal for the walkthrough's current item: the
 * engine owns reviewId, expectedVersion and channel, and refuses a decision
 * when the user cannot decide the item.
 */
export function prepareWalkthroughProposal(walk, proposal, modality) {
  const item = walk?.agenda?.[walk.cursor]
  const rawTool = String(proposal?.tool || '')
  const tool = rawTool.replace(/^registry\./, '')
  const args = { ...(proposal?.args || {}) }
  const channel = channelForModality(modality)
  const meta = { item, channel }
  if (!item) return { proposal }
  if (tool === 'decide_review' || tool === 'approve_spec') {
    if (!item.canDecide && !item.canRatify) {
      return { refused: `You can't record a decision on "${item.title}" — it isn't yours to decide. You can comment, defer, or skip it.` }
    }
    // Plans have no approve_spec: an approval of a code plan is decide_review on its review.
    if (tool === 'approve_spec' && item.subjectType === 'spec') {
      const note = args.note || args.items?.[0]?.note || null
      const shaped = { tool: 'approve_spec', args: { items: [{ specId: item.subjectId, expectedVersion: item.version, ...(note ? { note } : {}) }], channel }, title: proposal.title, capability: proposal.capability, meta: { ...meta, decision: 'approved', note } }
      return { proposal: shaped }
    }
    // approve_spec on a code plan is an approval of the plan's review. Otherwise
    // never default the decision: ask which one it is.
    const decision = tool === 'approve_spec' ? 'approved' : args.decision
    if (!['approved', 'changes_requested', 'commented'].includes(decision)) {
      return { refused: `Which decision should I record on "${item.title}" — approve it, request changes, or comment?` }
    }
    const note = args.note || null
    const shaped = { tool: 'decide_review', args: { reviewId: item.reviewId, decision, expectedVersion: item.version, channel, ...(note ? { note } : {}) }, title: proposal.title, capability: proposal.capability, meta: { ...meta, decision, note } }
    return { proposal: shaped }
  }
  if (tool === 'add_comment') {
    const body = String(args.body || '').trim()
    if (!body) return { refused: `What should the comment on "${item.title}" say?` }
    const shaped = { tool: 'add_comment', args: { subjectType: item.subjectType, subjectId: item.subjectId, body, channel, ...(args.parentId ? { parentId: args.parentId } : {}) }, title: proposal.title, capability: proposal.capability, meta: { ...meta, decision: 'commented', note: body } }
    return { proposal: shaped }
  }
  if (tool === 'defer_review_item') {
    const until = args.until || null
    const shaped = { tool: 'defer_review_item', args: { reviewId: item.reviewId, ...(until ? { until } : {}), ...(args.untilChanged || !until ? { untilChanged: true } : {}) }, title: proposal.title, capability: proposal.capability, meta: { ...meta, decision: 'deferred', until, untilChanged: Boolean(args.untilChanged || !until) } }
    return { proposal: shaped }
  }
  return { proposal }
}

/** Tag a non-walkthrough proposal with the turn's channel where the tool takes one. */
export function withChannel(proposal, modality) {
  const tool = String(proposal?.tool || '').replace(/^registry\./, '')
  if (!['decide_review', 'approve_spec', 'add_comment'].includes(tool)) return proposal
  return { ...proposal, args: { ...(proposal.args || {}), channel: (proposal.args || {}).channel || channelForModality(modality) } }
}

/** "until <date>", "until it changes", or both. */
export function deferWhen({ until = null, untilChanged = false } = {}) {
  if (until && untilChanged) return `until ${until} or when it changes, whichever comes first`
  if (untilChanged) return 'until it changes'
  return `until ${until}`
}

/** How a saved write is described in plain words (never "API key" or "agent-recorded"). */
export const SAVE_WORDING = 'Calvin will save this in CodePlans as you, marked as done by Calvin.'
export const HANDOFF_WORDING = 'Calvin will start a Claude Code session when you say yes.'
export const DEFER_WORDING = 'Calvin will defer it in CodePlans for you.'

/**
 * The one line under the fields of a DRAFT card. The full read-back is for
 * speech only; the card never repeats the fields in a paragraph.
 */
export function cardNoteFor(pending) {
  if (!pending) return SAVE_WORDING
  if (pending.kind === 'review_deferral') return DEFER_WORDING
  const tool = pending.kind === 'write_proposal' ? String(pending.proposal?.tool || '').replace(/^registry\./, '') : ''
  if (tool === 'start_session') return HANDOFF_WORDING
  return SAVE_WORDING
}

/** Deterministic read-back for a walkthrough write proposal (null for other tools). */
export function readbackForProposal(proposal) {
  const m = proposal?.meta
  const item = m?.item
  if (!item) return null
  const label = item.subjectType === 'spec' ? 'spec' : 'code plan'
  const where = `${label}, version ${item.version ?? '?'}${item.productName ? `, ${item.productName}` : ''}`
  const verb = { approved: 'Approve', changes_requested: 'Request changes on', commented: 'Comment on' }
  if (proposal.tool === 'decide_review' || proposal.tool === 'approve_spec') {
    const d = m.decision || 'approved'
    const notePart = m.note ? ` with the note: "${m.note}"` : ''
    return `Confirm: ${verb[d] || 'Approve'} "${item.title}" — ${where}${notePart}. ${SAVE_WORDING} Say yes to confirm, or no to cancel.`
  }
  if (proposal.tool === 'add_comment') {
    return `Confirm: comment on "${item.title}" — ${where}${m.note ? ` with the note: "${m.note}"` : ''}. ${SAVE_WORDING} Say yes to confirm, or no to cancel.`
  }
  if (proposal.tool === 'defer_review_item') {
    return `Confirm: defer "${item.title}" ${deferWhen(m)}. Say yes to confirm, or no to cancel.`
  }
  return null
}

/** One short reply line for a walkthrough write proposal (the read-back lives on the card). */
export function shortReadbackForProposal(proposal) {
  const m = proposal?.meta
  const item = m?.item
  if (!item) return null
  const verb = { approved: 'Approve', changes_requested: 'Request changes on', commented: 'Comment on' }
  if (proposal.tool === 'decide_review' || proposal.tool === 'approve_spec') {
    return `${verb[m.decision || 'approved'] || 'Approve'} "${item.title}"? Say yes to record it, or no to cancel.`
  }
  if (proposal.tool === 'add_comment') return `Comment on "${item.title}"? Say yes to record it, or no to cancel.`
  if (proposal.tool === 'defer_review_item') return `Defer "${item.title}" ${deferWhen(m)}? Say yes to confirm, or no to cancel.`
  return null
}

/**
 * What a successful confirmation means for the sitting. Reads the pending
 * confirmation captured before the turn (deterministic decisions, deferrals,
 * and model-led write proposals all end here).
 */
export function outcomeFromConfirmation(pending) {
  if (!pending) return null
  if (pending.kind === 'review_decision') {
    const d = pending.decision || 'approved'
    return {
      outcome: d === 'commented' ? 'commented' : 'decided',
      detail: d === 'approved' ? 'approved' : d === 'changes_requested' ? 'changes requested' : 'comment',
      subjectId: pending.subjectId || null,
      reviewId: pending.reviewId || null,
    }
  }
  if (pending.kind === 'review_deferral') {
    return { outcome: 'deferred', detail: deferWhen({ until: pending.until, untilChanged: pending.untilChanged }), reviewId: pending.reviewId || null }
  }
  if (pending.kind === 'write_proposal') {
    const p = pending.proposal || {}
    const tool = String(p.tool || '').replace(/^registry\./, '')
    const a = p.args || {}
    const m = p.meta || {}
    if (tool === 'decide_review') {
      const d = a.decision || 'approved'
      return { outcome: d === 'commented' ? 'commented' : 'decided', detail: d === 'approved' ? 'approved' : d === 'changes_requested' ? 'changes requested' : 'comment', reviewId: a.reviewId || null, subjectId: m.item?.subjectId || null }
    }
    if (tool === 'approve_spec') return { outcome: 'decided', detail: 'approved', subjectId: a.items?.[0]?.specId || m.item?.subjectId || null }
    if (tool === 'add_comment') return { outcome: 'commented', detail: 'comment', subjectId: a.subjectId || m.item?.subjectId || null }
    if (tool === 'defer_review_item') return { outcome: 'deferred', detail: deferWhen({ until: a.until, untilChanged: Boolean(a.untilChanged) }), reviewId: a.reviewId || m.item?.reviewId || null }
  }
  return null
}

/** Find the agenda index an outcome belongs to (falls back to the cursor). */
export function agendaIndexFor(walk, info) {
  if (!walk) return 0
  const rows = walk.agenda || []
  const idx = rows.findIndex((r) => (info?.subjectId && r.subjectId === info.subjectId) || (info?.reviewId && r.reviewId === info.reviewId))
  return idx >= 0 ? idx : walk.cursor
}

/** Deterministic close summary: what was decided, deferred and skipped, and what is left. */
export function composeClose(walk) {
  const outcomes = walk?.outcomes || []
  const by = (kind) => outcomes.filter((o) => o.outcome === kind)
  const fmt = (list) => list.map((o) => `"${o.title}"${o.detail ? ` (${o.detail})` : ''}`).join(', ')
  const parts = []
  if (by('decided').length) parts.push(`Decided: ${fmt(by('decided'))}.`)
  if (by('commented').length) parts.push(`Commented: ${fmt(by('commented'))}.`)
  if (by('deferred').length) parts.push(`Deferred: ${fmt(by('deferred'))}.`)
  if (by('skipped').length) parts.push(`Skipped: ${fmt(by('skipped'))}.`)
  if (!parts.length) parts.push('Nothing was recorded.')
  const done = new Set(outcomes.map((o) => o.index))
  const left = (walk?.agenda || []).filter((_, i) => !done.has(i)).map((it) => it.title)
  const leftSkipped = by('skipped').map((o) => o.title)
  const remaining = [...new Set([...leftSkipped, ...left])]
  const leftLine = remaining.length ? `Left waiting from this sitting: ${listTitles(remaining, 5)}.` : 'Nothing is left from this sitting.'
  const more = Math.max(0, Number(walk?.queueTotal || 0) - (walk?.agenda || []).length)
  const moreLine = more > 0 ? ` There ${more === 1 ? 'is' : 'are'} ${more} more waiting.` : ''
  const saved = walk?.checkedAt ? ` Sitting saved at ${walk.checkedAt}.` : ''
  return `That's the sitting. ${parts.join(' ')} ${leftLine}${moreLine}${saved}`
}

/** A short recap for resuming the current item after an interruption. */
export function composeResume(walk) {
  const item = walk?.agenda?.[walk.cursor]
  if (!item) return 'There is no item open.'
  const left = walk.agenda.length - walk.cursor - 1
  const actions = itemCanDecide(item)
    ? 'Approve it, request changes, comment, defer, or skip.'
    : 'You can comment on it, defer it, or skip it — you can comment but not approve it.'
  return `Back on "${item.title}"${left ? ` — ${left} more after this one` : ' — the last item'}. ${actions}`
}

/**
 * Model-led context while the review pass is between items (e.g. right after
 * the opening brief, when the user says "tell me more"): the active ritual,
 * what was just shown and the item in focus.
 */
export function walkthroughBriefModelContext(walk, ritual = null) {
  if (!walk) return ''
  const agenda = walk.agenda || []
  const focus = agenda[Math.min(Number(walk.cursor) || 0, Math.max(agenda.length - 1, 0))] || null
  const brief = walk.brief?.speech || walk.currentBrief?.speech || ''
  const lines = [
    `ACTIVE RITUAL — "${ritual?.title || 'Review pass'}" (${ritual ? `step ${Math.min((ritual.stepIndex || 0) + 1, ritual.steps?.length || 1)} of ${ritual.steps?.length || 1}` : 'review pass'}), phase ${walk.phase}.`,
    brief ? `What the user was just shown: ${String(brief).slice(0, 1400)}` : '',
    agenda.length ? `The queue in order: ${agenda.slice(0, 12).map((it, i) => `${i + 1}. ${it.title} (${sectionLabelFor(it)})`).join('; ')}.` : '',
    focus
      ? `The item in focus: "${focus.title}" — ${focus.subjectType === 'spec' ? 'spec' : 'code plan'} (id ${focus.subjectId})${focus.productName ? `, ${focus.productName}` : ''}, version ${focus.version ?? '?'}, ${sectionLabelFor(focus)}, reviewId ${focus.reviewId || 'none'}. ${itemCanDecide(focus) ? 'The user can decide it.' : 'The user can comment on it but not approve it.'}`
      : '',
    focus ? `"tell me more" right after the opening brief refers to the item in focus ("${focus.title}") or the queue just shown. Use diff_spec, get_spec_outline or get_code_plan with the item id ${focus.subjectId}; never read a whole spec body.` : '',
  ]
  return lines.filter(Boolean).join('\n')
}
