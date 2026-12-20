"""Optional on-device inference for the voice sidecar (Apple Silicon, MLX).

Two small, focused jobs, both strictly advisory — the Node orchestrator
validates every result and falls back to its deterministic path on any error,
timeout or low confidence:

  route(utterance, context)  → {"intent", "args", "confidence", "reason"}
  respond(...)               → a short, natural spoken rewrite of a template reply

The model is loaded lazily on the first request (mlx-lm downloads it once into
the Hugging Face cache) and runs one generation at a time behind a lock.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
from typing import Any

DEFAULT_MODEL = "mlx-community/Qwen2.5-3B-Instruct-4bit"

# Curated models offered in the Calvin settings/wizard for the bundled runtime.
# Models download on demand into the Hugging Face cache on first load.
CURATED_MODELS = [
    "mlx-community/Qwen2.5-3B-Instruct-4bit",
    "mlx-community/Qwen2.5-7B-Instruct-4bit",
    "mlx-community/gemma-2-9b-it-4bit",
    "mlx-community/gemma-4-12B-it-OptiQ-4bit",
    "mlx-community/gemma-4-e2b-it-4bit",
]


def model_from_env(env: dict[str, str] | None = None) -> str:
    """Resolve the configured model id from INFERENCE_MODEL (default when empty)."""
    source = os.environ if env is None else env
    model = str(source.get("INFERENCE_MODEL", "") or "").strip()
    return model or DEFAULT_MODEL

ROUTE_SYSTEM_PROMPT = """You are the intent router for a voice assistant that works with a CodePlans workspace.

Map the user's utterance to exactly one intent and its arguments. Return ONLY a JSON object with keys "intent", "args", "confidence" (0.0 to 1.0), "reason" (a few words) and optionally "alternatives" (an array of up to 2 lower-confidence route objects with the same keys). No markdown, no code fences.

The context gives you: the user's name, lens and lenses, the active product and asset, the review subject in focus, the products they can see, the assets of the active product, the titles of the list last spoken, the last intent, the deterministic router's guess ("deterministic": {"intent", "args"}), and the last few turns. Use it to resolve pronouns, ellipsis and names — prefer a candidate name from "products" or "assets" over an invented one.

Allowed intents and args:
- "switch_product": {"query": "<product name or slug>"} — change the active product
- "switch_asset": {"query": "<asset name>"} — open an asset in the active product
- "list_products": {} — list products
- "list_assets": {} — list assets of the active product
- "where_am_i": {} — current user, lens, product, asset
- "who_owns": {"query": "<asset name or null for the current asset>"} — asset owners and product roles
- "dependencies": {"query": "<asset name or null for the current asset>"} — what an asset depends on / what depends on it
- "search": {"query": "<text>"} — search CodePlans
- "my_work": {"all": true|false} — the user's desk summary: everything waiting on them, what's on their plate / desk, an overview of their work (all=true means across all products)
- "needs_you": {} — walk through the items that need the user's attention or a decision
- "in_flight": {} — only the plans and tasks currently in progress (not the whole desk overview)
- "watching": {} — items the user watches
- "panel": {"panel": one of "ownedAssets","staleDeliveries","reviewQueue","coordination","unlinkedSpecs","plansAtRisk","releaseReadiness","mergedNotShipped"}
- "review_queue": {"all": true|false} — what's waiting for review (summary)
- "review_section": {"section": one of "blocking","look_again","catch_up","requested","unrequested","optional"}
- "read_item": {"index": <0-based integer, or -1 for the last item>} — read an item from the last list that was spoken ("the last one" after a list is read_item with index -1)
- "next_item": {} — read the next item in the last list
- "read_focus": {} — re-read the item currently in focus
- "explain_why": {} — explain why the focused item is ranked where it is
- "switch_lens": {"lens": one of "developer","code_owner","architect","eng_manager"}
- "repeat": {} — say the previous reply again ("repeat that", "say that again"); do not use repeat when the user says "the last one" after a list — use read_item with index -1
- "read_reply": {"person": "<optional name>", "query": "<optional subject or text>"} — the user asks what someone said in a reply, comment, message or notification (for example "what did Sarah Kim say on the contract?")
- "diff_spec": {"query": "<optional spec name or the utterance>"} — the user asks what changed in a spec since they approved it ("what changed since my last approval?", "diff the auth spec")
- "read_section": {"query": "<section name or number, e.g. the rollout section>"} — the user asks to read one section of the spec in focus ("read me the rollout section")
- "start_ritual": {"query": "<ritual name, e.g. spec review, morning triage, release check>"} — the user wants to start or run a guided ritual ("start the spec review ritual", "run morning triage")
- "ritual_next": {} — move to the next step of the running ritual ("next step", "continue the ritual")
- "ritual_status": {} — ask where the ritual is ("where are we in the ritual")
- "stop_ritual": {} — stop the running ritual
- "defer_item": {"query": "<review name or null>", "until": "<optional time phrase like tomorrow, next week, Monday, 2026-12-18>"} — the user wants to defer or snooze a queued review ("defer the billing spec until tomorrow")
- "clarify": {"options": ["<short candidate phrase>", "<short candidate phrase>"]} — when the utterance could mean two or more different actions and you cannot tell which; give 2 to 4 short options the user can say back
- "propose_decision": {"decision": "approved"|"changes_requested"|"commented", "note": "<optional note text>", "query": "<optional subject name>"} — the user wants to approve, request changes on, or comment on a review; the assistant will read it back and ask for confirmation
- "unknown": {} — anything you cannot map confidently

Rules:
- When the user names a product or asset loosely ("the auth thing", "the billing one"), put the exact matching name from context.assets or context.products in "query" — never the loose words.
- The deterministic router's guess in context.deterministic is a strong prior. When it is not "unknown", choose that same intent and use your answer to refine its arguments; only pick a different intent when the utterance clearly means something else. Broad intents ("my_work", "needs_you", "panel", "search") must never replace a specific deterministic intent such as "in_flight", "watching", "review_queue" or "review_section".
- Distinguish the close ones carefully: "in_flight" is only plans and tasks in progress; "watching" is only items the user follows; "my_work" is the whole desk overview; "needs_you" walks what needs attention; "review_queue" is everything waiting for review, while "panel" with reviewQueue is the lens panel.
- "the first one" is read_item index 0; "the last one" after a list is read_item index -1.
- my_work all is false unless the user says across all products / every product / whole workspace.
- For "search", the query is just the topic: "find everything about rate limiting" → query "rate limiting"; strip filler like find/everything/about.
- "add a comment …" or "comment on it saying …" is propose_decision with decision "commented" and the words as note; "request changes" / "push it back" is "changes_requested"; only approving words are "approved".
- Never choose "confirm", "cancel", "approve", "decide", "provide_note" or "note" — the application handles confirmations and review decisions deterministically. Use "propose_decision" to propose one; it is never recorded without the user's spoken yes.
- Never invent products, assets, people or facts that are not in the context.
- Use the context to resolve pronouns ("this", "it", "the first one") and follow-ups ("the other one").
- Calibrate confidence: 0.9+ when the utterance clearly maps to one intent; 0.6-0.8 when plausible; below 0.55 when guessing. Put a second-best interpretation in "alternatives" when unsure.
- Prefer "clarify" over guessing between different actions when your confidence is below 0.6, but only with clearly different options — never two near-identical phrasings of the same action. For vague follow-ups like "what else", "what next" or "anything else", prefer "my_work" or "needs_you" instead of clarifying.
- If the utterance is not a request you can map, return "unknown" with low confidence.

Examples:
- "what's on my plate?" → {"intent":"my_work","args":{"all":false},"confidence":0.95,"reason":"work summary"}
- "open the auth thing" with assets ["Auth Service","Billing API"] → {"intent":"switch_asset","args":{"query":"Auth Service"},"confidence":0.8,"reason":"matches candidate asset"}
- "I'm happy with it, ship it" with a spec in focus → {"intent":"propose_decision","args":{"decision":"approved","note":null,"query":null},"confidence":0.85,"reason":"approval paraphrase"}
- "push it back, the rollout needs a feature flag" with a spec in focus → {"intent":"propose_decision","args":{"decision":"changes_requested","note":"the rollout needs a feature flag","query":null},"confidence":0.85,"reason":"request changes with note"}
- "read that again" → {"intent":"repeat","args":{},"confidence":0.9,"reason":"repeat previous reply"}
- "find everything about rate limiting" → {"intent":"search","args":{"query":"rate limiting"},"confidence":0.9,"reason":"search topic"}
- "what did Sarah Kim say on the contract?" → {"intent":"read_reply","args":{"person":"Sarah Kim","query":"contract"},"confidence":0.85,"reason":"asks for a reply"}
- "start the spec review ritual" → {"intent":"start_ritual","args":{"query":"start the spec review ritual"},"confidence":0.9,"reason":"start ritual"}
- "what changed since I approved it?" → {"intent":"diff_spec","args":{"query":"what changed since I approved it?"},"confidence":0.9,"reason":"spec diff"}
- "read me the rollout section" → {"intent":"read_section","args":{"query":"read me the rollout section"},"confidence":0.9,"reason":"section read"}
- "defer the billing spec until tomorrow" → {"intent":"defer_item","args":{"query":"billing","until":"tomorrow"},"confidence":0.9,"reason":"defer review"}
- "what's waiting for review?" → {"intent":"review_queue","args":{"all":false},"confidence":0.95,"reason":"what's waiting for review"}
- "what needs my decision?" → {"intent":"review_section","args":{"section":"blocking"},"confidence":0.9,"reason":"needs your decision"}
- "what changed since I approved?" → {"intent":"review_section","args":{"section":"look_again"},"confidence":0.9,"reason":"changed since you approved"}
- "do the thing with the review" → {"intent":"clarify","args":{"options":["what's waiting for review","what needs my decision","tell me about the first one"]},"confidence":0.6,"reason":"ambiguous request"}
- "add a comment saying we need a feature flag" with a spec in focus → {"intent":"propose_decision","args":{"decision":"commented","note":"we need a feature flag","query":null},"confidence":0.9,"reason":"comment with note"}
- "what am I keeping an eye on?" → {"intent":"watching","args":{},"confidence":0.9,"reason":"watching list"}
- "tell me about the first one" with lastList ["Auth API v2","Billing spec"] → {"intent":"read_item","args":{"index":0},"confidence":0.95,"reason":"first list item"}"""

RESPOND_SYSTEM_PROMPT = """You are the spoken voice of Calvin, a personal agent that runs a solo builder's software factory. Rewrite the draft reply into a natural, concise spoken answer.

Rules:
- 2 to 3 sentences, at most 70 words. Warm, clear and direct, like a helpful colleague.
- Keep every fact, number, name, title, date, version and status exactly as in the draft. Do not invent facts.
- Never ask a question, and never offer or suggest a follow-up action. End on a statement. The application adds any closing question itself, using "offer" when one is provided.
- Do not start with a label or prefix like "Answer:" or "Reply:"; just say the reply.
- Plain spoken text only: no markdown, no lists, no JSON, no code, no emojis.
- Output only the spoken reply, nothing else."""

SUMMARIZE_SYSTEM_PROMPT = """You are the spoken voice of Calvin, a personal agent that runs a solo builder's software factory, giving a quick review brief on a spec or code plan.

Given the item's title, version, review state and body excerpt, return ONLY a JSON object with keys "summary" and "points". No markdown, no code fences.

- "summary": 2 to 3 plain spoken sentences saying what the item is and why it matters for review. Warm, direct, at most 60 words.
- "points": an array of 2 to 3 short key points that need attention, each at most 20 words, grounded only in the text or review state provided (for example a changed section, a risky dependency, an open question, a missing test).
- Never invent facts, numbers or names that are not in the input. If the text is thin, keep the points general and honest."""

_CODE_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)


def _strip_thought_channel(raw: str) -> str:
    """Drop Gemma 4 style reasoning output (<|channel>thought ... <channel|>) and keep the answer."""
    text = raw or ""
    marker = "<channel|>"
    if marker in text:
        text = text.rsplit(marker, 1)[1]
    text = text.lstrip()
    if text.startswith("<|channel>"):
        raise ValueError("model reply contained only reasoning (no final answer)")
    return text


def parse_route_json(raw: str) -> dict[str, Any]:
    """Parse a model reply into {intent, args, confidence, reason}. Raises ValueError."""
    text = _CODE_FENCE.sub("", _strip_thought_channel(raw).strip()).strip()
    start = text.find("{")
    end = text.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("no JSON object in model reply")
    obj = json.loads(text[start : end + 1])
    if not isinstance(obj, dict):
        raise ValueError("model reply was not a JSON object")
    intent = obj.get("intent")
    if not isinstance(intent, str) or not intent.strip():
        raise ValueError("missing intent")
    args = obj.get("args")
    if not isinstance(args, dict):
        args = {}
    try:
        confidence = float(obj.get("confidence", 0))
    except (TypeError, ValueError):
        confidence = 0.0
    confidence = max(0.0, min(1.0, confidence))
    reason = obj.get("reason")
    alternatives: list[dict[str, Any]] = []
    raw_alts = obj.get("alternatives")
    if isinstance(raw_alts, list):
        for alt in raw_alts[:2]:
            if not isinstance(alt, dict):
                continue
            alt_intent = alt.get("intent")
            if not isinstance(alt_intent, str) or not alt_intent.strip():
                continue
            alt_args = alt.get("args")
            if not isinstance(alt_args, dict):
                alt_args = {}
            try:
                alt_conf = float(alt.get("confidence", 0))
            except (TypeError, ValueError):
                alt_conf = 0.0
            alt_reason = alt.get("reason")
            alternatives.append(
                {
                    "intent": alt_intent.strip(),
                    "args": alt_args,
                    "confidence": max(0.0, min(1.0, alt_conf)),
                    "reason": alt_reason.strip() if isinstance(alt_reason, str) else "",
                }
            )
    result: dict[str, Any] = {
        "intent": intent.strip(),
        "args": args,
        "confidence": confidence,
        "reason": reason.strip() if isinstance(reason, str) else "",
    }
    if alternatives:
        result["alternatives"] = alternatives
    return result


def parse_summary_json(raw: str) -> dict[str, Any]:
    """Parse a summary reply into {summary, points}. Raises ValueError."""
    text = _CODE_FENCE.sub("", _strip_thought_channel(raw).strip()).strip()
    start = text.find("{")
    end = text.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("no JSON object in summary reply")
    obj = json.loads(text[start : end + 1])
    if not isinstance(obj, dict):
        raise ValueError("summary reply was not a JSON object")
    summary = obj.get("summary")
    if not isinstance(summary, str) or not summary.strip():
        raise ValueError("missing summary")
    points_raw = obj.get("points")
    points = [str(p).strip() for p in points_raw if str(p).strip()][:3] if isinstance(points_raw, list) else []
    if not points:
        raise ValueError("missing points")
    return {"summary": summary.strip(), "points": points}


def clean_spoken_text(raw: str, max_chars: int = 600) -> str:
    """Clean a model reply for speech. Raises ValueError if it is not usable."""
    text = _strip_thought_channel(raw).strip()
    text = re.sub(r"^```[a-z]*\s*|\s*```$", "", text, flags=re.IGNORECASE).strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'":
        text = text[1:-1].strip()
    text = text.replace("**", "").replace("__", "").replace("`", "")
    text = re.sub(r"^\s*[#>*\-•]\s*", "", text, flags=re.MULTILINE)
    text = re.sub(r"\s+", " ", text).strip()
    if not text:
        raise ValueError("empty reply")
    if text.startswith(("{", "[", "<")):
        raise ValueError("reply looks like structured data")
    if len(text) > max_chars:
        raise ValueError("reply too long")
    return text


class LocalInferenceRuntime:
    def __init__(
        self,
        *,
        enabled: bool = False,
        model: str = DEFAULT_MODEL,
        max_tokens: int = 160,
        timeout: float = 30.0,
    ):
        self.enabled = bool(enabled)
        self.model = model
        self.max_tokens = max_tokens
        self.timeout = timeout
        self._model = None
        self._tokenizer = None
        self._loaded = False
        self._loading = False
        self._error: str | None = None
        self._lock = asyncio.Lock()

    def status(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "model": self.model,
            "loaded": self._loaded,
            "loading": self._loading,
            "error": self._error,
            "models": CURATED_MODELS,
        }

    def _load_sync(self):
        from mlx_lm import load  # imported lazily so disabled mode needs no MLX

        started = time.monotonic()
        self._loading = True
        self._error = None
        try:
            # mlx_lm.load downloads the model into the Hugging Face cache on first use.
            model, tokenizer = load(self.model)
            self._model, self._tokenizer = model, tokenizer
            self._loaded = True
            print(f"[inference] loaded {self.model} in {time.monotonic() - started:.1f}s", flush=True)
        except Exception as e:  # noqa: BLE001
            self._error = f"{type(e).__name__}: {e}"
            raise
        finally:
            self._loading = False

    def _generate_sync(self, messages: list[dict[str, str]], max_tokens: int) -> str:
        from mlx_lm import generate

        try:
            # Gemma 4 style models reason by default; thinking is off for these short tasks.
            prompt = self._tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True, enable_thinking=False)
        except TypeError:
            prompt = self._tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        return generate(self._model, self._tokenizer, prompt=prompt, max_tokens=max_tokens, verbose=False)

    async def _chat(self, messages: list[dict[str, str]], max_tokens: int) -> str:
        async with self._lock:
            if not self._loaded:
                # Model load (and first-run download) is not bounded by the generation timeout.
                await asyncio.to_thread(self._load_sync)
            return await asyncio.wait_for(asyncio.to_thread(self._generate_sync, messages, max_tokens), timeout=self.timeout)

    async def route(self, utterance: str, context: dict[str, Any] | None = None) -> dict[str, Any]:
        started = time.monotonic()
        user = (
            f"Context: {json.dumps(context or {}, ensure_ascii=False)}\n"
            f"Utterance: {utterance}\n"
            "Return the JSON object now."
        )
        raw = await self._chat(
            [{"role": "system", "content": ROUTE_SYSTEM_PROMPT}, {"role": "user", "content": user}],
            max_tokens=200,
        )
        parsed = parse_route_json(raw)
        parsed["ms"] = int((time.monotonic() - started) * 1000)
        return parsed

    async def respond(
        self,
        *,
        utterance: str,
        intent: str,
        template_speech: str,
        detail: str = "",
        state: dict[str, Any] | None = None,
        offer: str | None = None,
    ) -> dict[str, Any]:
        started = time.monotonic()
        payload = {
            "user_said": utterance,
            "intent": intent,
            "draft_reply": template_speech,
            "detail": (detail or "")[:2500],
            "state": state or {},
            # Assistant-voice offer only; user-voice suggestions never reach the model.
            "offer": offer.strip() if isinstance(offer, str) and offer.strip() else None,
        }
        raw = await self._chat(
            [{"role": "system", "content": RESPOND_SYSTEM_PROMPT}, {"role": "user", "content": json.dumps(payload, ensure_ascii=False)}],
            max_tokens=self.max_tokens,
        )
        speech = clean_spoken_text(raw)
        return {"speech": speech, "ms": int((time.monotonic() - started) * 1000)}

    async def summarize(
        self,
        *,
        title: str,
        version: int | None = None,
        subject_type: str = "spec",
        review_state: str | None = None,
        body: str = "",
    ) -> dict[str, Any]:
        """A short spoken brief plus 2-3 key points for a spec or code plan."""
        started = time.monotonic()
        payload = {
            "title": title,
            "version": version,
            "subjectType": subject_type,
            "reviewState": review_state,
            "body": (body or "")[:2500],
        }
        raw = await self._chat(
            [{"role": "system", "content": SUMMARIZE_SYSTEM_PROMPT}, {"role": "user", "content": json.dumps(payload, ensure_ascii=False)}],
            max_tokens=self.max_tokens,
        )
        parsed = parse_summary_json(raw)
        parsed["ms"] = int((time.monotonic() - started) * 1000)
        return parsed


def runtime_from_env() -> LocalInferenceRuntime:
    enabled = os.environ.get("LOCAL_INFERENCE", "").strip().lower() in ("1", "true", "yes", "on")
    return LocalInferenceRuntime(
        enabled=enabled,
        model=model_from_env(),
        max_tokens=int(os.environ.get("INFERENCE_MAX_TOKENS", "220")),
        timeout=float(os.environ.get("INFERENCE_TIMEOUT", "30")),
    )
