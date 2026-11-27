// Acoustic MFSK modem: 16 tones = 1 nibble per symbol.
// Frame: chirp sweep | preamble (lo,hi x3) | len | payload... | crc8   (all nibbles)

export const SYMBOL_S = 0.07
export const BASE_HZ = 1600
export const STEP_HZ = 200
export const MAX_PAYLOAD = 64
const PREAMBLE = [0, 15, 0, 15, 0, 15]
const MIN_CONF = 0.3
const FADE_S = 0.004
const CHIRP_S = 0.25

export function crc8(data: Uint8Array): number {
  let crc = 0
  for (const b of data) {
    crc ^= b
    for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff
  }
  return crc
}

function toNibbles(bytes: Uint8Array): number[] {
  const out: number[] = []
  for (const b of bytes) out.push(b >> 4, b & 15)
  return out
}

export function frameSymbols(payload: Uint8Array): number[] {
  if (payload.length > MAX_PAYLOAD) throw new Error('payload too long')
  const body = new Uint8Array(payload.length + 1)
  body[0] = payload.length
  body.set(payload, 1)
  return [...PREAMBLE, ...toNibbles(body), ...toNibbles(Uint8Array.of(crc8(body)))]
}

export function airtimeSeconds(payloadBytes: number): number {
  return CHIRP_S + (PREAMBLE.length + (payloadBytes + 2) * 2) * SYMBOL_S
}

export function encode(payload: Uint8Array, sampleRate: number, amplitude = 0.9): Float32Array {
  const symbols = frameSymbols(payload)
  const n = Math.round(SYMBOL_S * sampleRate)
  const chirpN = Math.round(CHIRP_S * sampleRate)
  const out = new Float32Array(chirpN + symbols.length * n)
  const f0 = BASE_HZ
  const f1 = BASE_HZ + STEP_HZ * 15
  let phase = 0
  for (let i = 0; i < chirpN; i++) {
    const t = i / chirpN
    phase += (2 * Math.PI * (f0 + (f1 - f0) * t)) / sampleRate
    out[i] = Math.sin(phase) * amplitude * Math.min(1, i / 200, (chirpN - i) / 200)
  }
  const fade = Math.round(FADE_S * sampleRate)
  symbols.forEach((s, k) => {
    const w = (2 * Math.PI * (BASE_HZ + STEP_HZ * s)) / sampleRate
    for (let i = 0; i < n; i++) {
      out[chirpN + k * n + i] = Math.sin(w * i) * amplitude * Math.min(1, i / fade, (n - i) / fade)
    }
  })
  return out
}

export type Frame = { payload: Uint8Array }

export class Decoder {
  private buf = new Float32Array(0)
  private pos = 0
  private readonly n: number
  private readonly coeffs: number[]
  private readonly scan: number

  private readonly onFrame: (payload: Uint8Array) => void

  constructor(sampleRate: number, onFrame: (payload: Uint8Array) => void) {
    this.onFrame = onFrame
    this.n = Math.round(SYMBOL_S * sampleRate)
    this.scan = Math.max(1, Math.round(this.n / 8))
    this.coeffs = Array.from(
      { length: 16 },
      (_, k) => 2 * Math.cos((2 * Math.PI * (BASE_HZ + STEP_HZ * k)) / sampleRate),
    )
  }

  /** Tone index and how purely it dominates the window (0..1). */
  private tone(at: number): { sym: number; conf: number } {
    const { buf, n, coeffs } = this
    let best = -1
    let bestP = 0
    let sumP = 0
    for (let k = 0; k < 16; k++) {
      const c = coeffs[k]
      let s1 = 0
      let s2 = 0
      for (let i = 0; i < n; i++) {
        const s = buf[at + i] + c * s1 - s2
        s2 = s1
        s1 = s
      }
      const p = s1 * s1 + s2 * s2 - c * s1 * s2
      sumP += p
      if (p > bestP) {
        bestP = p
        best = k
      }
    }
    // Dominance among our 16 tones only, so out-of-band noise (hum, voices) doesn't hide a quiet signal
    if (sumP < 1e-9 * (n / 2) * (n / 2)) return { sym: -1, conf: 0 }
    return { sym: best, conf: bestP / sumP }
  }

  private matchesPreamble(at: number): number {
    let total = 0
    for (let i = 0; i < PREAMBLE.length; i++) {
      const t = this.tone(at + i * this.n)
      if (t.sym !== PREAMBLE[i] || t.conf < MIN_CONF) return 0
      total += t.conf
    }
    return total
  }

  push(samples: Float32Array) {
    const nb = new Float32Array(this.buf.length + samples.length)
    nb.set(this.buf)
    nb.set(samples, this.buf.length)
    this.buf = nb
    this.run()
    if (this.pos > this.n * 4) {
      const drop = this.pos - this.n * 2
      this.buf = this.buf.slice(drop)
      this.pos -= drop
    }
  }

  reset() {
    this.buf = new Float32Array(0)
    this.pos = 0
  }

  private run() {
    const { n, scan } = this
    const preLen = PREAMBLE.length * n
    while (this.pos + preLen + n <= this.buf.length) {
      const first = this.tone(this.pos)
      if (first.sym !== 0 || first.conf < MIN_CONF || !this.matchesPreamble(this.pos)) {
        this.pos += scan
        continue
      }
      // refine alignment
      let start = this.pos
      let bestScore = 0
      for (let d = 0; d <= n / 2; d += Math.max(1, Math.round(n / 16))) {
        if (this.pos + d + preLen > this.buf.length) break
        const sc = this.matchesPreamble(this.pos + d)
        if (sc > bestScore) {
          bestScore = sc
          start = this.pos + d
        }
      }
      const r = this.readFrame(start + preLen)
      if (r === 'wait') return
      if (r) {
        this.onFrame(r.payload)
        this.pos = r.end
      } else {
        this.pos += scan * 4
      }
    }
  }

  private readFrame(at: number): 'wait' | null | { payload: Uint8Array; end: number } {
    const { n } = this
    const nib = (i: number) => {
      const o = at + i * n
      if (o + n > this.buf.length) return undefined
      return this.tone(o).sym
    }
    const hi = nib(0)
    const lo = nib(1)
    if (hi === undefined || lo === undefined) return 'wait'
    if (hi < 0 || lo < 0) return null
    const len = (hi << 4) | lo
    if (len > MAX_PAYLOAD) return null
    const total = (len + 2) * 2
    if (at + total * n > this.buf.length) return 'wait'
    const bytes = new Uint8Array(len + 2)
    for (let i = 0; i < bytes.length; i++) {
      const a = nib(i * 2)!
      const b = nib(i * 2 + 1)!
      if (a < 0 || b < 0) return null
      bytes[i] = (a << 4) | b
    }
    const body = bytes.subarray(0, len + 1)
    if (crc8(body) !== bytes[len + 1]) return null
    return { payload: body.slice(1), end: at + total * n }
  }
}
