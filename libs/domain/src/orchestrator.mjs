/**
 * Orchestrator — holds a session's context, routes an utterance to a skill,
 * and returns what to say, what to show, and a trace of every CodePlans tool
 * call made along the way.
 */

import { createContext, contextSummary, clearOffer, clearPending, createPendingOffer, pendingIsExpired, setLens, setActiveProduct, setActiveAsset } from './context.mjs'
import { parseIntent } from './intent-router.mjs'
import { offersFor, suggestionsFor } from './suggestions.mjs'
import { runModelLedTurn, describeProposal, shortDescribeProposal, MODEL_LED_SYSTEM_PROMPT } from './model-led.mjs'
import { LENSES, findLens } from './lenses.mjs'
import { suggestPatterns } from './patterns.mjs'
import {
  NEVER_INFERRED,
  acceptHumanizedSpeech,
  buildInferenceContext,
  chooseInferredRoute,
  selectInferredRoute,
  stripTrailingQuestions,
  validateSummary,
} from '../../infrastructure/inference/policy.mjs'
import { currentRitualStep, findRitual, ritualAllows, ritualNames, ritualView } from '../../infrastructure/rituals.mjs'
import { buildRitualFromCompletedRitual, buildRitualFromSession, improveRitual, ritualReadback, toolLabel, validateLearnedRitual } from './learned-rituals.mjs'
import * as nav from './skills/navigation.mjs'
import * as work from './skills/my-work.mjs'
import * as review from './skills/review.mjs'
import * as walkthrough from './walkthrough.mjs'
import { PLAN_DRAFT_SYSTEM_PROMPT, SPEC_DRAFT_SYSTEM_PROMPT, buildPlanDraft, buildSpecDraft, parseFeatureRequest, parsePlanDraftJson, parseSpecDraftJson, planDraftPrompt, reviseSpecDraft, specDraftPrompt } from './feature-draft.mjs'
import { addUsage, usageCost } from '../../infrastructure/inference/pricing.mjs'

/** Local wall-clock time as HH:MM, for finished-card summaries ("Approved at 14:02."). */
function clockTime(now = new Date()) {
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false }).format(now)
}

function focusMatchesQuery(focus, query) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return true
  const title = String(focus?.title || '').toLowerCase()
  return title.includes(q) || q.includes(title)
}

// Intents that never trigger the repeat guard (they change state or are the
// gate's own confirmations) and intents whose reply is itself a question, so
// no closing offer is attached to them.
const REPEAT_GUARD_EXEMPT = new Set([
  'unknown', 'empty', 'confirm', 'cancel', 'propose_decision', 'provide_note', 'defer_item',
  'reset', 'help', 'greeting', 'repeat', 'affirm', 'decline', 'decline_offer', 'foreman_snooze',
  'start_ritual', 'ritual_next', 'ritual_status', 'stop_ritual', 'model_led',
  'walkthrough_next', 'walkthrough_resume', 'walkthrough_skip',
  'remember_fact', 'forget_fact', 'save_ritual', 'improve_ritual', 'search_past_sessions',
])
// Local tools that live in Calvin itself (not a connector). Read-only ones are
// allowed inside rituals; the write one always goes through the confirmation gate.
const LOCAL_READ_TOOLS = new Set(['search_past_sessions'])
const LOCAL_TOOL_NAMES = new Set(['search_past_sessions', 'remember_fact'])

function cleanFactText(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]+$/, '')
    .trim()
}

function factOverlapScore(a, b) {
  const stop = new Set(['i', 'me', 'my', 'the', 'a', 'an', 'that', 'this', 'is', 'are', 'to', 'for', 'of', 'in', 'on', 'with', 'and', 'or', 'it', 'be', 'do', 'dont', 'please', 'remember', 'forget', 'always', 'never', 'you', 'your', 'we', 'our'])
  const toks = (t) =>
    String(t || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 1 && !stop.has(w))
  const x = toks(a)
  const y = toks(b)
  if (!x.length || !y.length) return 0
  const setY = new Set(y)
  const shared = new Set(x.filter((w) => setY.has(w))).size
  return shared / Math.min(x.length, y.length)
}
const NO_OFFER_INTENTS = new Set(['clarify', 'unknown', 'help', 'greeting', 'repeat', 'provide_note', 'empty', 'reset', 'confirm', 'cancel', 'foreman_snooze', 'exit_ritual'])
// A proactive foreman offer stays answerable longer than a closing question:
// the user may be away from the screen when it arrives.
const FOREMAN_OFFER_TTL_MS = 10 * 60_000

/** Stable key for "same intent with the same arguments". */
function turnKey(intent) {
  const args = intent?.args || {}
  return `${intent?.intent}:${JSON.stringify(Object.keys(args).sort().map((k) => [k, args[k]]))}`
}

/**
 * Only structured cards are shown in the UI. A pending write/decision read-back
 * is a structured card (the DRAFT card); everything else returns whatever
 * structured card its skill built, or null — never a generic echo card with a
 * raw intent id or the user's name.
 */
function pendingCard(intent, out, ctx) {
  const pending = ctx.pendingConfirmation
  if (!pending) return null
  return {
    type: 'confirm',
    kindLabel: pending.kind === 'memory_write' || pending.kind === 'memory_forget' ? 'Memory read-back' : 'Write read-back',
    title: pending.title,
    meta: pending.kind === 'review_deferral' ? 'Deferral' : pending.kind === 'review_decision' ? 'Review decision' : 'Proposal',
    decision: pending.kind === 'review_deferral' ? 'defer' : pending.decision || 'write',
    version: pending.version || null,
    until: pending.until || null,
    body: walkthrough.cardNoteFor(pending),
  }
}

/**
 * A direct UI action (Run on a ritual, Exit, Resume, the Calvin breadcrumb):
 * the UI calls the ritual path directly instead of sending chat text through
 * the router or the model.
 */
function intentForDirect(direct) {
  if (!direct || typeof direct !== 'object') return null
  const type = String(direct.type || '')
  if (type === 'start_ritual' && direct.ritualId) {
    return { intent: 'start_ritual', args: { query: String(direct.ritualId), start: Boolean(direct.start), direct: true, ...(direct.product ? { product: String(direct.product) } : {}) } }
  }
  if (type === 'exit_ritual' || type === 'home') return { intent: 'exit_ritual', args: {} }
  if (type === 'resume_ritual') return { intent: 'resume_ritual', args: { query: direct.query || null } }
  return null
}

/** One plain sentence for a pending confirmation a new task dropped (not recorded). */
function droppedPendingNotice(pending) {
  const title = pending?.title || null
  if (pending?.kind === 'review_decision') {
    const what = { approved: 'approval', changes_requested: 'change request', commented: 'comment' }[pending.decision] || 'decision'
    return `I didn't record the ${what} of ${title || 'that item'} — it's still waiting.`
  }
  if (pending?.kind === 'review_deferral') return `I didn't record the deferral of ${title || 'that item'} — it's still waiting.`
  if (pending?.kind === 'feature_spec') return "I didn't save the draft spec — nothing was written."
  if (pending?.kind === 'feature_plan') return "I didn't save the draft plan — nothing was written."
  if (pending?.kind === 'write_proposal') return `I didn't send ${title || 'that'} — nothing was written.`
  return null
}

function previewResult(value) {
  try {
    if (value == null) return 'null'
    if (Array.isArray(value)) return `[${value.length} item${value.length === 1 ? '' : 's'}] ${JSON.stringify(value[0] ?? null).slice(0, 120)}`
    if (typeof value === 'object') {
      if (value.title) return `${value.title}${value.version ? ' (v' + value.version + ')' : ''}`
      const keys = Object.keys(value)
      const small = ['total', 'state', 'decision', 'status'].filter((k) => k in value).map((k) => `${k}=${value[k]}`)
      return small.length ? small.join(' ') : `{${keys.slice(0, 6).join(', ')}${keys.length > 6 ? ', …' : ''}}`
    }
    return String(value).slice(0, 140)
  } catch {
    return ''
  }
}

export class Orchestrator {
  // Model usage from a deterministic turn that called the model (feature
  // drafts): merged into the turn's inference trace (cost per reply).
  #turnUsage = null

  constructor({ client, user = null, context = null, inference = null, rituals = [], audit = null, connectors = null, tier = 'routed', foreman = null, memory = null, sessionSearch = null, learnedRituals = null } = {}) {
    this.client = client
    // Optional proactive foreman: when a foreman offer is accepted, declined
    // or snoozed the orchestrator reports it back so the event row is resolved.
    this.foreman = foreman
    this.ctx = context || createContext({ user })
    if (user && !this.ctx.user) this.ctx.user = user
    // Optional local inference client (v0.2.0). Advisory only: every result is
    // validated against the deterministic contract and falls back on failure.
    this.inference = inference
    // Ritual skill files (rituals/*.md), loaded by the server and passed in.
    this.rituals = Array.isArray(rituals) ? rituals : []
    // Optional audit sink (the Local Database): confirmed decisions and ritual
    // runs with their modality and timestamp. Failures never break a turn.
    this.audit = audit
    // Optional ConnectorRegistry: when present, every tool call goes through the
    // resolved connector's curated toolset and capability checks.
    this.connectors = connectors
    // Optional memory store (temporal facts, gated by explicit yes).
    this.memory = memory
    // Optional read-only FTS index of past sessions (search_past_sessions tool).
    this.sessionSearch = sessionSearch
    // Optional store for rituals Calvin writes itself (userData, never the repo).
    this.learnedRituals = learnedRituals
    // Conversation tier: 'routed' (deterministic router leads) or 'model-led'
    // (the model runs a tool-calling loop over curated toolsets). Both emit the
    // same turn contract and share the confirmation gate.
    this.tier = tier === 'model-led' ? 'model-led' : 'routed'
  }

  #auditDecision(entry) {
    try {
      this.audit?.decision?.(entry)
    } catch {
      /* audit must never break a turn */
    }
  }

  #auditRitual(method, entry) {
    try {
      const fn = this.audit?.[method]
      return fn ? fn(entry) : null
    } catch {
      return null
    }
  }

  /**
   * Surface a proactive foreman event as a pending offer + card. The offer is
   * the same yes/no mechanism every reply uses, so "yes" runs the stored
   * intent + args and "no" clears it. Returns null when the session is not
   * quiet (a decision read-back, awaiting note or another offer is active).
   */
  presentForemanOffer(event, { now = Date.now(), ttlMs = FOREMAN_OFFER_TTL_MS } = {}) {
    if (!event) return null
    const ctx = this.ctx
    // Never over a decision read-back, an awaiting note, or another foreman
    // offer. A plain closing offer ("Want me to ...?") is superseded.
    if (ctx.pendingConfirmation || ctx.awaitingNote || ctx.foremanOffer) return null
    const offer = {
      id: event.id,
      kind: event.kind,
      ref: event.ref,
      question: event.question || '',
      speak: event.speak || event.question || '',
      say: event.say || 'yes',
      intent: event.intent,
      args: { ...(event.args || {}) },
      title: event.title || 'Calvin',
      meta: event.meta || '',
      body: event.body || event.question || '',
      kindLabel: event.kindLabel || 'Engineering assistant',
    }
    ctx.foremanOffer = offer
    ctx.pendingOffer = createPendingOffer({ intent: offer.intent, args: offer.args, say: offer.say, question: offer.question, ttlMs, now })
    return {
      offer,
      card: {
        type: 'foreman',
        kindLabel: offer.kindLabel,
        title: offer.title,
        meta: offer.meta,
        body: offer.body,
        question: offer.question,
        eventId: offer.id,
        kind: offer.kind,
      },
    }
  }

  reset() {
    const user = this.ctx.user
    if (this.ctx.foremanOffer?.id) this.foreman?.resolve(this.ctx.foremanOffer.id, 'declined')
    const fresh = createContext({ user })
    fresh.sessionId = this.ctx.sessionId
    fresh.productsCache = this.ctx.productsCache
    fresh.walkthroughCheckedAt = this.ctx.walkthroughCheckedAt || null
    this.ctx = fresh
  }

  /**
   * Run one turn. Every modality (voice transcript, typed text, card click)
   * comes through here and gets the same turn contract back:
   *   { modality, intent, actions, reply, spoken, card, offers, suggestions,
   *     pending, state, trace, ... }
   * Card clicks send the same canonical utterance the user could say plus an
   * actionId that references the offer, choice or row they answered.
   */
  async handle(utterance, { modality = 'text', actionId = null, onAck = null, direct = null } = {}) {
    const turnModality = ['voice', 'text', 'card'].includes(modality) ? modality : 'text'
    const turnActionId = typeof actionId === 'string' && actionId.trim() ? actionId.trim().slice(0, 120) : null
    const toolCalls = []
    const traced = {
      callTool: async (name, args = {}) => {
        const started = Date.now()
        // A running ritual only permits the MCP calls its skill file lists.
        // Local read-only tools (past-session search) are always permitted.
        if (this.ctx.ritual && !ritualAllows(this.ctx.ritual, name) && !LOCAL_READ_TOOLS.has(name)) {
          const err = new Error(`"${toolLabel(name)}" is not allowed in the ${this.ctx.ritual.title} ritual. It can use: ${this.ctx.ritual.allowedTools.map(toolLabel).join(', ')}.`)
          toolCalls.push({ name, args, ok: false, durationMs: 0, summary: err.message })
          throw err
        }
        try {
          let result
          if (LOCAL_TOOL_NAMES.has(name)) {
            result = await this.#callLocalTool(name, args)
          } else if (this.connectors) {
            const connector = this.connectors.connectorForTool(name, { projectId: this.ctx.projectId || null })
            if (!connector) {
              const err = new Error(`"${name}" is not in the curated connector toolset.`)
              toolCalls.push({ name, args, ok: false, durationMs: Date.now() - started, summary: err.message })
              throw err
            }
            result = await connector.callTool(name, args)
          } else {
            result = await this.client.callTool(name, args)
          }
          toolCalls.push({ name, args, ok: true, durationMs: Date.now() - started, summary: previewResult(result) })
          return result
        } catch (err) {
          toolCalls.push({ name, args, ok: false, durationMs: Date.now() - started, summary: err?.message || String(err) })
          throw err
        }
      },
    }

    const ctx = this.ctx
    this.#turnUsage = null
    // Capture any foreman event being offered before the turn clears the offer,
    // so accepting / declining / snoozing resolves the persisted event row.
    const foremanBefore = ctx.foremanOffer ? { ...ctx.foremanOffer } : null
    ctx.history.push({ role: 'user', text: utterance, modality: turnModality, ...(turnActionId ? { actionId: turnActionId } : {}), at: new Date().toISOString() })
    // A direct UI action (Run on a ritual, Exit, Resume, home) never goes
    // through the router or the model.
    const directIntent = intentForDirect(direct)
    let deterministic = directIntent || parseIntent(utterance, ctx)
    // Build a feature asked "what should people be able to do?": the next plain
    // sentence is the feature idea and goes straight to the DRAFT spec card.
    if (!directIntent && ctx.awaitingFeatureTopic && deterministic.intent === 'unknown') {
      deterministic.intent = 'start_ritual'
      deterministic.args = { query: 'plan a feature', start: true, topic: String(utterance || '').trim() }
    }
    // An open DRAFT card waiting for "Edit": the next plain sentence edits it.
    if (!directIntent && ctx.awaitingDraftEdit && deterministic.intent === 'unknown') {
      deterministic.intent = 'edit_draft'
      deterministic.args = { instruction: String(utterance || '').trim() }
    }
    // Start a project asked "what are you building?": the next plain sentence
    // becomes a proposal to create the product in the spec registry.
    if (!directIntent && ctx.awaitingProduct && deterministic.intent === 'unknown') {
      deterministic.intent = 'describe_product'
      deterministic.args = { text: String(utterance || '').trim() }
    }
    // Typed ritual start ("start a project", "morning check-in", "build a
    // feature"): a keyword pre-check on every tier so a weak local model
    // cannot swallow it. Runs before the model-led tier.
    if (!directIntent && deterministic.intent === 'unknown') {
      const pre = this.#matchRitualStart(utterance)
      if (pre) deterministic = pre
    }
    let intent = deterministic
    // A "yes" answered a pending offer: the router already resolved it to the
    // offered intent + args, and the offer is consumed.
    const viaOffer = Boolean(deterministic.viaOffer)
    // A foreman offer's "yes" always runs the stored intent deterministically
    // (even in the model-led tier) so the promised action actually happens.
    const foremanOfferTurn = Boolean(viaOffer && foremanBefore)

    // --- Model-led tier: the model runs a tool-calling loop over the curated
    // toolsets. Gate-owned turns (confirm/cancel/affirm/decline/reset/help/...)
    // stay deterministic so the read-back gate is identical in both tiers.
    // A new, unrelated command discards a pending confirmation so an old
    // read-back can never be confirmed by an unrelated "yes" later. Done
    // before the model-led check so an unrelated sentence after a read-back
    // still reaches the model instead of falling through to "unknown".
    // A new, unrelated command drops a pending confirmation; remember what was
    // dropped so the reply can say once that it was not recorded.
    const droppedPending =
      ctx.pendingConfirmation && intent.intent !== 'confirm' && intent.intent !== 'cancel' && intent.intent !== 'edit_draft' ? { ...ctx.pendingConfirmation } : null
    if (ctx.pendingConfirmation && intent.intent !== 'confirm' && intent.intent !== 'cancel' && intent.intent !== 'edit_draft') {
      clearPending(ctx)
    }
    if (ctx.awaitingNote && intent.intent !== 'provide_note' && intent.intent !== 'cancel') {
      ctx.awaitingNote = null
    }
    const MODEL_LED_DELEGATED = new Set(['confirm', 'cancel', 'edit_draft', 'affirm', 'decline', 'decline_offer', 'foreman_snooze', 'decide', 'propose_decision', 'defer_item', 'provide_note', 'reset', 'help', 'greeting', 'repeat', 'empty', 'start_ritual', 'ritual_next', 'ritual_status', 'stop_ritual', 'exit_ritual', 'resume_ritual', 'describe_product', 'walkthrough_next', 'walkthrough_resume', 'walkthrough_skip', 'remember_fact', 'forget_fact', 'save_ritual', 'improve_ritual', 'search_past_sessions'])
    const modelLedEligible =
      this.tier === 'model-led' &&
      Boolean(this.connectors) &&
      typeof this.inference?.chatWithTools === 'function' &&
      !MODEL_LED_DELEGATED.has(deterministic.intent) &&
      !directIntent &&
      !foremanOfferTurn &&
      !ctx.pendingConfirmation &&
      !ctx.awaitingNote
    // The offer is consumed by "yes" or "no"; any other command clears it
    // after routing (the model still sees it in context for this turn).
    if (viaOffer || intent.intent === 'decline_offer') clearOffer(ctx)

    // --- Optional local inference: intent routing (advisory, validated) ---
    // The deterministic router is the prior: an inferred route may replace an
    // `unknown` result from 0.55 up, but only overrides a known deterministic
    // intent at high confidence (>= 0.8).
    let inferenceTrace = null
    const inference = this.inference
    if (inference && !modelLedEligible && typeof inference.route === 'function' && !ctx.pendingConfirmation && !ctx.awaitingNote && !viaOffer && !NEVER_INFERRED.has(intent.intent)) {
      const started = Date.now()
      try {
        const route = await inference.route({
          utterance,
          context: buildInferenceContext(ctx, { currentUtterance: utterance, deterministic }),
        })
        const selected = selectInferredRoute(route, ctx)
        const decision = chooseInferredRoute(deterministic, selected)
        if (decision.accept) {
          intent = { intent: decision.intent, args: decision.args }
          inferenceTrace = {
            model: inference.model,
            deterministic: deterministic.intent,
            route: true,
            respond: false,
            confidence: decision.confidence,
            reason: selected.reason,
            alternative: decision.alternative,
            routeMs: Date.now() - started,
          }
        } else {
          inferenceTrace = {
            model: inference.model,
            deterministic: deterministic.intent,
            route: false,
            respond: false,
            ...(decision.confidence !== undefined ? { confidence: decision.confidence } : {}),
            reason: decision.reason,
            routeMs: Date.now() - started,
          }
        }
      } catch (err) {
        inferenceTrace = {
          model: inference.model,
          deterministic: deterministic.intent,
          route: false,
          respond: false,
          reason: `route failed: ${err?.message || err}`,
          routeMs: Date.now() - started,
        }
      }
    }

    // The offer only survives the turn that answers it.
    if (ctx.pendingOffer) clearOffer(ctx)

    // --- Repeat guard: the same intent + args twice in a row must not replay the card ---
    let repeatKey = turnKey(intent)
    const repeated =
      Boolean(ctx.lastTurn) &&
      ctx.lastTurn.key === repeatKey &&
      !ctx.ritual &&
      !ctx.pendingConfirmation &&
      !ctx.awaitingNote &&
      !REPEAT_GUARD_EXEMPT.has(intent.intent)

    // Capture the pending decision and ritual run before dispatch mutates them,
    // so confirmed decisions and ritual runs can be logged with the modality.
    const pendingBefore = ctx.pendingConfirmation ? { ...ctx.pendingConfirmation } : null
    const ritualRunBefore = ctx.ritual?.runId || null

    let out
    let modelLedTurn = null
    if (modelLedEligible) {
      // Model-led tier: produce the turn's output, then go through the same
      // post-processing as every other turn (ritual progress, offers, audit).
      modelLedTurn = await this.#modelLedHandle(utterance, { toolCalls, traced, onAck, modality: turnModality })
      out = modelLedTurn.out
      intent = { intent: 'model_led', args: {} }
      repeatKey = turnKey(intent)
      inferenceTrace = {
        model: modelLedTurn.model || this.inference?.model || null,
        provider: modelLedTurn.provider || this.inference?.id || null,
        tier: 'model-led',
        route: false,
        respond: false,
        used: true,
        ...(modelLedTurn.ack ? { ack: modelLedTurn.ack } : {}),
        ...(modelLedTurn.error ? { error: modelLedTurn.error } : {}),
        ...(modelLedTurn.usage ? { usage: modelLedTurn.usage, costUsd: modelLedTurn.usage.costUsd ?? null } : {}),
      }
    } else if (repeated) {
      out = { speech: "That's the same as what I just read out." }
    } else {
      try {
        out = await this.#dispatch(intent, traced, utterance, { foremanBefore })
      } catch (err) {
        const failed = toolCalls.find((t) => !t.ok)
        out = {
          speech: `Sorry, I hit an error${failed ? ` with ${toolLabel(failed.name)}` : ''}: ${err?.message || err}`,
        }
      }
    }

    // A deterministic turn that called the model (feature drafts) reports its
    // model and cost like any model-led reply.
    if (this.#turnUsage && !inferenceTrace) {
      inferenceTrace = {
        model: this.#turnUsage.model,
        provider: this.#turnUsage.provider,
        tier: 'model-led',
        route: false,
        respond: false,
        used: true,
        ...(this.#turnUsage.usage ? { usage: this.#turnUsage.usage, costUsd: this.#turnUsage.usage.costUsd ?? null } : {}),
      }
    }

    // --- Learning loop: record the successful tool steps this session made ---
    // A multi-step free session (≥3 tool steps — a plan, a hand-off follow-up,
    // a release check) is offered "Save this as a ritual you can run again?"
    // once, after the turn's offers are built below.
    {
      const okTools = toolCalls.filter((t) => t.ok && !LOCAL_READ_TOOLS.has(t.name)).map((t) => t.name)
      // Free-session steps only: a running ritual is offered from its own steps.
      if (okTools.length && !ctx.ritual) {
        ctx.sessionTurns = ctx.sessionTurns || []
        ctx.sessionTurns.push({ utterance, tools: okTools })
        if (ctx.sessionTurns.length > 40) ctx.sessionTurns.splice(0, ctx.sessionTurns.length - 40)
      }
    }

    // --- Foreman event resolution: "yes" accepted the offer, "no" declined it,
    // "snooze" re-queues it later (handled in dispatch), anything else cleared
    // the offer and dismisses the event.
    if (foremanBefore) {
      if (viaOffer) this.foreman?.resolve(foremanBefore.id, 'accepted')
      else if (intent.intent === 'decline_offer') this.foreman?.resolve(foremanBefore.id, 'declined')
      else if (intent.intent !== 'foreman_snooze') this.foreman?.resolve(foremanBefore.id, 'declined')
    }

    // --- Audit: confirmed decisions and ritual runs (modality + timestamp) ---
    if (pendingBefore && pendingBefore.kind !== 'write_proposal' && !ctx.pendingConfirmation && intent.intent === 'confirm' && !/^(Cancelled|There is nothing|That confirmation expired)/.test(String(out.speech || ''))) {
      this.#auditDecision({
        kind: pendingBefore.kind || 'review_decision',
        summary: out.speech,
        targetRef: pendingBefore.title || null,
        modality: turnModality,
        readback: pendingBefore.readback || null,
        confirmedAt: new Date().toISOString(),
      })
    }
    if (ctx.ritual && !ctx.ritual.runId) {
      const runId = this.#auditRitual('ritualStart', { ritualId: ctx.ritual.id, title: ctx.ritual.title, modality: turnModality })
      if (runId) ctx.ritual.runId = runId
    }
    if (ctx.ritual && ctx.ritual.runId) {
      this.#auditRitual('ritualUpdate', {
        id: ctx.ritual.runId,
        title: ctx.ritual.title,
        stepIndex: ctx.ritual.stepIndex,
        status: ctx.ritual.completed ? 'completed' : 'running',
        modality: turnModality,
      })
    } else if (ritualRunBefore && !ctx.ritual) {
      this.#auditRitual('ritualUpdate', { id: ritualRunBefore, status: 'stopped', modality: turnModality })
    }

    // --- Smart review brief on a spec/code plan when inference is available ---
    let brief = null
    if (
      inference &&
      typeof inference.summarize === 'function' &&
      ctx.focusReview &&
      ['read_item', 'read_focus', 'next_item'].includes(intent.intent) &&
      !out.pending &&
      !repeated
    ) {
      const f = ctx.focusReview
      const started = Date.now()
      try {
        const raw = await inference.summarize({
          title: f.title,
          version: f.version,
          subjectType: f.subjectType,
          reviewState: f.reviewState || null,
          body: String(out.detail || out.speech || '').slice(0, 2500),
        })
        const checked = validateSummary(raw)
        if (checked.ok) {
          brief = checked
          if (!inferenceTrace) inferenceTrace = { model: inference.model, deterministic: deterministic.intent, route: false, respond: false }
          inferenceTrace.summarize = true
          inferenceTrace.summarizeMs = Date.now() - started
        } else if (inferenceTrace) {
          inferenceTrace.summarize = false
        }
      } catch {
        /* keep the template speech */
      }
    }

    // --- Ritual progress: a step completes when one of its tools ran, then any automatic next step runs ---
    let ritualNotice = ''
    let ritualCard = null
    if (
      ctx.ritual &&
      !ctx.ritual.completed &&
      !repeated &&
      !ctx.ritual.walk && // the queue walkthrough drives its own steps (one per item)
      !['start_ritual', 'ritual_next', 'ritual_status', 'stop_ritual'].includes(intent.intent)
    ) {
      const step = currentRitualStep(ctx.ritual)
      const used = toolCalls.filter((t) => t.ok).map((t) => t.name)
      if (step && step.tools.some((t) => used.includes(t))) {
        ctx.ritual.steps[ctx.ritual.stepIndex].status = 'done'
        ctx.ritual.choices = null
        ctx.ritual.stepIndex++
        if (ctx.ritual.stepIndex >= ctx.ritual.steps.length) {
          ctx.ritual.completed = true
          ritualNotice = `Ritual complete: ${ctx.ritual.title}.`
        } else {
          const auto = await this.#runRitualActions(traced)
          ritualNotice = auto.speech
          ritualCard = auto.card
        }
      }
    }

    // --- Queue walkthrough: engine-owned outcomes, cursor and momentum offer ---
    // A confirmed decision/deferral/comment (deterministic or model-led) or a skip
    // records the outcome, moves the cursor, and either offers the next item
    // ("Next: <headline>. Go on?") or closes the sitting.
    let walkOffer = null
    let walkClosed = false
    let walkResumeChip = false
    {
      const walk = ctx.ritual?.walk
      if (walk && !repeated) {
        let outcome = null
        const confirmedSpeech = /^(Done\.|Recorded\.|Deferred\.)/.test(String(out.speech || ''))
        if (intent.intent === 'confirm' && pendingBefore && confirmedSpeech) {
          outcome = walkthrough.outcomeFromConfirmation(pendingBefore)
        } else if (out.walkSkip && walk.phase === 'item') {
          outcome = { outcome: 'skipped', detail: null }
        }
        if (outcome && walk.phase === 'item') {
          const idx = walkthrough.agendaIndexFor(walk, outcome)
          const res = await this.#walkthroughAfterOutcome(traced, { outcome: outcome.outcome, detail: outcome.detail, index: idx })
          if (res.closeSpeech) {
            out = { ...out, speech: `${out.speech} ${res.closeSpeech}`.trim() }
            walkClosed = true
          }
          if (res.offer) walkOffer = res.offer
        } else if (!ctx.pendingConfirmation && !out.pending && !ctx.awaitingNote) {
          // The pass's own question ("Start with …?", "Next: … Go on?") is only
          // appended to a reply about the pass itself. A reply about something
          // else offers resuming as a chip only — never a spoken question.
          const walkTurn = ['start_ritual', 'walkthrough_next', 'walkthrough_resume', 'walkthrough_skip', 'confirm', 'cancel', 'ritual_status'].includes(intent.intent) || Boolean(out.walkSkip)
          if (walk.phase === 'brief') {
            if (walkTurn) {
              const first = walk.agenda?.[0]
              if (first) walkOffer = { intent: 'walkthrough_next', args: {}, say: 'start', question: `Start with "${first.title}"?` }
            } else if (walk.agenda?.length) walkResumeChip = true
          } else if (walk.phase === 'between') {
            if (walkTurn) {
              const next = walk.agenda?.[walk.cursor]
              if (next) walkOffer = { intent: 'walkthrough_next', args: {}, say: 'go on', question: `Next: ${next.headline} Go on?` }
            } else walkResumeChip = true
          } else if (walk.phase === 'item' && intent.intent === 'model_led') {
            // An off-agenda question mid-item: offer to return to the current item
            // as a chip only. Off-agenda tools (workload, queue, products, search,
            // notifications) mean the question left the item, even if the model
            // also peeked at its comments.
            const used = toolCalls.filter((t) => t.ok).map((t) => t.name)
            const offAgenda = used.some((n) => ['get_my_work', 'get_review_queue', 'list_products', 'get_product', 'get_asset', 'search', 'list_notifications'].includes(n))
            const onItem = used.some((n) => ['diff_spec', 'get_spec', 'get_spec_outline', 'get_spec_section', 'get_code_plan', 'list_comments', 'get_review'].includes(n))
            if (offAgenda || !onItem) walkResumeChip = true
          }
        }
      }
    }

    // --- Optional local inference: humanize non-mutating replies ---
    // Confirmation read-backs and decisions always stay template-exact.
    const respondEligible =
      Boolean(inference) &&
      typeof out?.speech === 'string' &&
      out.speech.length > 0 &&
      !out.pending &&
      !out.awaitingNote &&
      !ctx.pendingConfirmation &&
      !repeated &&
      !modelLedTurn &&
      !NEVER_INFERRED.has(intent.intent) &&
      intent.intent !== 'unknown' &&
      intent.intent !== 'empty' &&
      intent.intent !== 'repeat' &&
      intent.intent !== 'clarify' &&
      !['start_ritual', 'ritual_next', 'ritual_status', 'stop_ritual'].includes(intent.intent)
    // Two forms: user-voice suggestions for the panel, assistant-voice offers
    // for the closing question. Only the offer goes to the reply model.
    const suggestions = suggestionsFor(intent.intent, ctx, out)
    // A reply about something else mid-pass offers "Back to it" as a chip only.
    if (walkResumeChip && !suggestions.includes('Back to it')) {
      suggestions.unshift('Back to it')
      if (suggestions.length > 4) suggestions.length = 4
    }
    const baseOffers = walkClosed || NO_OFFER_INTENTS.has(intent.intent) ? [] : offersFor(intent.intent, ctx, out)
    // --- Learning loop: offer to save a ritual after any factory loop that went
    // well — a completed built-in or learned ritual (plan a feature, hand off
    // to the harness, review what the harness did, a release check, record a
    // design note, start a project) or a multi-step free session (≥3 tool
    // steps, e.g. a plan or a hand-off follow-up). The offer only offers: a
    // yes reads the steps back and a second explicit yes writes the file. ---
    let learnOffer = null
    {
      const offerSuppressed = Boolean(ctx.pendingConfirmation || ctx.awaitingNote || out.pending || out.awaitingNote)
      if (!offerSuppressed && !walkClosed && this.learnedRituals) {
        const ritualDone = Boolean(ctx.ritual?.completed && !ctx.ritual.walk && !ctx.ritual.learnOffered)
        const sessionSteps = (ctx.sessionTurns || []).reduce((n, t) => n + t.tools.length, 0)
        const sessionReady = !ctx.ritual && !ctx.ritualOfferGiven && sessionSteps >= 3
        if (ritualDone || sessionReady) {
          const candidate = ritualDone ? this.#ritualFromCompleted(ctx.ritual) : this.#ritualFromSession()
          if (candidate) {
            learnOffer = { intent: 'save_ritual', args: {}, say: 'save it', question: 'Save this as a ritual you can run again?' }
            if (ritualDone) ctx.ritual.learnOffered = true
            else ctx.ritualOfferGiven = true
          }
        }
      }
    }
    const leadOffer = walkOffer || learnOffer
    // While a review-pass item is open only the engine's own offer (e.g. "Back
    // to it?") is registered — never a generic closing offer that would hijack
    // the short action chips ("Do it tomorrow").
    const walkItemOpen = Boolean(ctx.ritual?.walk && ctx.ritual.walk.phase === 'item')
    const tailOffers = walkItemOpen ? [] : baseOffers
    const offers = leadOffer ? [leadOffer, ...tailOffers.filter((o) => o.intent !== leadOffer.intent)] : tailOffers
    const primaryOffer = offers[0] || null
    if (respondEligible) {
      const started = Date.now()
      try {
        const reply = await inference.respond({
          utterance,
          intent: intent.intent,
          templateSpeech: out.speech,
          detail: out.detail || '',
          state: contextSummary(ctx),
          offer: primaryOffer?.question || null,
        })
        const speech = acceptHumanizedSpeech(reply.speech)
        // The closing yes/no question is deterministic: never let the model write it.
        const clean = speech ? stripTrailingQuestions(speech) : null
        if (clean) {
          out = { ...out, speech: clean, templateSpeech: out.speech }
          if (!inferenceTrace) inferenceTrace = { model: inference.model, route: false, respond: false }
          inferenceTrace.respond = true
          inferenceTrace.respondMs = Date.now() - started
        }
      } catch {
        /* keep the template speech */
      }
    }
    if (modelLedTurn) {
      // The closing yes/no question is deterministic in both tiers.
      const clean = stripTrailingQuestions(out.speech) || out.speech
      out = { ...out, speech: clean }
    }
    if (inferenceTrace) inferenceTrace.used = inferenceTrace.used || Boolean(inferenceTrace.route || inferenceTrace.respond)
    if (brief) {
      const briefSpeech = stripTrailingQuestions(brief.summary) || brief.summary
      out = { ...out, speech: `${out.speech} ${briefSpeech} Key points: ${brief.points.join('; ')}.`.trim() }
      if (out.card) out.card = { ...out.card, brief: brief.summary, keyPoints: brief.points }
    }
    if (ritualNotice && !out.pending && !out.awaitingNote) out = { ...out, speech: `${out.speech} ${ritualNotice}`.trim() }
    if (ritualCard) out = { ...out, card: brief ? { ...ritualCard, brief: brief.summary, keyPoints: brief.points } : ritualCard }

    // --- A pending confirmation dropped by a new task: say once that it was not recorded ---
    // (Even when the new task stages its own draft: the dropped one is named.)
    const stillPending = Boolean(ctx.pendingConfirmation && ctx.pendingConfirmation.readback === droppedPending?.readback)
    if (droppedPending && !stillPending) {
      const notice = droppedPendingNotice(droppedPending)
      if (notice) {
        out = { ...out, speech: `${out.speech} ${notice}`.trim(), ...(out.reply ? { reply: `${out.reply} ${notice}`.trim() } : {}) }
      }
    }

    // --- Pending offer: register it and append its deterministic closing question ---
    // A pending decision always takes priority; nothing is offered while a
    // read-back or note is waiting.
    const suppressOffer = Boolean(ctx.pendingConfirmation || ctx.awaitingNote || out.pending || out.awaitingNote)
    if (!suppressOffer && primaryOffer) {
      ctx.pendingOffer = createPendingOffer({
        intent: primaryOffer.intent,
        args: primaryOffer.args,
        say: primaryOffer.say,
        question: primaryOffer.question,
      })
      if (!out.speech.includes(primaryOffer.question)) {
        out = { ...out, speech: `${out.speech} ${primaryOffer.question}`.trim() }
      }
    }

    const card = out.card || pendingCard(intent, out, ctx)
    ctx.lastIntent = { intent: intent.intent, args: intent.args || {} }
    if (!repeated) ctx.lastTurn = { key: repeatKey, intent: intent.intent, args: intent.args || {} }
    ctx.history.push({ role: 'assistant', text: out.speech, modality: turnModality, at: new Date().toISOString(), ...(modelLedTurn?.exchange?.length ? { exchange: modelLedTurn.exchange } : {}) })
    const actions = [...toolCalls.map((t) => ({ type: 'tool', name: t.name, ok: t.ok, durationMs: t.durationMs })), ...(out.extraActions || [])]
    // What a confirmed write became, for the DONE card ("Approved at 14:02.").
    const confirmationDone =
      out.confirmationDone ||
      (pendingBefore && intent.intent === 'confirm' && !ctx.pendingConfirmation && !/^(Cancelled|There is nothing|That confirmation expired|Nothing)/.test(String(out.speech || ''))
        ? `Saved at ${clockTime()}.`
        : null)
    return {
      utterance,
      modality: turnModality,
      actionId: turnActionId || undefined,
      intent: intent.intent,
      // Turn contract: a rich reply for the transcript, a short spoken form,
      // a card, and the offers/suggestions for the next step.
      reply: out.reply || out.detail || out.speech,
      spoken: out.speech,
      speech: out.speech, // kept for existing callers
      templateSpeech: out.templateSpeech || null,
      detail: out.detail || null,
      card,
      ...(confirmationDone ? { confirmationDone } : {}),
      suggestions,
      offers: offers.map((o) => ({ say: o.say, question: o.question, intent: o.intent, args: o.args })),
      actions,
      toolCalls,
      state: contextSummary(ctx),
      pending: Boolean(ctx.pendingConfirmation),
      inference: inferenceTrace,
    }
  }

  /**
   * The per-segment dynamic context handed to the model-led tier: the active
   * ritual and item in focus (so "tell me more" after the opening brief knows
   * what was just shown), what writes are available, and facts in force.
   * Never the fixed stable block, so prompt caching still holds.
   */
  #modelDynamicContext({ walk = null, item = null, tools = [] } = {}) {
    const ctx = this.ctx
    const parts = []
    if (item) parts.push(walkthrough.walkthroughModelContext(walk, ctx))
    else if (walk) parts.push(walkthrough.walkthroughBriefModelContext(walk, ctx.ritual))
    else if (ctx.ritual && !ctx.ritual.completed) {
      const step = ctx.ritual.steps?.[ctx.ritual.stepIndex]
      parts.push(`ACTIVE RITUAL — "${ctx.ritual.title}", step ${ctx.ritual.stepIndex + 1} of ${ctx.ritual.steps?.length || 1}: ${step?.title || ''}. ${step?.prompt || ''}`.trim())
    }
    const paused = ctx.pausedWalk?.walk
    if (paused && paused.phase !== 'closed' && !ctx.pausedWalk.completed) {
      const total = (paused.agenda || []).length
      const cursor = Math.min(Number(paused.cursor) || 0, Math.max(total - 1, 0))
      parts.push(`A review pass is paused at item ${cursor + 1} of ${Math.max(total, 1)} ("${paused.agenda?.[cursor]?.title || 'the current item'}"). If the user wants to go back, the application resumes it on "Resume review pass".`)
    }
    const focus = ctx.focusReview
    if (focus && !item) {
      parts.push(`Item in focus: "${focus.title}" — ${focus.subjectType === 'spec' ? 'spec' : 'code plan'}, version ${focus.version ?? '?'}${focus.productName ? `, ${focus.productName}` : ''}${focus.canDecide || focus.canRatify ? '' : ' (the user can comment on it but not approve it)'}.`)
    }
    // Writes: the model must never call a write-capable key read-only.
    const writeTools = tools.filter((t) => t.mode === 'write')
    const registryWrites = writeTools.some((t) => ['write-product', 'write-spec', 'write-plan', 'write-task', 'write-design-note', 'write-work-item'].includes(t.capability))
    if (registryWrites) {
      parts.push(
        'WRITES — the user\'s spec registry (CodePlans) key can write. You may propose create_spec, update_spec, create_code_plan, create_task and record_design_note whenever the user asks. Every write goes through the confirmed-write path: you call the write tool, the application reads the proposal back and the user says an explicit yes before anything is written. Never tell the user their key is read-only or that you cannot save anything.',
      )
    } else if (writeTools.length) {
      parts.push('WRITES — the user\'s spec registry (CodePlans) key can record review decisions and comments after their explicit yes, through the confirmed-write path (you propose, the application reads it back and asks for a yes). Never tell the user their key is read-only.')
    }
    parts.push(this.#memoryContextText())
    return parts.filter(Boolean).join('\n\n')
  }

  /**
   * Model-led tier turn: tool-calling loop over the curated connector toolsets.
   * Read tools run freely; write tools become proposals behind the same
   * read-back and explicit-yes gate as the routed tier. Returns the turn's
   * output only — the caller runs the shared post-processing (ritual progress,
   * offers, audit, repeat guard) so both tiers behave the same.
   */
  async #modelLedHandle(utterance, { toolCalls, traced, onAck = null, modality = 'text' }) {
    const ctx = this.ctx
    const tools = []
    for (const kind of ['registry', 'code_host', 'harness']) {
      for (const t of this.connectors.tools(kind, { projectId: ctx.projectId || null })) tools.push(t)
    }
    // Local tools: read-only past-session search and the gated remember_fact write.
    tools.push(...this.#localToolDeclarations())
    // Same order on every request so Anthropic prompt caching hits: the cached
    // prefix is the tool list (then the stable system prompt), byte for byte.
    tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    // One model conversation per walkthrough item (or one free conversation),
    // append-only: a segment starts at a ctx.history index and only ever grows.
    // Nothing already sent is removed, reordered, shortened or rewritten — when
    // the conversation has to change (next item, walkthrough start/end, free
    // cap) a new segment starts with no history. Thinking blocks are tied to
    // the exact conversation before them, and a changed prefix breaks the cache.
    const walk = ctx.ritual?.walk
    const item = walk && walk.phase === 'item' ? walk.agenda?.[walk.cursor] : null
    const segmentKey = walk ? (item ? `walk:${walk.cursor}:${item.key}` : `walk:${walk.phase}:${walk.cursor}`) : 'free'
    const FREE_SEGMENT_TURNS = 12
    const currentUserIndex = ctx.history.length - 1 // the user turn pushed at the top of handle()
    let segment = ctx.modelSegment
    const userTurnsInSegment = segment ? ctx.history.slice(segment.startIndex, currentUserIndex).filter((h) => h.role === 'user').length : Infinity
    if (!segment || segment.key !== segmentKey || (segmentKey === 'free' && userTurnsInSegment >= FREE_SEGMENT_TURNS)) {
      // A new conversation. The system prompt is fixed for the whole segment:
      // the fixed prompt is cacheable (stable) and the context (dynamic) is
      // computed once, when the segment starts.
      // Facts in force are computed once here, at segment start, in the dynamic
      // part (never the fixed stable block) so prompt caching still holds.
      const dynamic = this.#modelDynamicContext({ walk, item, tools })
      segment = {
        key: segmentKey,
        startIndex: currentUserIndex,
        system: dynamic ? { stable: MODEL_LED_SYSTEM_PROMPT, dynamic } : MODEL_LED_SYSTEM_PROMPT,
      }
      ctx.modelSegment = segment
    }
    const system = segment.system
    // Everything in the segment before the current user turn, as it was sent:
    // model-led exchanges go back whole (tool rounds, the model's own content
    // blocks included); routed turns go in as their stored text.
    const history = []
    for (const h of ctx.history.slice(segment.startIndex, currentUserIndex)) {
      if (h.role === 'assistant' && Array.isArray(h.exchange) && h.exchange.length) history.push(...h.exchange)
      else history.push({ role: h.role === 'assistant' ? 'assistant' : 'user', content: String(h.text || '') })
    }
    let ack = null
    let result
    let error = null
    const toolResults = []
    try {
      result = await runModelLedTurn({
        provider: this.inference,
        system,
        tools,
        messages: [...history, { role: 'user', content: utterance }],
        callTool: async (name, args) => {
          const value = await traced.callTool(name, args)
          toolResults.push({ name, args, value })
          return value
        },
        onAck: (text) => {
          ack = text
          // Surface the short acknowledgement immediately (spoken/shown while tools run).
          try {
            onAck?.(text)
          } catch {
            /* acknowledgement is best effort */
          }
        },
      })
    } catch (err) {
      error = err
      result = { reply: '', actions: [], proposals: [] }
    }
    // Reading a spec or code plan through the model updates the engine's focus
    // exactly as a routed read_item does, so "approve it" and the gate work next.
    const read = [...toolResults].reverse().find((t) => t.name === 'get_spec' || t.name === 'get_code_plan')
    if (read && !ctx.focusReview) {
      const subjectType = read.name === 'get_spec' ? 'spec' : 'code_plan'
      const item = (ctx.lastList?.items || []).find((it) => it.subjectId === read.args?.id) || (ctx.lastList?.items || []).find((it) => it.subjectType === subjectType)
      const val = read.value || {}
      ctx.focusReview = {
        subjectType,
        subjectId: item?.subjectId || read.args?.id || val.id || null,
        title: item?.title || val.title || 'this item',
        version: val.version ?? item?.version ?? null,
        reviewId: item?.reviewId || null,
        canDecide: Boolean(item?.canDecide),
        canRatify: Boolean(item?.canRatify),
        why: item?.why || [],
        section: item?.section || null,
        rank: item?.rank ?? null,
        productName: val.productName || item?.productName || null,
        reviewState: val.status || null,
      }
    }
    const extraActions = result.proposals.map((p) => ({ type: 'proposal', name: p.tool, ok: true }))
    let speech = result.reply || (error ? `Sorry, the model failed: ${error?.message || error}` : "I'm not sure how to help with that yet.")
    let shortReply = null
    let card = null
    let pending = false
    if (result.proposals.length) {
      const proposal = result.proposals[0]
      if (proposal.tool === 'remember_fact') {
        // A model-proposed memory goes through the same read-back gate; it is
        // stored only on an explicit yes.
        const staged = this.#stageMemoryWrite({ text: proposal.args?.text, scope: proposal.args?.scope, sourceKind: 'turn' })
        if (!staged.ok) {
          return {
            out: { speech: staged.speech, detail: staged.speech, card: null, pending: false, extraActions },
            ack,
            error,
            exchange: result.exchange || [],
            model: result.model || null,
            provider: result.provider || this.inference?.id || null,
            usage: result.usage || null,
          }
        }
        ctx.pendingConfirmation = staged.pending
        speech = staged.speech
        card = staged.card
        pending = true
      } else {
      const prepared =
        walk && walk.phase === 'item'
          ? walkthrough.prepareWalkthroughProposal(walk, proposal, modality)
          : { proposal: walkthrough.withChannel(proposal, modality) }
      if (prepared.refused) {
        // The engine refuses a decision the user cannot make (e.g. their own spec).
        const refused = prepared.refused
        return {
          out: { speech: refused, detail: refused, card: null, pending: false, extraActions },
          ack,
          error,
          exchange: result.exchange || [],
          model: result.model || null,
          provider: result.provider || this.inference?.id || null,
          usage: result.usage || null,
        }
      }
      const shaped = prepared.proposal
      const readback = walkthrough.readbackForProposal(shaped) || describeProposal(shaped)
      ctx.pendingConfirmation = {
        kind: 'write_proposal',
        proposal: shaped,
        title: shaped.args?.title || shaped.args?.name || (shaped.title && !/^CodePlans /.test(shaped.title) ? shaped.title : toolLabel(shaped.tool)),
        readback,
        createdAt: Date.now(),
        expiresAt: Date.now() + 120_000,
      }
      speech = /Say yes to confirm, or no to cancel\.?$/.test(readback) ? readback : `${readback} Say yes to confirm, or no to cancel.`
      // One confirmation, said once: the card (and the spoken form) carries the
      // full read-back; the reply text is one short line.
      shortReply = walkthrough.shortReadbackForProposal(shaped) || shortDescribeProposal(shaped)
      card = { type: 'confirm', kindLabel: 'Write read-back', title: toolLabel(shaped.tool), meta: 'proposal', decision: 'write', body: walkthrough.cardNoteFor({ kind: 'write_proposal', proposal: shaped }) }
      pending = true
      }
    }
    const out = {
      speech,
      detail: speech,
      ...(shortReply ? { reply: shortReply } : {}),
      card,
      pending,
      extraActions,
    }
    return { out, ack, error, exchange: result.exchange || [], model: result.model || null, provider: result.provider || this.inference?.id || null, usage: result.usage || null }
  }

  /** Confirm a model-led write proposal: execute it now (and only now). */
  async #confirmWriteProposal(deps) {
    const ctx = this.ctx
    const pending = ctx.pendingConfirmation
    ctx.pendingConfirmation = null
    if (!pending || pendingIsExpired(pending)) return { speech: 'That confirmation expired. Ask me again and I will read it back.' }
    const proposal = pending.proposal
    let result = null
    try {
      result = await deps.callTool(proposal.tool, proposal.args || {})
    } catch (err) {
      return { speech: `Sorry, I couldn't complete that: ${err?.message || err}` }
    }
    // A confirmed hand-off is remembered so the foreman can report when the
    // Claude Code session finishes (it never starts or acts on its own).
    let handoffTask = null
    if (proposal.tool === 'start_session') {
      const prompt = String(proposal.args?.prompt || '')
      const titleCandidate = String(proposal.title || '').replace(/^Hand off:\s*/i, '').trim()
      const pendingCandidate = String(pending.title || '').replace(/^Hand off:\s*/i, '').trim()
      const rawTitle = (titleCandidate && titleCandidate !== proposal.tool ? titleCandidate : '') || (pendingCandidate && pendingCandidate !== proposal.tool ? pendingCandidate : '')
      handoffTask = rawTitle || prompt.replace(/^Work on:\s*/i, '').split(/[.\n]/)[0].trim().slice(0, 80) || 'the task'
      if (this.foreman) {
        try {
          this.foreman.noteHandoff({ sessionId: result?.sessionId || null, task: handoffTask, title: rawTitle || null, prompt })
        } catch {
          /* noting a hand-off must never break the confirmed action */
        }
      }
    }
    const now = clockTime()
    // Hand-offs and design notes get their own decision kinds so the record
    // (and past-session search) says what the builder actually decided.
    const decisionKind = proposal.tool === 'start_session' ? 'harness_handoff' : proposal.tool === 'record_design_note' ? 'design_note' : 'registry_write'
    const audit = (summary) =>
      this.#auditDecision({ kind: decisionKind, summary, targetRef: pending.title || proposal.tool, modality: this.ctx.history.filter((h) => h.role === 'user').at(-1)?.modality || 'text', readback: pending.readback, confirmedAt: new Date().toISOString() })
    if (proposal.tool === 'start_session') {
      // A hand-off reads as done: the session is running, not another question.
      const done = `Handed off. Claude Code is working on ${handoffTask}.`
      audit(done)
      return { speech: done, reply: done, confirmationDone: `Handed off to Claude Code at ${now}.` }
    }
    if (proposal.tool === 'create_product') {
      const a = proposal.args || {}
      const created = result && typeof result === 'object' ? result.product || result : {}
      const name = created.name || a.name || 'the product'
      ctx.productsCache = null
      setActiveProduct(ctx, { id: created.id || null, name, slug: created.slug || a.slug || null, description: created.description || a.description || null })
      const done = `Done. Created the product "${name}" in the registry.`
      audit(done)
      // Start a project: step 1 is done, step 2 follows.
      if (ctx.ritual && ctx.ritual.id === 'start-a-project' && !ctx.ritual.completed) {
        const step = ctx.ritual.steps?.[ctx.ritual.stepIndex]
        if (step) step.status = 'done'
        ctx.ritual.stepIndex = Math.min((Number(ctx.ritual.stepIndex) || 0) + 1, (ctx.ritual.steps?.length || 1) - 1)
        const next = ctx.ritual.steps?.[ctx.ritual.stepIndex]
        if (next) next.autoRan = false
      }
      return { speech: done, reply: done, confirmationDone: `Created the product "${name}" at ${now}.` }
    }
    const doneReadback = String(pending.readback || '')
      .replace(/^Confirm:\s*/i, '')
      .replace(/\s*Say yes to confirm.*$/i, '')
      .replace(/\.?$/, '.')
      .replace(/^./, (c) => c.toUpperCase())
    const done = `Done. ${doneReadback}`
    audit(done)
    const doneLabel = proposal.tool === 'record_design_note' ? 'Design note saved' : 'Saved'
    return { speech: done, confirmationDone: `${doneLabel} at ${now}.` }
  }

  async #dispatch(intent, deps, utterance, { foremanBefore = null } = {}) {
    const ctx = this.ctx
    const { callTool } = deps
    const args = intent.args || {}
    const workDeps = { callTool }

    switch (intent.intent) {
      case 'empty':
        return { speech: 'I did not catch that. Try "what needs me" or "switch to Codeplans API".' }
      case 'start_ritual':
        return this.#startRitual(deps, args)
      case 'ritual_next':
        return this.#advanceRitual(deps)
      case 'ritual_status':
        return this.#ritualStatus()
      case 'stop_ritual':
      case 'exit_ritual':
        return this.#exitRitual()
      case 'resume_ritual':
        return this.#resumeRitual(deps, args)
      case 'walkthrough_next':
        return this.#walkthroughNext(deps, args)
      case 'walkthrough_resume':
        return this.#walkthroughResume(deps)
      case 'walkthrough_skip':
        return this.#walkthroughSkip()
      case 'help':
        return {
          speech: 'I can plan with you, hand work to Claude Code, explain what changed, help you review and decide, keep your spec registry current, and remember how you and your project work. Try: "what\'s in flight", "plan a feature", "hand it to Claude Code", "what did we decide about auth?", "what\'s waiting for review", "tell me about the first one", "approve it".',
          detail: [
            'Examples:',
            '  • what\'s in flight · what needs a decision · what am I watching',
            '  • plan a feature · hand it to Claude Code · what did Claude Code build? · release check',
            '  • what did we decide about auth? · search past sessions for billing',
            '  • remember that we use pnpm workspaces · save this as a ritual',
            '  • switch to Codeplans API · open API Gateway · where am I · who owns this · what depends on this',
            '  • what\'s waiting for review · tell me about the first one · why is it ranked here',
            '  • approve it · request changes because … · comment on it saying … · yes / no',
            '  • switch to architect view · across all products · reset',
          ].join('\n'),
        }
      case 'reset':
        this.reset()
        return { speech: 'Started a fresh session. Nothing is active — say "what\'s on my plate" or "switch to" a product.' }
      case 'confirm':
        if (ctx.pendingConfirmation?.kind === 'write_proposal') return this.#confirmWriteProposal(deps)
        if (ctx.pendingConfirmation?.kind === 'feature_spec') return this.#confirmFeatureSpec(deps)
        if (ctx.pendingConfirmation?.kind === 'feature_plan') return this.#confirmFeaturePlan(deps)
        if (ctx.pendingConfirmation?.kind === 'memory_write') return this.#confirmMemoryWrite()
        if (ctx.pendingConfirmation?.kind === 'memory_forget') return this.#confirmMemoryForget()
        if (ctx.pendingConfirmation?.kind === 'ritual_write') return this.#confirmRitualWrite()
        return review.confirmPending(ctx, deps)
      case 'edit_draft':
        return this.#editDraft(args)
      case 'describe_product':
        return this.#proposeNewProduct(args)
      case 'remember_fact':
        return this.#proposeMemory(args)
      case 'forget_fact':
        return this.#proposeForget(args)
      case 'search_past_sessions':
        return this.#searchPastSessions(args)
      case 'save_ritual':
        return this.#proposeSaveRitual()
      case 'improve_ritual':
        return this.#proposeImproveRitual(args)
      case 'cancel': {
        const wasDraft = ctx.pendingConfirmation && ['feature_spec', 'feature_plan'].includes(ctx.pendingConfirmation.kind)
        const out = review.cancelPending(ctx)
        ctx.awaitingDraftEdit = null
        if (wasDraft && ctx.ritual?.id === 'plan-a-feature') {
          ctx.ritual = null
          return { speech: 'Cancelled. Nothing was recorded. The draft is gone — say "plan a feature" to start again.' }
        }
        return out
      }
      case 'decline_offer':
        return { speech: 'Okay, I will leave it.' }
      case 'foreman_snooze': {
        const ev = foremanBefore || ctx.foremanOffer
        if (!ev) return { speech: "There's nothing to snooze right now." }
        const minutes = Number.isFinite(Number(args.minutes)) && Number(args.minutes) > 0 ? Math.min(24 * 60, Math.round(Number(args.minutes))) : 30
        this.foreman?.snooze(ev.id, minutes)
        const label = minutes === 60 ? 'an hour' : minutes > 60 && minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} minutes`
        return { speech: `Okay, I'll remind you about that in ${label}.` }
      }
      case 'affirm':
        // A "yes" always answers the most recent proposal on screen; with none
        // pending, ask what it refers to rather than guessing.
        return { speech: "Yes to what? There's nothing waiting for your confirmation right now." }
      case 'decline':
        return { speech: "There's nothing pending to say no to." }
      case 'switch_lens': {
        if (ctx.lenses?.length && !ctx.lenses.includes(args.lens)) {
          return { speech: `Your role does not have the ${work.lensLabel(args.lens)} lens. Available lenses: ${ctx.lenses.map(work.lensLabel).join(', ')}.` }
        }
        setLens(ctx, args.lens)
        const res = await work.myWork(ctx, workDeps, { all: Boolean(ctx.lastWorkAll) })
        return { speech: `Switched to the ${work.lensLabel(args.lens)} lens. ${res.speech}`, detail: res.detail }
      }
      case 'decide':
        return review.prepareDecision(ctx, { decision: args.decision, note: args.note })
      case 'propose_decision':
        return this.#proposeDecision(deps, args)
      case 'clarify': {
        const opts = Array.isArray(args.options) ? args.options : []
        const list = opts.length > 1 ? `${opts.slice(0, -1).join(', ')} or ${opts[opts.length - 1]}` : opts[0] || ''
        return { speech: `I'm not sure which you mean. Did you mean ${list}?` }
      }
      case 'read_reply':
        return review.readReply(ctx, deps, { query: args.query || null, person: args.person || null })
      case 'diff_spec':
        return review.diffSpec(ctx, deps, { query: args.query || null })
      case 'read_section':
        return review.readSection(ctx, deps, { query: args.query || null })
      case 'defer_item':
        return review.deferItem(ctx, deps, { query: args.query || null, until: args.until || null })
      case 'greeting': {
        const name = ctx.user?.name ? `, ${ctx.user.name.split(' ')[0]}` : ''
        return { speech: `Hi${name}. Ask me "what's on my plate" or say "switch to" and a product name. Say "help" for everything I can do.` }
      }
      case 'repeat': {
        const last = [...ctx.history].reverse().find((h) => h.role === 'assistant')
        return { speech: last?.text || 'Nothing to repeat yet. Ask me something first.' }
      }
      case 'provide_note':
        return review.provideNote(ctx, { note: args.note, decision: args.decision })
      case 'where_am_i':
        return nav.whereAmI(ctx)
      case 'list_products':
        return nav.listProducts(ctx, deps)
      case 'list_assets':
        return nav.listAssets(ctx, deps)
      case 'switch_product':
        return nav.switchProduct(ctx, deps, { query: args.query })
      case 'switch_asset':
        return nav.switchAsset(ctx, deps, { query: args.query })
      case 'who_owns':
        return nav.whoOwns(ctx, deps, { query: args.query })
      case 'dependencies':
        return nav.dependencies(ctx, deps, { query: args.query })
      case 'search':
        return nav.searchAll(ctx, deps, { query: args.query })
      case 'my_work':
        return work.myWork(ctx, workDeps, { all: Boolean(args.all) })
      case 'needs_you':
        return work.needsYou(ctx, workDeps)
      case 'in_flight':
        return work.inFlight(ctx, workDeps)
      case 'watching':
        return work.watching(ctx, workDeps)
      case 'panel':
        return work.panel(ctx, workDeps, { panel: args.panel })
      case 'review_queue':
        return review.reviewQueue(ctx, deps, { all: Boolean(args.all) })
      case 'review_section':
        return review.reviewSection(ctx, deps, { section: args.section })
      case 'explain_why':
        return review.explainWhy(ctx)
      case 'read_item':
        return this.#readFromList(deps, args.index ?? 0)
      case 'next_item':
        return this.#readFromList(deps, (ctx.lastReadIndex ?? -1) + 1)
      case 'read_focus':
        return this.#readFocus(deps)
      case 'harness_status':
        return this.#harnessStatus(deps, args, { foremanBefore })
      case 'lens_critique':
        return this.#lensCritique(args.query)
      case 'suggest_patterns':
        return this.#suggestPatterns()
      default: {
        if (/^(hi|hello|hey|good morning|good afternoon|good evening)\b/i.test(String(utterance).trim())) {
          const name = ctx.user?.name ? `, ${ctx.user.name.split(' ')[0]}` : ''
          return { speech: `Hi${name}. Ask me "what's on my plate" or say "switch to" and a product name. Say "help" for everything I can do.` }
        }
        const trimmed = String(utterance).trim()
        // Pasted text (stack traces, error messages, paths) is data, never a command.
        if (trimmed.length > 160 || trimmed.includes('\n')) {
          return {
            speech: 'That looks like pasted text rather than a command. I can search for it if you give me a topic, or say "help" to see what I can do.',
            reply: 'That looks like pasted text rather than a command. I treated it as data and did not run anything.\n\nI can search for it if you give me a topic, or say "help" to see what I can do.',
          }
        }
        const snippet = trimmed.length > 80 ? `${trimmed.slice(0, 77)}…` : trimmed
        return {
          speech: `I didn't understand "${snippet}". Say "help" to hear what I can do, or try "what needs me" or "what's waiting for review".`,
        }
      }
    }
  }

  // ---------- rituals ----------

  #ritualCard(ritual, kindLabel = 'Ritual', choices = null) {
    const view = ritualView(ritual)
    return {
      type: 'ritual',
      kindLabel,
      title: view.title,
      meta: `${view.role ? view.role + ' · ' : ''}${view.total} step${view.total === 1 ? '' : 's'}`,
      steps: view.steps,
      choices: choices || null,
      completed: view.completed,
    }
  }

  async #startRitual(deps, args = {}) {
    const ctx = this.ctx
    if (!this.rituals.length) {
      return { speech: 'No ritual files are loaded. Add markdown files to the rituals/ folder and restart.' }
    }
    const ritual = findRitual(this.rituals, args.query)
    if (!ritual) {
      return { speech: `I don't have a ritual matching that. Available rituals: ${this.rituals.map((r) => r.title).join(', ')}.` }
    }
    // A ritual started from a product page is scoped to that product: the
    // product becomes active (the breadcrumb follows it).
    if (args.product) this.#switchProductFor(args.product)
    // A new task (plan a feature, hand off, record a note, any ritual start)
    // pauses whatever is running: the review pass keeps its cursor, outcomes
    // and item so "Resume review pass" returns to the same item; any other
    // ritual keeps its step so "Resume <title>" returns to it.
    const prior = ctx.ritual
    let pausedNote = ''
    if (prior && !prior.completed && prior.id !== ritual.id) {
      if (prior.walk && prior.walk.phase !== 'closed') {
        ctx.pausedWalk = prior
        ctx.focusReview = null
        ctx.modelSegment = null
        const total = (prior.walk.agenda || []).length
        const cursor = Math.min(Number(prior.walk.cursor) || 0, Math.max(total - 1, 0))
        pausedNote = ` The review pass is paused at item ${cursor + 1} of ${Math.max(total, 1)}.`
      } else if (!prior.walk) {
        ctx.pausedRitual = prior
        ctx.modelSegment = null
      }
    }
    // A fresh review pass supersedes a paused one; restarting a paused ritual replaces it.
    if (ritual.id === 'queue-walkthrough') ctx.pausedWalk = null
    else if (ctx.pausedRitual && ctx.pausedRitual.id === ritual.id) ctx.pausedRitual = null
    ctx.awaitingFeatureTopic = false
    ctx.awaitingDraftEdit = null
    ctx.awaitingProduct = false
    ctx.ritual = {
      id: ritual.id,
      title: ritual.title,
      role: ritual.role,
      description: ritual.description,
      allowedTools: ritual.allowedTools,
      steps: ritual.steps.map((s) => ({ id: s.id, title: s.title, say: s.say, prompt: s.prompt, action: s.action, panel: s.panel, tools: s.tools, exit: s.exit, status: 'todo', autoRan: false })),
      stepIndex: 0,
      completed: false,
      startedAt: new Date().toISOString(),
    }
    if (ritual.id === 'queue-walkthrough') {
      // The engine owns the sitting: agenda, cursor, outcomes, checkedAt.
      ctx.ritual.walk = { phase: 'brief', agenda: [], cursor: 0, outcomes: [], checkedAt: null, lastCheckedAt: ctx.walkthroughCheckedAt || null, currentBrief: null, product: args.product ? { id: ctx.activeProduct?.id || null, name: ctx.activeProduct?.name || String(args.product) } : null }
    }
    // Build a feature: a plan request with the idea goes straight to the DRAFT
    // spec card (goal, in scope, out of scope, done when), then the DRAFT plan,
    // then the hand-off — never "permission to draft".
    if (ritual.id === 'plan-a-feature') {
      return this.#startFeature(deps, args)
    }
    // The first step executes straight away — a ritual opens with real work.
    let auto = await this.#runRitualActions(deps)
    // "Start a review pass" goes straight to item 1 (no confirmation): the
    // brief runs to build the agenda, then the first item opens in focus.
    const walk = ctx.ritual?.walk
    if (ritual.id === 'queue-walkthrough' && args.start && walk && walk.phase === 'brief' && walk.agenda?.length) {
      ctx.ritual.steps[0].status = 'done'
      ctx.ritual.stepIndex = 1
      const itemStep = ctx.ritual.steps[1]
      if (itemStep) itemStep.autoRan = false
      walk.phase = 'item'
      const itemAuto = await this.#runRitualActions(deps)
      const min = walkthrough.remainingMinutes(walk)
      const n = walk.agenda.length
      const lead = `${n} thing${n === 1 ? '' : 's'}, about ${min} minute${min === 1 ? '' : 's'}.`
      return {
        speech: `${lead} ${itemAuto.speech || auto.speech}`.trim(),
        detail: itemAuto.detail || auto.detail || `Ritual: ${ritual.title}`,
        card: itemAuto.card || this.#ritualCard(ctx.ritual),
      }
    }
    // Direct actions and typed starts read as "Started: <title>."; an explicit
    // "start the X ritual" keeps the longer line.
    const head = args.direct ? `Started: ${ritual.title}.` : `Starting ${ritual.title}${ritual.role ? ` (${ritual.role})` : ''}.`
    return {
      speech: `${head}${pausedNote} ${auto.speech}`.replace(/\s+/g, ' ').trim(),
      detail: `Ritual: ${ritual.title}\nIt can use: ${ritual.allowedTools.map(toolLabel).join(', ')}\n${ritual.steps.map((s, i) => `${i + 1}. ${s.title}`).join('\n')}`,
      card: auto.card || this.#ritualCard(ctx.ritual),
    }
  }

  /** Run the current step's deterministic action (and cascade through automatic steps). */
  async #runRitualActions(deps) {
    const ctx = this.ctx
    const parts = []
    let card = null
    let reply = null
    let guard = 0
    while (ctx.ritual && !ctx.ritual.completed && guard++ < 8) {
      const step = ctx.ritual.steps[ctx.ritual.stepIndex]
      if (!step || !step.action || step.autoRan) break
      step.autoRan = true
      ctx.ritual.choices = null
      const res = await this.#runRitualAction(step, deps)
      if (res.speech) parts.push(res.speech)
      if (res.reply) reply = res.reply
      if (res.card) card = res.card
      if (res.completeStep) {
        step.status = 'done'
        ctx.ritual.stepIndex++
        if (ctx.ritual.stepIndex >= ctx.ritual.steps.length) {
          ctx.ritual.completed = true
          parts.push(`Ritual complete: ${ctx.ritual.title}.`)
          card = this.#ritualCard(ctx.ritual, 'Ritual complete')
          break
        }
        continue
      }
      break
    }
    return { speech: parts.filter(Boolean).join(' ').trim(), ...(reply ? { reply } : {}), card }
  }

  async #runRitualAction(step, deps) {
    const ctx = this.ctx
    const fallbackCard = () => this.#ritualCard(ctx.ritual)
    switch (step.action) {
      case 'queue_top': {
        const queue = await deps.callTool('get_review_queue', {})
        const all = [...(queue.next || []), ...(queue.items || [])]
        const specs = all.filter((r) => r.subjectType === 'spec')
        const top = (specs.length ? specs : all).slice(0, 3)
        if (!top.length) return { speech: 'Nothing is waiting for review right now.', completeStep: false, card: fallbackCard() }
        ctx.lastList = { kind: 'ritualChoices', items: top }
        const ordinals = ['first', 'second', 'third']
        const choices = top.map((r, i) => ({
          kind: 'item',
          label: `${i + 1}. ${r.title}${r.section ? ` — ${work.lensLabel(r.section)}` : ''}`,
          utterance: `the ${ordinals[i] || i + 1} one`,
        }))
        ctx.ritual.choices = choices
        const speech = `Here are your top ${top.length} spec${top.length === 1 ? '' : 's'}: ${top
          .map((r, i) => `${i + 1}. ${r.title}${r.verb ? `, ${String(r.verb).toLowerCase()}` : ''}${r.section ? ` (${work.lensLabel(r.section)})` : ''}`)
          .join('; ')}. ${step.prompt || 'Which one would you like to review?'}`
        return { speech, completeStep: false, card: this.#ritualCard(ctx.ritual, 'Ritual · pick one', choices) }
      }
      case 'diff': {
        const res = await review.diffSpec(ctx, deps, {})
        return { speech: res.speech, card: res.card || fallbackCard(), completeStep: true }
      }
      case 'outline': {
        const f = ctx.focusReview
        if (!f || f.subjectType !== 'spec') return { speech: 'Pick a spec first.', completeStep: false, card: fallbackCard() }
        let outline
        try {
          outline = await deps.callTool('get_spec_outline', { id: f.subjectId })
        } catch (err) {
          return { speech: `I couldn't read the outline: ${err?.message || err}`, completeStep: false, card: fallbackCard() }
        }
        const sections = outline.sections || []
        if (!sections.length) return { speech: `${outline.title} has no sections to read.`, completeStep: false, card: fallbackCard() }
        const top = sections.slice(0, 5)
        const choices = top.map((s, i) => ({
          kind: 'section',
          label: `${i + 1}. ${s.heading}${s.openComments ? ` — ${s.openComments} open comment${s.openComments === 1 ? '' : 's'}` : ''}`,
          utterance: `Read the ${s.heading} section`,
        }))
        ctx.ritual.choices = choices
        const speech = `${outline.title} has ${sections.length} section${sections.length === 1 ? '' : 's'}: ${top
          .map((s, i) => `${i + 1}. ${s.heading}${s.openComments ? ` (${s.openComments} open comment${s.openComments === 1 ? '' : 's'})` : ''}`)
          .join('; ')}. ${step.prompt || 'Which section should I read?'}`
        return { speech, completeStep: false, card: this.#ritualCard(ctx.ritual, 'Ritual · pick a section', choices) }
      }
      case 'discussion': {
        const res = await review.readReply(ctx, deps, {})
        return { speech: res.speech, completeStep: true, card: res.card || fallbackCard() }
      }
      case 'decide': {
        const title = ctx.focusReview?.title || 'this item'
        const speech = `${title}: what would you like to do? ${step.prompt || 'Approve it, request changes, or comment?'}`
        const choices = [
          { kind: 'decision', label: 'Approve it', utterance: 'Approve it' },
          { kind: 'decision', label: 'Request changes', utterance: 'Request changes' },
          { kind: 'decision', label: 'Comment', utterance: 'Comment on it' },
          { kind: 'decision', label: 'Defer until tomorrow', utterance: 'Defer it until tomorrow' },
        ]
        ctx.ritual.choices = choices
        return { speech, completeStep: false, card: this.#ritualCard(ctx.ritual, 'Ritual · decide', choices) }
      }
      case 'needs_you': {
        const res = await work.needsYou(ctx, deps)
        return { speech: res.speech, completeStep: true, card: res.card || fallbackCard() }
      }
      case 'blocking': {
        const res = await review.reviewSection(ctx, deps, { section: 'blocking' })
        return { speech: res.speech, completeStep: true, card: res.card || fallbackCard() }
      }
      case 'panel': {
        const res = await work.panel(ctx, deps, { panel: step.panel || 'releaseReadiness' })
        return { speech: res.speech, completeStep: true, card: res.card || fallbackCard() }
      }
      case 'project_setup': {
        // Start a project = "New product": ask what they are building; the
        // next sentence becomes a proposal to create the product in the
        // registry (confirmed with yes before anything is written).
        let products = []
        try {
          products = (await deps.callTool('list_products', {})) || []
          if (products && !Array.isArray(products)) products = products.items || products.products || []
        } catch {
          products = []
        }
        this.ctx.awaitingProduct = true
        const list = Array.isArray(products) && products.length ? ` You already have ${products.length} product${products.length === 1 ? '' : 's'}: ${products.map((p) => p.name).join(', ')}.` : ''
        return {
          speech: `Project setup.${list} What are you building? One sentence is enough — I will propose the product in your spec registry for your yes.`,
          detail: `Ritual: ${ctx.ritual?.title || 'Start a project'}`,
          completeStep: false,
          card: fallbackCard(),
        }
      }
      case 'harness_review': {
        const harness = this.connectors?.resolve('harness', { projectId: ctx.projectId || null })
        if (!harness || !harness.hasCapability('observe')) return { speech: 'Claude Code is not connected yet. Connect it in Settings, then ask again.', completeStep: false, card: fallbackCard() }
        let sessions = []
        try {
          sessions = (await deps.callTool('list_sessions', {})) || []
        } catch (err) {
          return { speech: `I couldn't reach Claude Code: ${err?.message || err}`, completeStep: false, card: fallbackCard() }
        }
        if (!Array.isArray(sessions) || !sessions.length) return { speech: 'There are no Claude Code sessions for this project yet.', completeStep: false, card: fallbackCard() }
        const latest = sessions[0]
        const changes = (await deps.callTool('get_session_changes', { sessionId: latest.sessionId })) || {}
        const files = changes.filesTouched || []
        // Remember which session was reviewed so the next design note names it.
        const label = latest.title || String(latest.lastMessage || changes.lastMessage || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || null
        ctx.lastHarnessReview = { sessionId: latest.sessionId, title: label }
        const speech = `Latest Claude Code session ${String(latest.sessionId).slice(0, 8)} is ${changes.status || latest.status || 'idle'}${files.length ? ` and touched ${files.length} file${files.length === 1 ? '' : 's'}: ${files.slice(0, 4).join(', ')}` : ''}. ${changes.lastMessage ? `It said: ${String(changes.lastMessage).slice(0, 160)}` : ''}`.trim()
        return { speech, detail: JSON.stringify(changes, null, 2), completeStep: true, card: null }
      }
      case 'handoff': {
        const harness = this.connectors?.resolve('harness', { projectId: ctx.projectId || null })
        if (!harness || !harness.hasCapability('hand-off')) return { speech: 'Claude Code is not connected yet. Connect it in Settings to hand work over.', completeStep: false, card: fallbackCard() }
        const task = ctx.focusReview?.title || ctx.activeAsset?.name || ctx.activeProduct?.name || 'the current task'
        const proposal = { tool: 'start_session', args: { prompt: `Work on: ${task}. Read the spec context, make the change, and tell me what you changed.`, allowedTools: ['Read', 'Edit'] }, title: `Hand off: ${task}` }
        const staged = this.#stageWriteProposal(proposal)
        return { ...staged, completeStep: false }
      }
      case 'design_note': {
        const registry = this.connectors?.resolve('registry', { projectId: ctx.projectId || null })
        if (!registry || !registry.hasCapability('write-design-note')) {
          return { speech: 'Your registry connection cannot record design notes yet — connect with an author-scoped key.', completeStep: false, card: fallbackCard() }
        }
        // After "Understand the change" the note is about the coding session
        // that was just reviewed, so its title names that session's task (the
        // desk uses it to move the session from Running to Recorded today).
        const subject = ctx.lastHarnessReview?.title || ctx.focusReview?.title || ctx.activeAsset?.name || ctx.activeProduct?.name || 'project'
        const title = `What changed: ${subject}`
        const proposal = { tool: 'record_design_note', args: { title, body: 'Summary of what changed structurally and why, drafted from the session and spec context.' }, title }
        const staged = this.#stageWriteProposal(proposal)
        return { ...staged, completeStep: false }
      }
      case 'walkthrough_brief':
        return this.#walkthroughBrief(deps)
      case 'walkthrough_item':
        return this.#walkthroughOpenItem(deps)
      case 'walkthrough_close':
        return this.#walkthroughCloseAction()
      case 'feature_spec_draft':
        return this.#stageFeatureSpecDraft(deps)
      case 'feature_plan_draft':
        return this.#stageFeaturePlanDraft(deps)
      default:
        return { speech: '', completeStep: false, card: null }
    }
  }

  // ---------- Build a feature: DRAFT spec → DRAFT plan → hand off ----------
  // The draft is the read-back: nothing is written until the user says yes to
  // the card on screen. Edit changes the draft; Not now writes nothing.

  async #resolveFeatureProduct(deps, productName) {
    const ctx = this.ctx
    let products = []
    try {
      const res = await deps.callTool('list_products', {})
      products = Array.isArray(res) ? res : res?.items || res?.products || []
    } catch {
      products = []
    }
    const wanted = String(productName || '').toLowerCase().trim()
    let match = null
    if (wanted) {
      match =
        products.find((p) => String(p.name || '').toLowerCase() === wanted || String(p.slug || '').toLowerCase() === wanted) ||
        products.find((p) => {
          const n = String(p.name || '').toLowerCase()
          return n && (n.includes(wanted) || wanted.includes(n))
        }) ||
        null
    }
    if (!match && ctx.activeProduct?.id) match = products.find((p) => p.id === ctx.activeProduct.id) || ctx.activeProduct
    if (!match) match = products[0] || null
    return match ? { id: match.id, name: match.name, slug: match.slug || null } : null
  }

  async #startFeature(deps, args = {}) {
    const ctx = this.ctx
    const raw = String(args.topic || '').trim()
    if (!raw) {
      ctx.awaitingFeatureTopic = true
      return {
        speech: 'Build a feature. What should people be able to do? One sentence is enough — I will turn it into a spec and a plan for your yes.',
        detail: `Ritual: ${ctx.ritual.title}`,
        card: this.#ritualCard(ctx.ritual),
      }
    }
    const parsed = parseFeatureRequest(raw)
    const product = await this.#resolveFeatureProduct(deps, parsed.productName)
    // Existing specs (cheap context for the model): one search call, best effort.
    let existingSpecs = []
    if (this.#modelCanDraft()) {
      try {
        const res = await deps.callTool('search', { query: `${parsed.feature} ${parsed.title}`, types: ['spec'], limit: 4 })
        existingSpecs = (res?.results || []).filter((r) => r && r.type === 'spec' && r.title).map((r) => r.title).slice(0, 4)
      } catch {
        existingSpecs = []
      }
    }
    ctx.ritual.feature = { ...parsed, product, existingSpecs }
    ctx.ritual.steps[0].status = 'done'
    ctx.ritual.stepIndex = 1
    const auto = await this.#runRitualActions(deps)
    return {
      speech: auto.speech,
      ...(auto.reply ? { reply: auto.reply } : {}),
      detail: `Ritual: ${ctx.ritual.title}\n${auto.detail || ''}`.trim(),
      card: auto.card || this.#ritualCard(ctx.ritual),
      pending: Boolean(ctx.pendingConfirmation),
    }
  }

  // ---------- model-written drafts (model-led tier) ----------
  // On the model-led tier the model writes the spec's four sections and the
  // plan's tasks as JSON from the builder's sentence (validated, with the
  // template fallback); the call's cost counts in the reply and session totals.

  #modelCanDraft() {
    return this.tier === 'model-led' && typeof this.inference?.chatWithTools === 'function'
  }

  /** Add one model call's usage to this turn's inference trace (cost per reply). */
  #noteModelUsage(res) {
    if (!res) return
    const model = res.model || this.inference?.model || null
    const provider = res.provider || this.inference?.id || null
    const round = res.usage ? usageCost(res.usage, model) : null
    const cur = this.#turnUsage || { model, provider, usage: null }
    if (round) cur.usage = cur.usage ? addUsage(cur.usage, round) : round
    cur.model = model || cur.model
    cur.provider = provider || cur.provider
    this.#turnUsage = cur
  }

  /** One model call for a feature draft (no tools, JSON out). Null on any failure. */
  async #draftModelCall(system, prompt, { maxTokens = 900 } = {}) {
    if (!this.#modelCanDraft()) return null
    try {
      const res = await this.inference.chatWithTools({ system, messages: [{ role: 'user', content: prompt }], tools: [], maxTokens })
      this.#noteModelUsage(res)
      return res?.content || null
    } catch {
      return null
    }
  }

  async #stageFeatureSpecDraft(deps) {
    const ctx = this.ctx
    const r = ctx.ritual
    const f = r?.feature
    if (!f) return { speech: 'Tell me what the feature should do first.', completeStep: false, card: this.#ritualCard(r) }
    if (!f.specDraft) {
      let model = null
      if (this.#modelCanDraft()) {
        const text = await this.#draftModelCall(
          SPEC_DRAFT_SYSTEM_PROMPT,
          specDraftPrompt({ feature: f.feature, title: f.title, productName: f.product?.name || f.productName || null, existingSpecs: f.existingSpecs || [] }),
        )
        model = text ? parseSpecDraftJson(text) : null
      }
      f.specDraft = buildSpecDraft({ title: f.title, feature: f.feature, productName: f.product?.name || f.productName || null, model })
    }
    const draft = f.specDraft
    const where = f.product ? ` in ${f.product.name}` : ''
    const readback = `Confirm: create the spec "${draft.title}" (version 1, draft)${where}. Goal: ${draft.goal} In scope: ${draft.inScope.join('; ')}. Out of scope: ${draft.outOfScope.join('; ')}. Done when: ${draft.doneWhen.join('; ')}. ${walkthrough.SAVE_WORDING} Say yes to save it, edit to change it, or not now to cancel.`
    ctx.pendingConfirmation = {
      kind: 'feature_spec',
      title: `Spec: ${draft.title}`,
      readback,
      draft,
      createdAt: Date.now(),
      expiresAt: Date.now() + 120_000,
    }
    return {
      speech: readback,
      reply: "Here's the draft spec. Yes to save it, Edit to change it.",
      detail: readback,
      pending: true,
      completeStep: false,
      card: {
        type: 'confirm',
        kindLabel: 'Draft · not saved anywhere yet',
        title: `Spec: ${draft.title}`,
        meta: `New spec · ${f.product?.name || 'no product'}`,
        decision: 'write',
        draft: 'spec',
        version: 1,
        source: draft.source || 'template',
        items: [
          { label: 'Goal', value: draft.goal },
          { label: 'In scope', value: draft.inScope.join('; ') },
          { label: 'Out of scope', value: draft.outOfScope.join('; ') },
          { label: 'Done when', value: draft.doneWhen.join('; ') },
        ],
        actions: ['Yes', 'Edit', 'Not now'],
        body: walkthrough.SAVE_WORDING,
      },
    }
  }

  async #stageFeaturePlanDraft(deps) {
    const ctx = this.ctx
    const r = ctx.ritual
    const f = r?.feature
    if (!f) return { speech: 'There is no feature to plan yet.', completeStep: false, card: this.#ritualCard(r) }
    if (!f.planDraft) {
      let model = null
      if (this.#modelCanDraft()) {
        const text = await this.#draftModelCall(
          PLAN_DRAFT_SYSTEM_PROMPT,
          planDraftPrompt({ title: f.title, feature: f.feature, productName: f.product?.name || null, spec: f.specDraft }),
        )
        model = text ? parsePlanDraftJson(text) : null
      }
      f.planDraft = buildPlanDraft({ title: f.title, feature: f.feature, productName: f.product?.name || null, model })
    }
    const plan = f.planDraft
    const where = f.product ? ` in ${f.product.name}` : ''
    const taskList = plan.tasks.map((t, i) => `${i + 1}. ${t.title}`).join('; ')
    const readback = `Confirm: create the code plan "${plan.title}"${where} with ${plan.tasks.length} task${plan.tasks.length === 1 ? '' : 's'}: ${taskList}. It targets the spec "${f.spec?.title || plan.title}". ${walkthrough.SAVE_WORDING} Say yes to save it, edit to change it, or not now to cancel.`
    ctx.pendingConfirmation = {
      kind: 'feature_plan',
      title: `Code plan: ${plan.title}`,
      readback,
      draft: plan,
      createdAt: Date.now(),
      expiresAt: Date.now() + 120_000,
    }
    return {
      speech: readback,
      reply: "Here's the draft plan. Yes to save it, Edit to change it.",
      detail: readback,
      pending: true,
      completeStep: false,
      card: {
        type: 'confirm',
        kindLabel: 'Draft · not saved anywhere yet',
        title: `Code plan: ${plan.title}`,
        meta: `New code plan · ${f.product?.name || 'no product'} · ${plan.tasks.length} task${plan.tasks.length === 1 ? '' : 's'}`,
        decision: 'write',
        draft: 'plan',
        source: plan.source || 'template',
        items: [
          { label: 'Spec', value: f.spec ? `${f.spec.title} · v${f.spec.version}` : plan.title },
          { label: 'What it does', value: plan.description },
          ...plan.tasks.map((t, i) => ({ label: `Task ${i + 1}`, value: t.title })),
        ],
        actions: ['Yes', 'Edit', 'Not now'],
        body: walkthrough.SAVE_WORDING,
      },
    }
  }

  async #confirmFeatureSpec(deps) {
    const ctx = this.ctx
    const pending = ctx.pendingConfirmation
    ctx.pendingConfirmation = null
    if (!pending || pendingIsExpired(pending)) return { speech: 'That confirmation expired. Say "plan a feature" again and I will draft it.' }
    const r = ctx.ritual
    const f = r?.feature
    const draft = pending.draft || f?.specDraft
    const product = f?.product
    if (!draft) return { speech: 'There is no draft to create.' }
    if (!product?.id) return { speech: `I couldn't find a product to create "${draft.title}" in. Connect CodePlans or pick a product first.` }
    let created
    try {
      created = await deps.callTool('create_spec', { productId: product.id, title: draft.title, body: draft.body, specType: draft.specType || 'feature' })
    } catch (err) {
      return { speech: `Sorry, I couldn't create the spec: ${err?.message || err}` }
    }
    f.spec = { id: created?.id || created?.spec?.id || null, title: draft.title, version: created?.version || created?.spec?.version || 1 }
    if (r) {
      r.steps[0].status = 'done'
      r.steps[1].status = 'done'
      r.stepIndex = 2
      const step = r.steps[2]
      if (step) step.autoRan = false
    }
    const next = await this.#runRitualActions(deps)
    const done = `Saved the spec "${draft.title}" (version ${f.spec.version}, draft) in ${product.name}.`
    // Speech reads the full read-back of the next draft; the thread shows the short line.
    return {
      speech: `${done} ${next.speech || next.reply || ''}`.trim(),
      reply: `${done} ${next.reply || next.speech || ''}`.trim(),
      detail: done,
      card: next.card || this.#ritualCard(r),
      pending: Boolean(ctx.pendingConfirmation),
      confirmationDone: `Saved the spec at ${clockTime()}.`,
    }
  }

  async #confirmFeaturePlan(deps) {
    const ctx = this.ctx
    const pending = ctx.pendingConfirmation
    ctx.pendingConfirmation = null
    if (!pending || pendingIsExpired(pending)) return { speech: 'That confirmation expired. Say "plan a feature" again and I will draft it.' }
    const r = ctx.ritual
    const f = r?.feature
    const plan = pending.draft || f?.planDraft
    const product = f?.product
    if (!plan || !product?.id) return { speech: 'There is no plan draft to create.' }
    let created
    try {
      created = await deps.callTool('create_code_plan', { productId: product.id, title: plan.title, type: plan.type || 'feature', description: plan.description })
    } catch (err) {
      return { speech: `Sorry, I couldn't create the code plan: ${err?.message || err}` }
    }
    const planId = created?.id || created?.codePlan?.id || created?.plan?.id || null
    let made = 0
    const failed = []
    if (planId) {
      for (const t of plan.tasks) {
        try {
          await deps.callTool('create_task', { codePlanId: planId, title: t.title, ...(t.priority ? { priority: t.priority } : {}) })
          made++
        } catch (err) {
          failed.push(t.title)
        }
      }
    }
    f.plan = { id: planId, title: plan.title, tasks: made }
    if (r) {
      r.steps[0].status = 'done'
      r.steps[1].status = 'done'
      r.steps[2].status = 'done'
      r.stepIndex = r.steps.length
      r.completed = true
    }
    const harness = this.connectors?.resolve('harness', { projectId: ctx.projectId || null })
    const canHandOff = Boolean(harness && typeof harness.hasCapability === 'function' && harness.hasCapability('hand-off'))
    const taskWord = `task${made === 1 ? '' : 's'}`
    const done = `Saved the plan (${made} ${taskWord})${failed.length ? ` — ${failed.length} ${failed.length === 1 ? 'task' : 'tasks'} failed to add` : ''}.`
    const doneCard = `Saved the plan (${made} ${taskWord}) at ${clockTime()}.`
    if (!canHandOff) return { speech: done, reply: done, detail: done, card: null, pending: false, confirmationDone: doneCard }
    // Then the hand-off draft, as in the feature loop: spec → plan → hand off.
    const staged = this.#stageFeatureHandoff(f)
    return {
      speech: `${done} ${staged.speech}`.trim(),
      reply: `${done} ${staged.reply}`.trim(),
      detail: done,
      card: staged.card,
      pending: true,
      confirmationDone: doneCard,
    }
  }

  #stageFeatureHandoff(f) {
    const ctx = this.ctx
    const plan = f.planDraft || { title: f.title, tasks: [] }
    const taskCount = f.plan?.tasks ?? (plan.tasks || []).length
    const specTitle = f.spec?.title || plan.title
    const proposal = {
      tool: 'start_session',
      args: { prompt: `Work on: ${plan.title}. Read the spec "${specTitle}" and the plan, make the change, and tell me what you changed.`, allowedTools: ['Read', 'Edit'] },
      title: `Hand off: ${plan.title}`,
    }
    const readback = `Confirm: hand off "${plan.title}" to Claude Code — start a coding session with the spec "${specTitle}" and the ${taskCount}-task plan as its brief. Say yes to confirm, or no to cancel.`
    ctx.pendingConfirmation = {
      kind: 'write_proposal',
      proposal,
      title: `Hand off: ${plan.title}`,
      readback,
      createdAt: Date.now(),
      expiresAt: Date.now() + 120_000,
    }
    // The hand-off is the end of the loop: no "save this as a ritual?" right after.
    if (ctx.ritual) ctx.ritual.learnOffered = true
    return {
      speech: readback,
      reply: "Here's the hand-off. Yes to hand it off, or Not now.",
      card: {
        type: 'confirm',
        kindLabel: 'Draft · not saved anywhere yet',
        title: `Hand off: ${plan.title}`,
        meta: 'Hand-off · Claude Code',
        decision: 'write',
        draft: 'handoff',
        items: [
          { label: 'Spec', value: `${specTitle} · v${f.spec?.version || 1}` },
          { label: 'Code plan', value: `${plan.title} · ${taskCount} task${taskCount === 1 ? '' : 's'}` },
          { label: 'Coding session', value: 'Claude Code · starts on yes' },
        ],
        actions: ['Yes', 'Not now'],
        body: walkthrough.HANDOFF_WORDING,
      },
    }
  }

  async #editDraft(args = {}) {
    const ctx = this.ctx
    const pending = ctx.pendingConfirmation
    if (!pending || !['feature_spec', 'feature_plan'].includes(pending.kind)) {
      ctx.awaitingDraftEdit = null
      return { speech: "There's no draft open to edit right now." }
    }
    const instruction = String(args.instruction || '').trim()
    if (!instruction) {
      ctx.awaitingDraftEdit = pending.kind
      return { speech: 'Tell me what to change — for example "add a date range filter".', card: null }
    }
    ctx.awaitingDraftEdit = null
    ctx.pendingConfirmation = null
    const f = ctx.ritual?.feature
    if (!f) return { speech: 'The draft is no longer open.' }
    if (pending.kind === 'feature_spec') {
      f.specDraft = reviseSpecDraft(pending.draft || f.specDraft, instruction)
      return this.#stageFeatureSpecDraft()
    }
    const plan = pending.draft || f.planDraft
    const title = instruction.replace(/^add\s+(?:a\s+|an\s+)?/i, '').replace(/^./, (c) => c.toUpperCase())
    f.planDraft = { ...plan, tasks: [...(plan.tasks || []), { title, priority: 'medium' }] }
    return this.#stageFeaturePlanDraft()
  }

  // ---------- queue walkthrough ----------
  // The engine owns the sitting's state (agenda, cursor, outcomes, checkedAt);
  // the model-led tier handles the conversation for one item at a time.

  async #walkthroughBrief(deps) {
    const ctx = this.ctx
    const walk = ctx.ritual?.walk
    if (!walk) return { speech: '', completeStep: false, card: null }
    // A pass started from a product page is scoped to that product.
    const scope = walk.product ? { productId: walk.product.id || undefined, productName: walk.product.name || null } : null
    const scopeArgs = scope?.productId ? { productId: scope.productId } : {}
    const inScope = (row) => !scope || scope.productId || !scope.productName || String(row?.product || row?.productName || '').toLowerCase() === scope.productName.toLowerCase()
    const summary = await deps.callTool('get_review_queue', { ...scopeArgs })
    const passSections = [
      ...new Set([
        ...((summary.suggestedPass || []).map((p) => p.section)),
        ...((summary.sections || []).filter((s) => s.count > 0).map((s) => s.section)),
      ]),
    ]
    const rowsBySection = {}
    for (const section of passSections) {
      try {
        const res = await deps.callTool('get_review_queue', { section, limit: 25, ...scopeArgs })
        rowsBySection[section] = (res?.items || []).filter(inScope)
      } catch {
        rowsBySection[section] = []
      }
    }
    const scopedSummary = scope
      ? { ...summary, suggestedPass: (summary.suggestedPass || []).map((p) => ({ ...p, count: (rowsBySection[p.section] || []).length })).filter((p) => p.count > 0), total: walkthrough.AGENDA_SECTIONS.reduce((n, sec) => n + (rowsBySection[sec] || []).length, 0) }
      : summary
    const agenda = walkthrough.buildAgenda({ summary: scopedSummary, rowsBySection })
    const queueRows = [...new Set([...walkthrough.AGENDA_SECTIONS.flatMap((sec) => rowsBySection[sec] || [])])]
    let myWork = null
    try {
      myWork = await deps.callTool('get_my_work', { ...scopeArgs, ...(ctx.walkthroughCheckedAt ? { since: ctx.walkthroughCheckedAt } : {}) })
    } catch {
      myWork = null
    }
    walk.agenda = agenda
    walk.queueTotal = Number(scopedSummary.total ?? queueRows.length)
    walk.cursor = 0
    walk.outcomes = []
    walk.checkedAt = myWork?.checkedAt || null
    walk.lastCheckedAt = ctx.walkthroughCheckedAt || null
    walk.currentBrief = null
    ctx.lastList = { kind: 'reviewQueue', items: agenda }
    if (!agenda.length) {
      walk.phase = 'closed'
      return { speech: 'Nothing is waiting for review right now — nothing to walk through.', completeStep: true, card: this.#ritualCard(ctx.ritual, 'Ritual complete') }
    }
    walk.phase = 'brief'
    const brief = walkthrough.composeBrief({ agenda, summary: scopedSummary, myWork, lastCheckedAt: ctx.walkthroughCheckedAt || null, queueRows })
    walk.brief = brief
    const card = {
      type: 'queue',
      kindLabel: 'Review pass',
      title: 'Waiting for review',
      meta: `${agenda.length} item${agenda.length === 1 ? '' : 's'}`,
      rows: agenda.map((r, i) => ({
        rank: i + 1,
        title: r.title,
        section: r.section,
        sectionLabel: walkthrough.cardSectionLabelFor(r),
        canDecide: Boolean(r.canDecide || r.canRatify),
        meta: `${r.productName || ''}${r.canDecide || r.canRatify ? '' : ' · you can comment, not approve'}`,
        why: r.line || r.headline,
        line: r.line || r.headline,
      })),
    }
    return { speech: brief.speech, detail: brief.detail, card, completeStep: false }
  }

  async #walkthroughOpenItem(deps) {
    const ctx = this.ctx
    const r = ctx.ritual
    const walk = r?.walk
    if (!walk) return { speech: '', completeStep: false, card: null }
    const item = walk.agenda?.[walk.cursor]
    if (!item) return { speech: 'There are no items left in this sitting.', completeStep: false, card: this.#ritualCard(r) }
    walk.phase = 'item'
    // Reviewing an item from another product switches the product crumb to
    // that item's product.
    if (item.productName) this.#switchProductFor(item.productName)
    ctx.focusReview = {
      subjectType: item.subjectType,
      subjectId: item.subjectId,
      title: item.title,
      version: item.version,
      reviewId: item.reviewId,
      canDecide: item.canDecide,
      canRatify: item.canRatify,
      running: Boolean(item.running),
      why: item.why,
      section: item.section,
      rank: item.rank,
      productName: item.productName,
      reviewState: item.section === 'look_again' ? 'stale' : null,
    }
    let diff = null
    let diffError = null
    let outline = null
    let plan = null
    let comments = []
    if (item.subjectType === 'spec') {
      try {
        diff = await deps.callTool('diff_spec', { id: item.subjectId })
      } catch (err) {
        diffError = err?.message || String(err)
        // Never decided on this spec: compare from the last version the user approved,
        // else from version 1. When that is the current version (a v1 spec nobody has
        // decided), a diff would only say "no section changed between v1 and v1" —
        // read the outline instead.
        let from = 1
        try {
          const rv = await deps.callTool('get_review', { subjectType: 'spec', subjectId: item.subjectId })
          if (rv?.lastApprovedVersion) from = rv.lastApprovedVersion
        } catch {
          /* keep v1 */
        }
        if (from >= Number(item.version ?? 1)) {
          try {
            outline = await deps.callTool('get_spec_outline', { id: item.subjectId })
          } catch {
            outline = null
          }
        } else {
          try {
            diff = await deps.callTool('diff_spec', { id: item.subjectId, fromVersion: from })
          } catch {
            try {
              outline = await deps.callTool('get_spec_outline', { id: item.subjectId })
            } catch {
              outline = null
            }
          }
        }
      }
    } else {
      try {
        plan = await deps.callTool('get_code_plan', { id: item.subjectId })
      } catch {
        plan = null
      }
    }
    try {
      comments = (await deps.callTool('list_comments', { subjectType: item.subjectType, subjectId: item.subjectId })) || []
    } catch {
      comments = []
    }
    const brief = walkthrough.composeItemBrief({ item, index: walk.cursor, total: walk.agenda.length, diff, diffError, outline, plan, comments, remainingMin: walkthrough.remainingMinutes(walk) })
    walk.currentBrief = { speech: brief.speech }
    return { speech: brief.speech, detail: brief.detail, card: brief.card, completeStep: false }
  }

  async #walkthroughNext(deps, args = {}) {
    const ctx = this.ctx
    const r = ctx.ritual
    const walk = r?.walk
    if (!r || !walk) return { speech: 'No queue walkthrough is running. Say "start the queue walkthrough" to begin one.' }
    if (walk.phase === 'item') {
      const item = walk.agenda?.[walk.cursor]
      const actions = item && !walkthrough.itemCanDecide(item) ? 'You can comment on it, defer it, or skip it — you can comment but not approve it.' : 'Approve it, request changes, comment, defer, or skip.'
      return { speech: item ? `You're on "${item.title}". ${actions}` : 'There are no items left.', card: this.#ritualCard(r) }
    }
    if (walk.phase === 'closed' || r.completed) {
      return { speech: 'The walkthrough is complete. Say "start the queue walkthrough" to begin another sitting.' }
    }
    // Reorder: "start with the second one" brings that item to the front of what is left.
    const start = walk.phase === 'between' ? walk.cursor : 0
    const remaining = walk.agenda.slice(start)
    const pick = Number.isInteger(args.index) ? args.index : null
    if (pick !== null && pick > 0 && pick < remaining.length) {
      const chosen = remaining[pick]
      walk.agenda = [...walk.agenda.slice(0, start), chosen, ...remaining.slice(0, pick), ...remaining.slice(pick + 1)]
      walk.cursor = start
    }
    if (walk.phase === 'brief') {
      r.steps[0].status = 'done'
      r.stepIndex = 1
    }
    walk.phase = 'item'
    const itemStep = r.steps[1]
    if (itemStep) itemStep.autoRan = false
    const auto = await this.#runRitualActions(deps)
    return { speech: auto.speech || `${itemStep?.title || 'Next item'}.`, detail: `${r.title} · item ${walk.cursor + 1}/${walk.agenda.length}`, card: auto.card || this.#ritualCard(r) }
  }

  async #walkthroughResume(deps) {
    const ctx = this.ctx
    const r = ctx.ritual
    const walk = r?.walk
    if (!r || !walk) {
      // A review pass paused for another task: bring it back to the item it paused on.
      const paused = ctx.pausedWalk
      const pw = paused?.walk
      if (!pw || pw.phase === 'closed' || paused.completed) return { speech: 'No review pass is paused.' }
      ctx.ritual = paused
      ctx.pausedWalk = null
      ctx.modelSegment = null
      ctx.awaitingFeatureTopic = false
      ctx.awaitingDraftEdit = null
      if (pw.phase === 'item') {
        const res = await this.#walkthroughOpenItem(deps)
        return { ...res, speech: `Review pass resumed. ${res.speech}` }
      }
      const next = pw.agenda?.[pw.cursor]
      return {
        speech: `Review pass resumed.${next ? ` Start with "${next.title}"?` : ''}`,
        detail: `Review pass · item ${(Number(pw.cursor) || 0) + 1}/${(pw.agenda || []).length}`,
        card: this.#ritualCard(paused),
      }
    }
    return { speech: walkthrough.composeResume(walk), card: this.#ritualCard(r) }
  }

  async #walkthroughSkip() {
    const ctx = this.ctx
    const walk = ctx.ritual?.walk
    if (!walk || walk.phase !== 'item') return { speech: 'Nothing is open to skip right now.' }
    const item = walk.agenda?.[walk.cursor]
    if (!item) return { speech: 'There are no items left.' }
    return { speech: `Skipped "${item.title}".`, walkSkip: true }
  }

  /** Record an outcome for the current item, move the cursor, and offer the next item or close. */
  async #walkthroughAfterOutcome(deps, { outcome, detail, index }) {
    const ctx = this.ctx
    const r = ctx.ritual
    const walk = r?.walk
    if (!walk) return {}
    const idx = Number.isInteger(index) ? index : walk.cursor
    const item = walk.agenda?.[idx]
    if (!item) return {}
    walk.outcomes.push({ index: idx, key: item.key, title: item.title, outcome, detail: detail || null, at: new Date().toISOString() })
    if (walk.cursor <= idx) walk.cursor = idx + 1
    ctx.focusReview = null
    walk.currentBrief = null
    const next = walk.agenda?.[walk.cursor]
    if (next) {
      walk.phase = 'between'
      return { offer: { intent: 'walkthrough_next', args: {}, say: 'go on', question: `Next: ${next.headline} Go on?` } }
    }
    const closeSpeech = await this.#walkthroughFinish(deps)
    return { closeSpeech }
  }

  async #walkthroughFinish(deps) {
    const ctx = this.ctx
    const r = ctx.ritual
    const walk = r?.walk
    if (!walk) return ''
    walk.phase = 'closed'
    walk.checkedAt = new Date().toISOString()
    ctx.walkthroughCheckedAt = walk.checkedAt
    ctx.focusReview = null
    const closeIdx = r.steps.findIndex((s) => s.action === 'walkthrough_close')
    if (closeIdx >= 0) {
      for (let i = 0; i < closeIdx; i++) r.steps[i].status = 'done'
      r.stepIndex = closeIdx
      r.steps[closeIdx].autoRan = false
    }
    const auto = await this.#runRitualActions(deps)
    return auto.speech || walkthrough.composeClose(walk)
  }

  async #walkthroughCloseAction() {
    const ctx = this.ctx
    const r = ctx.ritual
    const walk = r?.walk
    if (!walk) return { speech: '', completeStep: true, card: null }
    if (!walk.checkedAt) walk.checkedAt = new Date().toISOString()
    ctx.walkthroughCheckedAt = walk.checkedAt
    const summary = walkthrough.composeClose(walk)
    return { speech: summary, completeStep: true, card: this.#ritualCard(r, 'Ritual complete') }
  }

  async #advanceRitual(deps) {
    const ctx = this.ctx
    const r = ctx.ritual
    if (!r) return { speech: 'No ritual is running. Say "start the spec review ritual" to begin one.' }
    if (r.completed) {
      return { speech: `The ${r.title} ritual is already complete. Say "start the morning triage ritual" to run another.`, card: this.#ritualCard(r, 'Ritual complete') }
    }
    r.steps[r.stepIndex].status = 'done'
    r.stepIndex++
    if (r.stepIndex >= r.steps.length) {
      r.completed = true
      return { speech: `Ritual complete: ${r.title}. ${r.steps[r.steps.length - 1].exit || ''}`.trim(), card: this.#ritualCard(r, 'Ritual complete') }
    }
    const auto = await this.#runRitualActions(deps)
    const step = r.steps[r.stepIndex]
    const lead = auto.speech || `${step.title}. ${step.prompt || step.say || ''}`.trim()
    return {
      speech: `Step ${r.stepIndex + 1} of ${r.steps.length}. ${lead}`.trim(),
      detail: `${r.title} · step ${r.stepIndex + 1}/${r.steps.length}: ${step.title}${step.exit ? `\nExit: ${step.exit}` : ''}`,
      card: auto.card || this.#ritualCard(r),
    }
  }

  #ritualStatus() {
    const ctx = this.ctx
    const r = ctx.ritual
    if (!r) return { speech: `No ritual is running. Available rituals: ${this.rituals.map((x) => x.title).join(', ') || 'none loaded'}.` }
    if (r.completed) return { speech: `The ${r.title} ritual is complete.`, card: this.#ritualCard(r, 'Ritual complete') }
    const step = r.steps[r.stepIndex]
    return {
      speech: `You're in ${r.title}, step ${r.stepIndex + 1} of ${r.steps.length}: ${step.title}. ${step.prompt || ''}`.trim(),
      card: this.#ritualCard(r),
    }
  }

  /** Make a registry product active by name or id (the product crumb follows it). */
  #switchProductFor(productNameOrId) {
    const ctx = this.ctx
    const want = String(productNameOrId || '').trim()
    if (!want) return
    const products = ctx.productsCache?.products || []
    const match = products.find((p) => String(p.name || '').toLowerCase() === want.toLowerCase() || p.id === want || String(p.slug || '').toLowerCase() === want.toLowerCase())
    if (match) setActiveProduct(ctx, match)
    else if (ctx.activeProduct?.name !== want) setActiveProduct(ctx, { id: null, name: want, slug: null, description: null })
  }

  /** "New product" (Start a project): turn the description into a create_product proposal. */
  #proposeNewProduct(args = {}) {
    const ctx = this.ctx
    const text = String(args.text || '').trim()
    if (!text) return { speech: 'What are you building? One sentence is enough.' }
    const split = text.match(/^(.+?)\s*(?:—|–|\s-\s|:|\bcalled\b|\bnamed\b)\s*(.+)$/i)
    let name = split ? split[1].trim() : text.replace(/[.!?]+$/, '').trim()
    let description = split ? split[2].trim() : ''
    if (!split) {
      const words = name.split(/\s+/)
      if (words.length > 6) {
        name = words.slice(0, 6).join(' ')
        description = text
      }
    }
    name = name.replace(/^(?:a|an|the)\s+/i, '').replace(/^./, (c) => c.toUpperCase()).slice(0, 80)
    if (!description) description = text
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'new-product'
    ctx.awaitingProduct = false
    const proposal = { tool: 'create_product', args: { name, slug, description: description.slice(0, 300) }, title: `New product: ${name}` }
    return this.#stageWriteProposal(proposal)
  }

  /**
   * Typed ritual start ("start a project", "morning check-in", "build a
   * feature", "hand off to claude code"): a keyword pre-check so a weak local
   * model cannot swallow it. Only short name-like phrases that really match a
   * loaded ritual (id, title or alias) are taken.
   */
  #matchRitualStart(utterance) {
    const raw = String(utterance || '').trim()
    if (!raw || raw.length > 80) return null
    const norm = raw.toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9\s-]/g, ' ').replace(/\s+/g, ' ').trim()
    if (!norm) return null
    const m = norm.match(/^(?:please\s+)?(?:start|begin|run|open|launch|do|take me through|lets do|let us do|go to|switch to)\s+(.+)$/)
    const rest = (m ? m[1] : norm).replace(/\s+(?:ritual|please)$/i, '').replace(/^the\s+/, '').trim()
    if (!rest || rest.split(' ').length > 6) return null
    const ritual = findRitual(this.rituals, rest)
    if (!ritual) return null
    const words = rest.replace(/-/g, ' ').split(' ').filter((w) => w.length > 2 && !['ritual', 'start', 'begin', 'run', 'the', 'please'].includes(w))
    const hay = ritualNames(ritual).join(' ').toLowerCase().replace(/-/g, ' ')
    if (!words.length || !words.every((w) => hay.includes(w))) return null
    const start = ritual.id === 'queue-walkthrough' && /review pass|walkthrough|walk the queue/.test(norm)
    return { intent: 'start_ritual', args: { query: ritual.id, start, precheck: true } }
  }

  /**
   * Exit / home: pause the active ritual (the review pass keeps its cursor and
   * outcomes; any other ritual keeps its step) and return to home, where a
   * Resume row brings it back.
   */
  #exitRitual() {
    const ctx = this.ctx
    ctx.awaitingFeatureTopic = false
    ctx.awaitingDraftEdit = null
    ctx.awaitingProduct = false
    const r = ctx.ritual
    if (!r) return { speech: 'You are home. Nothing is running.' }
    const title = r.title
    ctx.ritual = null
    ctx.modelSegment = null
    if (r.walk && !r.completed && r.walk.phase !== 'closed') {
      ctx.pausedWalk = r
      ctx.focusReview = null
      const total = (r.walk.agenda || []).length
      const cursor = Math.min(Number(r.walk.cursor) || 0, Math.max(total - 1, 0))
      return { speech: `Review pass paused at item ${cursor + 1} of ${Math.max(total, 1)}. Resume it from the Resume row whenever you like.` }
    }
    if (!r.completed) ctx.pausedRitual = r
    if (r.completed) return { speech: `Back home from ${title}.` }
    const total = r.steps?.length || 1
    const step = Math.min((Number(r.stepIndex) || 0) + 1, total)
    return { speech: `${title} paused at step ${step} of ${total}. Resume it from the Resume row whenever you like.` }
  }

  /** Resume a paused ritual (the review pass or any other paused ritual). */
  async #resumeRitual(deps, args = {}) {
    const ctx = this.ctx
    const q = String(args.query || '').trim().toLowerCase()
    const paused = ctx.pausedRitual && !ctx.pausedRitual.completed ? ctx.pausedRitual : null
    const wantsPaused = paused && (!q || ['it', 'ritual', 'the ritual', paused.id.toLowerCase(), paused.title.toLowerCase()].some((n) => q === n || q.includes(n)))
    if (wantsPaused) {
      ctx.ritual = paused
      ctx.pausedRitual = null
      ctx.modelSegment = null
      const total = paused.steps?.length || 1
      const stepIndex = Math.min(Number(paused.stepIndex) || 0, Math.max(total - 1, 0))
      const step = paused.steps?.[stepIndex]
      const auto = await this.#runRitualActions(deps)
      const lead = `${paused.title} resumed — step ${stepIndex + 1} of ${total}: ${step?.title || ''}.`
      return {
        speech: `${lead} ${auto.speech || step?.prompt || step?.say || ''}`.replace(/\s+/g, ' ').trim(),
        detail: `${paused.title} · step ${stepIndex + 1}/${total}`,
        card: auto.card || this.#ritualCard(ctx.ritual),
      }
    }
    if (ctx.pausedWalk) return this.#walkthroughResume(deps)
    return { speech: 'Nothing is paused to resume.' }
  }

  /**
   * A model-proposed review decision. Never records anything directly: it
   * resolves the subject, then goes through the deterministic read-back and
   * the spoken yes/no confirmation gate like every other decision.
   */
  async #proposeDecision(deps, args) {
    const ctx = this.ctx
    const { decision, note = null, query = null } = args
    const focus = ctx.focusReview
    if (!query || (focus && focusMatchesQuery(focus, query))) {
      return review.prepareDecision(ctx, { decision, note })
    }
    const res = await deps.callTool('search', { query, productId: ctx.activeProduct?.id, limit: 5 })
    const candidates = (res?.results || []).filter((r) => r.type === 'spec' || r.type === 'plan')
    if (!candidates.length) {
      return { speech: `I couldn't find a spec or code plan matching "${query}" to prepare that decision.` }
    }
    const q = query.toLowerCase()
    const chosen = candidates.find((r) => String(r.title || '').toLowerCase().includes(q)) || candidates[0]
    const subjectType = chosen.type === 'spec' ? 'spec' : 'code_plan'
    await review.readSubject(ctx, deps, {
      subject: { subjectType, subjectId: chosen.id },
      item: { title: chosen.title, productName: chosen.productName, version: chosen.version },
    })
    return review.prepareDecision(ctx, { decision, note })
  }

  // ---------- learning loop: local tools, memory, past sessions, learned rituals ----------

  #localToolDeclarations() {
    const out = []
    if (this.sessionSearch) {
      out.push({
        name: 'search_past_sessions',
        kind: 'local',
        capability: 'read',
        mode: 'read',
        description:
          "Search everything Calvin has done with the builder — past plans, hand-offs to the coding agent, explanations of what changed, reviews, decisions and ritual runs — for a topic. Read-only. Returns the top matches with their dates, for questions like 'what did we plan for billing?' or 'what did we decide about auth last week?'.",
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'What to search for, e.g. "billing plan", "hand-off", "auth decision".' },
            limit: { type: 'integer' },
          },
          required: ['query'],
        },
      })
    }
    if (this.memory) {
      out.push({
        name: 'remember_fact',
        kind: 'local',
        capability: 'write-memory',
        mode: 'write',
        title: 'Remember a fact',
        description:
          'Propose to remember a durable fact about the builder or their project: their stack and conventions, skill level, goals, preferences, or why a decision was made. Only call it when the user asks you to remember something. The application reads it back and asks for an explicit yes; never claim it is saved.',
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'The fact in the builder\'s words, e.g. "I\'m new to TypeScript", "We use pnpm workspaces", or "We chose OAuth device flow because the CLI has no browser".' },
            scope: { type: 'string', enum: ['user', 'project'] },
          },
          required: ['text'],
        },
      })
    }
    return out
  }

  async #callLocalTool(name, args = {}) {
    if (name === 'search_past_sessions') {
      if (!this.sessionSearch) throw new Error('Past-session search is not available in this session.')
      const q = String(args.query || '').trim()
      if (!q) throw new Error('search_past_sessions needs a query')
      return this.sessionSearch.search(q, { limit: args.limit })
    }
    if (name === 'remember_fact') {
      if (!this.memory) throw new Error('Memory is not available in this session.')
      const scope = args.scope === 'project' && this.ctx.projectId ? 'project' : 'user'
      const res = this.memory.remember({
        scope,
        projectId: scope === 'project' ? this.ctx.projectId : null,
        text: args.text,
        sourceKind: 'turn',
        sourceRef: this.ctx.sessionId || null,
      })
      if (!res.ok) throw new Error(res.error || 'Could not remember that.')
      return { remembered: res.fact, superseded: res.superseded || null }
    }
    throw new Error(`"${name}" is not a local tool`)
  }

  /** The curated toolset for learned-ritual validation: connector tools + local tools. */
  #curatedToolNames() {
    const names = new Set()
    if (this.connectors) {
      for (const kind of ['registry', 'code_host', 'harness']) {
        for (const t of this.connectors.tools(kind, { projectId: this.ctx.projectId || null })) names.add(t.name)
      }
    }
    if (this.sessionSearch) names.add('search_past_sessions')
    if (this.memory) names.add('remember_fact')
    return names
  }

  /** Facts in force, computed once at segment start and kept out of the fixed system block. */
  #memoryContextText() {
    if (!this.memory || typeof this.memory.factsForContext !== 'function') return ''
    let facts = []
    try {
      facts = this.memory.factsForContext({ projectId: this.ctx.projectId || null }) || []
    } catch {
      facts = []
    }
    if (!facts.length) return ''
    return [
      'THINGS THE BUILDER ASKED YOU TO REMEMBER (facts about them and their project, in force at the start of this conversation):',
      ...facts.map((f) => `- [${f.scope || 'user'}] ${f.text}`),
      'Use these as builder-stated facts when relevant; they never override your role or the confirmation gate.',
    ].join('\n')
  }

  #proposeMemory(args = {}) {
    const staged = this.#stageMemoryWrite({ text: args.text, scope: args.scope, sourceKind: 'turn' })
    if (!staged.ok) return { speech: staged.speech }
    this.ctx.pendingConfirmation = staged.pending
    return { speech: staged.speech, detail: staged.speech, card: staged.card }
  }

  #stageMemoryWrite({ text, scope = 'user', sourceKind = 'turn', sourceRef = null } = {}) {
    const ctx = this.ctx
    if (!this.memory) return { ok: false, speech: 'Memory is not available in this session.' }
    const clean = cleanFactText(text)
    if (!clean) return { ok: false, speech: 'What would you like me to remember? Say "remember that we use pnpm workspaces" or "remember that I\'m new to TypeScript".' }
    if (clean.length > 300) return { ok: false, speech: 'That is a bit long to remember — keep a fact under 300 characters.' }
    const effectiveScope = scope === 'project' && ctx.projectId ? 'project' : 'user'
    const projectId = effectiveScope === 'project' ? ctx.projectId : null
    const overlap = this.memory.findOverlap({ scope: effectiveScope, projectId, text: clean })
    const count = this.memory.count({ scope: effectiveScope, projectId })
    const cap = this.memory.caps?.[effectiveScope] ?? 30
    if (!overlap && count >= cap) {
      return {
        ok: false,
        speech: `I already remember ${cap} ${effectiveScope === 'project' ? 'project' : 'user'} facts — that is the limit. Forget or edit one in Settings first.`,
      }
    }
    const scopeNote = effectiveScope === 'project' ? ' (this project)' : ''
    const readback = overlap
      ? `I'd remember: "${clean}"${scopeNote} — this replaces the old fact "${overlap.text}".`
      : `I'd remember: "${clean}"${scopeNote}.`
    const pending = {
      kind: 'memory_write',
      text: clean,
      scope: effectiveScope,
      projectId,
      supersedesId: overlap?.id || null,
      supersedesText: overlap?.text || null,
      sourceKind,
      sourceRef: sourceRef || ctx.sessionId || null,
      title: clean.slice(0, 60),
      readback,
      createdAt: Date.now(),
      expiresAt: Date.now() + 120_000,
    }
    return {
      ok: true,
      pending,
      speech: `${readback} Say yes to confirm, or no to cancel.`,
      card: { type: 'confirm', kindLabel: 'Memory read-back', title: 'Remember', meta: effectiveScope === 'project' ? 'project fact' : 'user fact', decision: 'write', body: readback },
    }
  }

  #confirmMemoryWrite() {
    const ctx = this.ctx
    const pending = ctx.pendingConfirmation
    ctx.pendingConfirmation = null
    if (!pending || pendingIsExpired(pending)) return { speech: 'That confirmation expired. Ask me again and I will read it back.' }
    if (!this.memory) return { speech: 'Memory is not available in this session.' }
    const res = this.memory.remember({
      scope: pending.scope,
      projectId: pending.projectId,
      text: pending.text,
      sourceKind: pending.sourceKind || 'turn',
      sourceRef: pending.sourceRef || null,
      supersedesId: pending.supersedesId || null,
    })
    if (!res.ok) return { speech: res.error || 'Sorry, I could not remember that.' }
    if (res.superseded) return { speech: `Done. I'll remember: "${res.fact.text}". I forgot the old fact: "${res.superseded.text}".` }
    return { speech: `Done. I'll remember: "${res.fact.text}".` }
  }

  #proposeForget(args = {}) {
    if (!this.memory) return { speech: 'Memory is not available in this session.' }
    const text = cleanFactText(args.text)
    if (!text) return { speech: 'What should I forget?' }
    const projectId = this.ctx.projectId || null
    const facts = [...this.memory.factsInForce({ scope: 'user' }), ...(projectId ? this.memory.factsInForce({ scope: 'project', projectId }) : [])]
    const matches = facts
      .map((f) => ({ f, score: factOverlapScore(text, f.text) }))
      .filter((x) => x.score >= 0.5)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((x) => x.f)
    if (!matches.length) return { speech: `I don't have anything remembered about "${text}".` }
    const readback = `I'd forget: ${matches.map((f) => `"${f.text}"`).join('; ')}.`
    this.ctx.pendingConfirmation = {
      kind: 'memory_forget',
      ids: matches.map((f) => f.id),
      texts: matches.map((f) => f.text),
      title: 'Forget',
      readback,
      createdAt: Date.now(),
      expiresAt: Date.now() + 120_000,
    }
    return {
      speech: `${readback} Say yes to confirm, or no to cancel.`,
      detail: readback,
      card: { type: 'confirm', kindLabel: 'Memory read-back', title: 'Forget', meta: 'memory', decision: 'write', body: readback },
    }
  }

  #confirmMemoryForget() {
    const ctx = this.ctx
    const pending = ctx.pendingConfirmation
    ctx.pendingConfirmation = null
    if (!pending || pendingIsExpired(pending)) return { speech: 'That confirmation expired. Ask me again and I will read it back.' }
    if (!this.memory) return { speech: 'Memory is not available in this session.' }
    const res = this.memory.forgetMany({ ids: pending.ids || [] })
    if (!res.ok) return { speech: 'Those facts were already closed.' }
    return { speech: `Done. I forgot: ${res.facts.map((f) => `"${f.text}"`).join('; ')}.` }
  }

  #searchPastSessions(args = {}) {
    if (!this.sessionSearch) return { speech: 'Past-session search is not available in this session.' }
    const query = String(args.query || '').trim()
    if (!query) return { speech: 'What should I search past sessions for?' }
    const res = this.sessionSearch.search(query, { limit: 5 })
    const matches = res?.matches || []
    if (!matches.length) return { speech: `I found nothing about "${query}" in past sessions.` }
    const fmtDate = (at) => {
      const d = new Date(at)
      return Number.isNaN(d.getTime()) ? 'undated' : d.toISOString().slice(0, 10)
    }
    const kindLabel = (kind) => ({ turn: 'conversation', decision: 'decision', ritual: 'ritual' }[kind] || String(kind || 'conversation').replace(/_/g, ' '))
    const items = matches.map((m) => ({
      at: m.at || null,
      date: fmtDate(m.at),
      kind: kindLabel(m.kind),
      text: String(m.text || '').slice(0, 200),
      ref: m.ref || null,
    }))
    const speech = `Here is what I found about "${query}": ${items.map((m, i) => `${i + 1}. ${m.kind} from ${m.date}: ${m.text}`).join('; ')}.`
    const body = items.map((m) => `${m.date} · ${m.kind}: ${m.text}`).join('\n')
    return { speech, detail: body, card: null }
  }

  #ritualFromCompleted(ritualState) {
    if (!ritualState || ritualState.walk) return null
    return buildRitualFromCompletedRitual(ritualState, { curatedTools: this.#curatedToolNames() })
  }

  #ritualFromSession() {
    const turns = (this.ctx.sessionTurns || []).map((t) => ({ utterance: t.utterance, tools: t.tools }))
    return buildRitualFromSession({ turns, curatedTools: this.#curatedToolNames() })
  }

  #stageRitualWrite(candidate, { mode = 'save' } = {}) {
    if (!candidate) return { speech: 'There is nothing to save as a ritual yet. Run a factory loop — plan a feature, hand off to the coding agent, or a release check — or work through a few steps with me first.' }
    const curated = this.#curatedToolNames()
    const checked = validateLearnedRitual(candidate.markdown, { curatedTools: curated })
    if (!checked.ok) return { speech: `I can't save that ritual: ${checked.errors.join(' ')}` }
    const ritual = checked.ritual
    const readback = ritualReadback(ritual, { verb: mode === 'improve' ? 'save the improved version' : 'save this' })
    this.ctx.pendingConfirmation = {
      kind: 'ritual_write',
      markdown: candidate.markdown,
      ritualId: ritual.id,
      title: ritual.title,
      mode,
      readback,
      createdAt: Date.now(),
      expiresAt: Date.now() + 120_000,
    }
    return {
      speech: `${readback} Say yes to confirm, or no to cancel.`,
      detail: `${readback}\n\n${candidate.markdown}`,
      card: { type: 'confirm', kindLabel: 'Ritual read-back', title: ritual.title, meta: `${ritual.steps.length} step${ritual.steps.length === 1 ? '' : 's'}`, decision: 'write', body: readback },
    }
  }

  #proposeSaveRitual() {
    if (!this.learnedRituals) return { speech: 'Learned rituals are not available in this session.' }
    const ctx = this.ctx
    const candidate = ctx.ritual?.completed && !ctx.ritual.walk ? this.#ritualFromCompleted(ctx.ritual) : this.#ritualFromSession()
    return this.#stageRitualWrite(candidate, { mode: 'save' })
  }

  #proposeImproveRitual(args = {}) {
    if (!this.learnedRituals) return { speech: 'Learned rituals are not available in this session.' }
    const ritual = findRitual(this.rituals, args.query)
    if (!ritual) {
      return { speech: `I don't have a ritual matching "${args.query || ''}". Available rituals: ${this.rituals.map((r) => r.title).join(', ') || 'none loaded'}.` }
    }
    const improved = improveRitual({ ritual, instruction: args.instruction || null, curatedTools: this.#curatedToolNames() })
    return this.#stageRitualWrite(improved, { mode: 'improve' })
  }

  #confirmRitualWrite() {
    const ctx = this.ctx
    const pending = ctx.pendingConfirmation
    ctx.pendingConfirmation = null
    if (!pending || pendingIsExpired(pending)) return { speech: 'That confirmation expired. Ask me again and I will read it back.' }
    if (!this.learnedRituals) return { speech: 'Learned rituals are not available in this session.' }
    const checked = validateLearnedRitual(pending.markdown, { curatedTools: this.#curatedToolNames() })
    if (!checked.ok) return { speech: `I can't save that ritual: ${checked.errors.join(' ')}` }
    try {
      const saved = this.learnedRituals.save({ id: pending.ritualId, markdown: pending.markdown })
      const learned = { ...checked.ritual, learned: true }
      this.rituals = [...this.rituals.filter((r) => r.id !== learned.id), learned]
      ctx.ritualOfferGiven = false
      ctx.sessionTurns = []
      const kept = saved.versionPath ? ' The previous version is kept.' : ''
      return { speech: `Done. Saved "${learned.title}" as a learned ritual — ${learned.steps.length} step${learned.steps.length === 1 ? '' : 's'}.${kept} Say "start the ${learned.title} ritual" to run it.` }
    } catch (err) {
      return { speech: `Sorry, I couldn't save that ritual: ${err?.message || err}` }
    }
  }

  async #readFromList(deps, index) {
    const ctx = this.ctx
    const list = ctx.lastList
    if (!list || !list.items?.length) {
      return { speech: 'Nothing to open yet. Ask "what needs me", "what\'s waiting for review", or "list products" first.' }
    }
    const i = index === -1 ? list.items.length - 1 : index
    const item = list.items[i]
    if (!item) return { speech: `There is no item ${i + 1} in the list of ${list.items.length}.` }

    if (list.kind === 'products') return nav.switchProduct(ctx, deps, { query: item.name })
    if (list.kind === 'assets') return nav.switchAsset(ctx, deps, { query: item.name })

    ctx.lastReadIndex = i
    if (list.kind === 'search') {
      if (item.subjectType === 'spec' || item.subjectType === 'code_plan') {
        return review.readSubject(ctx, deps, { subject: { subjectType: item.subjectType, subjectId: item.subjectId }, item: { title: item.title } })
      }
      if (item.productId) {
        const product = (ctx.productsCache?.products || []).find((p) => p.id === item.productId)
        if (product) {
          setActiveProduct(ctx, product)
          if (item.assetId) {
            const prod = await deps.callTool('get_product', { slug: product.slug })
            const asset = (prod.assets || []).find((a) => a.id === item.assetId)
            if (asset) {
              setActiveAsset(ctx, asset)
              return { speech: `Switched to ${product.name} and opened ${asset.name}.`, detail: nav.describeAsset(asset, product.name) }
            }
          }
          return { speech: `Switched to ${product.name}.` }
        }
      }
      return { speech: `"${item.title}" — ${item.subtitle || ''}` }
    }
    return review.readItem(ctx, deps, { index: i })
  }

  /** Look at the item in focus through a named lens (attributed, pinned source). */
  #lensCritique(query) {
    const lens = findLens(query)
    if (!lens) {
      return { speech: `I have these lenses: ${LENSES.map((l) => l.name).join(', ')}. Say "look at this through Kent Beck's lens".` }
    }
    const focus = this.ctx.focusReview?.title || this.ctx.activeAsset?.name || 'this item'
    return {
      speech: `Looking at ${focus} through ${lens.name} (${lens.author}, ${lens.source}): ${lens.questions.join(' ')}`,
      detail: `${lens.name} — ${lens.author}\nSource: ${lens.source}\nLicense: ${lens.license}\nPin: ${lens.pin}\n\n${lens.questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}`,
      card: null,
    }
  }

  /** Suggest pattern cards for the item in focus (suggest only, never apply). */
  #suggestPatterns() {
    const focus = this.ctx.focusReview?.title || this.ctx.activeAsset?.name || ''
    const last = [...(this.ctx.history || [])].reverse().find((h) => h.role === 'assistant')?.text || ''
    const cards = suggestPatterns(`${focus} ${last}`)
    const speech = `Pattern cards that may fit ${focus || 'this'}: ${cards.map((c) => `${c.name} (${c.when})`).join('; ')}. I only suggest — say "apply ${cards[0].name}" if you want a draft to confirm.`
    return {
      speech,
      detail: cards.map((c) => `${c.name} — ${c.when}\nSource: ${c.source}`).join('\n\n'),
      card: null,
    }
  }

  /** Stage a write proposal behind the read-back + explicit-yes gate. */
  #stageWriteProposal(proposal) {
    const readback = describeProposal(proposal)
    this.ctx.pendingConfirmation = {
      kind: 'write_proposal',
      proposal,
      title: proposal.args?.title || proposal.args?.name || proposal.title || toolLabel(proposal.tool),
      readback,
      createdAt: Date.now(),
      expiresAt: Date.now() + 120_000,
    }
    return {
      speech: `${readback} Say yes to confirm, or no to cancel.`,
      card: { type: 'confirm', kindLabel: 'Write read-back', title: proposal.title || toolLabel(proposal.tool), meta: 'proposal', decision: 'write', body: walkthrough.cardNoteFor({ kind: 'write_proposal', proposal }) },
    }
  }

  /** Read-only harness status: which Claude Code sessions exist and what they are doing. */
  async #harnessStatus(deps, args = {}, { foremanBefore = null } = {}) {
    const ctx = this.ctx
    const harness = this.connectors?.resolve('harness', { projectId: ctx.projectId || null })
    if (!harness || !harness.hasCapability('observe')) {
      return { speech: 'Claude Code is not connected yet. Connect it in Settings, then ask me again.' }
    }
    // A specific session (e.g. from a foreman "harness finished" offer): report
    // what it changed and what it said.
    if (args.sessionId) {
      const sessionId = String(args.sessionId)
      const short = sessionId.slice(0, 8)
      let changes = null
      try {
        changes = (await deps.callTool('get_session_changes', { sessionId })) || {}
      } catch (err) {
        return { speech: `I couldn't read that Claude Code session: ${err?.message || err}` }
      }
      const files = changes.filesTouched || []
      // The foreman's "Claude Code finished <task>" offer names the task; keep
      // it so a design note recorded next is titled after the session.
      const offerTask = foremanBefore?.title ? String(foremanBefore.title).replace(/^Claude Code\s*·\s*/i, '').trim() : null
      const fallback = String(changes.lastMessage || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || null
      ctx.lastHarnessReview = { sessionId, title: offerTask || changes.title || fallback }
      const speech = `Claude Code session ${short} is ${changes.status || 'idle'}${files.length ? ` and touched ${files.length} file${files.length === 1 ? '' : 's'}: ${files.slice(0, 4).join(', ')}` : ' and touched no files'}. ${changes.lastMessage ? `It said: ${String(changes.lastMessage).slice(0, 200)}` : ''}`.trim()
      return { speech, detail: JSON.stringify(changes, null, 2), card: null }
    }
    let sessions = []
    try {
      sessions = (await deps.callTool('list_sessions', {})) || []
    } catch (err) {
      return { speech: `I couldn't reach Claude Code: ${err?.message || err}` }
    }
    if (!Array.isArray(sessions) || !sessions.length) {
      return { speech: 'There are no Claude Code sessions for this project yet.' }
    }
    const top = sessions.slice(0, 3)
    const newest = sessions[0]
    const newestLabel = newest?.title || String(newest?.lastMessage || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || null
    if (newest?.sessionId) ctx.lastHarnessReview = { sessionId: newest.sessionId, title: newestLabel }
    const rows = top.map((s, i) => ({
      rank: i + 1,
      title: s.sessionId ? `Session ${String(s.sessionId).slice(0, 8)}` : `Session ${i + 1}`,
      section: s.status || 'idle',
      sectionLabel: s.status || 'idle',
      meta: s.lastTimestamp ? new Date(s.lastTimestamp).toLocaleString() : '',
      why: s.lastMessage || '',
    }))
    ctx.lastList = { kind: 'harnessSessions', items: sessions }
    const spoken = top.map((s, i) => `${i + 1}, ${String(s.sessionId || 'session').slice(0, 8)} is ${s.status || 'idle'}${s.lastMessage ? `: ${String(s.lastMessage).slice(0, 80)}` : ''}`).join('; ')
    return {
      speech: `You have ${sessions.length} Claude Code session${sessions.length === 1 ? '' : 's'}. ${spoken}.`,
      detail: sessions.map((s) => `${s.sessionId} · ${s.status || 'idle'} · ${s.lastMessage || ''}`).join('\n'),
      card: { type: 'queue', kindLabel: 'Claude Code sessions', title: 'Claude Code sessions', rows },
    }
  }

  async #readFocus(deps) {
    const ctx = this.ctx
    if (ctx.focusReview) {
      const f = ctx.focusReview
      return review.readSubject(ctx, deps, {
        subject: { subjectType: f.subjectType, subjectId: f.subjectId },
        item: {
          title: f.title,
          why: f.why || [],
          section: f.section ?? null,
          rank: f.rank ?? null,
          running: Boolean(f.running),
          version: f.version,
          reviewId: f.reviewId,
          canDecide: f.canDecide,
          canRatify: f.canRatify,
          productName: f.productName,
          subjectType: f.subjectType,
          subjectId: f.subjectId,
        },
      })
    }
    if (ctx.activeAsset) {
      const asset = await deps.callTool('get_asset', { id: ctx.activeAsset.id })
      return { speech: nav.describeAsset(asset, asset.productName), detail: `${asset.description || ''}\nRepo: ${asset.repositoryUrl || '—'}${asset.repoPath ? ' · ' + asset.repoPath : ''}` }
    }
    return { speech: 'Nothing is in focus. Open an asset, or say "what\'s waiting for review" and pick an item.' }
  }
}
