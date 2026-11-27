import { useCallback, useEffect, useRef, useState } from 'react'
import { AcousticLink } from './audio.ts'
import { airtimeSeconds, MAX_PAYLOAD } from './modem.ts'
import './App.css'

const MAX_TEXT = MAX_PAYLOAD - 3

type Msg = { key: string; id: number; text: string; mine: boolean }

function loadId(): number {
  const stored = Number(localStorage.getItem('gapchat.id'))
  if (Number.isInteger(stored) && stored > 0 && stored < 65536) return stored
  const id = 1 + Math.floor(Math.random() * 65535)
  localStorage.setItem('gapchat.id', String(id))
  return id
}

const colorOf = (id: number) => `hsl(${(id * 137.508) % 360} 70% 55%)`

function pack(id: number, seq: number, text: string): Uint8Array {
  const t = new TextEncoder().encode(text)
  const out = new Uint8Array(3 + t.length)
  out[0] = id >> 8
  out[1] = id & 255
  out[2] = seq
  out.set(t, 3)
  return out
}

const byteLen = (s: string) => new TextEncoder().encode(s).length

export default function App() {
  const [id] = useState(loadId)
  const [link, setLink] = useState<AcousticLink | null>(null)
  const [error, setError] = useState('')
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [text, setText] = useState('')
  const [busyUntil, setBusyUntil] = useState(0)
  const [now, setNow] = useState(0)
  const seq = useRef(0)
  const seen = useRef(new Set<string>())
  const levelEl = useRef<HTMLDivElement>(null)
  const listEl = useRef<HTMLDivElement>(null)

  const add = useCallback((m: Msg) => {
    if (seen.current.has(m.key)) return
    seen.current.add(m.key)
    setMsgs((x) => [...x, m])
  }, [])

  const enable = async () => {
    try {
      const l = await AcousticLink.start((p) => {
        if (p.length < 3) return
        const from = (p[0] << 8) | p[1]
        add({
          key: `${from}:${p[2]}`,
          id: from,
          text: new TextDecoder().decode(p.subarray(3)),
          mine: from === id,
        })
      })
      l.onLevel = (r) => {
        if (levelEl.current) levelEl.current.style.width = `${Math.min(100, r * 600)}%`
      }
      setLink(l)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  useEffect(() => {
    const t = setInterval(() => setNow(performance.now()), 200)
    return () => clearInterval(t)
  }, [])
  useEffect(() => {
    listEl.current?.scrollTo({ top: listEl.current.scrollHeight })
  }, [msgs])

  const bytes = byteLen(text)
  const busy = now < busyUntil
  const send = () => {
    const t = text.trim()
    if (!link || !t || bytes > MAX_TEXT) return
    seq.current = (seq.current + 1 + (Date.now() & 127)) & 255
    const dur = link.send(pack(id, seq.current, t))
    add({ key: `${id}:${seq.current}`, id, text: t, mine: true })
    setBusyUntil(performance.now() + dur * 1000 + 300)
    setText('')
  }

  return (
    <main>
      <header>
        <h1>gapchat</h1>
        <span className="me" style={{ background: colorOf(id) }}>
          you · #{id}
        </span>
      </header>

      {!link ? (
        <section className="gate">
          <p>
            Anonymous chat over sound. No network, no Bluetooth: messages travel as chirps and tones between speakers
            and microphones in the same room.
          </p>
          <button onClick={enable}>Enable microphone</button>
          {error && <p className="err">{error}</p>}
        </section>
      ) : (
        <>
          <div className="meter">
            <div ref={levelEl} />
          </div>
          <div className="list" ref={listEl}>
            {msgs.length === 0 && <p className="hint">Listening… send something and put another device nearby.</p>}
            {msgs.map((m) => (
              <div key={m.key} className={m.mine ? 'msg mine' : 'msg'}>
                <span className="dot" style={{ background: colorOf(m.id) }} title={`#${m.id}`} />
                <div className="bubble" style={{ borderColor: colorOf(m.id) }}>
                  {m.text}
                </div>
              </div>
            ))}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              send()
            }}
          >
            <input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={busy ? 'Transmitting…' : 'Message'}
              disabled={busy}
              autoFocus
            />
            <button disabled={busy || !text.trim() || bytes > MAX_TEXT}>Send</button>
          </form>
          <small>
            {bytes}/{MAX_TEXT} bytes · ≈{airtimeSeconds(bytes + 3).toFixed(1)}s airtime
          </small>
        </>
      )}
    </main>
  )
}
