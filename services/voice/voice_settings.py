"""Voice settings for the speech service: curated Kokoro voices, speed bounds
and language validation. Kept dependency-free so it can be unit-tested."""

from typing import Any

# Curated Kokoro v1.0 voices (English). b* voices use the British English lang.
KOKORO_VOICES = [
    {"id": "af_heart", "label": "Heart — American English, female (default)", "accent": "American English", "gender": "female"},
    {"id": "af_bella", "label": "Bella — American English, female", "accent": "American English", "gender": "female"},
    {"id": "am_michael", "label": "Michael — American English, male", "accent": "American English", "gender": "male"},
    {"id": "am_adam", "label": "Adam — American English, male", "accent": "American English", "gender": "male"},
    {"id": "bf_emma", "label": "Emma — British English, female", "accent": "British English", "gender": "female"},
    {"id": "bm_george", "label": "George — British English, male", "accent": "British English", "gender": "male"},
    {"id": "bm_lewis", "label": "Lewis — British English, male", "accent": "British English", "gender": "male"},
]
VALID_VOICE_IDS = {v["id"] for v in KOKORO_VOICES}
DEFAULT_VOICE = "af_heart"
SPEED_MIN, SPEED_MAX, SPEED_DEFAULT = 0.8, 1.25, 1.0
SUPPORTED_LANGUAGES = ["en"]


def resolve_voice(voice: str | None) -> str:
    """Validate a voice id against the curated list; fall back to af_heart with a warning."""
    candidate = str(voice or "").strip() or DEFAULT_VOICE
    if candidate not in VALID_VOICE_IDS:
        print(f"[voice] unknown voice '{candidate}' — falling back to {DEFAULT_VOICE}", flush=True)
        return DEFAULT_VOICE
    return candidate


def resolve_speed(speed: Any) -> float:
    try:
        value = float(speed)
    except (TypeError, ValueError):
        return SPEED_DEFAULT
    if value != value:  # NaN
        return SPEED_DEFAULT
    return max(SPEED_MIN, min(SPEED_MAX, value))


def resolve_language(language: str | None) -> str:
    candidate = str(language or "en").strip().lower()
    return candidate if candidate in SUPPORTED_LANGUAGES else "en"


def config_from_env(env: dict[str, str] | None = None) -> dict[str, Any]:
    """Build the initial voice config from environment variables."""
    import os as _os

    source = _os.environ if env is None else env
    return {
        "voice": resolve_voice(source.get("KOKORO_VOICE")),
        "speed": resolve_speed(source.get("KOKORO_SPEED", SPEED_DEFAULT)),
        "language": resolve_language(source.get("VOICE_LANGUAGE")),
    }


