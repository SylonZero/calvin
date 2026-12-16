/**
 * Curated Kokoro v1.0 English voices and voice-setting bounds.
 * Mirrors KOKORO_VOICES / SPEED_* in services/voice/server.py; both sides
 * validate independently and fall back to af_heart on an unknown voice id.
 */

export const KOKORO_VOICES = [
  { id: 'af_heart', label: 'Heart — American English, female (default)', accent: 'American English', gender: 'female' },
  { id: 'af_bella', label: 'Bella — American English, female', accent: 'American English', gender: 'female' },
  { id: 'am_michael', label: 'Michael — American English, male', accent: 'American English', gender: 'male' },
  { id: 'am_adam', label: 'Adam — American English, male', accent: 'American English', gender: 'male' },
  { id: 'bf_emma', label: 'Emma — British English, female', accent: 'British English', gender: 'female' },
  { id: 'bm_george', label: 'George — British English, male', accent: 'British English', gender: 'male' },
  { id: 'bm_lewis', label: 'Lewis — British English, male', accent: 'British English', gender: 'male' },
]

export const VALID_VOICE_IDS = new Set(KOKORO_VOICES.map((v) => v.id))
export const DEFAULT_VOICE = 'af_heart'
export const SPEED_MIN = 0.8
export const SPEED_MAX = 1.25
export const SPEED_DEFAULT = 1.0
export const SUPPORTED_LANGUAGES = [
  { code: 'en', label: 'English', note: 'American and British English voices. More languages are planned.' },
]

export function voiceLabel(id) {
  return KOKORO_VOICES.find((v) => v.id === id)?.label || id || DEFAULT_VOICE
}
