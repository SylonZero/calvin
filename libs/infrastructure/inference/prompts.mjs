/**
 * Shared route/respond prompts for OpenAI-compatible local providers.
 * Mirrors the prompts in services/voice/inference.py so every provider is
 * asked the same questions; results are always validated by policy.mjs.
 */

export const ROUTE_SYSTEM_PROMPT = `You are the intent router for a voice assistant that works with a CodePlans workspace.

Map the user's utterance to exactly one intent and its arguments. Return ONLY a JSON object with keys "intent", "args", "confidence" (0.0 to 1.0) and "reason" (a few words). No markdown, no code fences.

Allowed intents and args:
- "switch_product": {"query": "<product name or slug>"}
- "switch_asset": {"query": "<asset name>"}
- "list_products": {}
- "list_assets": {}
- "where_am_i": {}
- "who_owns": {"query": "<asset name or null for the current asset>"}
- "dependencies": {"query": "<asset name or null for the current asset>"}
- "search": {"query": "<text>"}
- "my_work": {"all": true|false} — the user's My Work summary: everything waiting on them, what's on their plate / desk / queue, an overview of their work
- "needs_you": {}
- "in_flight": {} — only plans and tasks currently in progress
- "watching": {}
- "panel": {"panel": one of "ownedAssets","staleDeliveries","reviewQueue","coordination","unlinkedSpecs","plansAtRisk","releaseReadiness","mergedNotShipped"}
- "review_queue": {"all": true|false}
- "review_section": {"section": one of "blocking","look_again","catch_up","requested","unrequested","optional"}
- "read_item": {"index": <0-based integer>}
- "next_item": {}
- "read_focus": {}
- "explain_why": {}
- "switch_lens": {"lens": one of "developer","code_owner","architect","eng_manager"}
- "unknown": {}

Rules:
- Never choose "confirm", "cancel", "approve", "decide" or "note" — the application handles confirmations and review decisions deterministically.
- Use the context to resolve pronouns ("this", "it", "the first one").
- If the utterance is not a request you can map, return "unknown" with low confidence.`

export const RESPOND_SYSTEM_PROMPT = `You are the spoken voice of a CodePlans assistant. Rewrite the draft reply into a natural, concise spoken answer.

Rules:
- 1 to 3 sentences, at most 60 words. Warm, clear, direct.
- Keep every fact, number, name, title, date, version and status exactly as in the draft. Do not invent facts.
- Do not start with a label or prefix like "Answer:" or "Reply:"; just say the reply.
- Do not add actions, offers or questions the draft does not contain.
- Plain spoken text only: no markdown, no lists, no JSON, no code, no emojis.
- Output only the spoken reply, nothing else.`

export function routeUserMessage(utterance, context) {
  return `Context: ${JSON.stringify(context || {}, null, 0)}\nUtterance: ${utterance}\nReturn the JSON object now.`
}

export function respondUserMessage({ utterance, intent, templateSpeech, detail = '', state = {} }) {
  return JSON.stringify({
    user_said: utterance,
    intent,
    draft_reply: templateSpeech,
    detail: String(detail || '').slice(0, 2500),
    state: state || {},
  })
}
