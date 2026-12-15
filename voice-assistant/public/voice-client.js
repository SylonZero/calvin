/* VoiceClient — browser side of the Pipecat speech pipeline.
 *
 * Mic audio is captured with an AudioWorklet, downsampled to 16 kHz Int16 PCM
 * (see /pcm-worklet.js), and streamed over a WebSocket to the Python Pipecat
 * voice service. The service runs Silero VAD + Smart Turn + local STT + Kokoro
 * TTS and sends back 24 kHz Int16 PCM TTS audio as binary frames plus JSON
 * control events (transcript, assistant result, interruption, errors).
 */

const VOICE_OUTPUT_RATE = 24000

export class VoiceClient {
  constructor({ onEvent }) {
    this.onEvent = onEvent || (() => {})
    this.ws = null
    this.stream = null
    this.captureCtx = null
    this.captureNode = null
    this.playCtx = null
    this.nextPlayTime = 0
    this.sources = new Set()
    this.connected = false
    this.speaking = false
    this.muted = false
  }

  get isConnected() {
    return this.connected
  }

  async connect(sessionId, { voiceUrl } = {}) {
    if (this.connected) return
    const base = voiceUrl || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.hostname}:4180`
    const url = `${base.replace(/\/$/, '')}/ws?sessionId=${encodeURIComponent(sessionId)}`

    // 1. Microphone + capture worklet
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    })
    this.captureCtx = new AudioContext()
    await this.captureCtx.audioWorklet.addModule('/pcm-worklet.js')
    const source = this.captureCtx.createMediaStreamSource(this.stream)
    this.captureNode = new AudioWorkletNode(this.captureCtx, 'pcm-capture')
    this.captureNode.port.onmessage = (e) => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(e.data)
    }
    source.connect(this.captureNode)

    // 2. Playback context (Kokoro speaks at 24 kHz)
    this.playCtx = new AudioContext({ sampleRate: VOICE_OUTPUT_RATE })
    this.nextPlayTime = 0

    // 3. WebSocket to the Pipecat service
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(url)
      ws.binaryType = 'arraybuffer'
      let opened = false
      ws.onopen = () => {
        opened = true
        this.ws = ws
        this.connected = true
        resolve()
      }
      ws.onmessage = (ev) => this.#handleMessage(ev)
      ws.onerror = () => {
        if (!opened) reject(new Error('Could not reach the voice service (is the Pipecat service running on :4180?)'))
      }
      ws.onclose = () => {
        const wasConnected = this.connected
        this.connected = false
        this.ws = null
        this.stopPlayback()
        if (wasConnected) this.onEvent({ type: 'voice_disconnected' })
        else reject(new Error('Voice service closed the connection'))
      }
    })
  }

  disconnect() {
    try {
      this.ws?.close()
    } catch {
      /* ignore */
    }
    this.ws = null
    this.connected = false
    try {
      this.captureNode?.port.close()
      this.captureNode?.disconnect()
      this.stream?.getTracks().forEach((t) => t.stop())
      this.captureCtx?.close()
      this.playCtx?.close()
    } catch {
      /* ignore */
    }
    this.captureNode = null
    this.stream = null
    this.captureCtx = null
    this.playCtx = null
    this.stopPlayback()
  }

  #handleMessage(ev) {
    if (typeof ev.data === 'string') {
      let msg
      try {
        msg = JSON.parse(ev.data)
      } catch {
        return
      }
      if (msg.type === 'interrupt') {
        this.stopPlayback()
      } else if (msg.type === 'tts_end') {
        this.#markSpeaking(false)
      } else if (msg.type === 'tts_start') {
        this.#markSpeaking(true)
      }
      this.onEvent(msg)
      return
    }
    this.#playPcm(ev.data)
  }

  #markSpeaking(active) {
    this.speaking = active
    this.onEvent({ type: 'speaking', active })
  }

  #playPcm(arrayBuffer) {
    if (this.muted) return
    if (!this.playCtx || !arrayBuffer || arrayBuffer.byteLength < 2) return
    const i16 = new Int16Array(arrayBuffer)
    const f32 = new Float32Array(i16.length)
    for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 32768
    const buf = this.playCtx.createBuffer(1, f32.length, VOICE_OUTPUT_RATE)
    buf.copyToChannel(f32, 0)
    const src = this.playCtx.createBufferSource()
    src.buffer = buf
    src.connect(this.playCtx.destination)
    const now = this.playCtx.currentTime
    if (this.nextPlayTime < now + 0.03) this.nextPlayTime = now + 0.03
    src.start(this.nextPlayTime)
    this.nextPlayTime += buf.duration
    this.sources.add(src)
    src.onended = () => {
      this.sources.delete(src)
      if (!this.sources.size) this.#markSpeaking(false)
    }
    if (!this.speaking) this.#markSpeaking(true)
  }

  /** Barge-in: stop all queued TTS audio immediately. */
  stopPlayback() {
    for (const s of this.sources) {
      try {
        s.stop()
      } catch {
        /* ignore */
      }
    }
    this.sources.clear()
    this.nextPlayTime = 0
    if (this.speaking) this.#markSpeaking(false)
  }
}
