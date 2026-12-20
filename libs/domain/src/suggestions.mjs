/**
 * Deterministic follow-up suggestions for the spoken reply.
 *
 * Every follow-up has two forms:
 *   - `say`   — the user-voice phrase shown in the "You could say" panel
 *               ("tell me about the first one")
 *   - `offer` — the assistant-voice yes/no question used when the reply ends
 *               with an offer ("Want me to go through the first one?")
 *
 * An offer also carries the intent + args a "yes" will run, so the model never
 * has to invent an available action or write the closing question. The
 * user-voice form is never sent to the reply model.
 */

/** Intents that change something; accepting their offer goes through the read-back gate. */
export const MUTATING_INTENTS = new Set(['decide', 'propose_decision', 'defer_item', 'confirm', 'provide_note'])

/** Structured follow-up entries for the intent and session state. */
export function suggestionEntries(intent, ctx = {}, _out = {}) {
  const list = []
  const add = (say, offer, nextIntent, args = {}) => {
    if (!say || list.length >= 3 || list.some((e) => e.say === say)) return
    list.push({
      say,
      offer: offer || null,
      intent: nextIntent || null,
      args: { ...args },
      mutating: MUTATING_INTENTS.has(nextIntent),
    })
  }
  const hasList = Boolean(ctx.lastList?.items?.length)
  const focus = ctx.focusReview
  const canDecide = Boolean(focus && (focus.canDecide || focus.canRatify))

  // After the "Understand the change" step (the review-what-the-harness-did
  // ritual completes, or a harness status turn) the loop's next steps are
  // recording the design note and starting a review pass.
  const harnessLoopDone =
    intent === 'harness_status' ||
    (ctx.ritual?.completed &&
      ctx.ritual.id === 'review-what-the-harness-did' &&
      ['start_ritual', 'ritual_next', 'ritual_status'].includes(intent))
  if (harnessLoopDone) {
    add('Record the design note', null, null)
    add('Start a review pass', null, null)
    add("what's waiting for review", "Want to see what's waiting for review?", 'review_queue', { all: false })
    return list
  }

  // A paused review pass (or any paused ritual) is offered as a chip only (never a spoken question).
  const pausedWalk = Boolean(ctx.pausedWalk?.walk && ctx.pausedWalk.walk.phase !== 'closed' && !ctx.pausedWalk.completed)
  const pausedRitual = ctx.pausedRitual && !ctx.pausedRitual.completed ? ctx.pausedRitual : null

  // A running ritual drives the suggestions: the current step's prompt first.
  // Its menu is already pending in ritual state (choices), so it carries no
  // yes/no offer — "the first one" is handled by the router directly.
  if (ctx.ritual && !ctx.ritual.completed) {
    const step = ctx.ritual.steps?.[ctx.ritual.stepIndex]
    const choices = ctx.ritual.choices || []
    if (choices.length) {
      for (const c of choices.slice(0, 3)) add(c.utterance, null, null)
      add('exit', null, null)
      return list
    }
    // Chips stay short (about 40 characters); a long step prompt becomes the
    // input placeholder for that step instead of a chip.
    const prompt = step?.prompt || step?.say || ''
    if (prompt && prompt.length <= 40) add(prompt, null, null)
    add('next step', null, null)
    if (pausedWalk) add('Resume review pass', null, null)
    else if (pausedRitual) add(`Resume ${pausedRitual.title}`, null, null)
    else add('exit', null, null)
    return list
  }

  if (pausedWalk) add('Resume review pass', null, null)
  else if (pausedRitual) add(`Resume ${pausedRitual.title}`, null, null)

  switch (intent) {
    case 'my_work':
    case 'needs_you':
      if (hasList) add('tell me about the first one', 'Want me to go through the first one?', 'read_item', { index: 0 })
      add("what's in flight", 'Want to hear what is in flight?', 'in_flight')
      break
    case 'in_flight':
      add('what needs me', 'Want me to walk through what needs you?', 'needs_you')
      add("what's on my plate", 'Want to hear what is on your plate?', 'my_work', { all: false })
      break
    case 'watching':
      add("what's on my plate", 'Want to hear what is on your plate?', 'my_work', { all: false })
      break
    case 'review_queue':
    case 'review_section':
      if (hasList) add('tell me about the first one', 'Want me to go through the first one?', 'read_item', { index: 0 })
      add('what needs my decision', 'Want to see what needs your decision?', 'review_section', { section: 'blocking' })
      add('what changed since I approved', 'Want to see what changed since you approved?', 'review_section', { section: 'look_again' })
      break
    case 'read_item':
    case 'next_item':
    case 'read_focus':
      if (canDecide) {
        add('approve it', 'Want me to prepare that approval?', 'decide', { decision: 'approved', note: null })
        add('request changes', null, null)
        add('comment on it', null, null)
      } else {
        add("what's waiting for review", "Want to see what's waiting for review?", 'review_queue', { all: false })
        add('plan a feature', 'Want to plan a feature?', 'start_ritual', { query: 'plan a feature' })
      }
      break
    case 'diff_spec':
      add('read me the changed section', 'Want me to read the changed section?', 'read_section', { query: null })
      if (hasList) add('tell me about the first one', 'Want me to go through the first one?', 'read_item', { index: 0 })
      break
    case 'read_section':
      add('what changed since I approved it?', 'Want me to show what changed since you approved it?', 'diff_spec', { query: null })
      if (canDecide) add('approve it', 'Want me to prepare that approval?', 'decide', { decision: 'approved', note: null })
      break
    case 'defer_item':
      add('what needs me', 'Want me to walk through what needs you?', 'needs_you')
      add('plan a feature', 'Want to plan a feature?', 'start_ritual', { query: 'plan a feature' })
      break
    case 'read_reply':
      add('what needs me', 'Want me to walk through what needs you?', 'needs_you')
      add('plan a feature', 'Want to plan a feature?', 'start_ritual', { query: 'plan a feature' })
      break
    case 'explain_why':
      if (hasList) add('tell me about the first one', 'Want me to go through the first one?', 'read_item', { index: 0 })
      add('plan a feature', 'Want to plan a feature?', 'start_ritual', { query: 'plan a feature' })
      break
    case 'switch_product':
      add('list assets', 'Want me to list the assets?', 'list_assets')
      add("what's on my plate", 'Want to hear what is on your plate?', 'my_work', { all: false })
      break
    case 'switch_asset':
      add('who owns this', 'Want to know who owns this?', 'who_owns', { query: null })
      add('what depends on this', 'Want to see what depends on this?', 'dependencies', { query: null })
      break
    case 'list_assets':
      if (hasList) add('open the first one', 'Want me to open the first one?', 'read_item', { index: 0 })
      add('list products', 'Want me to list the products?', 'list_products')
      break
    case 'list_products':
      add('switch to a product', null, null)
      add("what's on my plate", 'Want to hear what is on your plate?', 'my_work', { all: false })
      break
    case 'who_owns':
    case 'dependencies':
      add('what depends on this', 'Want to see what depends on this?', 'dependencies', { query: null })
      add('who owns this', 'Want to know who owns this?', 'who_owns', { query: null })
      break
    case 'panel':
      add("what's waiting for review", "Want to see what's waiting for review?", 'review_queue', { all: false })
      add('plan a feature', 'Want to plan a feature?', 'start_ritual', { query: 'plan a feature' })
      break
    case 'search':
      if (hasList) add('tell me about the first one', 'Want me to go through the first one?', 'read_item', { index: 0 })
      add('plan a feature', 'Want to plan a feature?', 'start_ritual', { query: 'plan a feature' })
      break
    case 'affirm':
    case 'decline':
    case 'decline_offer':
      add("what's waiting for review", "Want me to pull up what's waiting for review?", 'review_queue', { all: false })
      add('plan a feature', 'Want to plan a feature?', 'start_ritual', { query: 'plan a feature' })
      break
    default:
      add("what's on my plate", 'Want to hear what is on your plate?', 'my_work', { all: false })
      add('plan a feature', 'Want to plan a feature?', 'start_ritual', { query: 'plan a feature' })
  }
  return list
}

/** User-voice suggestions for the "You could say" panel. */
export function suggestionsFor(intent, ctx = {}, out = {}) {
  return suggestionEntries(intent, ctx, out).map((e) => e.say)
}

/** Assistant-voice offers the reply may end with: { say, question, intent, args, mutating }. */
export function offersFor(intent, ctx = {}, out = {}) {
  return suggestionEntries(intent, ctx, out)
    .filter((e) => e.offer && e.intent)
    .map((e) => ({ say: e.say, question: e.offer, intent: e.intent, args: e.args, mutating: e.mutating }))
}
