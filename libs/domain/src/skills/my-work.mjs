/**
 * Desk skills: role-aware summaries of what is waiting on the builder
 * (needsYou, inFlight, watching, ownedAssets, staleDeliveries, reviewQueue,
 * coordination, unlinkedSpecs, plansAtRisk, releaseReadiness, mergedNotShipped).
 */

import { effectiveLens } from '../context.mjs'
import { plainRowLine } from '../../../infrastructure/plain.mjs'

/**
 * Plain-language labels for the review sections (the redesign mockup's wording).
 * Nothing Calvin says or shows uses the queue section ids or "My Work"/"review
 * queue" — lensLabel is the one place these are mapped, and review.mjs reuses it.
 */
export const SECTION_LABELS = Object.freeze({
  blocking: 'Needs your decision',
  look_again: 'Changed since you approved',
  catch_up: 'New since you last looked',
  requested: 'Asked by someone',
  unrequested: 'No review yet',
  optional: 'Optional',
})

/** Lower-case form for running speech ("3 changed since you approved"). */
export function sectionSpeechLabel(section) {
  const label = SECTION_LABELS[section]
  if (!label) return String(section || '').replace(/_/g, ' ')
  return label === 'Optional' ? 'optional' : label.charAt(0).toLowerCase() + label.slice(1)
}

export function lensLabel(lens) {
  const key = String(lens || '')
  if (SECTION_LABELS[key]) return SECTION_LABELS[key]
  return key.replace(/_/g, ' ')
}

/** When the user explicitly chose a lens, keep items visible in that lens. */
export function filterByLens(items, ctx) {
  if (!ctx.lens || !Array.isArray(items)) return items
  const filtered = items.filter((it) => !Array.isArray(it.lenses) || it.lenses.includes(ctx.lens))
  return filtered
}

export async function fetchMyWork(ctx, { callTool }, { all = false } = {}) {
  const productId = all ? undefined : ctx.activeProduct?.id
  const args = productId ? { productId } : {}
  if (ctx.lastCheckedAt) args.since = ctx.lastCheckedAt
  const work = await callTool('get_my_work', args)
  if (work?.checkedAt) ctx.lastCheckedAt = work.checkedAt
  ctx.lastWork = work
  ctx.lastWorkAll = Boolean(all)
  ctx.lenses = work.lenses || []
  ctx.defaultLens = work.defaultLens || ctx.lenses[0] || 'developer'
  if (ctx.lens && !ctx.lenses.includes(ctx.lens)) ctx.lens = null
  return work
}

export function summarizeWork(ctx, work, { all = false } = {}) {
  const scope = all || !ctx.activeProduct ? 'across all products' : `in ${ctx.activeProduct.name}`
  const needs = filterByLens(work.needsYou || [], ctx)
  const inFlightGroups = work.inFlight?.taskGroups || []
  const plansOwned = work.inFlight?.plans || []
  const specsWriting = work.inFlight?.specs || []
  const watching = work.watching || []
  const panels = work.panels || {}

  const byVerb = {}
  for (const item of needs) byVerb[item.verb] = (byVerb[item.verb] || 0) + 1
  const needsPhrase = needs.length
    ? `${needs.length} thing${needs.length === 1 ? '' : 's'} need${needs.length === 1 ? 's' : ''} you (${Object.entries(byVerb).map(([v, n]) => `${n} ${v.toLowerCase()}`).join(', ')})`
    : 'nothing needs you right now'

  const taskCount = inFlightGroups.reduce((n, g) => n + (g.tasks?.length || 0), 0)
  const inFlightPhrase = inFlightGroups.length
    ? `${inFlightGroups.length} plan${inFlightGroups.length === 1 ? '' : 's'} in flight with ${taskCount} task${taskCount === 1 ? '' : 's'}`
    : plansOwned.length || specsWriting.length
      ? `${plansOwned.length} plan${plansOwned.length === 1 ? '' : 's'} you own and ${specsWriting.length} spec${specsWriting.length === 1 ? '' : 's'} you are writing`
      : 'nothing in flight'

  const lens = ` (${lensLabel(effectiveLens(ctx))} lens${ctx.lens ? '' : ', default'})`
  const speech = `Here is what's waiting on you ${scope}${lens}. ${needsPhrase.charAt(0).toUpperCase() + needsPhrase.slice(1)}; ${inFlightPhrase}; ${watching.length} item${watching.length === 1 ? '' : 's'} you're watching. Say "what needs me", "what's in flight", or "what's waiting for review".`

  const lines = []
  lines.push(`What's waiting on you — ${ctx.user?.name || 'user'} · ${scope} · lens: ${effectiveLens(ctx)}${ctx.lens ? ' (chosen)' : ' (default)'}`)
  lines.push('')
  lines.push(`NEEDS YOU (${needs.length})`)
  needs.forEach((n, i) => lines.push(`  ${i + 1}. ${n.verb}: ${n.title} — ${n.detail || n.reason}${n.productName ? ' [' + n.productName + ']' : ''}${n.urgent ? ' · URGENT' : ''}`))
  if (!needs.length) lines.push('  —')
  lines.push('')
  lines.push(`IN FLIGHT (${inFlightGroups.length} plans, ${taskCount} tasks)`)
  for (const g of inFlightGroups) {
    lines.push(`  • ${g.planTitle} [${g.productName}] — ${g.tasks?.length || 0} tasks`)
    for (const t of g.tasks || []) lines.push(`      - [${t.status}] ${t.title}${t.priority ? ' (' + t.priority + ')' : ''}`)
    for (const pr of g.prs || []) if (pr.prStatus && pr.prStatus !== 'none') lines.push(`      PR: ${pr.assetName} ${pr.prStatus}${pr.prUrl ? ' ' + pr.prUrl : ''}`)
  }
  if (!inFlightGroups.length) lines.push('  —')
  if (plansOwned.length) {
    lines.push('')
    lines.push(`PLANS YOU OWN (${plansOwned.length})`)
    for (const p of plansOwned) lines.push(`  • ${p.title || p.planTitle || p.name || JSON.stringify(p)}`)
  }
  if (specsWriting.length) {
    lines.push('')
    lines.push(`SPECS YOU ARE WRITING (${specsWriting.length})`)
    for (const s of specsWriting) lines.push(`  • ${s.title || JSON.stringify(s)}`)
  }
  lines.push('')
  lines.push(`WATCHING (${watching.length})`)
  watching.forEach((w, i) => lines.push(`  ${i + 1}. ${w.verb}: ${w.title} — ${w.detail || w.reason}`))
  if (!watching.length) lines.push('  —')
  lines.push('')
  lines.push('PANELS')
  lines.push(`  Waiting for review: ${(panels.reviewQueue || []).length} open review(s)`)
  lines.push(`  Owned assets: ${(panels.ownedAssets || []).length}`)
  lines.push(`  Plans at risk: ${(panels.plansAtRisk || []).length}`)
  lines.push(`  Stale deliveries: ${(panels.staleDeliveries || []).length}`)
  lines.push(`  Coordination: ${(panels.coordination || []).length}`)
  lines.push(`  Unlinked specs: ${(panels.unlinkedSpecs || []).length}`)
  lines.push(`  Release readiness: ${(panels.releaseReadiness || []).length}`)
  lines.push(`  Merged not shipped: ${(panels.mergedNotShipped || []).length}`)

  ctx.lastList = {
    kind: 'needsYou',
    items: needs.map((n) => ({
      title: n.title,
      verb: n.verb,
      kind: n.kind,
      reason: n.reason,
      detail: n.detail,
      productName: n.productName,
      section: n.section,
      rank: n.rank,
      key: n.key,
      url: n.url,
    })),
  }

  return {
    card: {
      type: 'queue',
      kindLabel: 'Your desk',
      title: `${needs.length} thing${needs.length === 1 ? '' : 's'} need you`,
      meta: `${inFlightGroups.length} plan${inFlightGroups.length === 1 ? '' : 's'} in flight · ${scope}`,
      rows: needs.slice(0, 8).map((n) => ({ section: n.section || n.kind || '', sectionLabel: lensLabel(n.section || n.verb || ''), title: n.title, meta: n.detail || n.reason || '', line: n.subjectType ? plainRowLine(n) : n.headline || n.reason || '', why: n.subjectType ? plainRowLine(n) : n.headline || n.reason || '' })),
    },
    speech,
    detail: lines.join('\n'),
  }
}

export async function myWork(ctx, deps, { all = false } = {}) {
  const work = await fetchMyWork(ctx, deps, { all })
  return summarizeWork(ctx, work, { all })
}

function ensureWork(ctx, deps, { all = false } = {}) {
  // Always refetch so answers reflect the live queue (e.g. right after a decision).
  return fetchMyWork(ctx, deps, { all })
}

export async function needsYou(ctx, deps) {
  const work = await ensureWork(ctx, deps)
  const items = filterByLens(work.needsYou || [], ctx)
  if (!items.length) {
    const total = (work.needsYou || []).length
    return {
      speech: total && ctx.lens
        ? `Nothing needs you in the ${lensLabel(ctx.lens)} lens. There ${total === 1 ? 'is' : 'are'} ${total} item${total === 1 ? '' : 's'} in your other lenses.`
        : 'Nothing needs you right now.',
    }
  }
  ctx.lastList = { kind: 'needsYou', items }
  const spoken = items.slice(0, 5).map((n, i) => {
    if (n.headline) return `${i + 1}. ${n.headline}`
    const bits = [n.detail]
    if (n.section) bits.push(`${lensLabel(n.section)}, ranked ${n.rank}`)
    if (n.reason) bits.push(`because you are ${n.reason.replace(/_/g, ' ')}`)
    if (n.urgent) bits.push('urgent')
    return `${i + 1}. ${n.verb} ${n.title}${bits.length ? ' — ' + bits.filter(Boolean).join(', ') : ''}`
  })
  const more = items.length > 5 ? ` And ${items.length - 5} more.` : ''
  return {
    card: { type: 'queue', kindLabel: 'Needs you', title: `${items.length} thing${items.length === 1 ? '' : 's'} need you`, meta: 'Ranked by what is holding other people up', rows: items.slice(0, 8).map((n) => ({ section: n.section || n.kind || '', sectionLabel: lensLabel(n.section || n.verb || ''), title: n.title, meta: n.detail || n.reason || '', line: n.subjectType ? plainRowLine(n) : n.headline || n.reason || '', why: n.subjectType ? plainRowLine(n) : n.headline || n.reason || '' })) },
    speech: `${items.length} thing${items.length === 1 ? '' : 's'} need${items.length === 1 ? 's' : ''} you. ${spoken.join(' ')}${more} Say "tell me about the first one" to dig in.`,
    detail: items.map((n, i) => `${i + 1}. ${n.verb}: ${n.title}\n   ${n.detail || ''}\n   reason: ${n.reason}${n.section ? ` · section: ${n.section} · rank ${n.rank}` : ''}${n.productName ? ` · ${n.productName}` : ''}`).join('\n'),
  }
}

export async function inFlight(ctx, deps) {
  const work = await ensureWork(ctx, deps)
  const groups = work.inFlight?.taskGroups || []
  const plans = work.inFlight?.plans || []
  const specs = work.inFlight?.specs || []
  if (!groups.length && !plans.length && !specs.length) return { speech: 'Nothing is in flight for you right now.' }
  const parts = groups.map((g) => {
    const done = (g.tasks || []).filter((t) => t.status === 'done').length
    const active = (g.tasks || []).filter((t) => t.status === 'in_progress').length
    return `${g.planTitle} in ${g.productName}: ${g.tasks?.length || 0} tasks, ${active} in progress${done ? `, ${done} done` : ''}${g.prs?.length ? ', PR status ' + g.prs.map((p) => `${p.assetName}: ${p.prStatus}`).join(', ') : ''}`
  })
  const speech = `${groups.length} plan${groups.length === 1 ? '' : 's'} in flight. ${parts.join('. ')}.${plans.length ? ` You own ${plans.length} plan${plans.length === 1 ? '' : 's'}.` : ''}${specs.length ? ` You are writing ${specs.length} spec${specs.length === 1 ? '' : 's'}.` : ''}`
  const lines = []
  for (const g of groups) {
    lines.push(`${g.planTitle} — ${g.productName}`)
    for (const t of g.tasks || []) lines.push(`  - [${t.status}] ${t.title}${t.overdue ? ' (OVERDUE)' : ''}`)
    for (const pr of g.prs || []) lines.push(`  PR: ${pr.assetName} → ${pr.prStatus}${pr.prUrl ? ' ' + pr.prUrl : ''}`)
  }
  for (const p of plans) lines.push(`Owned plan: ${p.title || p.planTitle || p.name || JSON.stringify(p)}`)
  for (const s of specs) lines.push(`Spec in progress: ${s.title || JSON.stringify(s)}`)
  return { speech, detail: lines.join('\n') }
}

export async function watching(ctx, deps) {
  const work = await ensureWork(ctx, deps)
  const items = work.watching || []
  if (!items.length) return { speech: 'You are not watching anything right now.' }
  ctx.lastList = { kind: 'watching', items }
  return {
    speech: `You are watching ${items.length} item${items.length === 1 ? '' : 's'}: ${items.map((w, i) => `${i + 1}, ${w.title}`).join('; ')}.`,
    detail: items.map((w, i) => `${i + 1}. ${w.verb}: ${w.title} — ${w.detail || ''}${w.productName ? ' [' + w.productName + ']' : ''}`).join('\n'),
  }
}

const PANEL_TITLES = {
  ownedAssets: 'Owned assets',
  staleDeliveries: 'Stale deliveries',
  reviewQueue: 'To review',
  coordination: 'Coordination',
  unlinkedSpecs: 'Unlinked specs',
  plansAtRisk: 'Plans at risk',
  releaseReadiness: 'Release readiness',
  mergedNotShipped: 'Merged not shipped',
}

function describePanelRow(panel, row) {
  switch (panel) {
    case 'ownedAssets':
      return `${row.name} (${row.type}, ${row.productName}) — ${row.health}, debt ${row.effectiveDebtScore ?? row.techDebtScore ?? '—'}, ${row.openDebtCount ?? 0} open debt, ${row.openItemCount ?? 0} open items`
    case 'staleDeliveries':
      return `${row.title || row.name || row.planTitle || JSON.stringify(row)}${row.productName ? ' [' + row.productName + ']' : ''}${row.detail ? ' — ' + row.detail : ''}`
    case 'reviewQueue':
      return `${row.title} (${row.subjectType}, ${row.state})${row.pending ? ` — ${row.pending} pending` : ''}`
    case 'plansAtRisk':
      return `${row.title} — deadline ${row.deadline || '—'}, ${row.openTasks ?? '?'} open tasks${row.overdue ? ', OVERDUE' : ''}`
    case 'releaseReadiness':
      return `${row.name} (${row.status}, ${row.productName || ''}) — ${row.openPlans ?? 0} open plans, ${row.unstamped ?? 0} unstamped`
    default: {
      if (row.title || row.name) {
        const extras = Object.entries(row)
          .filter(([k, v]) => !['id', 'title', 'name'].includes(k) && (typeof v === 'string' || typeof v === 'number'))
          .slice(0, 3)
          .map(([k, v]) => `${k}: ${v}`)
        return `${row.title || row.name}${extras.length ? ' — ' + extras.join(', ') : ''}`
      }
      return JSON.stringify(row)
    }
  }
}

export async function panel(ctx, deps, { panel: name }) {
  const work = await ensureWork(ctx, deps)
  const rows = work.panels?.[name] || []
  const title = PANEL_TITLES[name] || name
  if (!rows.length) return { speech: `Your ${title.toLowerCase()} panel is empty.` }
  ctx.lastList = { kind: 'panel', panel: name, items: rows }
  const described = rows.map((r) => describePanelRow(name, r))
  const speech = `Your ${title.toLowerCase()} panel has ${rows.length} item${rows.length === 1 ? '' : 's'}. ${described.slice(0, 4).map((d, i) => `${i + 1}. ${d}`).join('. ')}.${rows.length > 4 ? ` And ${rows.length - 4} more.` : ''}`
  return { speech, detail: `${title} (${rows.length})\n` + described.map((d, i) => `${i + 1}. ${d}`).join('\n') }
}
