/**
 * Review skills: what's waiting for review (summary, section drilldown), reading a subject, and
 * the only mutation in the MVP — recording a review decision behind an
 * explicit confirmation gate.
 */

import { createPendingConfirmation, clearPending, pendingIsExpired, setActiveProduct } from '../context.mjs'
import { lensLabel, sectionSpeechLabel } from './my-work.mjs'
import { plainRowLine } from '../../../infrastructure/plain.mjs'
import { SAVE_WORDING } from '../walkthrough.mjs'

/** Local wall-clock time as HH:MM (for "Approved at 14:02." on a finished card). */
function clockTime(now = new Date()) {
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false }).format(now)
}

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
        ? `Nothing is waiting for review ${scope}. Say "across all products" to widen the scope.`
        : 'Nothing is waiting for review right now.',
    }
  }
  const nonEmpty = (summary.sections || []).filter((s) => s.count > 0)
  const sectionsSpeech = nonEmpty.map((s) => `${s.count} ${sectionSpeechLabel(s.section)}`).join(', ')
  const pass = (summary.suggestedPass || []).map((p) => `${sectionSpeechLabel(p.section)} ${p.count}`).join(', ')
  const next = summary.next || []
  const nextSpeech = next.slice(0, 3).map((n, i) => `${i + 1}, ${n.title}, ${n.verb.toLowerCase()}${n.why?.length ? ' — ' + n.why.slice(0, 2).join(', ') : ''}`).join('; ')
  return {
    card: {
      type: 'queue',
      kindLabel: 'To review',
      title: `${summary.total} thing${summary.total === 1 ? '' : 's'} need you`,
      meta: `${scope} · suggested pass ${pass || '—'}`,
      rows: next.slice(0, 8).map((n) => ({ section: n.section, sectionLabel: lensLabel(n.section), title: n.title, meta: `${SUBJECT_LABEL[n.subjectType] || n.subjectType} · v${n.version}`, line: plainRowLine(n), why: plainRowLine(n), verb: n.verb, effort: n.effort })),
    },
    speech: `What's waiting for review has ${summary.total} item${summary.total === 1 ? '' : 's'} ${scope}: ${sectionsSpeech}. Suggested pass: ${pass}. Start here: ${nextSpeech}. Say "what needs my decision", "what changed since I approved", or "tell me about the first one".`,
    detail: [
      `To review — ${scope} · ${summary.total} total (${summary.totals?.spec ?? 0} specs, ${summary.totals?.code_plan ?? 0} code plans)`,
      '',
      ...(summary.sections || []).map((s) => `${lensLabel(s.section).padEnd(28)} ${String(s.count).padStart(2)}${s.top ? '  — ' + s.top : ''}`),
      '',
      'Start here:',
      ...next.map((n) => `  ${n.rank}. [${lensLabel(n.section)}] ${n.title} — ${n.verb} · ${n.subjectType === 'spec' ? 'spec' : 'code plan'} · v${n.version}${n.why?.length ? ' · ' + n.why.join(', ') : ''}${n.canDecide ? ' · you can decide' : ''}`),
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
        ? `Nothing under "${lensLabel(section)}" ${scope}. Say "across all products" or "what's waiting for review" for the whole picture.`
        : `Nothing under "${lensLabel(section)}" right now.`,
    }
  }
  const spoken = items.map((it, i) => {
    if (it.headline) return `${i + 1}. ${it.title}: ${plainRowLine(it).toLowerCase()}.`
    const why = it.why?.length ? `, because ${it.why.slice(0, 3).join(', ')}` : ''
    const decide = it.canDecide ? ' You can decide this one.' : it.canRatify ? ' You can ratify this one.' : ''
    return `${i + 1}. ${it.title}, a ${SUBJECT_LABEL[it.subjectType] || it.subjectType} at version ${it.version}${it.versionsBehind ? `, and you are behind by ${it.versionsBehind} version${it.versionsBehind === 1 ? '' : 's'}` : ''}${it.waitingOn?.length ? `, waiting on ${it.waitingOn.join(', ')}` : ''}${why}.${decide}`
  })
  return {
    card: {
      type: 'queue',
      kindLabel: lensLabel(section),
      title: `${res.total ?? items.length} item${(res.total ?? items.length) === 1 ? '' : 's'} · ${lensLabel(section)}`,
      meta: scope,
      rows: items.slice(0, 8).map((it) => ({ section: it.section || section, sectionLabel: lensLabel(it.section || section), title: it.title, meta: `${SUBJECT_LABEL[it.subjectType] || it.subjectType} · v${it.version}`, line: plainRowLine({ ...it, section: it.section || section }), why: plainRowLine({ ...it, section: it.section || section }), verb: it.verb, effort: it.effort })),
    },
    speech: `${res.total ?? items.length} item${(res.total ?? items.length) === 1 ? '' : 's'} under "${lensLabel(section)}" ${scope}. ${spoken.join(' ')}${(res.total ?? items.length) > items.length ? ` And ${(res.total ?? items.length) - items.length} more.` : ''} Say "tell me about the first one".`,
    detail: items.map((it) => `  ${it.rank}. ${it.title} — ${it.verb} · ${SUBJECT_LABEL[it.subjectType] || it.subjectType} v${it.version} · ${lensLabel(it.section || section)} · effort ${it.effort || '—'}${it.why?.length ? '\n      why: ' + it.why.join(', ') : ''}${it.canDecide ? '\n      can decide' : ''}${it.canRatify ? ' · can ratify' : ''}`).join('\n'),
  }
}

/** Pull subject type/id out of a list item (a waiting-for-review row, needsYou item, search result). */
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
      card: { type: 'reply', kindLabel: 'Reply', title: chosen.title, meta: chosen.eventType || '', body: said || chosen.summary || '' },
      speech,
      detail: `Notification: ${chosen.title}\n${said || chosen.summary || ''}${chosen.url ? `\n${chosen.url}` : ''}`,
    }
  }
  const f = ctx.focusReview
  if (f) {
    const comment = pickComment(await commentsFor(callTool, f.subjectType, f.subjectId), person, needles)
    if (comment) {
      return {
        card: { type: 'reply', kindLabel: 'Comment', title: f.title, meta: comment.authorName || '', body: comment.body || '' },
        speech: `On "${f.title}": ${quoteComment(comment)}`,
        detail: `Comment on ${f.subjectType} ${f.subjectId}: ${quoteComment(comment)}`,
      }
    }
  }
  return { speech: `I couldn't find a reply from ${person || 'that'}. Say "what needs me" to see your notifications, or open the spec first.` }
}

export async function readItem(ctx, { callTool }, { index = 0 } = {}) {
  const list = ctx.lastList
  if (!list || !list.items?.length) {
    return { speech: 'Nothing to read yet. Ask "what needs me" or "what\'s waiting for review" first, then say "tell me about the first one".' }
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
    return { speech: `"${item.title || item.name}" is not a review subject. Ask "what needs me" or "what's waiting for review" to pick something to review.` }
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
  // The product crumb follows the registry item on screen: reading a spec or
  // plan from another product switches the active product to it.
  if (productName && ctx.activeProduct?.name !== productName) {
    const known = (ctx.productsCache?.products || []).find((p) => String(p.name || '').toLowerCase() === String(productName).toLowerCase())
    setActiveProduct(ctx, known || { id: null, name: productName, slug: null, description: null })
  }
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
    // True while a coding-agent session is still working on this subject: the
    // review pass must not approve something that is still being built.
    running: Boolean(item.running),
    why: item.why || [],
    section: item.section || null,
    rank: item.rank ?? null,
    note: current?.note || null,
    requestedByName: current?.requestedByName || null,
    dueAt: current?.dueAt || null,
    status: subjectData.status || null,
  }

  let bodySummary
  let tasksSummary = ''
  let detailBody
  if (subjectType === 'spec') {
    bodySummary = markdownToPlain(subjectData.body, 260)
    detailBody = `Spec: ${title} · ${subjectData.specType || 'spec'} · status ${subjectData.status} · version ${version}${productName ? ' · ' + productName : ''}\n\n${subjectData.body || ''}`
  } else {
    const tasks = subjectData.tasks || []
    const done = tasks.filter((t) => t.status === 'done').length
    bodySummary = `${subjectData.description || 'No description.'} ${tasks.length} tasks, ${done} done.`
    tasksSummary = `${tasks.length} task${tasks.length === 1 ? '' : 's'}, ${done} done.`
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
      : 'You can comment on this one but not approve it.'

  const card =
    subjectType === 'code_plan'
      ? {
          type: 'plan',
          kindLabel: `Code plan${productName ? ' · ' + productName : ''}`,
          title,
          meta: `revision ${version} · ${subjectData.status || '—'}${canDecide ? ' · you can decide' : canRatify ? ' · you can ratify' : ''}`,
          summary: `${subjectData.description || 'No description.'} ${tasksSummary}`,
          tasks: (subjectData.tasks || []).map((t) => ({ title: t.title, status: t.status })),
        }
      : {
          type: 'spec',
          kindLabel: `${SUBJECT_LABEL[subjectType] || subjectType}${productName ? ' · ' + productName : ''}`,
          title,
          meta: `version ${version} · ${subjectData.status || '—'}${canDecide ? ' · you can decide' : canRatify ? ' · you can ratify' : ''}`,
          body: bodySummary,
        }
  return {
    card,
    speech: `${title}, a ${SUBJECT_LABEL[subjectType]} at version ${version}${productName ? ' in ' + productName : ''}. ${why} ${request} ${bodySummary} ${verdict}`.replace(/\s+/g, ' ').trim(),
    detail: `${detailBody}\n\n—\nReview state: ${current?.state || 'none'}${reviewId ? ` · review ${reviewId}` : ''} · you can decide: ${canDecide} · can ratify: ${canRatify}${item.why?.length ? '\nWhy ranked: ' + item.why.join(', ') : ''}`,
    focus: ctx.focusReview,
  }
}

export async function explainWhy(ctx) {
  const f = ctx.focusReview
  if (!f) return { speech: 'Focus on an item first — say "what\'s waiting for review" then "tell me about the first one".' }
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
    return { speech: 'There is nothing in focus to decide on. Say "what\'s waiting for review", pick an item, and I will read it back first.' }
  }
  if (f.decisionRecorded) {
    return { speech: `A decision (${f.decisionRecorded.replace('_', ' ')}) was already recorded on "${f.title}" in this session. Say "what's waiting for review" to pick the next item.` }
  }
  // Story fix: never approve a subject while Claude Code is still working on it.
  if (decision === 'approved' && f.running) {
    return { speech: `Claude Code is still working on "${f.title}" — I can't record an approval for it until the session finishes.` }
  }
  if (decision !== 'commented' && !f.canDecide) {
    if (decision === 'approved' && f.subjectType === 'spec' && f.canRatify) {
      // fall through: approval via approve_spec opens a retroactive review
    } else {
      return { speech: `You can comment on "${f.title}" but not approve it — you are not a reviewer who can decide it, so I can't record that.` }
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
  // One confirmation, said once: the reply is a short line; the card (and the
  // spoken form) carries the full read-back.
  return {
    speech: readback,
    reply: `${DECISION_SHORT[decision] || 'Confirm'} "${f.title}"? Say yes to record it, or no to cancel.`,
    pending: true,
    pendingConfirmation: ctx.pendingConfirmation,
  }
}

const DECISION_SHORT = { approved: 'Approve', changes_requested: 'Request changes on', commented: 'Comment on' }

export function buildReadback(f, decision, note) {
  const label = SUBJECT_LABEL[f.subjectType] || f.subjectType
  const notePart = note ? ` with the note: "${note}"` : ''
  return `Confirm: ${DECISION_VERB[decision]} "${f.title}" — ${label}, version ${f.version}${f.productName ? ', ' + f.productName : ''}${notePart}. ${SAVE_WORDING} Say yes to confirm, or no to cancel.`
}

// ---------- spec outline, section reads, diff, deferral ----------

function contentTokens(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !['the', 'and', 'for', 'with', 'from', 'that', 'this', 'spec', 'please', 'about', 'what', 'changed', 'since', 'approved', 'section', 'read', 'part', 'chapter', 'defer', 'snooze', 'until', 'till', 'tomorrow'].includes(w))
}

function titleMatches(title, query) {
  const tokens = contentTokens(query)
  if (!tokens.length) return false
  const t = String(title || '').toLowerCase()
  return tokens.some((w) => t.includes(w))
}

/** Resolve a spec for outline/diff/section reads: focus, last list, or search. */
async function resolveSpecTarget(ctx, { callTool }, query) {
  const f = ctx.focusReview
  if (f && f.subjectType === 'spec' && (!query || titleMatches(f.title, query))) return { id: f.subjectId, title: f.title }
  const items = ctx.lastList?.items || []
  const hit = query ? items.find((it) => it.subjectType === 'spec' && titleMatches(it.title, query)) : null
  if (hit) return { id: hit.subjectId, title: hit.title }
  if (query) {
    try {
      const res = await callTool('search', { query, types: ['spec'], limit: 5 })
      const results = (res?.results || []).filter((r) => r.type === 'spec')
      if (results.length) return { id: results[0].id, title: results[0].title }
    } catch {
      /* fall through */
    }
  }
  if (f && f.subjectType === 'spec') return { id: f.subjectId, title: f.title }
  const listed = items.find((it) => it.subjectType === 'spec' && it.subjectId)
  if (listed) return { id: listed.subjectId, title: listed.title }
  return null
}

/** diff_spec: what changed since the user last approved (or between two versions). */
export async function diffSpec(ctx, { callTool }, { query = null } = {}) {
  const target = await resolveSpecTarget(ctx, { callTool }, query)
  if (!target) return { speech: 'Open or name a spec first, then ask what changed since you approved it.' }
  let diff
  try {
    diff = await callTool('diff_spec', { id: target.id })
  } catch (err) {
    return { speech: `I couldn't compare versions of ${target.title}: ${err?.message || err}` }
  }
  const sections = diff.sections || []
  const added = sections.filter((x) => x.change === 'added').map((x) => x.heading)
  const removed = sections.filter((x) => x.change === 'removed').map((x) => x.heading)
  const changed = sections.filter((x) => x.change === 'changed').map((x) => x.heading)
  const parts = []
  if (added.length) parts.push(`added: ${added.join(', ')}`)
  if (changed.length) parts.push(`changed: ${changed.join(', ')}`)
  if (removed.length) parts.push(`removed: ${removed.join(', ')}`)
  const speech = parts.length
    ? `${diff.title} changed from version ${diff.fromVersion} to version ${diff.toVersion}. ${parts.join('; ')}.`
    : `${diff.title} is unchanged between version ${diff.fromVersion} and version ${diff.toVersion}.`
  const detail = [
    `${diff.title} · v${diff.fromVersion} → v${diff.toVersion}`,
    ...sections.map((x) => `  [${x.change}] ${x.heading}${x.linesAdded || x.linesRemoved ? ` (+${x.linesAdded || 0} −${x.linesRemoved || 0})` : ''}`),
    '',
    ...(diff.hunks || []).flatMap((h) => [`§ ${h.heading}`, ...h.lines.map((l) => `  ${l.type === 'added' ? '+' : l.type === 'removed' ? '-' : ' '} ${l.text}`)]),
  ].join('\n')
  return {
    card: { type: 'diff', kindLabel: `Spec · ${diff.title}`, title: diff.title, meta: `v${diff.fromVersion} → v${diff.toVersion}`, sections, hunks: diff.hunks || [] },
    speech,
    detail,
  }
}

/** Read one spec section (by heading words or number) using the outline + section tools. */
export async function readSection(ctx, { callTool }, { query = null } = {}) {
  const target = await resolveSpecTarget(ctx, { callTool }, null)
  if (!target) return { speech: 'Open a spec first — say "tell me about the first one" from what\'s waiting for review — then ask for a section.' }
  let outline
  try {
    outline = await callTool('get_spec_outline', { id: target.id })
  } catch (err) {
    return { speech: `I couldn't read the outline of ${target.title}: ${err?.message || err}` }
  }
  const sections = outline.sections || []
  if (!sections.length) return { speech: `${outline.title} has no sections to read.` }
  const wanted = String(query || '').trim()
  let match = null
  const num = wanted.match(/\b(?:section|part|chapter|number)\s*(\d{1,2})\b/i) || wanted.match(/^(\d{1,2})$/)
  if (num) match = sections[Number(num[1]) - 1] || null
  if (!match) {
    const words = { first: 0, second: 1, third: 2, fourth: 3, fifth: 4, '1st': 0, '2nd': 1, '3rd': 2, '4th': 3, '5th': 4 }
    const m = wanted.match(/\b(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)\s+(?:section|part|chapter)\b/i) || wanted.match(/\b(?:section|part|chapter)\s+(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)\b/i)
    if (m) match = sections[words[m[1].toLowerCase()]] || null
  }
  if (!match && wanted) {
    const tokens = contentTokens(wanted)
    let best = null
    let bestScore = 0
    for (const sec of sections) {
      const h = `${sec.heading} ${sec.slug}`.toLowerCase()
      const score = tokens.filter((t) => h.includes(t)).length
      if (score > bestScore) {
        best = sec
        bestScore = score
      }
    }
    if (best) match = best
  }
  if (!match) match = sections[0]
  let sec
  try {
    sec = await callTool('get_spec_section', { id: target.id, slug: match.slug })
  } catch (err) {
    return { speech: `I couldn't read that section: ${err?.message || err}` }
  }
  const plain = markdownToPlain(sec.text, 700)
  const comments = (sec.comments || []).length
  ctx.lastSection = { specId: target.id, slug: match.slug, heading: sec.heading, title: outline.title }
  if (!ctx.focusReview) {
    // Reading a section puts the spec in focus so "approve it" works next.
    ctx.focusReview = {
      subjectType: 'spec',
      subjectId: target.id,
      title: outline.title,
      version: sec.version,
      reviewId: null,
      canDecide: false,
      canRatify: false,
      why: [],
      section: null,
      rank: null,
    }
  }
  const index = sections.findIndex((x) => x.slug === match.slug)
  return {
    card: {
      type: 'section',
      kindLabel: `${outline.title} · v${sec.version}`,
      title: sec.heading,
      meta: `§ ${index + 1} of ${sections.length} · read aloud`,
      text: sec.text,
      outline: sections.map((x) => ({ heading: x.heading, slug: x.slug, current: x.slug === match.slug, comments: x.openComments })),
    },
    speech: `From ${outline.title}, version ${sec.version}, ${sec.heading}: ${plain}${comments ? ` There ${comments === 1 ? 'is' : 'are'} ${comments} open comment thread${comments === 1 ? '' : 's'} on this section.` : ''}`,
    detail: `${sec.heading} (${sec.slug}) · ${outline.title} v${sec.version}\n\n${sec.text}`,
  }
}

/** Parse a deferral time phrase to an ISO timestamp (tomorrow, next week, a weekday, or a date). */
export function parseUntil(raw, now = new Date()) {
  const s = String(raw || '').trim()
  if (!s) return null
  const lower = s.toLowerCase()
  const at = (d, h = 9) => {
    d.setHours(h, 0, 0, 0)
    return d.toISOString()
  }
  if (/\btomorrow\b/.test(lower)) {
    const d = new Date(now)
    d.setDate(d.getDate() + 1)
    return at(d)
  }
  if (/\btonight\b/.test(lower)) {
    const d = new Date(now)
    d.setHours(20, 0, 0, 0)
    if (d <= now) d.setDate(d.getDate() + 1)
    return d.toISOString()
  }
  if (/\bnext week\b/.test(lower)) {
    const d = new Date(now)
    d.setDate(d.getDate() + 7)
    return at(d)
  }
  const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
  for (const day of days) {
    if (new RegExp(`\\b${day}\\b`).test(lower)) {
      const d = new Date(now)
      const delta = (days.indexOf(day) - d.getDay() + 7) % 7 || 7
      d.setDate(d.getDate() + delta)
      return at(d)
    }
  }
  const parsed = Date.parse(s)
  if (!Number.isNaN(parsed) && parsed > now.getTime()) return new Date(parsed).toISOString()
  return null
}

function formatUntil(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(d)
}

/** Defer a queued review until a time — gated by the spoken confirmation read-back. */
export async function deferItem(ctx, { callTool }, { query = null, until = null } = {}) {
  let row = null
  const f = ctx.focusReview
  if (f && f.reviewId && (!query || titleMatches(f.title, query))) row = { reviewId: f.reviewId, title: f.title }
  if (!row) {
    try {
      const queue = await callTool('get_review_queue', {})
      const rows = [...(queue.next || []), ...(queue.items || [])]
      row = rows.find((r) => r.reviewId && (!query || titleMatches(r.title, query))) || rows.find((r) => r.reviewId) || null
    } catch {
      row = null
    }
  }
  if (!row) return { speech: `I couldn't find a queued review${query ? ` matching "${query}"` : ''} to defer.` }
  const iso = until ? parseUntil(until) : null
  if (until && !iso) return { speech: `I couldn't understand "${until}" as a time. Try "defer it until tomorrow" or a date.` }
  const untilChanged = !until
  const whenLabel = iso ? formatUntil(iso) : 'it changes'
  const readback = `Confirm: defer "${row.title}" until ${whenLabel}. Say yes to confirm, or no to cancel.`
  ctx.pendingConfirmation = {
    kind: 'review_deferral',
    reviewId: row.reviewId,
    title: row.title,
    until: iso,
    untilChanged,
    readback,
    createdAt: Date.now(),
    expiresAt: Date.now() + 120_000,
  }
  return {
    speech: readback,
    reply: `Defer "${row.title}" until ${whenLabel}? Say yes to confirm, or no to cancel.`,
    pending: true,
    pendingConfirmation: ctx.pendingConfirmation,
  }
}

/** The channel a confirmation was given on: voice for voice turns, chat for typed and card turns. */
function confirmationChannel(ctx) {
  const last = [...(ctx.history || [])].reverse().find((h) => h.role === 'user')
  return last?.modality === 'voice' ? 'voice' : 'chat'
}

export async function confirmPending(ctx, { callTool }) {
  const pending = ctx.pendingConfirmation
  const channel = confirmationChannel(ctx)
  if (!pending) return { speech: 'There is nothing waiting for confirmation.' }
  if (pendingIsExpired(pending)) {
    clearPending(ctx)
    return { speech: 'That confirmation expired. Ask me again and I will read it back.' }
  }
  clearPending(ctx)

  if (pending.kind === 'review_deferral') {
    const args = { reviewId: pending.reviewId }
    if (pending.until) args.until = pending.until
    if (pending.untilChanged) args.untilChanged = true
    const result = await callTool('defer_review_item', args)
    const when = pending.until ? ` until ${formatUntil(pending.until)}` : ' until it changes'
    return {
      speech: `Deferred. "${pending.title}" is out of your queue${when}.`,
      detail: `Deferred via defer_review_item: ${JSON.stringify(result).slice(0, 300)}`,
      confirmationDone: `Deferred${when} at ${clockTime()}.`,
      result,
    }
  }

  const { decision, note, reviewId, subjectType, subjectId, version, title } = pending
  let result
  let how
  if (decision === 'approved' && !reviewId && subjectType === 'spec') {
    result = await callTool('approve_spec', {
      items: [{ specId: subjectId, expectedVersion: version, ...(note ? { note } : {}) }],
      channel,
    })
    how = 'approve_spec'
  } else if (reviewId) {
    result = await callTool('decide_review', {
      reviewId,
      decision,
      expectedVersion: version,
      channel,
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
  const doneLabel = decision === 'approved' ? 'Approved' : decision === 'changes_requested' ? 'Changes requested' : 'Commented'
  return {
    speech: `Recorded. "${title}" (version ${version}) is now ${verbPast}.`,
    detail: `Decision recorded via ${how}: ${decision} · expectedVersion ${version}${reviewId ? ' · review ' + reviewId : ''}\nResponse: ${typeof result === 'string' ? result : JSON.stringify(result).slice(0, 400)}`,
    confirmationDone: `${doneLabel} at ${clockTime()}.`,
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
