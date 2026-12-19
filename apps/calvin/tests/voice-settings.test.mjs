import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

function startFakeSpeech() {
  const voiceCalls = []
  const previewCalls = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const json = body ? JSON.parse(body) : {}
      if (req.method === 'POST' && req.url === '/voice/config') {
        voiceCalls.push(json)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, voice: json }))
        return
      }
      if (req.method === 'POST' && req.url === '/tts/preview') {
        previewCalls.push(json)
        // Minimal WAV header + a few bytes of PCM
        const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.alloc(40)])
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'X-Calvin-Voice': json.voice || 'af_heart' })
        res.end(wav)
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, voiceCalls, previewCalls })))
}

async function waitFor(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return res
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 120))
  }
  throw new Error(`timed out waiting for ${url}`)
}

async function jsonReq(url, method, body) {
  const res = await fetch(url, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, data: await res.json() }
}

test('voice settings: options, save + speech service update, preview, validation', async (t) => {
  const speech = await startFakeSpeech()
  const speechUrl = `http://127.0.0.1:${speech.server.address().port}`
  const port = await freePort()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-voice-test-'))
  const settingsFile = path.join(dir, 'config.json')
  fs.writeFileSync(settingsFile, JSON.stringify({ nodePort: port, voicePort: 4180, voiceEnabled: true }))
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
    env: { ...process.env, PORT: String(port), CODEPLANS_API_KEY: '', CODEPLANS_KEYS_FILE: '/nonexistent/keys.json', CALVIN_SETTINGS_FILE: settingsFile, VOICE_HTTP_URL: speechUrl },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    child.kill('SIGTERM')
    speech.server.close()
  })
  const base = `http://127.0.0.1:${port}`.replace('0.0.0.1', '127.0.0.1')
  await waitFor(`${base}/api/config`)

  const opts = (await jsonReq(`${base}/api/settings/voice/options`, 'GET')).data
  assert.ok(opts.voices.some((v) => v.id === 'bm_george' && /British English, male/.test(v.label)))
  assert.deepEqual(opts.languages.map((l) => l.code), ['en'])
  assert.equal(opts.speed.min, 0.8)
  assert.equal(opts.speed.max, 1.25)
  assert.equal(opts.current.voice, 'af_heart')

  // Save a British male voice + speed
  let res = await jsonReq(`${base}/api/settings/voice`, 'PUT', { voice: 'bm_george', speed: 1.1, language: 'en' })
  assert.equal(res.status, 200)
  assert.equal(res.data.ok, true)
  assert.equal(res.data.voice.voice, 'bm_george')
  assert.equal(res.data.voice.speed, 1.1)
  assert.equal(res.data.voice.label, 'George — British English, male')
  assert.equal(res.data.speechServiceUpdated, true)
  assert.deepEqual(speech.voiceCalls.at(-1), { voice: 'bm_george', speed: 1.1, language: 'en' })
  const raw = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.deepEqual(raw.voice, { voice: 'bm_george', speed: 1.1, language: 'en' })

  let cfg = (await jsonReq(`${base}/api/config`, 'GET')).data
  assert.equal(cfg.voice.voice, 'bm_george')
  assert.match(cfg.voice.label, /British English, male/)

  // Preview returns audio/wav from the speech service
  const preview = await fetch(`${base}/api/settings/voice/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ voice: 'bm_george', speed: 1.05 }),
  })
  assert.equal(preview.status, 200)
  assert.equal(preview.headers.get('content-type'), 'audio/wav')
  const bytes = Buffer.from(await preview.arrayBuffer())
  assert.equal(bytes.subarray(0, 4).toString(), 'RIFF')
  assert.equal(speech.previewCalls.at(-1).voice, 'bm_george')
  assert.equal(speech.previewCalls.at(-1).speed, 1.05)

  // Validation
  res = await jsonReq(`${base}/api/settings/voice`, 'PUT', { voice: 'not-a-voice' })
  assert.equal(res.status, 400)
  assert.equal(res.data.error.code, 'invalid_voice')
  res = await jsonReq(`${base}/api/settings/voice`, 'PUT', { language: 'fr' })
  assert.equal(res.status, 400)
  assert.equal(res.data.error.code, 'unsupported_language')

  // Speed clamps to the allowed range
  res = await jsonReq(`${base}/api/settings/voice`, 'PUT', { speed: 9 })
  assert.equal(res.data.voice.speed, 1.25)
  cfg = (await jsonReq(`${base}/api/config`, 'GET')).data
  assert.equal(cfg.voice.speed, 1.25)
})

test('voice preview reports a clear error when the speech service is unavailable', async (t) => {
  const port = await freePort()
  const deadVoicePort = await freePort()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-voice-test-'))
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
    env: { ...process.env, PORT: String(port), CODEPLANS_API_KEY: '', CODEPLANS_KEYS_FILE: '/nonexistent/keys.json', CALVIN_SETTINGS_FILE: path.join(dir, 'config.json'), VOICE_HTTP_URL: `http://127.0.0.1:${deadVoicePort}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => child.kill('SIGTERM'))
  const base = `http://127.0.0.1:${port}`
  await waitFor(`${base}/api/config`)
  const res = await fetch(`${base}/api/settings/voice/preview`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(res.status, 503)
  const data = await res.json()
  assert.equal(data.ok, false)
  assert.match(data.error, /speech service is not reachable/i)
})
