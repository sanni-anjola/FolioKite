import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import type { RGB } from '@foliokite/client'
import type { Stamp } from './SignatureDialog'
import { measureText, StampArt } from './StampArt'

const colors: Record<string, RGB> = {
  Green: [20, 120, 80],
  Red: [190, 45, 45],
  Blue: [30, 90, 180],
  Gray: [80, 90, 95],
}
const ready: [string, keyof typeof colors][] = [
  ['APPROVED', 'Green'],
  ['PAID', 'Green'],
  ['REVIEWED', 'Blue'],
  ['RECEIVED', 'Blue'],
  ['DRAFT', 'Gray'],
  ['COPY', 'Gray'],
  ['CONFIDENTIAL', 'Red'],
  ['REJECTED', 'Red'],
]

function art(text: string, note: string, color: RGB): Stamp & { kind: 'stamp' } {
  const height = note ? 46 : 36
  const width = Math.max(
    measureText(text, height * (note ? 0.4 : 0.5)) * 1.05,
    measureText(note, height * 0.2),
  )
  return {
    kind: 'stamp',
    text,
    note,
    color,
    height,
    width: Math.min(420, Math.max(height * 1.6, width + height * 0.8)),
  }
}

export function StampDialog({
  close,
  choose,
}: {
  close: () => void
  choose: (stamp: Stamp) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [dated, setDated] = useState(false)
  const [own, setOwn] = useState('')
  const [color, setColor] = useState<keyof typeof colors>('Green')
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  const note = dated ? new Date().toLocaleDateString(undefined, { dateStyle: 'medium' }) : ''
  const custom = own.trim()
  return (
    <dialog className="signatureDialog stampDialog" ref={ref} aria-label="Stamp" onCancel={close}>
      <section>
        <div className="row">
          <h2>Stamp</h2>
          <button className="icon" aria-label="Close stamps" onClick={close}>
            <X />
          </button>
        </div>
        <div className="stampGrid">
          {ready.map(([text, name]) => {
            const stamp = art(text, note, colors[name])
            return (
              <button key={text} aria-label={'Stamp ' + text} onClick={() => choose(stamp)}>
                <StampArt m={stamp} />
              </button>
            )
          })}
        </div>
        <label className="check">
          <input type="checkbox" checked={dated} onChange={(e) => setDated(e.target.checked)} />
          <span>Add today’s date</span>
        </label>
        <form
          className="ownStamp"
          onSubmit={(e) => {
            e.preventDefault()
            if (custom) choose(art(custom, note, colors[color]))
          }}
        >
          <label htmlFor="ownStamp">Your own words</label>
          <div className="fields">
            <input
              id="ownStamp"
              type="text"
              autoComplete="off"
              maxLength={40}
              placeholder="For Maria"
              value={own}
              onChange={(e) => setOwn(e.target.value)}
            />
            <div className="stampColors" role="group" aria-label="Color">
              {Object.entries(colors).map(([name, rgb]) => (
                <button
                  type="button"
                  key={name}
                  aria-label={name}
                  title={name}
                  aria-pressed={color === name}
                  style={{ background: 'rgb(' + rgb.join() + ')' }}
                  onClick={() => setColor(name)}
                />
              ))}
            </div>
            <button className="primary" disabled={!custom}>
              Place
            </button>
          </div>
        </form>
      </section>
    </dialog>
  )
}
