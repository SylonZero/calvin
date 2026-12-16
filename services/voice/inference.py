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

# Curated models offered in the Jarvis settings/wizard for the bundled runtime.
# Models download on demand into the Hugging Face cache on first load.
CURATED_MODELS = [
    "mlx-community/Qwen2.5-3B-Instruct-4bit",
    "mlx-community/Qwen2.5-7B-Instruct-4bit",
    "mlx-community/gemma-2-9b-it-4bit",
]


def model_from_env(env: dict[str, str] | None = None) -> str:
    """Resolve the configured model id from INFERENCE_MODEL (default when empty)."""
    source = os.environ if env is None else env
    model = str(source.get("INFERENCE_MODEL", "") or "").strip()
    return model or DEFAULT_MODEL

ROUTE_SYSTEM_PROMPT = """You are the intent router for a voice assistant that works with a CodePlans workspace.

Map the user's utterance to exactly one intent and its arguments. Return ONLY a JSON object with keys "intent", "args", "confidence" (0.0 to 1.0) and "reason" (a few words). No markdown, no code fences.

Allowed intents and args:
- "switch_product": {"query": "<product name or slug>"} — change the active product
- "switch_asset": {"query": "<asset name>"} — open an asset in the active product
- "list_products": {} — list products
- "list_assets": {} — list assets of the active product
- "where_am_i": {} — current user, lens, product, asset
- "who_owns": {"query": "<asset name or null for the current asset>"} — asset owners and product roles
- "dependencies": {"query": "<asset name or null for the current asset>"} — what an asset depends on / what depends on it
- "search": {"query": "<text>"} — search CodePlans
- "my_work": {"all": true|false} — the user's My Work summary: everything waiting on them, what's on their plate / desk / queue, an overview of their work (all=true means across all products)
- "needs_you": {} — walk through the items that need the user's attention or a decision
- "in_flight": {} — only the plans and tasks currently in progress (not the whole My Work queue)
- "watching": {} — items the user watches
- "panel": {"panel": one of "ownedAssets","staleDeliveries","reviewQueue","coordination","unlinkedSpecs","plansAtRisk","releaseReadiness","mergedNotShipped"}
- "review_queue": {"all": true|false} — review queue summary
- "review_section": {"section": one of "blocking","look_again","catch_up","requested","unrequested","optional"}
- "read_item": {"index": <0-based integer>} — read an item from the last list that was spoken
- "next_item": {} — read the next item in the last list
- "read_focus": {} — re-read the item currently in focus
- "explain_why": {} — explain why the focused item is ranked where it is
- "switch_lens": {"lens": one of "developer","code_owner","architect","eng_manager"}
- "unknown": {} — anything you cannot map confidently

Rules:
- Never choose "confirm", "cancel", "approve", "decide" or "note" — the application handles confirmations and review decisions deterministically.
- Use the context to resolve pronouns ("this", "it", "the first one").
- If the utterance is not a request you can map, return "unknown" with low confidence."""

RESPOND_SYSTEM_PROMPT = """You are the spoken voice of a CodePlans assistant. Rewrite the draft reply into a natural, concise spoken answer.

Rules:
- 1 to 3 sentences, at most 60 words. Warm, clear, direct.
- Keep every fact, number, name, title, date, version and status exactly as in the draft. Do not invent facts.
- Do not start with a label or prefix like "Answer:" or "Reply:"; just say the reply.
- Do not add actions, offers or questions the draft does not contain.
- Plain spoken text only: no markdown, no lists, no JSON, no code, no emojis.
- Output only the spoken reply, nothing else."""

_CODE_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)


def parse_route_json(raw: str) -> dict[str, Any]:
    """Parse a model reply into {intent, args, confidence, reason}. Raises ValueError."""
    text = _CODE_FENCE.sub("", (raw or "").strip()).strip()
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
    return {
        "intent": intent.strip(),
        "args": args,
        "confidence": confidence,
        "reason": reason.strip() if isinstance(reason, str) else "",
    }


def clean_spoken_text(raw: str, max_chars: int = 600) -> str:
    """Clean a model reply for speech. Raises ValueError if it is not usable."""
    text = (raw or "").strip()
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
            max_tokens=120,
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
    ) -> dict[str, Any]:
        started = time.monotonic()
        payload = {
            "user_said": utterance,
            "intent": intent,
            "draft_reply": template_speech,
            "detail": (detail or "")[:2500],
            "state": state or {},
        }
        raw = await self._chat(
            [{"role": "system", "content": RESPOND_SYSTEM_PROMPT}, {"role": "user", "content": json.dumps(payload, ensure_ascii=False)}],
            max_tokens=self.max_tokens,
        )
        speech = clean_spoken_text(raw)
        return {"speech": speech, "ms": int((time.monotonic() - started) * 1000)}


def runtime_from_env() -> LocalInferenceRuntime:
    enabled = os.environ.get("LOCAL_INFERENCE", "").strip().lower() in ("1", "true", "yes", "on")
    return LocalInferenceRuntime(
        enabled=enabled,
        model=model_from_env(),
        max_tokens=int(os.environ.get("INFERENCE_MAX_TOKENS", "160")),
        timeout=float(os.environ.get("INFERENCE_TIMEOUT", "30")),
    )
