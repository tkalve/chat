import { Decoder, encode } from './modem.ts'

const fs = 48000
const text = 'hello, gap! æøå'
const payload = new TextEncoder().encode(text)
const sig = encode(payload, fs)

// silence + noise + attenuation + slight delay, delivered in odd-sized chunks
const lead = Math.round(fs * 0.337)
const all = new Float32Array(lead + sig.length + fs)
for (let i = 0; i < all.length; i++) {
  const s = i >= lead && i - lead < sig.length ? sig[i - lead] * 0.02 : 0
  all[i] = s + (Math.random() - 0.5) * 0.04 + 0.1 * Math.sin(i * 0.013) + 0.05 * Math.sin(i * 0.1)
}
let got = ''
const d = new Decoder(fs, (p) => (got += new TextDecoder().decode(p)))
for (let i = 0; i < all.length; i += 1000) d.push(all.subarray(i, i + 1000))
if (got !== text) throw new Error(`FAIL: ${JSON.stringify(got)}`)
console.log('PASS')
