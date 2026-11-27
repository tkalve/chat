import { Decoder, encode } from './modem.ts'

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.i = 0 }
  process(inputs) {
    const ch = inputs[0][0]
    if (!ch) return true
    for (let k = 0; k < ch.length; k++) {
      this.buf[this.i++] = ch[k]
      if (this.i === this.buf.length) { this.port.postMessage(this.buf.slice()); this.i = 0 }
    }
    return true
  }
}
registerProcessor('tap', Tap)
`

export class AcousticLink {
  private ctx: AudioContext
  private decoder: Decoder
  private txUntil = 0
  level = 0
  onLevel: (rms: number) => void = () => {}

  private constructor(ctx: AudioContext, onPayload: (p: Uint8Array) => void) {
    this.ctx = ctx
    this.decoder = new Decoder(ctx.sampleRate, onPayload)
  }

  static async start(onPayload: (p: Uint8Array) => void) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    })
    const ctx = new AudioContext()
    await ctx.resume()
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }))
    await ctx.audioWorklet.addModule(url)
    URL.revokeObjectURL(url)
    const link = new AcousticLink(ctx, onPayload)
    const node = new AudioWorkletNode(ctx, 'tap', { numberOfOutputs: 0 })
    node.port.onmessage = (e: MessageEvent<Float32Array>) => link.onSamples(e.data)
    ctx.createMediaStreamSource(stream).connect(node)
    return link
  }

  private onSamples(s: Float32Array) {
    let e = 0
    for (let i = 0; i < s.length; i++) e += s[i] * s[i]
    this.onLevel(Math.sqrt(e / s.length))
    // half duplex: ignore our own speaker
    if (this.ctx.currentTime < this.txUntil) {
      this.decoder.reset()
      return
    }
    this.decoder.push(s)
  }

  get transmitting() {
    return this.ctx.currentTime < this.txUntil
  }

  send(payload: Uint8Array) {
    const samples = encode(payload, this.ctx.sampleRate)
    const buf = this.ctx.createBuffer(1, samples.length, this.ctx.sampleRate)
    buf.copyToChannel(new Float32Array(samples), 0)
    const src = this.ctx.createBufferSource()
    src.buffer = buf
    src.connect(this.ctx.destination)
    const at = Math.max(this.ctx.currentTime, this.txUntil) + 0.05
    src.start(at)
    this.txUntil = at + buf.duration + 0.3
    return buf.duration
  }
}
