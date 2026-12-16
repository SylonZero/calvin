/* AudioWorklet: captures microphone Float32 samples, downsamples to 16 kHz
 * mono, converts to Int16 PCM, and posts ~40 ms ArrayBuffers to the main thread.
 * The main thread forwards them to the Pipecat WebSocket voice service.
 */
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.targetRate = 16000
    this.ratio = sampleRate / this.targetRate
    this.pos = 0
    this.last = 0
    this.out = []
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (!ch) return true
    const len = ch.length
    let pos = this.pos
    while (pos < len) {
      const i0 = Math.floor(pos)
      const frac = pos - i0
      const a = i0 === 0 ? this.last : ch[i0 - 1]
      const b = ch[i0]
      const s = a + (b - a) * frac
      const v = Math.max(-1, Math.min(1, s))
      this.out.push(v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff))
      pos += this.ratio
    }
    this.pos = pos - len
    this.last = ch[len - 1]
    if (this.out.length >= 640) {
      const arr = new Int16Array(this.out)
      this.out = []
      this.port.postMessage(arr.buffer, [arr.buffer])
    }
    return true
  }
}

registerProcessor('pcm-capture', PcmCaptureProcessor)
