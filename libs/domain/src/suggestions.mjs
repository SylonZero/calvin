/**
 * Deterministic follow-up suggestions for the spoken reply.
 *
 * The reply humanizer may end with at most one of these, phrased naturally.
 * They are derived from the intent and session state so the model never has to
 * invent an available action.
 */

export function suggestionsFor(intent, ctx = {}, _out = {}) {
  const list = []
  const add = (...items) => {
    for (const item of items) {
      if (item && !list.includes(item) && list.length < 3) list.push(item)
    }
  }
  const focus = ctx.focusReview
  const canDecide = Boolean(focus && (focus.canDecide || focus.canRatify))
  // A running ritual drives the suggestions: the current step's prompt first.
  if (ctx.ritual && !ctx.ritual.completed) {
    const step = ctx.ritual.steps?.[ctx.ritual.stepIndex]
    const choices = ctx.ritual.choices || []
    if (choices.length) {
      for (const c of choices.slice(0, 3)) add(c.utterance)
      add('stop the ritual')
      return list
    }
    if (step?.prompt || step?.say) add(step.prompt || step.say)
    add('next step', 'stop the ritual')
    return list
  }

  switch (intent) {
    case 'my_work':
    case 'needs_you':
      add('tell me about the first one', "what's in flight")
      break
    case 'in_flight':
      add('what needs me', "what's on my plate")
      break
    case 'watching':
      add("what's on my plate", 'review queue')
      break
    case 'review_queue':
    case 'review_section':
      add('tell me about the first one', "what's blocking", 'catch up')
      break
    case 'read_item':
    case 'next_item':
    case 'read_focus':
      if (canDecide) add('approve it', 'request changes', 'comment on it')
      else add('review queue', "what's on my plate")
      break
    case 'diff_spec':
      add('read me the changed section', 'tell me about the first one')
      break
    case 'read_section':
      add('what changed since I approved it?', 'approve it')
      break
    case 'defer_item':
      add('what needs me', 'review queue')
      break
    case 'read_reply':
      add('what needs me', 'review queue')
      break
    case 'explain_why':
      add('tell me about the first one', 'review queue')
      break
    case 'switch_product':
      add('list assets', "what's on my plate")
      break
    case 'switch_asset':
      add('who owns this', 'what depends on this')
      break
    case 'list_assets':
      add('open the first one', 'list products')
      break
    case 'list_products':
      add('switch to a product', "what's on my plate")
      break
    case 'who_owns':
    case 'dependencies':
      add('what depends on this', 'who owns this')
      break
    case 'panel':
      add('review queue', "what's on my plate")
      break
    case 'search':
      add('tell me about the first one', 'review queue')
      break
    default:
      add("what's on my plate", 'review queue')
  }
  return list
}
