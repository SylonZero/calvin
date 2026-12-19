import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { KOKORO_VOICES, SPEED_MAX, SPEED_MIN, VALID_VOICE_IDS, voiceLabel } from '../config/voice-options.mjs'
import { SettingsStore, normalizeVoice } from '../config/settings-store.mjs'

test('curated voices include British male options and a default', () => {
  assert.ok(VALID_VOICE_IDS.has('af_heart'))
  assert.ok(VALID_VOICE_IDS.has('bm_george'))
  assert.ok(VALID_VOICE_IDS.has('bm_lewis'))
  const britishMale = KOKORO_VOICES.filter((v) => v.accent === 'British English' && v.gender === 'male')
  assert.ok(britishMale.length >= 2)
  assert.match(voiceLabel('bm_george'), /British English, male/)
})

test('normalizeVoice falls back to af_heart for unknown voices and clamps speed', () => {
  assert.equal(normalizeVoice({ voice: 'bm_george', speed: 1.1 }).voice, 'bm_george')
  assert.equal(normalizeVoice({ voice: 'made-up' }).voice, 'af_heart')
  assert.equal(normalizeVoice({ speed: 9 }).speed, SPEED_MAX)
  assert.equal(normalizeVoice({ speed: 0 }).speed, SPEED_MIN)
  assert.equal(normalizeVoice({ speed: 'nope' }).speed, 1.0)
  assert.equal(normalizeVoice({ speed: -2 }).speed, SPEED_MIN)
  assert.equal(normalizeVoice({ language: 'fr' }).language, 'en')
})

test('settings store persists voice settings and reads env fallbacks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-voice-test-'))
  const file = path.join(dir, 'config.json')
  const store = new SettingsStore({ filePath: file, env: { KOKORO_VOICE: 'bm_george', KOKORO_SPEED: '1.15' } })
  assert.equal(store.voice.voice, 'bm_george')
  assert.equal(store.voice.speed, 1.15)

  const updated = store.updateVoice({ voice: 'bf_emma', speed: 0.9 })
  assert.equal(updated.voice, 'bf_emma')
  assert.equal(updated.speed, 0.9)
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(raw.voice, { voice: 'bf_emma', speed: 0.9, language: 'en' })
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(store.redacted().voice.voice, 'bf_emma')
})
