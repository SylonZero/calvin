/**
 * Review queue skills: summary, section drilldown, reading a subject, and
 * the only mutation in the MVP — recording a review decision behind an
 * explicit confirmation gate.
 */

import { createPendingConfirmation, clearPending, pendingIsExpired } from '../context.mjs'
import { lensLabel } from './my-work.mjs'

const SUBJECT_LABEL = { spec: 'spec', code_plan: 'code plan' }

function markdownToPlain(md, maxLen = 320) {
  const plain = String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/[*_>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (plain.length <= maxLen) return plain
  return plain.slice(0, maxLen).replace(/\s+\S*$/, '') + '…'
}

function reviewScope(ctx, all) {
  const productId = all ? undefined : ctx.activeProduct?.id
  return { productId, scope: all || !ctx.activeProduct ? 'across all products' : `in ${ctx.activeProduct.name}` }
}

export async function reviewQueue(ctx, { callTool }, { all = false } = {}) {
  const { productId, scope } = reviewScope(ctx, all)
  const summary = await callTool('get_review_queue', productId ? { productId } : {})
  ctx.lastReviewSummary = summary
  ctx.lastList = { kind: 'reviewQueue', items: summary.next || [] }
  if (!summary.total) {
    return {
      speech: productId
        ? `Your review queue is empty ${scope}. Say "across all products" to widen the scope.`
        : 'Your review queue is empty.',
    }
  }
  const nonEmpty = (summary.sections || []).filter((s) => s.count > 0)
  const sectionsSpeech = nonEmpty.map((s) => `${s.count} ${s.label.toLowerCase()}`).join(', ')
  const pass = (summary.suggestedPass || []).map((p) => `${p.section.replace('_', ' ')} ${p.count}`).join(', ')
  const next = summary.next || []
  const nextSpeech = next.slice(0, 3).map((n, i) => `${i + 1}, ${n.title}, ${n.verb.toLowerCase()}${n.why?.length ? ' — ' + n.why.slice(0, 2).join(', ') : ''}`).join('; ')
  return {
    speech: `Your review queue has ${summary.total} item${summary.total === 1 ? '' : 's'} ${scope}: ${sectionsSpeech}. Suggested pass: ${pass}. Top of the queue: ${nextSpeech}. Say "what's blocking", "catch up", or "tell me about the first one".`,
    detail: [
      `Review queue — ${scope} · ${summary.total} total (${summary.totals?.spec ?? 0} specs, ${summary.totals?.code_plan ?? 0} code plans)`,
      '',
      ...(summary.sections || []).map((s) => `${s.section.padEnd(13)} ${String(s.count).padStart(2)}${s.top ? '  — ' + s.top : ''}`),
      '',
      'Next up:',
      ...next.map((n) => `  ${n.rank}. [${n.section}] ${n.title} — ${n.verb} · ${n.subjectType === 'spec' ? 'spec' : 'code plan'} · v${n.version}${n.why?.length ? ' · ' + n.why.join(', ') : ''}${n.canDecide ? ' · you can decide' : ''}`),
    ].join('\n'),
  }
}

export async function reviewSection(ctx, { callTool }, { section }) {
  const { productId, scope } = reviewScope(ctx, false)
  const args = { section, limit: 5 }
  if (productId) args.productId = productId
  const res = await callTool('get_review_queue', args)
  const items = res?.items || []
  ctx.lastList = { kind: 'reviewSection', section, items }
  if (!items.length) {
    return {
      speech: productId
        ? `Nothing in ${lensLabel(section)} ${scope}. Say "across all products" or "review queue" for the whole picture.`
        : `Nothing in ${lensLabel(section)} right now.`,
    }
  }
  const spoken = items.map((it, i) => {
    const why = it.why?.length ? `, because ${it.why.slice(0, 3).join(', ')}` : ''
    const decide = it.canDecide ? ' You can decide this one.' : it.canRatify ? ' You can ratify this one.' : ''
    return `${i + 1}. ${it.title}, a ${SUBJECT_LABEL[it.subjectType] || it.subjectType} at version ${it.version}${it.versionsBehind ? `, and you are behind by ${it.versionsBehind} version${it.versionsBehind === 1 ? '' : 's'}` : ''}${it.waitingOn?.length ? `, waiting on ${it.waitingOn.join(', ')}` : ''}${why}.${decide}`
  })
  return {
    speech: `${res.total ?? items.length} item${(res.total ?? items.length) === 1 ? '' : 's'} in ${lensLabel(section)} ${scope}. ${spoken.join(' ')}${(res.total ?? items.length) > items.length ? ` And ${(res.total ?? items.length) - items.length} more.` : ''} Say "tell me about the first one".`,
    detail: items.map((it) => `  ${it.rank}. ${it.title} — ${it.verb} · ${SUBJECT_LABEL[it.subjectType] || it.subjectType} v${it.version} · ${it.section} · effort ${it.effort || '—'}${it.why?.length ? '\n      why: ' + it.why.join(', ') : ''}${it.canDecide ? '\n      can decide' : ''}${it.canRatify ? ' · can ratify' : ''}`).join('\n'),
  }
}

/** Pull subject type/id out of a list item (review queue row, needsYou item, search result). */
function subjectFromItem(item) {
  if (!item) return null
  if (item.subjectType && item.subjectId) return { subjectType: item.subjectType, subjectId: item.subjectId }
  const key = String(item.key || '')
  const m = key.match(/^(spec|code_plan):(.+)$/)
  if (m) return { subjectType: m[1], subjectId: m[2] }
  const url = String(item.url || '')
  const u = url.match(/^\/(specs|plans)\/([^#?]+)/)
  if (u) return { subjectType: u[1] === 'specs' ? 'spec' : 'code_plan', subjectId: u[2] }
  if (item.subjectType === 'spec' || item.subjectType === 'code_plan') return { subjectType: item.subjectType, subjectId: item.subjectId }
  return null
}


// ---------- replies, comments and notifications ----------

function nameTokens(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !['the', 'and', 'for', 'what', 'was', 'were', 'did', 'say', 'said', 'reply', 'replied', 'comment', 'commented', 'message', 'on', 'about', 'contract', 'spec'].includes(w))
}

function extractPersonFromText(text) {
  const m = String(text || '').match(/^([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/)
  return m ? m[1] : null
}

async function listNotificationRows(callTool) {
  try {
    const res = await callTool('list_notifications', { limit: 30 })
    if (Array.isArray(res)) return res
    return res?.notifications || res?.items || []
  } catch {
    return []
  }
}

async function commentsFor(callTool, subjectType, subjectId) {
  try {
    const threads = await callTool('list_comments', { subjectType, subjectId })
    const list = Array.isArray(threads) ? threads : []
    const all = []
    for (const t of list) {
      all.push(t)
      for (const r of t.replies || []) all.push(r)
    }
    return all.filter((c) => c && c.body && !c.deleted)
  } catch {
    return []
  }
}

function pickComment(comments, person, needles = []) {
  let pool = comments
  if (person) {
    const p = String(person).toLowerCase()
    const byPerson = comments.filter((c) => String(c.authorName || '').toLowerCase().includes(p))
    if (byPerson.length) pool = byPerson
  }
  if (!pool.length) return null
  if (needles.length) {
    const scored = pool
      .map((c) => ({ c, s: needles.filter((t) => String(c.body || '').toLowerCase().includes(t)).length }))
      .sort((a, b) => b.s - a.s)
    if (scored[0] && scored[0].s > 0) return scored[0].c
  }
  return pool[pool.length - 1]
}

function quoteComment(c) {
  const body = String(c.body || '').replace(/\s+/g, ' ').trim().slice(0, 280)
  return `${c.authorName || 'Someone'} wrote: "${body}"`
}

async function describeNotification(ctx, { callTool }, item) {
  const rows = await listNotificationRows(callTool)
  const n =
    rows.find((r) => item.notificationId && r.id === item.notificationId) ||
    rows.find((r) => r.title === item.title) ||
    null
  const title = n?.title || item.title || 'Notification'
  let body = n?.summary || item.detail || ''
  if (n && n.subjectType && n.subjectId && /comment|mention/.test(String(n.eventType || ''))) {
    const person = extractPersonFromText(title)
    const comment = pickComment(await commentsFor(callTool, n.subjectType, n.subjectId), person)
    if (comment) body = quoteComment(comment)
  }
  return {
    speech: body ? `${title}. ${body}` : `${title}. There's no further detail in the notification.`,
    detail: `Notification: ${title}\n${body || ''}${n?.url ? `\n${n.url}` : ''}${n?.eventType ? `\n${n.eventType}${n.createdAt ? ' · ' + n.createdAt : ''}` : ''}`,
  }
}

/** Answer "what did X say / what was X's reply?" from notifications and comments. */
export async function readReply(ctx, { callTool }, { query = null, person = null } = {}) {
  const needles = nameTokens(`${query || ''} ${person || ''}`)
  const rows = await listNotificationRows(callTool)
  const scored = rows
    .map((n) => ({ n, s: needles.filter((t) => `${n.title || ''} ${n.summary || ''}`.toLowerCase().includes(t)).length }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
  const chosen = scored[0]?.n || null
  if (chosen) {
    let comment = null
    if (chosen.subjectType && chosen.subjectId && /comment|mention/.test(String(chosen.eventType || ''))) {
      const who = person || extractPersonFromText(chosen.title)
      comment = pickComment(await commentsFor(callTool, chosen.subjectType, chosen.subjectId), who, needles)
    }
    const said = comment ? String(comment.body || '').replace(/\s+/g, ' ').trim().slice(0, 280) : null
    const speech = said
      ? `${chosen.title}: "${said}"`
      : chosen.summary
        ? `${chosen.title}. ${chosen.summary}`
        : `${chosen.title}. I don't have the text of it — say "what needs me" to see your notifications.`
    return {
      speech,
      detail: `Notification: ${chosen.title}\n${said || chosen.summary || ''}${chosen.url ? `\n${chosen.url}` : ''}`,
    }
  }
  const f = ctx.focusReview
  if (f) {
    const comment = pickComment(await commentsFor(callTool, f.subjectType, f.subjectId), person, needles)
    if (comment) {
      return { speech: `On "${f.title}": ${quoteComment(comment)}`, detail: `Comment on ${f.subjectType} ${f.subjectId}: ${quoteComment(comment)}` }
    }
  }
  return { speech: `I couldn't find a reply from ${person || 'that'}. Say "what needs me" to see your notifications, or open the spec first.` }
}

export async function readItem(ctx, { callTool }, { index = 0 } = {}) {
  const list = ctx.lastList
  if (!list || !list.items?.length) {
    return { speech: 'Nothing to read yet. Ask "what needs me" or "review queue" first, then say "tell me about the first one".' }
  }
  const i = index === -1 ? list.items.length - 1 : index
  const item = list.items[i]
  if (!item) return { speech: `There is no item ${i + 1} in the list of ${list.items.length}.` }

  // Notifications carry their own summary/reply text — surface it before
  // treating the linked spec as a review subject.
  if (item.kind === 'notification') return describeNotification(ctx, { callTool }, item)
  // Review-queue rows and needsYou review items carry a spec/code_plan subject.
  const subject = subjectFromItem(item)
  if (!subject) {
    return { speech: `"${item.title || item.name}" is not a review subject. Ask "what needs me" or "review queue" to pick something to review.` }
  }
  return readSubject(ctx, { callTool }, { subject, item })
}

export async function readSubject(ctx, { callTool }, { subject, item = {} }) {
  const { subjectType, subjectId } = subject
  let subjectData
  if (subjectType === 'spec') subjectData = await callTool('get_spec', { id: subjectId })
  else subjectData = await callTool('get_code_plan', { id: subjectId })

  let reviewInfo = null
  try {
    reviewInfo = await callTool('get_review', { subjectType, subjectId })
  } catch {
    reviewInfo = null
  }
  const current = reviewInfo?.current || null
  const version = current?.subjectVersion ?? subjectData.version ?? subjectData.revision ?? item.version ?? 1
  const viewer = reviewInfo?.viewer || {}
  const reviewId = current?.id || item.reviewId || null
  const canDecide = viewer.canDecide ?? item.canDecide ?? false
  const canRatify = viewer.canRatify ?? item.canRatify ?? false

  const title = subjectData.title || item.title
  const productName = subjectData.productName || item.productName || item.product
  ctx.focusReview = {
    subjectType,
    subjectId,
    title,
    version,
    reviewId,
    reviewState: current?.state || 'none',
    canDecide,
    canRatify,
    productName,
    why: item.why || [],
    section: item.section || null,
    rank: item.rank ?? null,
    note: current?.note || null,
    requestedByName: current?.requestedByName || null,
    dueAt: current?.dueAt || null,
    status: subjectData.status || null,
  }

  let bodySummary
  let detailBody
  if (subjectType === 'spec') {
    bodySummary = markdownToPlain(subjectData.body, 260)
    detailBody = `Spec: ${title} · ${subjectData.specType || 'spec'} · status ${subjectData.status} · version ${version}${productName ? ' · ' + productName : ''}\n\n${subjectData.body || ''}`
  } else {
    const tasks = subjectData.tasks || []
    const done = tasks.filter((t) => t.status === 'done').length
    bodySummary = `${subjectData.description || 'No description.'} ${tasks.length} tasks, ${done} done.`
    detailBody = `Code plan: ${title} · ${subjectData.type || 'plan'} · status ${subjectData.status} · revision ${version}${productName ? ' · ' + productName : ''}\n\n${subjectData.description || ''}\n\nTasks:\n${tasks.map((t) => `  - [${t.status}] ${t.title}`).join('\n')}`
  }

  const why = item.why?.length ? `It is ranked here because: ${item.why.join(', ')}.` : ''
  const request = current
    ? `There is an open review${current.requestedByName ? ` requested by ${current.requestedByName}` : ''}${current.dueAt ? `, due ${current.dueAt}` : ''}.${current.note ? ` Their note: "${current.note}"` : ''}`
    : 'There is no open review on it yet.'
  const verdict = canDecide
    ? 'You can decide this one: say approve, request changes, or comment.'
    : canRatify
      ? 'You can ratify this one if it was approved elsewhere, or request a review.'
      : 'You are not a reviewer on this one.'

  return {
    speech: `${title}, a ${SUBJECT_LABEL[subjectType]} at version ${version}${productName ? ' in ' + productName : ''}. ${why} ${request} ${bodySummary} ${verdict}`.replace(/\s+/g, ' ').trim(),
    detail: `${detailBody}\n\n—\nReview state: ${current?.state || 'none'}${reviewId ? ` · review ${reviewId}` : ''} · you can decide: ${canDecide} · can ratify: ${canRatify}${item.why?.length ? '\nWhy ranked: ' + item.why.join(', ') : ''}`,
    focus: ctx.focusReview,
  }
}

export async function explainWhy(ctx) {
  const f = ctx.focusReview
  if (!f) return { speech: 'Focus on an item first — say "review queue" then "tell me about the first one".' }
  if (!f.why?.length) return { speech: `"${f.title}" has no ranking reasons listed.` }
  return {
    speech: `"${f.title}" is in ${lensLabel(f.section || 'the queue')} at rank ${f.rank ?? '—'} because: ${f.why.join(', ')}.`,
    detail: `Rank ${f.rank ?? '—'} · section ${f.section || '—'}\nWhy: ${f.why.join(', ')}`,
  }
}

const DECISION_VERB = {
  approved: 'Approve',
  changes_requested: 'Request changes on',
  commented: 'Comment on',
}

export function prepareDecision(ctx, { decision, note }) {
  const f = ctx.focusReview
  if (!f) {
    return { speech: 'There is nothing in focus to decide on. Say "review queue", pick an item, and I will read it back first.' }
  }
  if (f.decisionRecorded) {
    return { speech: `A decision (${f.decisionRecorded.replace('_', ' ')}) was already recorded on "${f.title}" in this session. Say "review queue" to pick the next item.` }
  }
  if (decision !== 'commented' && !f.canDecide) {
    if (decision === 'approved' && f.subjectType === 'spec' && f.canRatify) {
      // fall through: approval via approve_spec opens a retroactive review
    } else {
      return { speech: `You are not a reviewer who can decide "${f.title}", so I can't record that.` }
    }
  }
  if ((decision === 'changes_requested' || decision === 'commented') && !note) {
    ctx.awaitingNote = { decision }
    return {
      speech: `What note should I attach to the ${decision === 'commented' ? 'comment' : 'change request'} on "${f.title}"? Say "because …" with your note.`,
      awaitingNote: true,
    }
  }
  const readback = buildReadback(f, decision, note)
  ctx.pendingConfirmation = createPendingConfirmation({
    decision,
    note: note || null,
    reviewId: f.reviewId || null,
    subjectType: f.subjectType,
    subjectId: f.subjectId,
    title: f.title,
    version: f.version,
    readback,
  })
  return { speech: readback, pending: true, pendingConfirmation: ctx.pendingConfirmation }
}

export function buildReadback(f, decision, note) {
  const label = SUBJECT_LABEL[f.subjectType] || f.subjectType
  const notePart = note ? ` with the note: "${note}"` : ''
  const via = f.reviewId ? 'as your review decision' : 'as your approval'
  return `Confirm: ${DECISION_VERB[decision]} "${f.title}" — ${label}, version ${f.version}${f.productName ? ', ' + f.productName : ''}${notePart}. This records it through your API key and will be shown as agent-recorded. Say yes to confirm, or no to cancel.`
}

export async function confirmPending(ctx, { callTool }) {
  const pending = ctx.pendingConfirmation
  if (!pending) return { speech: 'There is nothing waiting for confirmation.' }
  if (pendingIsExpired(pending)) {
    clearPending(ctx)
    return { speech: 'That confirmation expired. Ask me again and I will read it back.' }
  }
  clearPending(ctx)

  const { decision, note, reviewId, subjectType, subjectId, version, title } = pending
  let result
  let how
  if (decision === 'approved' && !reviewId && subjectType === 'spec') {
    result = await callTool('approve_spec', {
      items: [{ specId: subjectId, expectedVersion: version, ...(note ? { note } : {}) }],
    })
    how = 'approve_spec'
  } else if (reviewId) {
    result = await callTool('decide_review', {
      reviewId,
      decision,
      expectedVersion: version,
      ...(note ? { note } : {}),
    })
    how = 'decide_review'
  } else {
    return {
      speech: `"${title}" has no open review yet, and I can only record a decision on an existing review in this iteration.`,
    }
  }

  const recorded =
    (typeof result === 'string' && result) ||
    result?.state ||
    result?.decision ||
    result?.review?.state ||
    decision
  if (ctx.focusReview && ctx.focusReview.subjectId === subjectId) {
    ctx.focusReview.decisionRecorded = decision
    ctx.focusReview.reviewState = recorded
  }
  const verbPast = decision === 'approved' ? 'approved' : decision === 'changes_requested' ? 'changes requested on' : 'commented on'
  return {
    speech: `Recorded. "${title}" (version ${version}) is now ${verbPast}.`,
    detail: `Decision recorded via ${how}: ${decision} · expectedVersion ${version}${reviewId ? ' · review ' + reviewId : ''}\nResponse: ${typeof result === 'string' ? result : JSON.stringify(result).slice(0, 400)}`,
    result,
  }
}

export function cancelPending(ctx) {
  const had = Boolean(ctx.pendingConfirmation || ctx.awaitingNote)
  clearPending(ctx)
  ctx.awaitingNote = null
  return { speech: had ? 'Cancelled. Nothing was recorded.' : 'Nothing to cancel.' }
}

export function provideNote(ctx, { note, decision }) {
  ctx.awaitingNote = null
  return prepareDecision(ctx, { decision, note })
}
