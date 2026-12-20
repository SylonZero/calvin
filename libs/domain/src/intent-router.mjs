/**
 * Intent router — turns an utterance into a structured intent.
 *
 * Deterministic, offline, and testable. The vocabulary is deliberately broad
 * (synonyms, filler words, "it"/"this" ellipsis) so voice utterances feel
 * natural without needing an LLM in the loop for iteration 1. The orchestrator
 * treats this as a pluggable classifier: swapping in an LLM later only has to
 * return the same { intent, args } shape.
 */

import { offerIsExpired, pendingIsExpired } from './context.mjs'

export const LENS_WORDS = {
  developer: 'developer',
  beginner: 'developer',
  'a beginner': 'developer',
  'code owner': 'code_owner',
  codeowner: 'code_owner',
  'code-owner': 'code_owner',
  architect: 'architect',
  'eng manager': 'eng_manager',
  'engineering manager': 'eng_manager',
  'eng_manager': 'eng_manager',
  'manager': 'eng_manager',
  admin: 'eng_manager',
}

export const REVIEW_SECTIONS = {
  blocking: 'blocking',
  'blocked': 'blocking',
  'blocking others': 'blocking',
  'needs your decision': 'blocking',
  'needs my decision': 'blocking',
  'need your decision': 'blocking',
  'need my decision': 'blocking',
  'look again': 'look_again',
  'look_again': 'look_again',
  'changed since you approved': 'look_again',
  'changed since i approved': 'look_again',
  'changed since i last approved': 'look_again',
  'catch up': 'catch_up',
  'catch_up': 'catch_up',
  'catchup': 'catch_up',
  'new since you last looked': 'catch_up',
  'new since i last looked': 'catch_up',
  'new since i looked': 'catch_up',
  'requested of me': 'requested',
  'requested': 'requested',
  'asked by someone': 'requested',
  'asked of me': 'requested',
  'unrequested': 'unrequested',
  'not yet requested': 'unrequested',
  'not yet asked': 'unrequested',
  'optional': 'optional',
}

export const PANEL_WORDS = [
  ['ownedAssets', /\b(my |owned )?assets\b|\bassets i own\b/],
  ['staleDeliveries', /\bstale deliveries\b|\bstale\b/],
  ['reviewQueue', /\breview queue\b/],
  ['coordination', /\bcoordination\b/],
  ['unlinkedSpecs', /\bunlinked specs?\b/],
  ['plansAtRisk', /\bplans? at risk\b|\bat[- ]risk plans?\b/],
  ['releaseReadiness', /\brelease readiness\b|\brelease ready\b/],
  ['mergedNotShipped', /\bmerged not shipped\b|\bmerged,? not shipped\b/],
]

const ORDINALS = {
  first: 0, '1st': 0, one: 0, top: 0,
  second: 1, '2nd': 1, two: 1,
  third: 2, '3rd': 2, three: 2,
  fourth: 3, '4th': 3, four: 3,
  fifth: 4, '5th': 4, five: 4,
  sixth: 5, '6th': 5, six: 5,
  seventh: 6, '7th': 6, seven: 6,
  eighth: 7, '8th': 7, eight: 7,
  ninth: 8, '9th': 8, nine: 8,
  tenth: 9, '10th': 9, ten: 9,
  last: -1,
}

export function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9\s_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function matchOrdinal(norm) {
  const m = norm.match(/\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|1st|2nd|3rd|4th|5th|6th|7th|8th|9th|10th|one|two|three|four|five|six|seven|eight|nine|ten)\b/)
  if (m) return ORDINALS[m[1]]
  const n = norm.match(/\b(?:number|item|number\s*|#)\s*(\d{1,2})\b/)
  if (n) return Number(n[1]) - 1
  return null
}

function matchLens(norm) {
  for (const [word, lens] of Object.entries(LENS_WORDS)) {
    const re = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
    if (re.test(norm)) return lens
  }
  return null
}

const AFFIRMATIVE = /^(yes|yeah|yep|yup|ya|confirm|confirmed|correct|affirmative|do it|go ahead|go for it|proceed|sure|ok|okay|please do|i confirm)\b/
const NEGATIVE = /^(no|nope|nah|cancel|stop|abort|dont|do not|never mind|nevermind|forget it|not now)\b/

// A bare yes/no is the whole utterance ("yes", "sure please", "no thanks") —
// not the start of a longer command like "ok what's on my plate".
const BARE_AFFIRM = /^(yes|yeah|yep|yup|ya|sure|ok|okay|alright|all right|go ahead|go for it|do it|please do|proceed|confirm|confirmed|correct|affirmative|sounds good|lets do it|let us do it)( please| thanks| thank you| then)?$/
const BARE_NEG = /^(no|nope|nah|dont|do not|never mind|nevermind|forget it|not now|no thanks|no thank you|not right now|no i dont|absolutely not)( please| thanks| thank you| then)?$/

// "the second one instead" picks another item from the list rather than
// accepting or declining the pending offer.
const ORDINAL_WORDS = 'first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|1st|2nd|3rd|4th|5th|6th|7th|8th|9th|10th|one|two|three|four|five|six|seven|eight|nine|ten|\\d{1,2}'
const ORDINAL_INSTEAD = new RegExp(`^(?:no\\s+|actually\\s+|ok\\s+|okay\\s+)?(?:the\\s+|number\\s*)?(?:${ORDINAL_WORDS})(?:\\s+one)?\\s+instead$`)

/**
 * @param {string} text
 * @param {object} ctx session context
 * @returns {{ intent: string, args: object }}
 */
export function parseIntent(text, ctx = {}) {
  const raw = String(text || '').trim()
  const norm = normalize(raw)
  if (!norm) return { intent: 'empty', args: {} }

  // --- Confirmation gate: an explicit yes/no while a confirmation is pending ---
  const pending = ctx.pendingConfirmation
  const pendingLive = pending && !pendingIsExpired(pending)
  if (pendingLive) {
    if (AFFIRMATIVE.test(norm)) return { intent: 'confirm', args: {} }
    if (NEGATIVE.test(norm)) return { intent: 'cancel', args: {} }
    // A DRAFT spec/plan card has an Edit button: "Edit" asks what to change.
    if (['feature_spec', 'feature_plan'].includes(pending.kind) && /^(edit|edit it|edit the draft|change it|change something|change the draft)$/.test(norm)) {
      return { intent: 'edit_draft', args: {} }
    }
  }

  // --- Pending offer: yes runs the offered intent + args, no clears it ---
  // A live decision read-back always wins over an offer (handled above).
  const offer = ctx.pendingOffer
  const offerLive = offer && !offerIsExpired(offer)
  // A proactive foreman offer can also be snoozed ("snooze", "remind me later",
  // "snooze for 10 minutes"). The event re-queues when the snooze expires.
  if (offerLive && ctx.foremanOffer && !ORDINAL_INSTEAD.test(norm)) {
    const snooze = parseSnooze(norm)
    if (snooze) return { intent: 'foreman_snooze', args: { minutes: snooze } }
  }
  if (offerLive && !ORDINAL_INSTEAD.test(norm)) {
    if (AFFIRMATIVE.test(norm)) return { intent: offer.intent, args: { ...(offer.args || {}) }, viaOffer: true }
    if (NEGATIVE.test(norm) && !/\britual\b/.test(norm)) return { intent: 'decline_offer', args: {} }
  }

  // --- Global commands ---
  if (/^(hi|hello|hey|good morning|good afternoon|good evening)\b/.test(norm)) return { intent: 'greeting', args: {} }
  if (/^(help|what can you do|what can i say|commands|options)\b/.test(norm)) return { intent: 'help', args: {} }
  if (/^(reset|start over|restart|clear session|reset session|new session|sign out|log out)\b/.test(norm)) {
    return { intent: 'reset', args: {} }
  }
  // --- Leaving a ritual: exit / stop / go home / leave the review (every tier,
  // by keyword before the model). With nothing pending, stop means leave. ---
  if (
    /^(?:exit|quit|go home|home|leave|leave (?:the|this) (?:review|pass|ritual|walkthrough)|exit (?:the|this) (?:ritual|review|pass|walkthrough)|end (?:the|this) ritual|stop (?:the|this) ritual|stop the review|stop the pass|stop)$/.test(norm) &&
    (ctx.ritual || /^(?:exit|quit|go home|home|leave)/.test(norm))
  ) {
    return { intent: 'exit_ritual', args: {} }
  }
  if (/^(cancel|never mind|nevermind|forget it|stop)\b/.test(norm) && !/\britual\b/.test(norm)) return { intent: 'cancel', args: {} }

  // --- Memory: remember / forget (gated by read-back + explicit yes) ---
  const remember = raw.match(/^(?:please\s+)?remember\s+(?:that\s+)?(.+)$/i)
  if (remember && remember[1].trim()) {
    let text = remember[1].trim()
    let scope = 'user'
    if (/\bfor (?:this|the|my) project\b/i.test(text)) {
      scope = 'project'
      text = text.replace(/\bfor (?:this|the|my) project\b/i, '').replace(/^\s*(?:that\s+)?/i, '').trim()
    }
    if (text) return { intent: 'remember_fact', args: { text, scope } }
  }
  const forget = raw.match(/^(?:please\s+)?forget\s+(?:that\s+|about\s+)?(.+)$/i)
  if (forget && forget[1].trim()) {
    return { intent: 'forget_fact', args: { text: forget[1].trim() } }
  }

  // --- Searching past sessions: everything Calvin did with the builder — plans,
  // hand-offs, explanations, reviews, decisions and ritual runs ---
  const pastSearch = raw.match(/^(?:search|look through|check|search through)\s+(?:my\s+)?(?:past|previous|old)\s+(?:sessions?|conversations?|turns?|chats?|work|history)\s+(?:for\s+)?(.+)$/i)
  if (pastSearch && pastSearch[1].trim()) {
    return { intent: 'search_past_sessions', args: { query: pastSearch[1].trim() } }
  }
  const pastDecided = raw.match(/^what did (?:we|i|you) (?:decide|say|discuss|talk about|agree|plan)(?:\s+(?:about|on|for))?\s+(.+)$/i)
  if (pastDecided && pastDecided[1].trim()) {
    const query = pastDecided[1]
      .replace(/[?.!]+$/, '')
      .replace(/\s+(?:last week|yesterday|earlier|before|recently|today)$/i, '')
      .trim()
    if (query) return { intent: 'search_past_sessions', args: { query } }
  }
  const pastHandoff = raw.match(/^(?:what|which)\s+(?:did we|have we|did i|have i|did you|have you)\s+(?:hand(?:ed)?\s*(?:off|over)|(?:ask|tell)\s+(?:the\s+)?(?:coding agent|harness|claude code)\s+to\s+do)(?:\s+(?:to the (?:coding agent|harness)|to claude code))?(?:\s+(?:about|for|on))?\s*(.*)$/i)
  if (pastHandoff) {
    const query = (pastHandoff[1] || '').replace(/[?.!]+$/, '').trim() || 'hand off'
    return { intent: 'search_past_sessions', args: { query } }
  }

  // Bare yes/no with nothing pending: a short clarification, never the previous intent.
  if (BARE_AFFIRM.test(norm)) return { intent: 'affirm', args: {} }
  if (BARE_NEG.test(norm)) return { intent: 'decline', args: {} }

  // Repeat: say the previous reply again ("repeat that", "read that again").
  // "repeat the last one" / "tell me about the last one" still reads the list item.
  if (
    !/\b(last|final)\s+(one|item|thing)\b/.test(norm) &&
    (/\b(repeat|say (that|it) again|read (that|it) again|come again|pardon)\b/.test(norm) || /^(again|what was that( again)?)$/.test(norm))
  ) {
    return { intent: 'repeat', args: {} }
  }

  // --- Waiting for a note (changes requested / comment) ---
  if (ctx.awaitingNote) {
    const note = extractNote(raw)
    if (note) return { intent: 'provide_note', args: { note, decision: ctx.awaitingNote.decision } }
  }

  // --- Ritual choices: "start with the first one", "let's do the auth one" ---
  const itemChoices = (ctx.ritual?.choices || []).filter((c) => !c.kind || c.kind === 'item')
  if (itemChoices.length) {
    const pickVerb = /^(start with|let's start with|lets start with|let's do|lets do|go with|pick|choose|open|take|do|work on)\b/.test(norm)
    const ord = matchOrdinal(norm)
    if (ord !== null && ord >= 0 && ord < itemChoices.length && (pickVerb || /^(?:the\s+)?(?:first|second|third|1st|2nd|3rd)(?:\s+one)?$/.test(norm))) {
      return { intent: 'read_item', args: { index: ord } }
    }
    const stop = new Set(['start', 'with', 'lets', 'the', 'one', 'review', 'spec', 'plan', 'open', 'pick', 'choose', 'first', 'second', 'third', 'number', 'what', 'about', 'tell', 'read', 'show', 'this', 'that', 'please', 'approve', 'request', 'changes', 'comment', 'defer', 'yes', 'no', 'cancel'])
    const tokens = norm.split(' ').filter((w) => w.length > 2 && !stop.has(w))
    if (tokens.length) {
      const idx = itemChoices.findIndex((c) => {
        const t = String(c.label || c.utterance || '').toLowerCase()
        return tokens.every((w) => t.includes(w))
      })
      if (idx >= 0) return { intent: 'read_item', args: { index: idx } }
    }
  }

  // --- Queue walkthrough: engine-owned sitting controls ---
  const walk = ctx.ritual?.walk
  if (walk) {
    if (walk.phase === 'brief' || walk.phase === 'between') {
      const ord = matchOrdinal(norm)
      const pick = /^(start with|start at|with|do|open|pick|choose|take|go with|switch to)\b/.test(norm)
      if (ord !== null && ord >= 0 && (pick || /^(?:the\s+)?(?:first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)(?:\s+one)?(?:\s+first)?$/.test(norm))) {
        return { intent: 'walkthrough_next', args: { index: ord } }
      }
      if (/^(start|begin|lets start|let's start|start the sitting|start it|go|go on|go ahead|open it|open the next one|next|next one|next item|continue|carry on|resume|keep going|move on|yes|yeah|sure|ok|okay)\b/.test(norm)) {
        return { intent: 'walkthrough_next', args: {} }
      }
    }
    if (walk.phase === 'item') {
      if (/^(skip|skip it|skip this one|skip this|next|next item|next one|move on|pass|pass on|go on)\b/.test(norm)) {
        return { intent: 'walkthrough_skip', args: {} }
      }
      if (/^(back to it|back to the item|resume|continue|where were we|back)\b/.test(norm)) {
        return { intent: 'walkthrough_resume', args: {} }
      }
      if (/^not now\b/.test(norm)) {
        return { intent: 'defer_item', args: { query: null, until: null } }
      }
      if (/^(?:(?:do|defer|leave|put|push|snooze)\s+(?:it\s+)?)?(?:until\s+)?tomorrow$/.test(norm)) {
        return { intent: 'defer_item', args: { query: null, until: 'tomorrow' } }
      }
      if (/^(tell me more|more detail|details|what changed( exactly)?|whats changed( exactly)?|show me what changed|explain (it|this)|what.s in it)$/.test(norm)) {
        const item = walk.agenda?.[walk.cursor]
        // A code plan has no spec diff: read the plan (tasks + review state) and keep focus.
        if (item?.subjectType === 'code_plan') return { intent: 'read_focus', args: {} }
        return { intent: 'diff_spec', args: { query: null } }
      }
    }
  }

  // --- A paused review pass: "Resume review pass" returns to the item it paused on ---
  if (ctx.pausedWalk && /^(?:(?:resume|continue|back to|return to|go back to)\s+(?:the\s+)?)?(?:review pass|walkthrough)$/.test(norm)) {
    return { intent: 'walkthrough_resume', args: {} }
  }
  if (ctx.pausedWalk && /^(?:resume|continue|back to it|where were we)$/.test(norm)) {
    return { intent: 'walkthrough_resume', args: {} }
  }

  // --- A paused ritual (Exit or a new ritual start): "Resume Start a project" ---
  if (ctx.pausedRitual && /^(?:resume|continue|back to|return to)\b/.test(norm)) {
    const q = norm.replace(/^(?:resume|continue|back to|return to)\s+(?:the\s+)?/, '').trim()
    return { intent: 'resume_ritual', args: { query: q || null } }
  }

  // --- Build a feature: a plan request with the idea goes straight to a DRAFT spec ---
  // "plan a feature for Codeplans Platform: let customers export their invoices as CSV"
  const featureStart = raw.match(/^(?:please\s+|can you\s+|could you\s+|let'?s\s+|i(?:'d| would)? like to\s+|i want to\s+|help me\s+)?(?:plan|build|draft|design|create|start)\s+(?:a\s+|an\s+|the\s+)?(?:new\s+)?feature\b(.*)$/i)
  if (featureStart) {
    const topic = featureStart[1].trim().replace(/^[:,\-–—]\s*/, '').trim()
    return { intent: 'start_ritual', args: { query: 'plan a feature', start: true, ...(topic ? { topic } : {}) } }
  }

  // --- Rituals ---
  // The redesign's loop chips: "Start a review pass" opens the queue
  // walkthrough; "Record the design note" starts the design-note ritual.
  // (A phrase with extra content, like "record a design note about what
  // changed in X", is left to the normal routing / model-led tier.)
  if (
    /\b(start|begin|run|do|open|take me through)\b.*\breview\s+pass\b/.test(norm) ||
    /^(?:a\s+|the\s+)?review\s+pass(?:\s+please)?$/.test(norm)
  ) {
    // A review pass goes straight to item 1 (no confirmation prompt).
    return { intent: 'start_ritual', args: { query: 'queue walkthrough', start: true } }
  }
  if (/^(?:what did claude code (?:build|change|do)|review what claude code (?:built|changed|did))\b/.test(norm)) {
    return { intent: 'start_ritual', args: { query: 'review what the harness did' } }
  }
  if (/^(?:please\s+)?(?:record|write|draft|save)\s+(?:the|a|this|that)?\s*design\s+note(?:\s+(?:now|please|for\s+(?:this|it)))?$/.test(norm)) {
    return { intent: 'start_ritual', args: { query: 'record a design note' } }
  }
  if (
    /\b(start|begin|run|launch|do)\b.*\b(ritual|spec review|morning triage|release check|queue walkthrough|walkthrough|walk the queue)\b/.test(norm) ||
    /^(spec review|morning triage|release check|queue walkthrough|walkthrough)( ritual)?$/.test(norm) ||
    /^walk (me through|the) (my |the )?(review )?queue$/.test(norm)
  ) {
    return { intent: 'start_ritual', args: { query: raw.trim() } }
  }
  if (/\b(next step|continue (the )?ritual|advance (the )?ritual|where are we in (the )?ritual|ritual status)\b/.test(norm)) {
    return { intent: 'ritual_next', args: {} }
  }
  if (/\b(stop|exit|end|cancel) (the )?ritual\b/.test(norm)) {
    return { intent: 'exit_ritual', args: {} }
  }

  // --- Learned rituals: save this as a ritual / improve ritual X ---
  if (/^(?:please\s+)?save\s+(?:this|that|it)\s+as\s+(?:a\s+)?ritual$/.test(norm)) {
    return { intent: 'save_ritual', args: {} }
  }
  const improve = raw.match(/^(?:please\s+)?improve\s+(?:the\s+)?(?:ritual\s+)?(.+)$/i)
  if (improve && improve[1].trim() && !/^(my|the) (?:review|workflow|process)$/.test(norm)) {
    const rest = improve[1].trim()
    const split = rest.match(/^(.*?)\s+(?:by|to|so that|with)\s+(.+)$/i)
    let query = split ? split[1] : rest
    const instruction = split ? split[2].trim() : null
    query = query.replace(/\s+ritual$/i, '').trim()
    if (query) return { intent: 'improve_ritual', args: { query, instruction } }
  }

  // --- Lens switching ---
  // "Look at this as architect" (the Context panel's lens chips).
  const lookAs = norm.match(/^look at (?:this|it) as (?:an?\s+)?(.+)$/)
  if (lookAs) {
    const lens = matchLens(lookAs[1])
    if (lens) return { intent: 'switch_lens', args: { lens } }
    return { intent: 'lens_critique', args: { query: raw.trim() } }
  }
  if (
    /\b(switch|change|use|show|view|be in|as|give me|put me in)\b.*\b(view|lens|mode|perspective)\b/.test(norm) ||
    /\b(architect|developer|code owner|codeowner|eng manager|engineering manager|admin|beginner)\s+(view|lens|mode|perspective)\b/.test(norm) ||
    /^(i am|im|as)\s+(an?\s+)?(architect|developer|code owner|eng manager|engineering manager|admin|beginner)\b/.test(norm)
  ) {
    const lens = matchLens(norm)
    if (lens) return { intent: 'switch_lens', args: { lens } }
  }

  // "Changed since you approved" on its own is the look_again section (the
  // mockup's label); "what changed since I approved it?" keeps reading the diff
  // of the spec in focus (handled by the diff rule below).
  if (/\bchanged since (i|you)( last)? approved\s*$/.test(norm)) {
    return { intent: 'review_section', args: { section: 'look_again' } }
  }

  // --- Spec diff, section reads, deferral ---
  if (/\b(what changed|what's changed|whats changed|what's different|whats different|diff)\b/.test(norm) && !/\bplans? at risk\b/.test(norm)) {
    return { intent: 'diff_spec', args: { query: raw.trim() } }
  }

  // --- Review decisions (action intents; gated by confirmation later) ---
  if (/\b(request changes|requested changes|changes requested|changes_requested|needs changes|needs work|ask for changes|send it back)\b/.test(norm)) {
    return { intent: 'decide', args: { decision: 'changes_requested', note: extractNote(raw) } }
  }
  if (/\b(decline|reject|veto)\b/.test(norm)) {
    return { intent: 'decide', args: { decision: 'changes_requested', note: extractNote(raw) } }
  }
  const commentSaying = raw.match(/\bcomment\b(?:\s+(?:on\s+(?:it|this|the\s+section|the\s+spec|the\s+plan)|for\s+(?:it|this)))?\s+(?:saying|that\s+says|with\s+note|:|-)\s*(.+)$/i)
  if (commentSaying && commentSaying[1].trim()) {
    return { intent: 'decide', args: { decision: 'commented', note: commentSaying[1].trim() } }
  }
  if (/\b(comment|add a note|leave a note)\b/.test(norm) && /\b(on it|on this|for it|for this|review|spec|plan)\b/.test(norm)) {
    return { intent: 'decide', args: { decision: 'commented', note: extractNote(raw) } }
  }
  if (/\b(approve|approves|approved|ratify|ratified|sign off|signoff|looks good|lgtm)\b/.test(norm)) {
    // "approved" / "approvals" inside a query about status shouldn't record anything
    if (/\b(what|which|show|list|how many|status|who)\b.*\b(approved|approvals?)\b/.test(norm) && !/^(approve|ratify|i approve|sign off|lgtm|looks good)/.test(norm)) {
      return { intent: 'search', args: { query: raw.replace(/^(show|list|what|which|how many|find|search)( me| for)?/i, '').trim() } }
    }
    return { intent: 'decide', args: { decision: 'approved', note: extractNote(raw) } }
  }

  // --- Navigation / context ---
  if (/\b(where am i|what am i looking at|what.s my context|current context|what.s active|what am i viewing|which product am i in|what product am i on)\b/.test(norm)) {
    return { intent: 'where_am_i', args: {} }
  }
  if (/^(list|show|what|which)?\s*(are )?(my |the |all )?products\b/.test(norm) && !/\bswitch|\bopen|\bgo to/.test(norm)) {
    return { intent: 'list_products', args: {} }
  }
  if (/^(list|show|what|which)?\s*(are )?(the )?(assets|components)\b/.test(norm)) {
    return { intent: 'list_assets', args: {} }
  }

  const switchTo = norm.match(/\b(?:switch|change|go|move|take me|jump)\s+(?:to\s+)?(?:the\s+)?(?:product\s+)?(.+)/)
  if (switchTo) {
    const target = switchTo[1].replace(/\b(product|please)\b/g, '').trim()
    if (/\basset\b/.test(norm)) {
      return { intent: 'switch_asset', args: { query: switchTo[1].replace(/\b(asset|please)\b/g, '').trim() } }
    }
    return { intent: 'switch_product', args: { query: target } }
  }

  if (/\bopen\s+(?:the\s+)?(?:asset\s+)?(.+)/.test(norm)) {
    const m = norm.match(/\bopen\s+(?:the\s+)?(?:asset\s+)?(.+)/)
    const target = m[1].replace(/\b(asset|please|for me)\b/g, '').trim()
    if (/^(it|this|that|this one|that one)$/.test(target)) return { intent: 'read_focus', args: {} }
    if (/^(first|second|third|fourth|fifth|last|top|number \d+|the (first|second|third|fourth|fifth|last|top) one?)$/.test(target)) {
      return { intent: 'read_item', args: { index: matchOrdinal(target) } }
    }
    return { intent: 'switch_asset', args: { query: target } }
  }

  if (/\bwho owns\b/.test(norm)) {
    const m = norm.match(/\bwho owns\s+(?:the\s+)?(?:asset\s+)?(.+)/)
    const target = m && !/^(this|it|that|this asset|that asset)$/.test(m[1].trim()) ? m[1].replace(/\b(asset|please)\b/g, '').trim() : null
    return { intent: 'who_owns', args: { query: target } }
  }
  if (/\bwhat depends on\b|\bdependencies of\b|\bwhat does\b.*\bdepend on\b/.test(norm)) {
    const m = norm.match(/\b(?:what depends on|dependencies of|what does)\s+(?:the\s+)?(.+?)(?:\s+depend on)?$/)
    const target = m && !/^(this|it|that|this asset|that asset)$/.test(m[1].trim()) ? m[1].replace(/\b(asset|please)\b/g, '').trim() : null
    return { intent: 'dependencies', args: { query: target } }
  }

  if (/^(search|find|look up|look for)\b/.test(norm)) {
    const q = raw.replace(/^(search( for)?|find|look up|look for)\s+/i, '').trim()
    return { intent: 'search', args: { query: q } }
  }

  // --- My Work & review queue ---
  const allScope = /\b(across all products|all products|every product|all my products|entire workspace|workspace wide|workspace-wide)\b/.test(norm)
  if (/\b(my work|on my plate|what.s on my plate|what do i have|what.s waiting (on|for) me|what is waiting (on|for) me|what.s waiting on you|what is waiting on you|what.s waiting on my desk|what.s on my desk|your desk|my desk|my queue|what.s new for me|what.s on my todo|my tasks)\b/.test(norm)) {
    return { intent: 'my_work', args: { all: allScope } }
  }
  if (/\b(what needs me|what needs my attention|what needs attention|what.s next|walk me through|what needs a decision|what.s blocking me|needs you|needs me)\b/.test(norm)) {
    return { intent: 'needs_you', args: {} }
  }
  if (/\b(in flight|in-flight|what am i working on|what.s in progress|active plans|what am i carrying|what am i building)\b/.test(norm)) {
    return { intent: 'in_flight', args: {} }
  }
  if (/\b(watching|what am i watching|what am i following|followed|following|keeping an eye on|keeping tabs on)\b/.test(norm)) {
    return { intent: 'watching', args: {} }
  }

  // Review queue sections (check before the generic "review queue" summary)
  if (/\b(what.s blocking|what is blocking|blocking|blocking others|blocked|needs your decision|needs my decision|need your decision|need my decision|what needs your decision|what needs my decision|waiting on my decision|waiting on your decision)\b/.test(norm) && !/\bplans? at risk\b/.test(norm)) {
    return { intent: 'review_section', args: { section: 'blocking' } }
  }
  if (/\b(look again|changed since i decided|changed since i approved|changed since i last approved|changed since you approved|changed since you last approved|went stale|stale approval)\b/.test(norm)) {
    return { intent: 'review_section', args: { section: 'look_again' } }
  }
  if (/\b(catch up|catch me up|catch_up|ratify|ratifying|ratification|new since i last looked|new since i looked|new since you last looked)\b/.test(norm)) {
    return { intent: 'review_section', args: { section: 'catch_up' } }
  }
  if (/\b(requested of me|requested of you|requests? for me|requested reviews?|asked by someone|asked of me|ask me for|ask me to|asked me for|asked me to|what.s been asked of me|what.s been asked of you)\b/.test(norm)) {
    return { intent: 'review_section', args: { section: 'requested' } }
  }
  if (/\b(unrequested|not yet requested|not yet asked|no review yet)\b/.test(norm)) {
    return { intent: 'review_section', args: { section: 'unrequested' } }
  }
  if (/\b(optional reviews?|optional)\b/.test(norm) && /\breview/.test(norm)) {
    return { intent: 'review_section', args: { section: 'optional' } }
  }
  if (/\b(review queue|my reviews|show (me )?reviews|what reviews|reviews? waiting|pending reviews?|reviews? to give|what.s waiting for review|what is waiting for review|waiting for review|what.s to review|to review)\b/.test(norm)) {
    return { intent: 'review_queue', args: { all: allScope } }
  }

  // Lens panels
  for (const [panel, re] of PANEL_WORDS) {
    if (re.test(norm)) return { intent: 'panel', args: { panel } }
  }

  // --- Section reads, deferral ---
  if (/\b(section|part|chapter)\b/.test(norm) && /\b(read|open|show|tell|what|walk|summar|next)\b/.test(norm)) {
    return { intent: 'read_section', args: { query: raw.trim() } }
  }
  const deferVerb = raw.match(/\b(?:defer|snooze|put off|push)\b(.*)$/i)
  if (deferVerb) {
    const rest = deferVerb[1].trim()
    const u = rest.match(/\b(?:until|till|to)\s+(.+)$/i)
    const until = u ? u[1].trim() : null
    const target = (u ? rest.slice(0, rest.length - u[0].length) : rest)
      .replace(/^(the|a|an)\s+/i, '')
      .replace(/\b(spec|review|item|please|for now|it)\b/gi, '')
      .trim()
    return { intent: 'defer_item', args: { query: target || null, until } }
  }

  // --- Replies, comments and notifications ---
  if (
    /\b(what|which)\s+(did|was|were|is|are|does|has|have)\b.*\b(reply|replied|replies|comment|commented|comments|message|messages|say|said|respond|responded|feedback)\b/.test(norm) ||
    /\bwhat'?s\b.*\b(reply|comment|message|feedback)\b/.test(norm) ||
    /^(read|show|tell me|check|open)\s+(me\s+)?(the\s+|about\s+)?(reply|replies|comment|comments|notification|notifications|feedback|message)\b/.test(norm)
  ) {
    const personMatch = raw.match(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)'s\b/) || raw.match(/\b(?:from|by)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/)
    return { intent: 'read_reply', args: { query: raw.trim(), person: personMatch ? personMatch[1] : null } }
  }

  // "What's the auth spec about?" after a list reads the matching item by title.
  if (/\b(whats|what is)\b.*\babout\b/.test(norm) && ctx.lastList?.items?.length) {
    const tokens = norm.split(' ').filter((w) => w.length > 2 && !['what', 'about', 'the', 'spec', 'plan', 'contract', 'review', 'does', 'say', 'says'].includes(w))
    const idx = ctx.lastList.items.findIndex((it) => {
      const t = String(it.title || it.name || '').toLowerCase()
      return tokens.length > 0 && tokens.some((w) => t.includes(w))
    })
    if (idx >= 0) return { intent: 'read_item', args: { index: idx } }
  }

  // "tell me about <title>" after a list reads the matching item by title.
  const tell = raw.match(/^(?:tell me about|read|open|show me|what about|work on)\s+(?:the\s+)?(.+)$/i)
  if (tell && ctx.lastList?.items?.length) {
    const q = tell[1].trim()
    const ordinalish = /^(it|this|that|this one|that one|next|next one|number\s*\d+|(?:the\s+)?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|final|top)(?:\s+one)?)$/i
    if (!ordinalish.test(q)) {
      const tokens = q.toLowerCase().split(/\s+/).filter((w) => w.length > 2)
      const idx = ctx.lastList.items.findIndex((it) => {
        const t = String(it.title || it.name || '').toLowerCase()
        return tokens.length > 0 && tokens.every((w) => t.includes(w))
      })
      if (idx >= 0) return { intent: 'read_item', args: { index: idx } }
    }
  }

  // "repeat/read the last one" after a list refers to the last item spoken.
  if (
    /\b(last|final)\s+(one|item|thing)\b/.test(norm) &&
    /\b(repeat|read|say|show|open|tell me|about|work on|do|what about)\b/.test(norm) &&
    ctx.lastList?.items?.length
  ) {
    return { intent: 'read_item', args: { index: -1 } }
  }

  // --- Lenses and pattern cards (inside spec review and planning) ---
  if (/\b(kent beck|addy osmani|matt pocock|jesse vincent|karpathy)('?s)? lens\b/.test(norm) || /\blook at (this|it) through\b.*\blens\b/.test(norm)) {
    return { intent: 'lens_critique', args: { query: raw.trim() } }
  }
  if (/\b(what|which|suggest|recommend|apply)\b.*\bpatterns?\b|\bpatterns? (that )?(fit|for this|suggest)/.test(norm)) {
    return { intent: 'suggest_patterns', args: {} }
  }

  // --- Harness status (Claude Code sessions) ---
  if (/\b(what('?s| is) (claude( code)?|the harness) (doing|up to)|harness (status|sessions?)|claude code (status|sessions?)|what sessions? (are running|exist))\b/.test(norm)) {
    return { intent: 'harness_status', args: {} }
  }

  // --- Selection / reading from the last list ---
  if (/^(next|next one|the next one|continue)\b/.test(norm)) return { intent: 'next_item', args: {} }
  if (/\b(tell me about|read|explain|details? (for|on|about)|describe|open|look at|show me|what about)\b/.test(norm)) {
    const idx = matchOrdinal(norm)
    if (idx !== null) return { intent: 'read_item', args: { index: idx } }
    if (/\b(tell me about|read|explain|describe|look at)\s+(it|this|that|this one|that one)\b/.test(norm)) return { intent: 'read_focus', args: {} }
  }
  const bareOrdinal = norm.match(/^(?:the\s+)?(?:number\s*)?(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|top|1|2|3|4|5|6|7|8|9|10)(?:\s+one)?$/)
  if (bareOrdinal) return { intent: 'read_item', args: { index: matchOrdinal(norm) } }
  if (ORDINAL_INSTEAD.test(norm)) return { intent: 'read_item', args: { index: matchOrdinal(norm) } }
  if (/\bwhy (is )?(it|this|that) (ranked|here|first|so high)\b|\bwhy\b.*\brank/.test(norm)) return { intent: 'explain_why', args: {} }

  return { intent: 'unknown', args: { text: raw } }
}

/**
 * Snooze phrase for a foreman offer → minutes (null when it is not a snooze).
 * Defaults to 30 minutes; understands "snooze for 10 minutes" / "snooze 1 hour".
 */
export function parseSnooze(norm) {
  if (/^(snooze|snooze it|snooze this|remind me later|remind me later please|later|not now|not right now|in a bit|in a while|give me a bit)( please| thanks| thank you)?$/.test(norm)) {
    return 30
  }
  if (/^(?:snooze|snooze it|snooze this)(?:\s+(?:for|until))?\s+(?:an?\s+)?(?:hour|hr|h)$/.test(norm)) return 60
  if (/^(?:snooze|snooze it|snooze this)(?:\s+(?:for|until))?\s+(?:a\s+)?(?:minute|min)$/.test(norm)) return 1
  const m = norm.match(/^snooze(?:\s+(?:it|this))?(?:\s+(?:for|until))?\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hour|hours)$/)
  if (m) {
    const n = Number(m[1])
    const isHours = /^h/.test(m[2])
    return Math.max(1, Math.min(24 * 60, isHours ? n * 60 : n))
  }
  return null
}

/** Extract an optional note: `note: ...`, `because ...`, `saying ...`. */
export function extractNote(raw) {
  const text = String(raw || '').trim()
  const m = text.match(/\b(?:note|because|saying|with note|saying that)\s*[:\-]?\s*(.+)$/i)
  if (m && m[1].trim().length > 0) return m[1].trim()
  return null
}
