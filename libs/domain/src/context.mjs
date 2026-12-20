/**
 * Session context — who is speaking, which lens they are in, which product and
 * asset they are focused on, the list most recently spoken (for "the first
 * one"), the review subject in focus, and any pending confirmation.
 */

import { remainingMinutes } from './walkthrough.mjs'
import { plainSectionLabelFor } from '../../infrastructure/plain.mjs'

const DEFAULT_CONFIRMATION_TTL_MS = 120_000
const DEFAULT_OFFER_TTL_MS = 120_000

export function createContext({ user = null } = {}) {
  return {
    sessionId: null,
    user, // { name, email, userId }
    lens: null, // null = use the lens CodePlans returned as defaultLens
    lenses: [],
    defaultLens: null,
    activeProduct: null, // { id, name, slug, description }
    activeAsset: null, // { id, name, productId, ... }
    lastList: null, // { kind: 'needsYou'|'reviewQueue'|'reviewSection'|'assets'|'products'|'panel', items: [] }
    focusReview: null, // { subjectType, subjectId, title, version, reviewId, canDecide, canRatify, productName, why }
    pendingConfirmation: null, // { kind:'review_decision', decision, note, reviewId, subjectType, subjectId, title, version, readback, expiresAt }
    pendingOffer: null, // { intent, args, say, question, createdAt, expiresAt } — the yes/no offer the last reply ended with
    foremanOffer: null, // { id, kind, ref, question, title, ... } — the proactive foreman event currently offered (if any)
    lastTurn: null, // { key, intent, args } of the last dispatched turn, for the repeat guard
    awaitingNote: null, // { decision } — waiting for the note for a changes_requested / commented decision
    productsCache: null, // { at, products }
    assetsCache: null, // { productId, assets: [{ name }] } — candidate assets for inference grounding
    lastIntent: null, // { intent, args } of the previous turn
    lastSection: null, // { specId, slug, heading, title } of the section last read
    ritual: null, // active ritual: { id, title, role, allowedTools, steps, stepIndex, completed, startedAt }
    pausedWalk: null, // the paused review pass (a whole queue-walkthrough ritual with its walk) while another task runs
    pausedRitual: null, // any other ritual paused by Exit or by starting another ritual (keeps its step)
    awaitingFeatureTopic: false, // Build a feature asked "what should people be able to do?" and waits for the idea
    lastCheckedAt: null, // checkedAt from the last get_my_work / list_notifications (for `since`)
    walkthroughCheckedAt: null, // checkedAt saved by the last queue walkthrough sitting (for `since`)
    modelSegment: null, // { key, startIndex, system } — the append-only model-led conversation: one per walkthrough item, or one free conversation
    projectId: null, // active project id (for project-scoped memory and connectors)
    sessionTurns: [], // [{ utterance, tools: [names] }] — successful tool steps this session (for "Save this as a ritual?")
    ritualOfferGiven: false, // the free-session "Save this as a ritual?" offer was already made
    lastWork: null, // last get_my_work result
    lastReviewSummary: null,
    history: [],
  }
}

export function setActiveProduct(ctx, product) {
  const changed = ctx.activeProduct?.id !== product?.id
  ctx.activeProduct = product
    ? { id: product.id, name: product.name, slug: product.slug, description: product.description }
    : null
  if (changed) ctx.activeAsset = null
}

export function setActiveAsset(ctx, asset) {
  ctx.activeAsset = asset
    ? { id: asset.id, name: asset.name, productId: asset.productId, type: asset.type }
    : null
}

export function setLens(ctx, lens) {
  ctx.lens = lens || null
}

export function effectiveLens(ctx) {
  return ctx.lens || ctx.defaultLens || 'developer'
}

export function pendingIsExpired(pending, now = Date.now()) {
  return !pending || now > pending.expiresAt
}

export function offerIsExpired(offer, now = Date.now()) {
  return !offer || now > offer.expiresAt
}

/** Register the offer the reply ends with: the intent + args a "yes" will run. */
export function createPendingOffer({ intent, args = {}, say = '', question = '', ttlMs = DEFAULT_OFFER_TTL_MS, now = Date.now() }) {
  return {
    intent,
    args: { ...(args || {}) },
    say,
    question,
    createdAt: now,
    expiresAt: now + ttlMs,
  }
}

export function clearOffer(ctx) {
  ctx.pendingOffer = null
  ctx.foremanOffer = null
}

export function createPendingConfirmation({
  decision,
  note = null,
  reviewId = null,
  subjectType,
  subjectId,
  title,
  version,
  readback,
  ttlMs = DEFAULT_CONFIRMATION_TTL_MS,
  now = Date.now(),
}) {
  return {
    kind: 'review_decision',
    decision,
    note,
    reviewId,
    subjectType,
    subjectId,
    title,
    version,
    readback,
    createdAt: now,
    expiresAt: now + ttlMs,
  }
}

export function clearPending(ctx) {
  ctx.pendingConfirmation = null
}

export function contextSummary(ctx) {
  return {
    products: (ctx.productsCache?.products || []).map((p) => p.name),
    user: ctx.user,
    lens: effectiveLens(ctx),
    lenses: ctx.lenses,
    defaultLens: ctx.defaultLens,
    product: ctx.activeProduct,
    asset: ctx.activeAsset,
    focus: ctx.focusReview
      ? { title: ctx.focusReview.title, subjectType: ctx.focusReview.subjectType, version: ctx.focusReview.version, running: Boolean(ctx.focusReview.running), productName: ctx.focusReview.productName || null }
      : null,
    ritual: ctx.ritual
      ? { id: ctx.ritual.id, title: ctx.ritual.title, role: ctx.ritual.role, stepIndex: ctx.ritual.stepIndex, total: ctx.ritual.steps.length, completed: Boolean(ctx.ritual.completed), prompt: ctx.ritual.completed ? null : ctx.ritual.steps[ctx.ritual.stepIndex]?.prompt || ctx.ritual.steps[ctx.ritual.stepIndex]?.say || null, steps: ctx.ritual.steps.map((s, i) => ({ id: s.id, title: s.title, status: ctx.ritual.completed || i < ctx.ritual.stepIndex ? 'done' : i === ctx.ritual.stepIndex ? 'now' : 'todo' })) }
      : null,
    pendingConfirmation: ctx.pendingConfirmation
      ? {
          title: ctx.pendingConfirmation.title,
          decision: ctx.pendingConfirmation.decision,
          version: ctx.pendingConfirmation.version,
          expiresAt: ctx.pendingConfirmation.expiresAt,
        }
      : null,
    walkthrough: ctx.ritual?.walk
      ? {
          phase: ctx.ritual.walk.phase,
          cursor: ctx.ritual.walk.cursor,
          total: (ctx.ritual.walk.agenda || []).length,
          outcomes: (ctx.ritual.walk.outcomes || []).length,
          checkedAt: ctx.ritual.walk.checkedAt || null,
          remainingMin: remainingMinutes(ctx.ritual.walk),
          agenda: (ctx.ritual.walk.agenda || []).map((a, i) => ({
            key: a.key,
            title: a.title,
            section: a.section,
            sectionLabel: plainSectionLabelFor({ section: a.section, canDecide: Boolean(a.canDecide || a.canRatify), canRatify: Boolean(a.canRatify) }),
            subjectType: a.subjectType,
            subjectId: a.subjectId,
            version: a.version ?? null,
            canDecide: Boolean(a.canDecide || a.canRatify),
            canRatify: Boolean(a.canRatify),
            running: Boolean(a.running),
            line: a.line || null,
            effort: a.effort ?? null,
            index: i,
          })),
          results: (ctx.ritual.walk.outcomes || []).map((o) => ({ index: o.index, key: o.key, title: o.title, outcome: o.outcome, detail: o.detail || null })),
        }
      : null,
    // A review pass paused for another task (plan a feature, hand off, …):
    // the header and left rail show "Review pass paused · item N of M · Resume".
    pausedWalkthrough: (() => {
      const pw = ctx.pausedWalk
      const w = pw?.walk
      if (!w || w.phase === 'closed' || pw.completed) return null
      const total = (w.agenda || []).length
      const cursor = Math.min(Number(w.cursor) || 0, Math.max(total - 1, 0))
      return {
        cursor,
        total,
        item: w.agenda?.[cursor]?.title || null,
        handled: (w.outcomes || []).length,
        label: `Review pass paused · item ${cursor + 1} of ${Math.max(total, 1)}`,
      }
    })(),
    // Any other ritual paused by Exit or a new ritual start: keeps its step.
    pausedRitual: (() => {
      const p = ctx.pausedRitual
      if (!p || p.completed) return null
      const total = p.steps?.length || 1
      const step = Math.min((Number(p.stepIndex) || 0) + 1, total)
      return { id: p.id, title: p.title, stepIndex: Number(p.stepIndex) || 0, total, step, label: `${p.title} paused · step ${step} of ${total}` }
    })(),
    pendingOffer: ctx.pendingOffer
      ? {
          intent: ctx.pendingOffer.intent,
          args: ctx.pendingOffer.args || {},
          question: ctx.pendingOffer.question,
          expiresAt: ctx.pendingOffer.expiresAt,
        }
      : null,
    foremanOffer: ctx.foremanOffer
      ? { id: ctx.foremanOffer.id, kind: ctx.foremanOffer.kind, ref: ctx.foremanOffer.ref, question: ctx.foremanOffer.question }
      : null,
  }
}
